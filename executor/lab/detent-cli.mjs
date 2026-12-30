#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { URL } from 'node:url';

const token = process.env.DETENT_GATEWAY_TOKEN;
const base = URL.parse(process.env.DETENT_GATEWAY_URL ?? '');
const usage = 'detent --help | schema [TOPIC [ACTION]] | services | status [D-XXXXXXXX] | cancel D-XXXXXXXX | read-mark | watch (list | add JSON|@file | cancel ID) | (http|git|ssh|sql|cli) SERVICE ...';
const helpText = [
  'Usage: ' + usage,
  '',
  'Discovery & inspection:',
  '  detent services                List approved services visible to this session',
  '  detent schema [TOPIC [ACTION]] Inspect request, meta, watch, governance or a carrier (e.g. git push_files)',
  '  detent status [D-XXXXXXXX]     List visible proposals in this room or fetch one status or receipt',
  '  detent cancel D-XXXXXXXX       Withdraw an unbound gated proposal created in this turn',
  '  detent read-mark               Show session taint/read mark',
  '',
  'Carriers (pass JSON inline or as @/path/to/file.json):',
  '  detent http SERVICE METHOD /path [--query k=v ...] [--header k:v ...]',
  '         [--data JSON|@file | --data-raw TEXT|@file | --multipart name=value ...]',
  '         [--content-type TYPE] [--response-mode auto|json|text|tail|base64] [--output FILE]',
  '         [--read-only] [meta flags]',
  '         Repeat --multipart for fields or name=@file[;type=MIME]. Omit --content-type for multipart.',
  '         --output defaults to base64 and saves only successful downloads.',
  '         Note: pass query params with --query k=v (do NOT append ?k=v to /path).',
  '         Safe response headers (e.g. etag, last-modified, content-type, link) are returned in .headers.',
  '  detent git SERVICE api_get --json JSON|@file [--response-mode auto|json|text|base64] [--output FILE]',
  '         detent services lists the provider and apiPathPrefix for each Git service.',
  '         JSON: {"path":"/projects/42/...","query":{"per_page":"20"}} (path is relative to service apiPathPrefix; omit /api/v4)',
  '  detent git SERVICE ACTION --json JSON|@file [meta flags]',
  '         Actions: api_get, create_branch, push_files, open_mr, update_mr, merge_mr,',
  '                  create_tag, create_release, trigger_pipeline, retry_pipeline,',
  '                  configure_webhook, create_project, delete_branch',
  '  detent ssh SERVICE COMMAND [--host H] [--asset ID] [--account A] [--mint-params JSON]',
  '         [--stdin TEXT|@file] [--read-only] [meta flags]',
  '  detent sql SERVICE SQL [--params JSON]',
  '  detent cli SERVICE [--env k=v ...] [--cwd DIR] [--bundle DIR] [--stdin TEXT|@file] [--read-only] [meta flags] -- ARG...',
  '         --bundle freezes up to 256 files (4 MiB text or 3 MiB binary each, 16 MiB total). No symlinks, empty directories or .git.',
  '',
  'Meta flags (for http/git/ssh/cli; optional):',
  '  --summary TEXT --project NAME --environment ENV --target-scope SCOPE --rollback TEXT --idempotency-key KEY',
  '  Use the governance project name from context.json hub.projects, not the numeric GitLab projectId.',
  '  --env ENV is an alias except on cli. Use @@ for literal @ in text and multipart values.',
  '  --precheck  \'{"carrier":"http","serviceId":"SVC","path":"/state","expectedEtag":"\\"rev-1\\""}\'',
  '              (also supports query, jsonPointer, expectedValue)',
  '  --reconcile \'{"carrier":"http","serviceId":"SVC","path":"/state","statusPointer":"/version","successValues":["1.1.0"],"failureValues":["1.0.0"]}\'',
  '              (also supports query, matchPointer, matchValue)',
  '',
  'Watches:',
  '  detent watch list | detent watch add JSON|@file | detent watch cancel ID',
  '',
  'Approval flow:',
  '  For {"outcome":"gated","proposalId":"D-XXXXXXXX",...}, verify project, environment and resourceScope.',
  '  If you omitted --environment or chose the wrong target, immediately run detent cancel D-XXXXXXXX',
  '  and confirm cancellation before submitting the corrected call.',
  '  awaitingTurnExit: true means approval cards are published only after the current turn exits.',
  '  Never sleep or poll detent status for a newly gated proposal in the same turn.',
  '  You may submit independent proposals together. Report their IDs and exit the turn.',
  '  Do not retry or probe alternate write paths.',
].join('\n') + '\n';
function text(value) {
  if (value.startsWith('@@')) return value.slice(1);
  return value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
}
const json = value => JSON.parse(text(value));

function requireArg(ok) {
  if (!ok) throw Error('INVALID_ARGUMENT');
}

function splitPathQuery(rawPath, query) {
  const q = rawPath.indexOf('?');
  if (q < 0) return { path: rawPath, query };
  const path = rawPath.slice(0, q);
  const merged = Object.create(null);
  for (const [k, v] of new URLSearchParams(rawPath.slice(q + 1))) merged[k] = v;
  if (query !== undefined) {
    requireArg(query && typeof query === 'object' && !Array.isArray(query));
    Object.assign(merged, query);
  }
  return { path, ...(Object.keys(merged).length > 0 || query !== undefined ? { query: merged } : {}) };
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
    requireArg(args.length === 1 && /^D-[0-9A-F]{8}$/i.test(args[0]));
    const id = args[0].toUpperCase();
    return carrier === 'status' ? { path: '/v1/receipt/' + id } : { method: 'POST', path: '/v1/cancel/' + id };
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
  const local = {};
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
    option('environment', 'environment', String, meta);
    option('target-scope', 'targetScope', String, meta);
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
      option('data-raw', 'body', text);
      flags.set('--multipart', () => {
        requireArg(args.length);
        (request.multipart ??= []).push(multipart(args.shift()));
      });
      option('output', 'output', String, local);
      option('content-type', 'contentType');
      option('response-mode', 'responseMode', value => {
        requireArg(['auto', 'json', 'text', 'tail', 'base64'].includes(value));
        return value;
      });
      break;
    case 'git':
      request.action = args.shift();
      requireArg(request.action && !request.action.startsWith('--'));
      option('json', 'fields', json);
      if (request.action === 'api_get') {
        option('output', 'output', String, local);
        option('response-mode', 'responseMode', value => {
          requireArg(['auto', 'json', 'text', 'base64'].includes(value));
          return value;
        });
      }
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
      option('bundle', 'bundle', bundle);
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
    let fields = request.fields;
    requireArg(fields && typeof fields === 'object' && !Array.isArray(fields));
    delete request.fields;
    if (request.action === 'api_get' && typeof fields.path === 'string') {
      const trimmed = fields.path.trim();
      if (trimmed) {
        const normalized = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
        const split = splitPathQuery(normalized, fields.query);
        fields = { ...fields, path: split.path, ...(split.query !== undefined ? { query: split.query } : {}) };
      }
    }
    requireArg(fields.responseMode === undefined || request.action === 'api_get' && request.responseMode === undefined);
    if (local.output !== undefined) {
      requireArg(local.output);
      request.responseMode ??= fields.responseMode ?? 'base64';
    }
    return { path: '/v1/dispatch', body: { request: { ...fields, ...request }, meta }, ...local };
  }
  if (carrier === 'http' && typeof request.path === 'string') {
    const split = splitPathQuery(request.path, request.query);
    request.path = split.path;
    if (split.query !== undefined) request.query = split.query;
  }
  if (request.multipart) requireArg(request.body === undefined && request.contentType === undefined);
  if (local.output !== undefined) {
    requireArg(local.output);
    request.responseMode ??= 'base64';
  }
  return { path: '/v1/dispatch', body: { request, meta }, ...local };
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
        ...(proposal?.project && { project: proposal.project }),
        ...(proposal?.environment && { environment: proposal.environment }),
        ...(proposal?.resourceScope && { resourceScope: proposal.resourceScope }),
        ...(proposal?.minApprovers !== undefined && { minApprovers: proposal.minApprovers }),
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
