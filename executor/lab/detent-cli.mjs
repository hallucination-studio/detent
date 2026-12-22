#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { URL } from 'node:url';

const token = process.env.DETENT_GATEWAY_TOKEN;
const base = URL.parse(process.env.DETENT_GATEWAY_URL ?? '');
const usage = 'detent --help | schema | services | status D-XXXXXXXX | read-mark | watch (list | add JSON|@file | cancel ID) | (http|git|ssh|sql|cli) SERVICE ...';
const helpText = [
  'Usage: ' + usage,
  '',
  'Discovery & inspection:',
  '  detent services                List approved services visible to this session',
  '  detent schema                  Print live JSON schemas for request, meta, watch, and governance',
  '  detent status D-XXXXXXXX       Fetch receipt for a proposal issued in this session',
  '  detent read-mark               Show session taint/read mark',
  '',
  'Carriers (pass JSON inline or as @/path/to/file.json):',
  '  detent http SERVICE METHOD /path [--query k=v ...] [--header k:v ...] [--data JSON|@file]',
  '         [--content-type TYPE] [--response-mode auto|json|text|tail] [--read-only] [meta flags]',
  '         Note: pass query params with --query k=v (do NOT append ?k=v to /path).',
  '         Safe response headers (e.g. etag, last-modified, content-type, link) are returned in .headers.',
  '  detent git SERVICE ACTION --json JSON|@file [meta flags]',
  '         Actions: api_get, create_branch, push_files, open_mr, update_mr, merge_mr,',
  '                  create_tag, create_release, trigger_pipeline, retry_pipeline,',
  '                  configure_webhook, create_project, delete_branch',
  '  detent ssh SERVICE COMMAND [--host H] [--asset ID] [--account A] [--mint-params JSON]',
  '         [--stdin TEXT|@file] [--read-only] [meta flags]',
  '  detent sql SERVICE SQL [--params JSON]',
  '  detent cli SERVICE [--env k=v ...] [--cwd DIR] [--stdin TEXT|@file] [--read-only] [meta flags] -- ARG...',
  '',
  'Meta flags (for http/git/ssh/cli; optional):',
  '  --summary TEXT --project ID --env ENV --target-scope SCOPE --rollback TEXT --idempotency-key KEY',
  '  --precheck  \'{"carrier":"http","serviceId":"SVC","path":"/state","expectedEtag":"\\"rev-1\\""}\'',
  '              (also supports query, jsonPointer, expectedValue)',
  '  --reconcile \'{"carrier":"http","serviceId":"SVC","path":"/state","statusPointer":"/version","successValues":["1.1.0"],"failureValues":["1.0.0"]}\'',
  '              (also supports query, matchPointer, matchValue)',
  '',
  'Watches:',
  '  detent watch list | detent watch add JSON|@file | detent watch cancel ID',
  '',
  'Approval flow:',
  '  When dispatch returns {"outcome":"gated","proposalId":"D-XXXXXXXX",...}, STOP and report',
  '  proposalId to the human approver. Do not retry or probe alternate write paths.',
].join('\n') + '\n';
const text = value => value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
const json = value => JSON.parse(text(value));

function requireArg(ok) {
  if (!ok) throw Error('INVALID_ARGUMENT');
}

function parse([carrier, ...args]) {
  if (carrier === 'services' || carrier === 'read-mark' || carrier === 'schema') {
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
  response.setEncoding('utf8');
  let raw = '';
  for await (const chunk of response) raw += chunk;
  let parsed = null;
  if (raw) {
    try { parsed = JSON.parse(raw); }
    catch {
      if (response.statusCode < 400 || response.statusCode >= 500) throw Error('GATEWAY_HTTP_ERROR');
      parsed = { error: 'REQUEST_REJECTED' };
    }
  }
  if (response.statusCode >= 400 && response.statusCode < 500) {
    return { __clientError: true, status: response.statusCode, data: parsed };
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw Error('GATEWAY_HTTP_ERROR');
  }
  return parsed;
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
  const argv = process.argv.slice(2);
  if (argv.length === 1 && ['--help', '-h', 'help'].includes(argv[0])) {
    process.stdout.write(helpText);
    return 0;
  }
  if (!token?.trim() || !base || !['http:', 'https:'].includes(base.protocol) ||
      base.username || base.password || base.search || base.hash) {
    console.error('detent requires DETENT_GATEWAY_URL and DETENT_GATEWAY_TOKEN');
    return 2;
  }
  let call;
  try { call = parse(argv); }
  catch {
    console.error('Invalid arguments or input file. Run detent --help for usage.');
    return 2;
  }
  try {
    const result = await send(call);
    if (result?.__clientError) {
      print({ status: result.status, ...(result.data && typeof result.data === 'object' ? result.data : { error: 'REQUEST_REJECTED' }) });
      return result.status === 400 ? 2 : 1;
    }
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
