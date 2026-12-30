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

const text = s => s.startsWith('@@') ? s.slice(1) : s.startsWith('@') ? readFileSync(s.slice(1), 'utf8') : s;
const json = s => JSON.parse(text(s));
const record = x => x && typeof x === 'object' && !Array.isArray(x);
function check(ok) { if (!ok) throw Error('INVALID_ARGUMENT'); }

function split(value, delimiter) {
  const i = value.indexOf(delimiter);
  check(i > 0);
  return [value.slice(0, i), value.slice(i + 1)];
}
function multipart(spec) {
  const [name, value] = split(spec, '=');
  if (!value.startsWith('@') || value.startsWith('@@')) return { name, value: text(value) };
  const suffix = value.lastIndexOf(';type='), file = value.slice(1, suffix < 0 ? undefined : suffix);
  const contentType = suffix < 0 ? undefined : value.slice(suffix + 6);
  check(file && (suffix < 0 || contentType));
  return { name, filename: basename(file), base64: readFileSync(file).toString('base64'), contentType };
}

function bundle(directory) {
  const root = resolve(directory), files = [], limit = 4 * 1024 * 1024;
  check(directory && !root.split('/').some(part => part.toLowerCase() === '.git') && lstatSync(root).isDirectory());
  let total = 0;
  function visit(dir, prefix) {
    const entries = readdirSync(dir, { withFileTypes: true });
    check(entries.length);
    for (const entry of entries) {
      const path = prefix + entry.name, file = join(dir, entry.name);
      check(path.length <= 512 && !/[\\\0-\x1f\x7f]/.test(path) && !entry.isSymbolicLink() && entry.name.toLowerCase() !== '.git');
      const stat = lstatSync(file);
      if (stat.isDirectory()) { visit(file, path + '/'); continue; }
      check(stat.isFile() && files.length < 256 && stat.size <= limit);
      const buf = readFileSync(file);
      total += buf.length;
      check(buf.length <= limit && total <= 4 * limit);
      const encoding = buf.includes(0) || !Buffer.from(buf.toString()).equals(buf) ? 'base64' : 'utf8';
      const content = buf.toString(encoding);
      check(content.length <= limit);
      files.push({ path, content, encoding, mode: stat.mode & 0o111 ? '100755' : '100644' });
    }
  }
  visit(root, '');
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

const sections = ['request', 'meta', 'watch', 'governance'];
const commands = {
  http: ['query', 'header', 'multipart', 'data', 'data-raw', 'content-type', 'read-only'],
  git: ['json'], sql: ['params'], cli: ['env', 'cwd', 'bundle', 'stdin', 'read-only'],
  ssh: ['host', 'asset', 'account', 'mint-params', 'stdin', 'read-only'],
};
const metadata = ['summary', 'project', 'environment', 'rollback', 'idempotency-key', 'target-scope', 'precheck', 'reconcile'];
const keys = { rollback: 'rollbackHint', 'idempotency-key': 'idempotencyKey', 'target-scope': 'targetScope',
  'content-type': 'contentType', 'response-mode': 'responseMode', 'mint-params': 'mintParams', host: 'targetHost',
  asset: 'assetId', data: 'body', 'data-raw': 'body', header: 'headers' };
const convert = { precheck: json, reconcile: json, data: json, 'data-raw': text, json, params: json, 'mint-params': json, stdin: text, bundle };

function parse([carrier, ...args]) {
  const [first, second] = args, count = args.length;
  if (carrier === 'schema') {
    check(!count || sections.includes(first) || Object.hasOwn(commands, first));
    check(count <= 1 || first === 'git' && count === 2 && second);
    return { path: '/v1/schema', section: first, action: second };
  }
  if (!count && ['services', 'read-mark', 'status'].includes(carrier))
    return { path: '/v1/' + (carrier === 'status' ? 'receipts' : carrier) };
  if (carrier === 'status' || carrier === 'cancel') {
    check(count === 1 && /^[\w:-][\w.:-]{0,118}$/.test(first));
    const id = /^D-[0-9A-F]{8}$/i.test(first) ? first.toUpperCase() : first;
    return carrier === 'status' ? { path: '/v1/receipt/' + id } : { method: 'POST', path: '/v1/cancel/' + id };
  }
  if (carrier === 'watch') {
    const path = '/v1/watches';
    if (first === 'list' && count === 1) return { path };
    check(count === 2);
    if (first === 'add') return { path, body: { watches: [].concat(json(second)) } };
    check(first === 'cancel' && /^[\w.-]{1,128}$/.test(second));
    return { method: 'DELETE', path: path + '/' + second };
  }
  const serviceId = args.shift(), meta = {}, local = {};
  check(Object.hasOwn(commands, carrier) && serviceId && /^[\w.-]+$/.test(serviceId));
  let request = { carrier, serviceId };
  if (carrier === 'cli') {
    const index = args.indexOf('--');
    check(index >= 0);
    request.args = args.splice(index).slice(1);
  } else if (carrier === 'http') {
    request.method = args.shift().toUpperCase();
    request.path = args.shift();
    check(/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(request.method) && request.path.startsWith('/'));
  } else {
    check(second && (carrier !== 'git' || !second.startsWith('--')));
    request[{ git: 'action', ssh: 'command', sql: 'sql' }[carrier]] = args.shift();
  }
  const download = carrier === 'http' || request.action === 'api_get';
  while (args.length) {
    const flag = args.shift();
    check(flag.startsWith('--'));
    const name = flag === '--env' && carrier !== 'cli' ? 'environment' : flag.slice(2);
    const isMeta = carrier !== 'sql' && metadata.includes(name);
    check(isMeta || commands[carrier].includes(name) || download && ['output', 'response-mode'].includes(name));
    if (name === 'read-only') { request.readOnly = true; continue; }
    const key = keys[name] ?? name;
    if (['env', 'query', 'header'].includes(name)) {
      const entries = request[key] ??= Object.create(null), header = name === 'header';
      do {
        const [raw, value] = split(args.shift(), header ? ':' : '='), field = raw.trim();
        check(field && !Object.hasOwn(entries, field));
        if (header) check(!/^(?:authorization|proxy-authorization|cookie|private-token|x-api-key)$/i.test(field));
        entries[field] = header ? value.trim() : value;
      } while (args.length && !args[0].startsWith('--'));
    } else if (name === 'multipart') (request.multipart ??= []).push(multipart(args.shift()));
    else {
      const dest = isMeta ? meta : ['json', 'output'].includes(name) ? local : request;
      check(args.length && !Object.hasOwn(dest, key));
      dest[key] = (convert[name] ?? String)(args.shift());
    }
  }
  const { json: fields, output } = local;
  if (carrier === 'git') {
    check(record(fields) && (fields.responseMode === undefined || download && request.responseMode === undefined));
    request = { ...fields, ...request };
    if (download && typeof request.path === 'string') request.path = request.path.trim().replace(/^(?!\/|$)/, '/');
  }
  if (download && request.path?.includes('?')) {
    const q = request.path.indexOf('?'), { query } = request;
    check(query === undefined || record(query));
    request.query = { ...Object.fromEntries(new URLSearchParams(request.path.slice(q + 1))), ...query };
    request.path = request.path.slice(0, q);
  }
  if (request.multipart) check(request.body === undefined && request.contentType === undefined);
  if (output !== undefined) { check(output); request.responseMode ??= 'base64'; }
  if (request.responseMode !== undefined) check(['auto', 'json', 'text', 'base64'].includes(request.responseMode) ||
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

const sensitive = /^(?:authorization|proxy-authorization|(?:set-)?cookie|(?:private|access|refresh)[-_]?token|password|(?:x-)?api[-_]?key|private[-_]?key|secret|token)$/i;
function safeOutput(value) {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(safeOutput);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), sensitive.test(k) ? '[redacted]' : safeOutput(v)]));
}
function print(value, code = 0) {
  process.stdout.write(JSON.stringify(safeOutput(value)) + '\n');
  return code;
}
function fail(message = 'Invalid arguments or input file. Run detent --help for usage.', code = 2) {
  console.error(message);
  return code;
}
async function main(argv) {
  if (!argv.length || argv.length === 1 && ['--help', '-h', 'help'].includes(argv[0])) {
    process.stdout.write(helpText);
    return 0;
  }
  if (!token?.trim() || !base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    return fail('detent requires DETENT_GATEWAY_URL and DETENT_GATEWAY_TOKEN');
  let call;
  try { call = parse(argv); } catch { return fail(); }
  const { section, action, output } = call;
  try {
    const result = await send(call);
    if (result?.__clientError) {
      const { status, data } = result;
      return print({ status, ...(data && typeof data === 'object' ? data : { error: 'REQUEST_REJECTED' }) }, status === 400 ? 2 : 1);
    }
    if (section) {
      if (sections.includes(section)) return print(result[section]);
      const entries = result.request.anyOf.flatMap(item => item.oneOf ?? [item]).filter(item =>
        item?.properties?.carrier?.const === section && (!action || item?.properties?.action?.const === action));
      return entries.length ? print(entries) : fail();
    }
    const { outcome, tier, proposal, autoApproved, receipt } = result ?? {};
    if (outcome === 'gated') return print({ outcome, tier, status: 'gated',
      proposalId: proposal?.id ?? result.proposalId ?? receipt?.proposalId, project: proposal?.project,
      environment: proposal?.environment, resourceScope: proposal?.resourceScope, minApprovers: proposal?.minApprovers,
      ...(!receipt && { awaitingTurnExit: true }), autoApproved, receipt });
    if (call.path === '/v1/dispatch') check(outcome === 'executed' || outcome === 'denied');
    if (output && outcome === 'executed' && result.status >= 200 && result.status < 300 && typeof result.data === 'string') {
      const binary = call.body.request.responseMode === 'base64', buf = Buffer.from(result.data, binary ? 'base64' : 'utf8');
      check(!binary || buf.toString('base64') === result.data);
      writeFileSync(output, buf);
      result.data = { savedTo: output, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
    }
    return print(result, outcome === 'denied' ? 3 : 0);
  } catch { return fail('Gateway request failed. Check live state before retrying a change.', 1); }
}
process.exitCode = await main(process.argv.slice(2));
