#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { URL } from 'node:url';

const token = process.env.DETENT_GATEWAY_TOKEN;
const base = URL.parse(process.env.DETENT_GATEWAY_URL ?? '');
const usage = 'detent services | status D-XXXXXXXX | read-mark | watch (list | add JSON|@file | cancel ID) | (http|git|ssh|sql|cli) SERVICE ...';
const text = value => value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
const json = value => JSON.parse(text(value));

function requireArg(ok) {
  if (!ok) throw Error('INVALID_ARGUMENT');
}

function parse([carrier, ...args]) {
  if (carrier === 'services' || carrier === 'read-mark') {
    requireArg(!args.length);
    return { path: '/v1/' + carrier };
  }
  if (carrier === 'status') {
    requireArg(args.length === 1 && /^D-[0-9A-F]{8}$/.test(args[0]));
    return { path: '/v1/receipt/' + args[0] };
  }
  if (carrier === 'watch') {
    const sub = args.shift();
    if (sub === 'list') { requireArg(!args.length); return { method: 'GET', path: '/v1/watches' }; }
    if (sub === 'cancel') {
      const watchId = args.shift();
      requireArg(!args.length && watchId && /^[\w.-]{1,128}$/.test(watchId));
      return { method: 'DELETE', path: '/v1/watches/' + watchId };
    }
    if (sub === 'add') {
      requireArg(args.length === 1);
      const parsed = json(args[0]);
      const watches = Array.isArray(parsed) ? parsed : [parsed];
      return { method: 'POST', path: '/v1/watches', body: { watches } };
    }
    throw Error('UNKNOWN_COMMAND');
  }
  const serviceId = args.shift();
  requireArg(serviceId && /^[\w.-]+$/.test(serviceId));
  const request = { carrier, serviceId };
  const meta = {};
  const flags = new Map();
  function option(flag, key, convert = String, dest = request) {
    flags.set('--' + flag, () => {
      requireArg(args.length && !Object.hasOwn(dest, key));
      dest[key] = convert(args.shift());
    });
  }
  function pairs(flag, key, separator) {
    flags.set('--' + flag, () => {
      const entries = request[key] ??= Object.create(null);
      do {
        const value = args.shift();
        const pos = value.indexOf(separator);
        requireArg(pos > 0);
        const name = value.slice(0, pos).trim();
        requireArg(name && !Object.hasOwn(entries, name));
        if (key === 'headers') requireArg(!/^(?:authorization|proxy-authorization|cookie|private-token|x-api-key)$/i.test(name));
        entries[name] = separator === ':' ? value.slice(pos + 1).trim() : value.slice(pos + 1);
      } while (args.length && !args[0].startsWith('--'));
    });
  }
  if (carrier !== 'sql') {
    option('summary', 'summary', String, meta);
    option('project', 'project', String, meta);
    option('precheck', 'precheck', json, meta);
    option('reconcile', 'reconcile', json, meta);
    option('rollback', 'rollbackHint', String, meta);
    option('idempotency-key', 'idempotencyKey', String, meta);
    if (carrier !== 'cli') option('env', 'environment', String, meta);
  }
  if (['http', 'ssh', 'cli'].includes(carrier)) flags.set('--read-only', () => { request.readOnly = true; });
  if (carrier === 'ssh' || carrier === 'cli') option('stdin', 'stdin', text);
  switch (carrier) {
    case 'http':
      request.method = args.shift().toUpperCase();
      request.path = args.shift();
      requireArg(/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(request.method) && request.path.startsWith('/'));
      pairs('query', 'query', '=');
      pairs('header', 'headers', ':');
      option('data', 'body', json);
      option('content-type', 'contentType');
      option('response-mode', 'responseMode', value => {
        requireArg(['auto', 'json', 'text', 'tail'].includes(value));
        return value;
      });
      option('target-scope', 'targetScope', String, meta);
      break;
    case 'git':
      request.action = args.shift();
      requireArg(request.action && !request.action.startsWith('--'));
      option('json', 'fields', json);
      break;
    case 'ssh':
      request.command = args.shift();
      requireArg(request.command);
      option('host', 'targetHost');
      option('asset', 'assetId');
      option('account', 'account');
      option('mint-params', 'mintParams', json);
      break;
    case 'sql':
      request.sql = args.shift();
      requireArg(request.sql);
      option('params', 'params', json);
      break;
    case 'cli': {
      const split = args.indexOf('--');
      requireArg(split >= 0);
      request.args = args.splice(split).slice(1);
      pairs('env', 'env', '=');
      option('cwd', 'cwd');
      break;
    }
    default: throw Error('UNKNOWN_COMMAND');
  }
  while (args.length) {
    const handle = flags.get(args.shift());
    requireArg(handle);
    handle();
  }
  if (carrier === 'git') {
    const fields = request.fields;
    requireArg(fields && typeof fields === 'object' && !Array.isArray(fields));
    return { path: '/v1/dispatch', body: { request: { ...fields, carrier, serviceId, action: request.action }, meta } };
  }
  return { path: '/v1/dispatch', body: { request, meta } };
}

async function send({ method, path, body }) {
  const request = base.protocol === 'https:' ? https : http;
  const response = await new Promise((resolve, reject) => {
    const req = request(new URL(path, base), {
      method: method ?? (body ? 'POST' : 'GET'), agent: false,
      headers: { authorization: 'Bearer ' + token, ...(body && { 'content-type': 'application/json' }) },
    }, resolve);
    req.on('error', reject);
    req.setTimeout(300_000, () => req.destroy(Error('GATEWAY_TIMEOUT')));
    req.end(body && JSON.stringify(body));
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw Error('GATEWAY_HTTP_ERROR');
  }
  response.setEncoding('utf8');
  let raw = '';
  for await (const chunk of response) raw += chunk;
  return JSON.parse(raw);
}

function scrub(text) {
  return text.replaceAll(token, '[redacted]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:glpat-|sk-)[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\bBearer\s+[\w.~+/-]+=*|https?:\/\/[^/\s@]+@/gi, '[redacted]');
}

function safeOutput(value) {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(safeOutput);
  if (!value || typeof value !== 'object') return value;
  const out = Object.create(null);
  for (const [key, field] of Object.entries(value)) {
    const sensitive = /^(?:authorization|proxy-authorization|(?:set-)?cookie|(?:private|access|refresh)[-_]?token|password|(?:x-)?api[-_]?key|private[-_]?key|secret|token)$/i.test(key);
    out[scrub(key)] = sensitive ? '[redacted]' : safeOutput(field);
  }
  return out;
}

function print(value) {
  process.stdout.write(JSON.stringify(safeOutput(value)) + '\n');
}

async function main() {
  if (!token?.trim() || !base || !['http:', 'https:'].includes(base.protocol) ||
      base.username || base.password || base.search || base.hash) {
    console.error('detent requires DETENT_GATEWAY_URL and DETENT_GATEWAY_TOKEN');
    return 2;
  }
  let call;
  try { call = parse(process.argv.slice(2)); }
  catch {
    console.error('Invalid arguments or input file. Usage: ' + usage);
    return 2;
  }
  try {
    const result = await send(call);
    if (result?.outcome === 'gated') {
      const { outcome, tier, proposal, autoApproved, receipt } = result;
      print({ outcome, tier, status: 'gated', proposalId: proposal?.id ?? result.proposalId ?? receipt?.proposalId,
        autoApproved, receipt });
    } else {
      if (call.path === '/v1/dispatch' && !['executed', 'denied'].includes(result?.outcome)) throw Error('INVALID_RESPONSE');
      print(result);
    }
    return result?.outcome === 'denied' ? 3 : 0;
  } catch {
    console.error('Gateway request failed. Check live state before retrying a change.');
    return 1;
  }
}

process.exitCode = await main();
