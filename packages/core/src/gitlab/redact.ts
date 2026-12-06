import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import type { McpServerSpec } from '../extensions/mcp-config.js';
import type { AppConfig } from '../config.js';

export function redactGitUrl(text: string, secret?: string | readonly string[]) {
  for (const value of typeof secret === 'string' ? [secret] : secret ?? [])
    if (value) text = text.replaceAll(value, '***');
  return text.replace(/(https?:\/\/oauth2:)[^\s/@]+@/gi, '$1***@');
}

// Reports without a live workspace (including setup failures) can still contain a turn path.
const turnName = 'turn-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const turnSuffix = new RegExp('/' + turnName + '(?:/workspace)?$', 'i');
const boundary = '(?:/|(?![\\w-]|\\.[\\w-]))';
const sandboxPrefix = '/' + turnName + '(?:/workspace)?';
// Allow spaces inside directory names, but stop between separate paths in prose or commands.
const pathSegments = /(?<![\w.-])(?:\/[^/\r\n"'`<>()[\]{}，。；,;:]+(?<!\s))*/;
const absoluteTurn = new RegExp(pathSegments.source + sandboxPrefix + boundary, 'gi');
const relativeName = (match: string) => match.endsWith('/') ? '' : '.';
function relative(text: string) {
  return text.includes('turn-') ? text.replace(absoluteTurn, relativeName) : text;
}

export function workspacePathFilter(workspaceRoot?: string): (text: string) => string {
  if (!workspaceRoot) return relative;
  const roots = new Set([path.resolve(workspaceRoot)]);
  if (existsSync(workspaceRoot)) roots.add(realpathSync(workspaceRoot));
  const patterns = [...roots].map(root => {
    const turn = turnSuffix.exec(root);
    const base = (turn ? root.slice(0, turn.index) : root).replace(/^\/private(?=\/(?:var|tmp)(?:\/|$))/, '');
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return (/^\/(?:var|tmp)(?:\/|$)/.test(base) ? '(?:/private)?' : '') + escaped +
      (turn && base ? '(?:' + sandboxPrefix + ')?' : turn ? sandboxPrefix : '');
  });
  const prefix = new RegExp('(?:' + patterns.join('|') + ')' + boundary, 'g');
  return text => relative(text.replace(prefix, relativeName));
}

type Secrets = string | readonly string[];

// Some fallback guards receive only a DecisionClient. Include credentials from
// live app configurations there too, without keeping retired configs alive.
const knownSecrets = new WeakMap<AppConfig, string[]>();
const liveConfigs = new Set<WeakRef<AppConfig>>();

function *liveConfigSecrets() {
  for (const ref of liveConfigs) {
    const config = ref.deref();
    if (config) yield* configuredSecrets(config);
    else liveConfigs.delete(ref);
  }
}

function errorSnippet(text: string, limit: number, secrets?: Secrets) {
  const values = new Set([...liveConfigSecrets(), ...(typeof secrets === 'string' ? [secrets] : secrets ?? [])]);
  const forms = [...values].filter(Boolean).flatMap(value => [
    value, encodeURIComponent(value.replace(/[\uD800-\uDFFF]/gu, '�')), JSON.stringify(value).slice(1, -1),
  ]);
  const line = relative(redactGitUrl(text, [...new Set(forms)].sort((a, b) => b.length - a.length)))
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : line;
}

export function logError(scope: string, error: unknown, secrets?: Secrets, extra?: string) {
  // JSON.parse may quote a fragment of a credential, which literal replacement cannot recognize.
  const message = error instanceof SyntaxError && /not valid JSON/.test(error.message) ? 'Invalid JSON input' :
    error instanceof Error ? error.message || error.name : typeof error === 'string' ? error : inspect(error);
  const detail = errorSnippet(extra ? message + ' ' + extra : message, 1000, secrets);
  console.error('[detent:' + scope + '] ' + detail);
  return detail;
}

export function formatHttpError(service: string, status: number, body: string, secrets?: Secrets) {
  const detail = errorSnippet(body, 300, secrets);
  return service + ' HTTP ' + status + (detail ? ': ' + detail : '');
}

export function mcpHeaderSecrets(headers: Record<string, string> = {}) {
  return Object.entries(headers).flatMap(([name, value]) => {
    // Custom MCP servers choose their own credential header names.
    if (/^(?:accept|accept-encoding|accept-language|content-type|user-agent)$/i.test(name)) return [];
    const trimmed = value.trim();
    const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
    return bearer ? [value, trimmed, bearer[1]] : [value, trimmed];
  }).filter(Boolean);
}

export function configuredSecrets(config: AppConfig, mcpServers: readonly McpServerSpec[] = []) {
  let secrets = knownSecrets.get(config);
  if (!secrets) {
    secrets = [];
    knownSecrets.set(config, secrets);
    liveConfigs.add(new WeakRef(config));
    for (const ref of liveConfigs) if (!ref.deref()) liveConfigs.delete(ref);
  }
  const values = [config.mysqlPassword, config.ocrApiKey, config.jevApiKey, config.gitlabToken, config.agentApiKey, config.gitlabWebhookSecret,
    ...mcpServers.flatMap(server => mcpHeaderSecrets(server.headers)),
    ...Object.values(config.secrets ?? {}), ...(config.additionalSecrets ?? [])];
  // Consumers constructed before onReady hold this same list.
  const added = [...new Set(values)].filter((s): s is string => !!s && !secrets.includes(s));
  if (added.length) {
    secrets.push(...added);
    secrets.sort((a, b) => b.length - a.length);
  }
  return secrets;
}

export function containsCredential(value: unknown, secrets: readonly string[]) {
  const json = JSON.stringify(value) ?? '';
  return secrets.some(secret => json.includes(JSON.stringify(secret).slice(1, -1)));
}

export function scrubJson(value: unknown, scrub: (value: string) => string): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(item => scrubJson(item, scrub));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrubJson(item, scrub)]));
  // A service can echo a numeric credential as a JSON number.
  const literal = JSON.stringify(value);
  const cleaned = literal === undefined ? literal : scrub(literal);
  return cleaned === literal ? value : cleaned;
}
