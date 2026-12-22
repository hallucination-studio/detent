import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const ALLOWED_RUNTIME_ENV = [
  'PATH',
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
  'DETENT_OBSERVE_URL',
  'DETENT_OBSERVE_TOKEN',
  'DETENT_CONTEXT_FILE',
  'DETENT_SKILLS_DIR',
  'DETENT_ROOM_SKILLS',
  'DETENT_HISTORY_DIR',
  'DETENT_SHARED_EXPERIENCE_DIR',
  'DETENT_EXPERIENCE_ALLOWED_SCOPES',
  'DETENT_ARTIFACT_PROXY_SOCKET',
  'DETENT_ROOM_STORAGE',
] as const;

/** Valid DSH non-escape lab tools allowed through `approval/request` inside the isolated sandbox. */
const LAB_ALLOWED_APPROVAL_TOOLS = new Set<string>([
  'bash', 'read', 'write', 'edit', 'apply_patch', 'str_replace_editor',
  'grep', 'glob', 'ls', 'rg',
  'todo_write', 'skill', 'subagent', 'subagent_fork', 'subagent_wait', 'subagent_status',
  'ptc', 'workflow',
  'session_query', 'session_search', 'session_trace', 'session_event_read',
  'create_goal', 'get_goal', 'update_goal', 'disarm_goal',
  'schedule_create', 'schedule_list', 'schedule_delete',
  'experience_record', 'experience_revise',
  'prepare_workspace', 'register_watch', 'receipt_status',
  'run_observe_code', 'record_delivery_evidence', 'delivery_status', 'register_watches', 'update_delivery_plan',
]);

function isAllowedLabApprovalTool(toolName: string): boolean {
  return LAB_ALLOWED_APPROVAL_TOOLS.has(toolName) || toolName.startsWith('mcp__observe__');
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
    if (method !== 'approval/request' || !toolName || !isAllowedLabApprovalTool(toolName)) {
      return { outcome: 'rejected' };
    }
    try {
      return { outcome: await eligible() ? 'allowed-once' : 'rejected' };
    } catch {
      return { outcome: 'rejected' };
    }
  };
}

/** Build a strictly allowlisted env object for Zone 2 harness execution after verifying zero secret leaks. */
export function buildZone2RuntimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  assertZeroExternalSecrets(env);
  const out: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    DSH_TELEMETRY_DISABLED: '1',
  };
  for (const key of ALLOWED_RUNTIME_ENV) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) out[key] = val;
  }
  return out;
}

/** Explicit allowlist of DSH plugins permitted inside Zone 2 colleague profile (no dsh-base/sdk-app blacklist). */
export const ALLOWLIST_RUNTIME_PLUGINS = [
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-sdk-jsonrpc-server',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-session-query-sqlite',
  '@deepseek-ai/dsh-tool-session-query',
  '@deepseek-ai/dsh-skill-filesystem',
  '@deepseek-ai/dsh-mcp-manager',
] as const;

export const FORBIDDEN_RUNTIME_PLUGINS = [
  'web',
  'web-fetch-http',
  'tool-web',
  'web-search-deepseek',
  'web-deepseek-api',
  'session-telemetry-otel',
  'session-log-deepseek',
  'plugin-package-inventory-deepseek',
  'plugin-manager',
  'tool-plugin-manager',
  'config-editor',
  'settings',
  'hmr',
  'cordis-host-runner',
  'tool-cordis',
  'typert',
  'typert-loader',
  'typert-gateway',
  'remote-access',
  'office-kit',
  'tool-document',
  'skill-office',
  'agent-team',
  'tool-agent-team',
  'action-cards',
  'creation-recommendations',
  'plugin-recommendations',
] as const;

export interface ColleagueRuntimeProfileOptions {
  /** Logical workspace path inside Zone 3 (always /workspace/project by default). */
  workspaceCwd?: string;
  /** Bundled trusted skill directory owned by Zone 2 (read-only). */
  bundledSkillDir?: string;
  /** Model proxy endpoint issued by Zone 1 (never direct external LLM API). */
  modelProxyUrl: string;
  /** Lease-scoped Observe MCP endpoint issued by Zone 1. */
  observeUrl?: string;
  /** Clean empty directory for Zone 2 invocation processCwd (avoids loading untrusted <cwd>/.env). */
  processCwd?: string;
  /** Whether a custom directory was created ephemerally and should be cleaned up on close. */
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
  readonly observeUrl?: string;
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
  if (modelUrl.search || modelUrl.hash || modelUrl.username || modelUrl.password) {
    throw new ExecutionError('INVALID_MODEL_PROXY_URL', 'modelProxyUrl must not contain query, hash, or userinfo');
  }
  if (options.observeUrl !== undefined) {
    const obs = new URL(options.observeUrl);
    if (obs.search || obs.hash || obs.username || obs.password) {
      throw new ExecutionError('INVALID_OBSERVE_URL', 'observeUrl must not contain query, hash, or userinfo');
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
    ...(options.observeUrl ? { observeUrl: options.observeUrl } : {}),
    modelProvider: options.modelProvider ?? 'deepseek-official',
    modelName: options.modelName ?? 'deepseek-flash',
    resolveRemoteRg: 'remote-path-only',
  };
}
