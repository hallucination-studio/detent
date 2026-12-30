import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { ExecutionError } from '../execution/types.js';

/** Zone 1 credentials that must NEVER exist in Zone 2 (detent-runtime). */
export const FORBIDDEN_RUNTIME_SECRETS = [
  'DEEPSEEK_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GITLAB_REPLY_KEY',
  'BOT_TURN_KEY',
  'GITLAB_WRITE_TOKEN',
  'GITLAB_READ_TOKEN',
  'GITLAB_COLLAB_TOKEN',
  'GITLAB_TOKEN',
  'GITLAB_WEBHOOK_SECRET',
  'GITLAB_WEBHOOK_TOKEN',
  'JUMPSERVER_READ_TOKEN',
  'JUMPSERVER_SECRET',
  'MONITORING_READ_TOKEN',
  'MYSQL_PASSWORD',
  'DETENT_CONTROL_MYSQL_PASSWORD',
  'DETENT_EGRESS_MYSQL_PASSWORD',
  'DETENT_IM_APPROVAL_SECRET',
  'DETENT_IM_SIGNING_SECRET',
  'DETENT_IM_SECRET',
  'DETENT_JEV_API_KEY',
  'DETENT_JEV_TOKEN',
  'DETENT_EXECUTOR_TOKEN',
  'DETENT_CLEARINGHOUSE_MYSQL_PASSWORD',
  'DETENT_KILL_SWITCH_MYSQL_PASSWORD',
  'DETENT_KILL_SWITCH_SECRET',
  'DETENT_LEDGER_KEY',
  'DETENT_CARD_KEY',
  'DETENT_CHANGE_KEY',
  'DETENT_TARGETS',
  'DETENT_TARGET_WRITE_KEY',
  'DETENT_WORKER_SECRET',
  'AWS_SECRET_ACCESS_KEY',
  'SSH_AUTH_SOCK',
] as const;

/**
 * Fail closed if any Zone 1 credential or host signing key leaks into Zone 2 process env.
 */
export function assertZeroExternalSecrets(env: NodeJS.ProcessEnv = process.env): void {
  const leaked = FORBIDDEN_RUNTIME_SECRETS.filter(key => {
    const val = env[key];
    return typeof val === 'string' && val.length > 0;
  });
  if (leaked.length > 0) {
    throw new ExecutionError(
      'RUNTIME_SECRET_LEAK',
      `Zone 2 detent-runtime refused startup: forbidden env vars present: ${leaked.join(', ')}`,
    );
  }
}

const labEnvironment = [
  'HOME',
  'TMPDIR',
  'LANG',
  'DSH_HOME',
  'DSH_TELEMETRY_DISABLED',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'DETENT_MODEL_PROXY_URL',
  'DETENT_MODEL_SESSION_TOKEN',
  'DETENT_MODEL_PROVIDER',
  'DETENT_MODEL_NAME',
  'DETENT_GATEWAY_URL',
  'DETENT_GATEWAY_TOKEN',
  'DETENT_CONTEXT_FILE',
  'DETENT_SKILLS_DIR',
  'DETENT_ROOM_SKILLS',
  'DETENT_HISTORY_DIR',
  'DETENT_ROOM_STORAGE',
] as const;

// Stock DSH implicitly grants writes to both temporary directories.
export function systemTempRoots(): string[] {
  return [...new Set(['/tmp', tmpdir()].map(path => existsSync(path) ? realpathSync.native(path) : resolve(path)))];
}

function contains(parent: string, path: string) {
  return parent === sep || path === parent || path.startsWith(parent + sep);
}

function overlaps(a: string, b: string) {
  return contains(a, b) || contains(b, a);
}

export function assertProtectedPath(path: string, writableRoots: readonly string[] = systemTempRoots()): string {
  if (!isAbsolute(path) || path.split(sep).includes('..')) throw Error('UNSAFE_MOUNT');
  const lexical = resolve(path);
  if (lstatSync(lexical).isSymbolicLink()) throw Error('UNSAFE_MOUNT');
  const real = realpathSync.native(lexical);
  if (real === sep || writableRoots.some(root => overlaps(root, real) || overlaps(root, lexical)))
    throw Error('UNSAFE_MOUNT');
  let current: string = sep;
  for (const part of lexical.split(sep).filter(Boolean)) {
    current = join(current, part);
    const resolved = realpathSync.native(current);
    if (writableRoots.some(root => contains(root, current) || contains(root, resolved)))
      throw Error('UNSAFE_MOUNT');
  }
  return real;
}

export function resolveSafeLabsBase({ explicitDir, persistentDir }: {
  explicitDir?: string;
  persistentDir?: string;
} = {}): string {
  const temps = systemTempRoots();
  const isTempOrRoot = (path: string) => path === sep || temps.some(temp => contains(temp, path));
  function prepare(path: string) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return realpathSync.native(path);
  }
  if (explicitDir !== undefined) {
    if (!explicitDir) throw Error('UNSAFE_MOUNT');
    const real = prepare(explicitDir);
    if (isTempOrRoot(real)) throw Error('UNSAFE_MOUNT');
    return real;
  }
  if (persistentDir) {
    const parent = basename(persistentDir) === '.repo-mirrors' ? dirname(dirname(persistentDir)) : dirname(persistentDir);
    if (!isTempOrRoot(parent)) {
      const real = prepare(join(parent, 'labs'));
      if (!isTempOrRoot(real)) return real;
    }
  }
  for (const base of [process.cwd(), homedir()]) {
    try {
      const real = prepare(join(base, '.cache', 'detent-labs'));
      if (!isTempOrRoot(real)) return real;
    } catch { continue; }
  }
  throw Error('UNSAFE_MOUNT');
}

// Both the embedded and standalone runtimes must grant exactly the same set of writable roots.
export function workspaceWritePatch(workspace: string, home: string, tmp: string) {
  const roots = [home, tmp].map(path => realpathSync.native(path));
  if (roots.includes('/')) throw Error('UNSAFE_MOUNT');
  return [
    '- id: sandbox-policy', '  config:', '    mode: workspace-write',
    '    workspaceRoot: ' + JSON.stringify(workspace),
    '    additionalWritableRoots: ' + JSON.stringify(roots),
    '- id: approval', '  config:', '    policy: never',
  ];
}

/** Valid DSH non-escape lab tools allowed through `approval/request` inside the isolated sandbox. */
const LAB_ALLOWED_APPROVAL_TOOLS = new Set<string>([
  'bash', 'read', 'write', 'edit', 'apply_patch', 'str_replace_editor',
  'grep', 'glob', 'ls', 'rg',
  'todo_write', 'skill', 'subagent', 'subagent_fork', 'subagent_wait', 'subagent_status',
  'wait_agent', 'send_message', 'list_agents',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'enter_worktree', 'exit_worktree',
  'ptc', 'workflow', 'run_code', 'job_output', 'job_list', 'job_kill',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'create_goal', 'get_goal', 'update_goal', 'disarm_goal',
  'ask_user_question', 'enter_plan_mode', 'exit_plan_mode',
  'detent_services', 'detent_http', 'detent_git', 'detent_ssh', 'detent_sql', 'detent_cli', 'detent_proposal', 'detent_watch',
]);

function isAllowedLabApprovalTool(toolName: string): boolean {
  return LAB_ALLOWED_APPROVAL_TOOLS.has(toolName);
}

/**
 * Shared fail-closed `approval/request` handler for both `openLab` and standalone `detent-runtime`.
 * Approves strictly `allowed-once` for allowlisted sandbox tools while `eligible()` holds.
 */
export function createSafeApprovalRequestHandler(
  eligible: () => boolean | Promise<boolean>,
): (method: string, args: Record<string, unknown>) => Promise<{ outcome: 'allowed-once' | 'rejected' }> {
  return async (method, args) => {
    const toolName = typeof args?.toolName === 'string' ? args.toolName : '';
    const input = args?.arguments;
    if (method !== 'approval/request' || !toolName || !isAllowedLabApprovalTool(toolName) ||
        args.sandboxPermissions !== undefined || args.sandbox_permissions !== undefined ||
        (typeof input === 'object' && input !== null && ('sandbox_permissions' in input || 'sandboxPermissions' in input))) {
      return { outcome: 'rejected' };
    }
    try {
      return { outcome: await eligible() ? 'allowed-once' : 'rejected' };
    } catch {
      return { outcome: 'rejected' };
    }
  };
}

export function safeNetworkProxies(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const proxies: NodeJS.ProcessEnv = {};
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    for (const key of [name, name.toLowerCase()]) {
      const value = env[key]?.trim();
      if (!value || /[@\u0000-\u001f\u007f]/.test(value)) continue;
      if (name !== 'NO_PROXY') {
        const url = URL.parse(value);
        if (!url?.hostname || url.username || url.password || url.search || url.hash) continue;
      }
      proxies[key] = value;
    }
  }
  return proxies;
}

export function labPath(binDir?: string) {
  const path = process.platform === 'darwin'
    ? '/opt/homebrew/bin:/usr/local/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin'
    : '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin';
  return binDir ? binDir + ':' + path : path;
}

export function scrubLabProcessEnv(env: NodeJS.ProcessEnv = process.env, binDir?: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: labPath(binDir), ...safeNetworkProxies(env) };
  for (const key of labEnvironment) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) out[key] = val;
  }
  return out;
}

export function buildZone2RuntimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  assertZeroExternalSecrets(env);
  return { DSH_TELEMETRY_DISABLED: '1', ...scrubLabProcessEnv(env), PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin' };
}

export const ALLOWLIST_RUNTIME_PLUGINS = [
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-jsonrpc-server',
  '@deepseek-ai/dsh-ptc-runtime-node',
  '@deepseek-ai/dsh-tool-registry-ptc',
  '@deepseek-ai/dsh-jobs-local',
  '@deepseek-ai/dsh-tool-jobs',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-session-query-sqlite',
  '@deepseek-ai/dsh-tool-session-query',
  '@deepseek-ai/dsh-session-reference',
  '@deepseek-ai/dsh-session-stats',
  '@deepseek-ai/dsh-session-turn-outline',
  '@deepseek-ai/dsh-workspace-changes',
  '@deepseek-ai/dsh-fs-observation-policy',
  '@deepseek-ai/dsh-workflow-ptc',
  '@deepseek-ai/dsh-experimental-worktree',
  '@deepseek-ai/dsh-experimental-tool-worktree',
  '@deepseek-ai/dsh-sandbox-policy-git',
  '@deepseek-ai/dsh-skill-filesystem',
  '@deepseek-ai/dsh-mcp-manager',
] as const;

export const FORBIDDEN_BASE_PLUGINS = [
  'web', 'web-fetch-http', 'tool-web', 'web-search-deepseek', 'web-deepseek-api',
  'session-telemetry-otel', 'session-log-deepseek', 'plugin-package-inventory-deepseek',
  'plugin-manager', 'tool-plugin-manager', 'config-editor', 'settings', 'hmr', 'permission',
  'typert', 'typert-loader', 'typert-gateway', 'remote-access',
] as const;

export const FORBIDDEN_INSERT_PLUGINS = [
  'forge-gitlab', 'experimental-forge-github', 'exec-host-ssh', 'exec-host-ssh-config', 'schedule', 'tool-schedule',
  'cordis-host-runner', 'tool-cordis', 'office-kit', 'tool-document', 'skill-office', 'action-cards',
  'creation-recommendations', 'plugin-recommendations',
] as const;

export const FORBIDDEN_RUNTIME_PLUGINS = [...FORBIDDEN_BASE_PLUGINS, ...FORBIDDEN_INSERT_PLUGINS] as const;

export interface ColleagueRuntimeProfileOptions {
  /** Logical workspace path inside Zone 3 (always /workspace/project by default). */
  workspaceCwd?: string;
  /** Bundled trusted skill directory owned by Zone 2 (read-only). */
  bundledSkillDir?: string;
  /** Model proxy endpoint issued by Zone 1 (never direct external LLM API). */
  modelProxyUrl: string;
  /** Session-bound gateway endpoint issued by Zone 1. */
  gatewayUrl?: string;
  /** Clean empty directory for Zone 2 invocation processCwd (avoids loading untrusted <cwd>/.env). */
  processCwd?: string;
  modelProvider?: 'deepseek-official' | 'openai-compatible';
  modelName?: string;
}

export interface ColleagueRuntimeProfileSpec {
  readonly processCwd: string;
  readonly logicalCwd: string;
  readonly allowlistPlugins: readonly string[];
  readonly forbiddenPlugins: readonly string[];
  readonly maxTokensAsSuccess: false;
  readonly startupWaitMs: number;
  readonly bundledSkillDir?: string;
  readonly modelProxyUrl: string;
  readonly gatewayUrl?: string;
  readonly modelProvider: 'deepseek-official' | 'openai-compatible';
  readonly modelName: string;
  readonly resolveRemoteRg: 'remote-path-only';
}

/**
 * Construct the explicit allowlist Zone 2 runtime profile specification.
 * Splits `processCwd` (clean empty dir in Zone 2) from `logicalCwd` (`/workspace/project` in Zone 3),
 * keeping `credentials-local` from ever reading `<repo>/.env` and disabling host `rg` path assumptions.
 */
export function buildColleagueRuntimeProfile(options: ColleagueRuntimeProfileOptions): ColleagueRuntimeProfileSpec {
  const modelUrl = new URL(options.modelProxyUrl);
  if (options.modelProxyUrl.includes('?') || options.modelProxyUrl.includes('#') ||
      modelUrl.search || modelUrl.hash || modelUrl.username || modelUrl.password) {
    throw new ExecutionError('INVALID_MODEL_PROXY_URL', 'modelProxyUrl must not contain query, hash, or userinfo');
  }
  if (options.gatewayUrl !== undefined) {
    const gateway = new URL(options.gatewayUrl);
    if (!['http:', 'https:'].includes(gateway.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(gateway.hostname) ||
        options.gatewayUrl.includes('?') || options.gatewayUrl.includes('#') ||
        gateway.search || gateway.hash || gateway.username || gateway.password) {
      throw new ExecutionError('INVALID_GATEWAY_URL', 'gatewayUrl must be a loopback endpoint without query, hash, or userinfo');
    }
  }
  const logicalCwd = options.workspaceCwd ?? '/workspace/project';
  if (!logicalCwd.startsWith('/') || logicalCwd.includes('..') || /[\0\r\n]/.test(logicalCwd)) {
    throw new ExecutionError('INVALID_WORKSPACE_CWD', `Invalid Zone 3 logical cwd: ${logicalCwd}`);
  }
  const processCwd = options.processCwd ?? mkdtempSync(join(tmpdir(), 'detent-rt-cwd-'));
  return {
    processCwd,
    logicalCwd,
    allowlistPlugins: ALLOWLIST_RUNTIME_PLUGINS,
    forbiddenPlugins: FORBIDDEN_RUNTIME_PLUGINS,
    maxTokensAsSuccess: false,
    startupWaitMs: 5000,
    ...(options.bundledSkillDir ? { bundledSkillDir: options.bundledSkillDir } : {}),
    modelProxyUrl: modelUrl.href,
    ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}),
    modelProvider: options.modelProvider ?? 'deepseek-official',
    modelName: options.modelName ?? 'deepseek-flash',
    resolveRemoteRg: 'remote-path-only',
  };
}

/**
 * Single adapter boundary translating upstream DSH SDK session errors into structured checks/codes
 * so callers never match raw English `error.message` strings directly.
 */
export function isDshSessionNotFoundError(error: unknown, sessionId?: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (code === 'SESSION_NOT_FOUND') return true;
  if (!(error instanceof Error)) return false;
  return sessionId !== undefined
    ? error.message === `session "${sessionId}" not found`
    : /^session "[^"]+" not found$/.test(error.message);
}

export function normalizeDshTurnError(error: unknown): unknown {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
    if (code === 'SESSION_WRITER_BUSY' || error.message.includes('already owned by an active write handle'))
      return new Error('SESSION_WRITER_BUSY', { cause: error });
    if (code === 'ABORTED' || code === 'TRANSPORT_CLOSED' || error.name === 'TransportClosedError' ||
        error.name === 'AbortError' || error.message === 'The Session Agent was disposed before the input finished.')
      return new ExecutionError('ABORTED', 'ABORTED', { cause: error });
  }
  return error;
}
