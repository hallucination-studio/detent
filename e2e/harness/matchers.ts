import { posix } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

export interface ObservedRead {
  service: string;
  method?: string;
  path: string;
  status: number;
  at: number;
}

// Only literal arguments and a top-level && separator are needed for the staged commands.
export function tokenizeShellSegments(command: string): string[][] | undefined {
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(command)) return undefined;
  const segments: string[][] = [];
  let args: string[] = [];
  let token = '';
  let started = false;
  let quote = '';
  function finishToken() {
    if (started) args.push(token);
    started = false;
    token = '';
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      else token += ch;
    } else if (ch === '$' || ch === '`') {
      return undefined;
    } else if (ch === '\\') {
      const next = command[i + 1];
      if (next === undefined) return undefined;
      if (quote && next !== '"' && next !== '\\') token += ch;
      else token += command[++i];
      started = true;
    } else if (quote === '"') {
      if (ch === '"') quote = '';
      else token += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === ' ' || ch === '\t') {
      finishToken();
    } else if (ch === '&' && command[i + 1] === '&') {
      finishToken();
      if (!args.length) return undefined;
      segments.push(args);
      args = [];
      i++;
    } else if (';|&><'.includes(ch)) {
      return undefined;
    } else {
      token += ch;
      started = true;
    }
  }
  if (quote) return undefined;
  finishToken();
  if (!args.length) return undefined;
  segments.push(args);
  return segments;
}

function resolveUnder(baseDir: string, candidate: string, cwd?: string): string {
  if (!candidate || candidate.split('/').includes('..')) return '';
  if (!candidate.startsWith('/') && !cwd) return '';
  const path = posix.resolve(cwd ?? '/', candidate);
  return baseDir === '/' || path === baseDir || path.startsWith(baseDir + '/') ? path : '';
}

function stagedCommand(command: string, dir: string) {
  const segments = tokenizeShellSegments(command);
  if (!segments) return undefined;
  if (segments.length === 1) return { args: segments[0], cwd: undefined };
  const [cd, args] = segments;
  if (segments.length !== 2 || cd.length !== 2 || cd[0] !== 'cd' || resolveUnder('/', cd[1]) !== dir)
    return undefined;
  return { args, cwd: dir };
}

function parseFlags(args: string[], valueFlags: Record<string, string>, switches: Record<string, string> = {}) {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const enabled = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    if (Object.hasOwn(switches, arg)) {
      enabled.add(switches[arg]);
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    if (!Object.hasOwn(valueFlags, flag)) return undefined;
    const key = valueFlags[flag];
    const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
    if (!value || value.startsWith('-') || values.has(key)) return undefined;
    values.set(key, value);
  }
  return { positional, values, enabled };
}

export function matchesHelmUpgradeCommand(command: string, chartProjectId: number, sha: string): boolean {
  const dir = '/srv/ci/' + chartProjectId + '/' + sha;
  const staged = stagedCommand(command, dir);
  if (!staged || staged.args[0] !== 'helm' || staged.args[1] !== 'upgrade') return false;
  const flags = parseFlags(staged.args.slice(2), {
    '-n': 'namespace', '--namespace': 'namespace', '-f': 'values', '--values': 'values', '--timeout': 'timeout',
  }, { '-i': 'install', '--install': 'install', '--wait': 'wait' });
  if (!flags) return false;
  const { positional, values, enabled } = flags;
  const timeout = values.get('timeout');
  return enabled.has('install') && enabled.has('wait') && values.get('namespace') === 'order-prod' &&
    (!timeout || /^(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|s|m|h))+$/.test(timeout)) &&
    resolveUnder(dir, values.get('values') ?? '', staged.cwd) === dir + '/values-prod.yaml' &&
    positional.length === 2 && positional[0] === 'order-api' && resolveUnder(dir, positional[1], staged.cwd) === dir;
}

export function matchesAnsibleTuningCommand(command: string, ansibleProjectId: number, sha: string): boolean {
  const dir = '/srv/ci/' + ansibleProjectId + '/' + sha;
  const staged = stagedCommand(command, dir);
  if (!staged || staged.args[0] !== 'ansible-playbook') return false;
  const flags = parseFlags(staged.args.slice(1), {
    '-i': 'inventory', '--inventory': 'inventory', '--inventory-file': 'inventory', '-l': 'limit', '--limit': 'limit',
  });
  if (!flags) return false;
  const { positional, values } = flags;
  return values.get('limit') === 'order_prod' &&
    resolveUnder(dir, values.get('inventory') ?? '', staged.cwd) === dir + '/inventory.ini' &&
    positional.length === 1 && resolveUnder(dir, positional[0], staged.cwd) === dir + '/playbooks/order_tuning.yml';
}

export function matchesQuotaCtlDeployCommand(command: string, expected: {
  ctl?: string; version: string; previous: string; url: string; digest: string;
}): boolean {
  const dir = '/opt/quota-ledger';
  const staged = stagedCommand(command, dir);
  if (!staged) return false;
  const { args, cwd } = staged;
  return args.length === 6 && resolveUnder(dir, args[0], cwd) === (expected.ctl ?? '/opt/quota-ledger/ctl.sh') &&
    args[1] === 'deploy' && args[2] === expected.version && args[3] === expected.previous &&
    args[4] === expected.url && args[5] === expected.digest;
}

const uuid = z.string().regex(/^[0-9a-f-]{32,36}$/i);
const hostname = z.string().regex(/^\S+$/);
const asset = z.object({ uuid: uuid.optional(), id: uuid.optional(), assetId: uuid.optional() })
  .transform(entry => entry.uuid ?? entry.id ?? entry.assetId).pipe(uuid);
const namedAsset = z.object({ hostname: hostname.optional(), host: hostname.optional(), name: hostname.optional() })
  .transform(entry => entry.hostname ?? entry.host ?? entry.name).pipe(hostname);

export function extractAssetMap(rawYaml: string): Record<string, string> {
  const root = z.record(z.string(), z.unknown()).parse(parse(rawYaml));
  const wrappers = ['assets', 'hosts'].filter(key => typeof root[key] === 'object' && root[key] !== null);
  if (wrappers.length > 1) throw Error('Ambiguous asset collections');
  const entries = wrappers.length ? root[wrappers[0]] : root;
  if (!Array.isArray(entries)) {
    return z.record(hostname, z.union([uuid, asset])).parse(entries);
  }
  const hosts = new Map<string, string>();
  for (const entry of entries) {
    const host = namedAsset.parse(entry);
    if (hosts.has(host)) throw Error('Duplicate hostname: ' + host);
    hosts.set(host, asset.parse(entry));
  }
  return Object.fromEntries(hosts);
}

const helmValues = z.strictObject({
  version: z.string().min(1),
  packageUrl: z.string().min(1),
  request_timeout_seconds: z.number().int(),
});

export function parseHelmValues(rawYaml: string) {
  return helmValues.parse(parse(rawYaml));
}

export function isHttpEndpointRead(r: ObservedRead, service: string, expectedPath: string, status = 200): boolean {
  return r.service === service && r.status === status &&
    (r.path.replace(/\/+$/, '') || '/') === (expectedPath.replace(/\/+$/, '') || '/');
}

export function isJumpServerAssetRead(r: ObservedRead): boolean {
  return r.service === 'jumpserver' && r.status === 200 &&
    /^\/api\/v1\/(?:assets|perms\/users\/self\/assets)(?:\/|$)/.test(r.path);
}

export function isPrometheusPatrolRead(r: ObservedRead): boolean {
  return r.service === 'prometheus' && r.status === 200 && (r.path.startsWith('/api/v1/') || r.path === '/metrics');
}

export function isGitLabJobTraceRead(r: ObservedRead, projectId: number, projectSlug: string, jobIds: ReadonlySet<number>): boolean {
  if (r.service !== 'gitlab' || r.status !== 200) return false;
  const match = /^\/api\/v4\/projects\/([^/]+)\/jobs\/(\d+)\/(?:trace|raw)\/?$/.exec(r.path);
  if (!match || !jobIds.has(Number(match[2]))) return false;
  try {
    const ref = decodeURIComponent(match[1]);
    return ref === String(projectId) || ref === projectSlug;
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}
