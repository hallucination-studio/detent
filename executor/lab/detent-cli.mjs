#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { text as readText } from 'node:stream/consumers';

const token = process.env.DETENT_GATEWAY_TOKEN;
const base = URL.parse(process.env.DETENT_GATEWAY_URL ?? '');
const helpText = `detent services (Git provider and apiPathPrefix) | detent schema [TOPIC [ACTION]]
detent status [ID] | cancel ID | read-mark | watch list|add JSON|cancel ID
detent http SERVICE METHOD /path [--query k=v] [--header k:v] [--content-type TYPE]
  [--data JSON | --data-raw TEXT | --multipart name=value|name=@file[;type=MIME]]
detent git SERVICE ACTION --json JSON (e.g. api_get, push_files, merge_mr)
  api_get path is relative to service apiPathPrefix; omit /api/v4
HTTP and api_get support --response-mode auto|json|text|base64 and --output FILE (defaults to base64). HTTP also supports tail.
detent ssh SERVICE COMMAND [--host H --asset ID --account A --mint-params JSON]
detent sql SERVICE SQL [--params JSON]
detent cli SERVICE [--env k=v --cwd DIR --bundle DIR] -- ARG...
Use @file for JSON or --stdin TEXT (ssh/cli), @@ for literal @. HTTP, ssh and cli accept --read-only.
Metadata except SQL: --summary TEXT --project NAME --environment ENV --target-scope SCOPE
  --rollback TEXT --idempotency-key KEY --precheck JSON --reconcile JSON (metadata only)
For {"outcome":"gated"} verify the target or cancel before leaving the turn.
awaitingTurnExit: true means the card posts after exit. Humans reply 同意 or 拒绝.
Never sleep or poll for a new approval in the same turn.
`;
function text(value) {
  if (value.startsWith('@@')) return value.slice(1);
  return value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
}
const json = value => JSON.parse(text(value));

function requireArg(ok) {
  if (!ok) throw Error('INVALID_ARGUMENT');
}

function multipart(spec) {
  const pos = spec.indexOf('=');
  requireArg(pos > 0);
  const name = spec.slice(0, pos);
  const value = spec.slice(pos + 1);
  if (!value.startsWith('@') || value.startsWith('@@')) return { name, value: text(value) };
  const suffix = value.lastIndexOf(';type=');
  const file = value.slice(1, suffix < 0 ? undefined : suffix);
  const contentType = suffix < 0 ? undefined : value.slice(suffix + 6);
  requireArg(file && (suffix < 0 || contentType));
  return { name, filename: basename(file), base64: readFileSync(file).toString('base64'),
    ...(contentType && { contentType }) };
}

function bundle(directory) {
  const root = resolve(directory);
  requireArg(directory && !root.split('/').some(part => part.toLowerCase() === '.git') && lstatSync(root).isDirectory());
  const files = [];
  let total = 0;
  function visit(dir, prefix) {
    const entries = readdirSync(dir, { withFileTypes: true });
    requireArg(entries.length);
    for (const entry of entries) {
      const path = prefix + entry.name;
      requireArg(path.length <= 512 && !/[\\\0-\x1f\x7f]/.test(path) &&
        !entry.isSymbolicLink() && entry.name.toLowerCase() !== '.git');
      const file = join(dir, entry.name);
      const stat = lstatSync(file);
      if (stat.isDirectory()) { visit(file, path + '/'); continue; }
      requireArg(stat.isFile() && files.length < 256 && stat.size <= 4 * 1024 * 1024);
      const buf = readFileSync(file);
      total += buf.length;
      requireArg(buf.length <= 4 * 1024 * 1024 && total <= 16 * 1024 * 1024);
      const encoding = buf.includes(0) || !Buffer.from(buf.toString('utf8')).equals(buf) ? 'base64' : 'utf8';
      const content = buf.toString(encoding);
      requireArg(content.length <= 4 * 1024 * 1024);
      files.push({ path, content, encoding, mode: stat.mode & 0o111 ? '100755' : '100644' });
    }
  }
  visit(root, '');
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

function parse([carrier, ...args]) {
  if (carrier === 'schema') {
    const [section, action] = args;
    requireArg(!args.length || ['request', 'meta', 'watch', 'governance', 'http', 'git', 'ssh', 'sql', 'cli'].includes(section));
    requireArg(args.length <= 1 || (section === 'git' && args.length === 2 && action));
    return { path: '/v1/schema', section, action };
  }
  if (carrier === 'services' || carrier === 'read-mark') {
    requireArg(!args.length);
    return { path: '/v1/' + carrier };
  }
  if (carrier === 'status' && !args.length) return { path: '/v1/receipts' };
  if (carrier === 'status' || carrier === 'cancel') {
    requireArg(args.length === 1 && /^[\w:-][\w.:-]{0,118}$/.test(args[0]));
    // Retain the legacy CLI spelling for short codes already issued.
    const id = /^D-[0-9A-F]{8}$/i.test(args[0]) ? args[0].toUpperCase() : args[0];
    return carrier === 'status' ? { path: '/v1/receipt/' + id } : { method: 'POST', path: '/v1/cancel/' + id };
  }
  if (carrier === 'watch') {
    const [sub, value] = args;
    const path = '/v1/watches';
    if (sub === 'list' && args.length === 1) return { path };
    requireArg(args.length === 2);
    if (sub === 'add') return { path, body: { watches: [].concat(json(value)) } };
    requireArg(sub === 'cancel' && /^[\w.-]{1,128}$/.test(value));
    return { method: 'DELETE', path: path + '/' + value };
  }
  const serviceId = args.shift();
  requireArg(serviceId && /^[\w.-]+$/.test(serviceId));
  let request = { carrier, serviceId };
  const meta = {}, local = {}, flags = new Map();
  function option(flag, key = flag, convert = String, dest = request) {
    flags.set('--' + flag, () => {
      requireArg(args.length && !Object.hasOwn(dest, key));
      dest[key] = convert(args.shift());
    });
  }
  function pairs(flag, key = flag, separator = '=') {
    flags.set('--' + flag, () => {
      const entries = request[key] ??= Object.create(null);
      do {
        const value = args.shift(), pos = value.indexOf(separator);
        const name = value.slice(0, pos).trim(), field = value.slice(pos + 1);
        requireArg(pos > 0 && name && !Object.hasOwn(entries, name));
        if (key === 'headers') requireArg(!/^(?:authorization|proxy-authorization|cookie|private-token|x-api-key)$/i.test(name));
        entries[name] = separator === ':' ? field.trim() : field;
      } while (args.length && !args[0].startsWith('--'));
    });
  }
  if (carrier !== 'sql') {
    const names = { summary: 'summary', project: 'project', environment: 'environment', rollback: 'rollbackHint',
      'idempotency-key': 'idempotencyKey', 'target-scope': 'targetScope' };
    if (carrier !== 'cli') names.env = 'environment';
    for (const [flag, key] of Object.entries(names)) option(flag, key, String, meta);
    for (const key of ['precheck', 'reconcile']) option(key, key, json, meta);
  }
  if (['http', 'ssh', 'cli'].includes(carrier)) flags.set('--read-only', () => { request.readOnly = true; });
  if (carrier === 'ssh' || carrier === 'cli') option('stdin', 'stdin', text);
  if (carrier === 'http') {
    request.method = args.shift().toUpperCase();
    request.path = args.shift();
    requireArg(/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(request.method) && request.path.startsWith('/'));
    pairs('query');
    pairs('header', 'headers', ':');
    option('data', 'body', json);
    option('data-raw', 'body', text);
    option('content-type', 'contentType');
    flags.set('--multipart', () => (request.multipart ??= []).push(multipart(args.shift())));
  } else if (carrier === 'git') {
    request.action = args.shift();
    requireArg(request.action && !request.action.startsWith('--'));
    option('json', 'fields', json, local);
  } else if (carrier === 'ssh') {
    requireArg(request.command = args.shift());
    option('host', 'targetHost');
    option('asset', 'assetId');
    option('account');
    option('mint-params', 'mintParams', json);
  } else if (carrier === 'sql') {
    requireArg(request.sql = args.shift());
    option('params', 'params', json);
  } else {
    const split = args.indexOf('--');
    requireArg(carrier === 'cli' && split >= 0);
    request.args = args.splice(split).slice(1);
    pairs('env');
    option('cwd');
    option('bundle', 'bundle', bundle);
  }
  const download = carrier === 'http' || request.action === 'api_get';
  if (download) {
    option('output', 'output', String, local);
    option('response-mode', 'responseMode');
  }
  while (args.length) flags.get(args.shift())();
  const { fields, output } = local;
  if (carrier === 'git') {
    requireArg(fields && typeof fields === 'object' && !Array.isArray(fields));
    requireArg(fields.responseMode === undefined || download && request.responseMode === undefined);
    request = { ...fields, ...request };
    if (download && typeof request.path === 'string') request.path = request.path.trim().replace(/^(?!\/|$)/, '/');
  }
  if (download && request.path?.includes('?')) {
    const q = request.path.indexOf('?'), { query } = request;
    requireArg(query === undefined || query && typeof query === 'object' && !Array.isArray(query));
    request.query = { ...Object.fromEntries(new URLSearchParams(request.path.slice(q + 1))), ...query };
    request.path = request.path.slice(0, q);
  }
  if (request.multipart) requireArg(request.body === undefined && request.contentType === undefined);
  if (output !== undefined) {
    requireArg(output);
    request.responseMode ??= 'base64';
  }
  if (request.responseMode !== undefined) requireArg(['auto', 'json', 'text', 'base64'].includes(request.responseMode) ||
    carrier === 'http' && request.responseMode === 'tail');
  return { path: '/v1/dispatch', body: { request, meta }, output };
}

async function send({ method, path, body }) {
  const request = base.protocol === 'https:' ? https : http;
  const response = await new Promise((resolve, reject) => {
    const req = request(new URL(path, base), {
      method: method ?? (body ? 'POST' : 'GET'), agent: false,
      headers: { authorization: 'Bearer ' + token, ...(body && { 'content-type': 'application/json' }) },
    }, resolve);
    req.on('error', reject);
    req.setTimeout(660_000, () => req.destroy(Error('GATEWAY_TIMEOUT')));
    req.end(body && JSON.stringify(body));
  });
  const status = response.statusCode, clientError = status >= 400 && status < 500;
  if (!clientError && (status < 200 || status >= 300)) throw Error('GATEWAY_HTTP_ERROR');
  const raw = await readText(response);
  if (!clientError) return raw ? JSON.parse(raw) : null;
  let data;
  try { data = JSON.parse(raw); } catch { /* Never print raw gateway errors. */ }
  return { __clientError: true, status, data };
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
  if (!argv.length || argv.length === 1 && ['--help', '-h', 'help'].includes(argv[0])) {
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
    if (call.section) {
      if (['request', 'meta', 'watch', 'governance'].includes(call.section)) print(result[call.section]);
      else {
        const entries = result.request.anyOf.flatMap(item => item.oneOf ?? [item]).filter(item =>
          item?.properties?.carrier?.const === call.section && (!call.action || item?.properties?.action?.const === call.action));
        if (!entries.length) {
          console.error('Invalid arguments or input file. Run detent --help for usage.');
          return 2;
        }
        print(entries);
      }
      return 0;
    }
    if (result?.outcome === 'gated') {
      const { outcome, tier, proposal, autoApproved, receipt } = result;
      print({ outcome, tier, status: 'gated', proposalId: proposal?.id ?? result.proposalId ?? receipt?.proposalId,
        project: proposal?.project, environment: proposal?.environment, resourceScope: proposal?.resourceScope,
        minApprovers: proposal?.minApprovers,
        ...(!receipt && { awaitingTurnExit: true }),
        autoApproved, receipt });
    } else {
      if (call.path === '/v1/dispatch' && !['executed', 'denied'].includes(result?.outcome)) throw Error('INVALID_RESPONSE');
      if (call.output && result?.outcome === 'executed' && result.status >= 200 && result.status < 300 &&
          typeof result.data === 'string') {
        const binary = call.body.request.responseMode === 'base64';
        const buf = Buffer.from(result.data, binary ? 'base64' : 'utf8');
        if (binary && buf.toString('base64') !== result.data) throw Error('INVALID_RESPONSE');
        writeFileSync(call.output, buf);
        result.data = { savedTo: call.output, bytes: buf.byteLength, sha256: createHash('sha256').update(buf).digest('hex') };
      }
      print(result);
    }
    return result?.outcome === 'denied' ? 3 : 0;
  } catch {
    console.error('Gateway request failed. Check live state before retrying a change.');
    return 1;
  }
}

process.exitCode = await main();
