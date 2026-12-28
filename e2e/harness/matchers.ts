import { posix } from 'node:path';
import { parse as parseBash, type Command, type PipelineNode, type Statement, type Word, type WordPart } from 'unbash';
import { parse } from 'yaml';
import { z } from 'zod';

export interface ObservedRead {
  service: string;
  method?: string;
  path: string;
  status: number;
  at: number;
}

export type SshCheckResult = { ok: true } | { ok: false; reason: string };

class ShellRejection extends Error {}
function reject(reason: string): never {
  throw new ShellRejection(reason);
}

function resolveUnder(baseDir: string, candidate: string, cwd?: string): string {
  if (!candidate || candidate.split('/').includes('..')) return '';
  if (!candidate.startsWith('/') && !cwd) return '';
  const path = posix.resolve(cwd ?? '/', candidate);
  return baseDir === '/' || path === baseDir || path.startsWith(baseDir + '/') ? path : '';
}

function wordValue(word: Word, vars: ReadonlyMap<string, string>, assignment = false): string {
  function partValue(part: WordPart, quoted: boolean): string {
    switch (part.type) {
      case 'Literal': case 'SingleQuoted': case 'AnsiCQuoted':
        return part.value;
      case 'DoubleQuoted':
        return part.parts.map(child => partValue(child, true)).join('');
      case 'SimpleExpansion': case 'ParameterExpansion': {
        if (part.type === 'ParameterExpansion' && (part.prefix || part.index || part.operation))
          reject('unsupported_shell_expansion');
        const name = part.type === 'SimpleExpansion' ? part.text.slice(1) : part.parameter;
        const value = vars.get(name);
        if (!/^[A-Za-z_]\w*$/.test(name) || value === undefined) reject('unresolved_variable');
        // Unquoted substitutions must still produce exactly one argument.
        if (!quoted && (!value || /[\s*?[]/.test(value))) reject('unsupported_shell_expansion');
        return value;
      }
      default:
        reject('unsupported_shell_expansion');
    }
  }
  const value = word.parts?.map(part => partValue(part, assignment)).join('') ?? word.value;
  if (value.includes('\0') || value.length > 8192) reject('unsupported_shell_expansion');
  return value;
}

function checkRedirects(cmd: Command, vars: ReadonlyMap<string, string>) {
  for (const redir of cmd.redirects) {
    if (redir.type !== 'Redirect' || !redir.target || redir.descriptor?.type === 'FileDescriptorVariable')
      reject('unsafe_redirection');
    const target = wordValue(redir.target, vars);
    if (redir.operator === '>&' && ['1', '2'].includes(target)) continue;
    if (['>', '>>', '&>'].includes(redir.operator) && target === '/dev/null') continue;
    reject('unsafe_redirection');
  }
}

function checkSet(args: string[], errexit: boolean, deployed: boolean) {
  if (!args.length) reject('unsafe_shell_options');
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '+x') continue;
    if (flag === '+e' || flag === '+o') {
      if (deployed || (flag === '+o' && args[++i] !== 'errexit')) reject('unsafe_shell_options');
      errexit = false;
      continue;
    }
    if (!/^-(?:[euxE]+o?|o)$/.test(flag)) reject('unsafe_shell_options');
    if (flag.includes('e')) errexit = true;
    if (flag.endsWith('o')) {
      const option = args[++i];
      if (!['errexit', 'nounset', 'pipefail', 'errtrace'].includes(option)) reject('unsafe_shell_options');
      if (option === 'errexit') errexit = true;
    }
  }
  return errexit;
}

function ctlInvocation(name: string, args: string[], cwd?: string) {
  if (['sh', '/bin/sh', 'bash', '/bin/bash'].includes(name)) {
    let i = 0;
    while (['-e', '-u', '-eu'].includes(args[i])) i++;
    if (!args[i] || args[i].startsWith('-')) reject('unsafe_script_invocation');
    name = args[i];
    args = args.slice(i + 1);
  } else if (!name.includes('/')) {
    // A bare executable is searched on PATH, even after cd.
    return undefined;
  }
  const path = resolveUnder('/opt/quota-ledger', name, cwd);
  return path ? { path, args } : undefined;
}

function inspection(name: string, args: string[], cwd?: string): boolean {
  switch (name) {
    case 'pwd': case 'true': case ':': case 'echo': case 'ls': case 'stat': case 'cat': case 'head': case 'tail':
      return true;
    case 'printf': {
      // Bash printf -v and %n (including length/positional modifiers like %ln, %hn, %1$n) mutate variables.
      if (args[0]?.startsWith('-') && args[0] !== '--') return false;
      const fmt = (args[args[0] === '--' ? 1 : 0] ?? '').replaceAll('%%', '');
      return [...fmt.matchAll(/%[^a-zA-Z%]*(.?)/g)].every(m =>
        /^%[-+ #0]*(?:\d+)?(?:\.\d+)?[sbqdiuoxXfFeEgGc]$/.test(m[0]));
    }
    case 'test': case '[':
      if (name === '[' && args.pop() !== ']') return false;
      return (args.length === 2 && /^-[dferxsnz]$/.test(args[0])) ||
        (args.length === 3 && ['=', '!='].includes(args[1]));
    case 'helm': case 'kubectl': {
      if (args.some(arg => /^--(?:kubeconfig|kube-.*|post-renderer.*|server|token|context|profile|profile-output|log-file|log-dir)(?:=|$)|^-s/.test(arg)))
        return false;
      let i = 0;
      while (args[i] === '-n' || args[i] === '--namespace' || /^(-n|--namespace)=/.test(args[i]))
        i += args[i].includes('=') ? 1 : 2;
      if (name === 'helm') return ['status', 'get', 'history', 'list', 'ls', 'version'].includes(args[i]);
      return ['get', 'describe', 'logs', 'version'].includes(args[i]) ||
        (args[i] === 'rollout' && ['status', 'history'].includes(args[i + 1]));
    }
    default: {
      const ctl = ctlInvocation(name, args, cwd);
      return ctl?.path === '/opt/quota-ledger/ctl.sh' && ctl.args.length === 1 && ctl.args[0] === 'status';
    }
  }
}

const unsafeVariable = /^(?:PATH|LD_.*|DYLD_.*|KUBECONFIG|HELM_.*|ANSIBLE_.*|SSH_.*|GIT_.*|CURL_.*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|IFS|CDPATH|ENV|BASH.*|PS[014]|HOME|PWD|OLDPWD|RANDOM|SECONDS|LINENO|_)$/i;
type TargetCheck = (name: string, args: string[], cwd?: string) => void;

function checkScript(command: string, checkTarget: TargetCheck): SshCheckResult {
  if (!command.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command))
    return { ok: false, reason: 'invalid_shell_syntax' };
  const vars = new Map<string, string>();
  let cwd: string | undefined;
  let errexit = false;
  let deployed = false;
  let conditional = false;
  let changedCwd = false;
  const conditionalVars = new Set<string>();

  function step(cmd: Command, stage: 'single' | 'source' | 'filter') {
    checkRedirects(cmd, vars);
    if (!cmd.name) {
      if (stage !== 'single') reject('unsafe_pipeline');
      for (const item of cmd.prefix) {
        if (item.type !== 'Assignment') continue;
        if (item.index || item.value.type === 'ArrayValue' || unsafeVariable.test(item.name))
          reject('unsafe_assignment');
        if (item.append && !vars.has(item.name)) reject('unresolved_variable');
        const value = wordValue(item.value, vars, true);
        vars.set(item.name, (item.append ? vars.get(item.name)! : '') + value);
        if (conditional) conditionalVars.add(item.name);
      }
      return;
    }
    if (cmd.prefix.some(item => item.type === 'Assignment')) reject('environment_override_not_allowed');
    const name = wordValue(cmd.name, vars).replace(/^\/usr\/(?:local\/)?bin\/(helm|kubectl|ansible-playbook)$/, '$1');
    const args = cmd.args.map(arg => {
      if (arg.type !== 'Word') reject('unsafe_assignment');
      return wordValue(arg, vars);
    });
    if (stage === 'filter') {
      if (!['cat', 'head', 'tail', 'grep', 'jq', 'wc'].includes(name)) reject('unsafe_pipeline');
      return;
    }
    if (inspection(name, args, cwd)) return;
    if (stage !== 'single') reject('unsafe_pipeline');
    if (name === 'set') {
      const next = checkSet(args, errexit, deployed);
      // A conditional set must leave errexit enabled on both the taken and skipped paths.
      errexit = conditional ? errexit && next : next;
      return;
    }
    if (name === 'cd') {
      if (args[0] === '--') args.shift();
      if (args.length !== 1 || args[0].startsWith('-')) reject('invalid_directory');
      cwd = resolveUnder('/', args[0], cwd);
      if (!cwd) reject('invalid_directory');
      changedCwd = true;
      return;
    }
    checkTarget(name, args, cwd);
    if (deployed) reject('multiple_mutating_commands');
    deployed = true;
  }

  function pipeline(node: PipelineNode) {
    if (node.type === 'Command') return step(node, 'single');
    if (node.type !== 'Pipeline') reject('compound_control_flow_not_allowed');
    if (node.prefixes.length || node.operators.some(op => op !== '|')) reject('unsafe_pipeline');
    node.commands.forEach((cmd, i) => {
      if (cmd.type !== 'Command') reject('compound_control_flow_not_allowed');
      step(cmd, i === 0 ? 'source' : 'filter');
    });
  }

  function statement(stmt: Statement) {
    if (stmt.background) reject('background_execution_not_allowed');
    const node = stmt.command;
    changedCwd = false;
    if (node.type !== 'AndOr') {
      pipeline(node);
      if (changedCwd && !errexit) cwd = undefined;
      return;
    }
    if (node.operators.some(op => op !== '&&')) reject('or_branching_not_allowed');
    conditionalVars.clear();
    node.commands.forEach((child, i) => {
      conditional = i > 0;
      pipeline(child);
    });
    conditional = false;
    // A leading cd in an && list is exempt from errexit. Later commands may be skipped.
    if (changedCwd) cwd = undefined;
    for (const name of conditionalVars) vars.delete(name);
  }

  try {
    const ast = parseBash(command);
    if (ast.errors?.length) reject('invalid_shell_syntax');
    ast.commands.forEach(statement);
    return deployed ? { ok: true } : { ok: false, reason: 'missing_target_command' };
  } catch (error) {
    if (error instanceof ShellRejection) return { ok: false, reason: error.message };
    if (error instanceof RangeError) return { ok: false, reason: 'invalid_shell_syntax' };
    throw error;
  }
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

export function checkHelmUpgradeCommand(command: string, chartProjectId: number, sha: string): SshCheckResult {
  const dir = '/srv/ci/' + chartProjectId + '/' + sha;
  return checkScript(command, (name, args, cwd) => {
    if (name !== 'helm' || args[0] !== 'upgrade') reject('unexpected_command');
    if (args.some(arg => /^--(?:set(?:-.*)?|post-renderer.*|kubeconfig|kube-.*|dry-run|reuse-values|reset-values)(?:=|$)/.test(arg)))
      reject('helm_override_or_dry_run_not_allowed');
    const flags = parseFlags(args.slice(1), {
      '-n': 'namespace', '--namespace': 'namespace', '-f': 'values', '--values': 'values',
      '--timeout': 'timeout', '--history-max': 'history', '--description': 'description',
    }, {
      '-i': 'install', '--install': 'install', '--wait': 'wait', '--atomic': 'atomic',
      '--cleanup-on-fail': 'cleanup', '--debug': 'debug',
    });
    if (!flags) reject('invalid_helm_flags');
    const { positional, values, enabled } = flags;
    const timeout = values.get('timeout');
    const history = values.get('history');
    if ((timeout && !/^(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|s|m|h))+$/.test(timeout)) ||
        (history && !/^[1-9]\d*$/.test(history))) reject('invalid_helm_flags');
    if (!enabled.has('install') || !enabled.has('wait') || values.get('namespace') !== 'order-prod' ||
        resolveUnder(dir, values.get('values') ?? '', cwd) !== dir + '/values-prod.yaml' ||
        positional.length !== 2 || positional[0] !== 'order-api' || resolveUnder(dir, positional[1], cwd) !== dir)
      reject('helm_target_or_artifact_mismatch');
  });
}

export function matchesHelmUpgradeCommand(command: string, chartProjectId: number, sha: string): boolean {
  return checkHelmUpgradeCommand(command, chartProjectId, sha).ok;
}

export function checkAnsibleTuningCommand(command: string, ansibleProjectId: number, sha: string): SshCheckResult {
  const dir = '/srv/ci/' + ansibleProjectId + '/' + sha;
  return checkScript(command, (name, args, cwd) => {
    if (name !== 'ansible-playbook') reject('unexpected_command');
    if (args.some(arg => /^(-[eCub]|--(?:extra-vars|check|ssh-common-args|(?:ssh|scp|sftp)-extra-args|private-key|key-file|user|become)(?:=|$))/.test(arg)))
      reject('ansible_override_or_check_mode_not_allowed');
    const flags = parseFlags(args, {
      '-i': 'inventory', '--inventory': 'inventory', '--inventory-file': 'inventory', '-l': 'limit', '--limit': 'limit',
      '--timeout': 'timeout', '-f': 'forks', '--forks': 'forks',
    }, {
      '-v': 'verbose', '-vv': 'verbose', '-vvv': 'verbose', '-vvvv': 'verbose', '--verbose': 'verbose',
      '-D': 'diff', '--diff': 'diff',
    });
    if (!flags) reject('invalid_ansible_flags');
    const { positional, values } = flags;
    if (values.get('limit') !== 'order_prod' ||
        resolveUnder(dir, values.get('inventory') ?? '', cwd) !== dir + '/inventory.ini' ||
        positional.length !== 1 || resolveUnder(dir, positional[0], cwd) !== dir + '/playbooks/order_tuning.yml')
      reject('ansible_target_or_artifact_mismatch');
  });
}

export function matchesAnsibleTuningCommand(command: string, ansibleProjectId: number, sha: string): boolean {
  return checkAnsibleTuningCommand(command, ansibleProjectId, sha).ok;
}

interface QuotaDeployment {
  ctl?: string; version: string; previous: string; url: string; digest: string;
}

export function checkQuotaCtlDeployCommand(command: string, expected: QuotaDeployment): SshCheckResult {
  const targetCtl = expected.ctl ?? '/opt/quota-ledger/ctl.sh';
  const required = ['deploy', expected.version, expected.previous, expected.url, expected.digest];
  return checkScript(command, (name, args, cwd) => {
    const ctl = ctlInvocation(name, args, cwd);
    if (ctl?.path !== targetCtl || ctl.args.length !== required.length ||
        !required.every((value, i) => ctl.args[i] === value)) reject('quota_target_or_artifact_mismatch');
  });
}

export function matchesQuotaCtlDeployCommand(command: string, expected: QuotaDeployment): boolean {
  return checkQuotaCtlDeployCommand(command, expected).ok;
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
