import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { DetentCapabilityPack } from '../extensions.js';
import { logError, mcpHeaderSecrets, redactGitUrl } from '../gitlab/redact.js';
import { normalizeHubValue } from '../workflows/hub-frontmatter.js';
import { isHubPathSegment } from '../workspace/hub-paths.js';

const policySchema = z.enum(['readonly', 'coding_auto', 'always_approve']);
const capabilitySchema = z.object({
  name: z.string().trim().refine(isHubPathSegment, 'Expected a capability identifier'),
  setupHint: z.string().optional(),
  transport: z.object({
    type: z.enum(['streamable-http', 'sse']),
    url: z.string().trim().refine(value => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
    }, 'Expected an HTTP(S) URL without credentials'),
    headers: z.record(z.string(), z.string()).optional(),
  }).strict(),
  defaultPolicy: policySchema.optional(),
  toolPolicies: z.record(z.string(), policySchema).optional(),
  approverTier: z.enum(['standard', 'prod']).optional(),
  allowedTools: z.array(z.string()).optional(),
  toolPrefix: z.string().refine(value => !!sanitizeIdentifier(value), 'Expected a usable tool prefix').optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
}).strict();

const configSchema = z.object({
  capabilities: z.array(capabilitySchema).superRefine((configs, ctx) => {
    const names = new Set<string>();
    const servers = new Set(['detent']);
    for (const [index, config] of configs.entries()) {
      const name = normalizeHubValue(config.name);
      if (names.has(name)) ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'Duplicate capability name' });
      names.add(name);
      const server = sanitizeIdentifier(config.toolPrefix ?? config.name);
      if (server.includes('__') || servers.has(server)) ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'Reserved or duplicate MCP server name' });
      servers.add(server);
    }
  }),
}).strict();

function validateConfig(value: unknown): McpCapabilityConfig[] {
  const parsed = configSchema.safeParse(value);
  if (parsed.success) return parsed.data.capabilities;
  // Zod's default messages can echo supplied values and keys.
  const issue = parsed.error.issues[0];
  const field = issue.path.slice(0, issue.path[2] === 'transport' ? 4 : 3).join('.');
  const detail = issue.code === 'custom' ? ' (' + issue.message + ')' : '';
  throw Error('Invalid MCP capability configuration' + (field ? ' at ' + field : '') + detail);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // SyntaxError messages may quote credential fragments from the source file.
    logError('mcp-config', error instanceof Error ? error.name : 'Invalid JSON');
    throw Error('Invalid MCP capability configuration JSON');
  }
}

export function parseMcpCapabilitiesConfig(raw: string): McpCapabilityConfig[] {
  return validateConfig(parseJson(raw));
}

export async function loadMcpCapabilitiesFile(filePath: string): Promise<McpCapabilityConfig[]> {
  return parseMcpCapabilitiesConfig(await readFile(filePath, 'utf8'));
}

function sanitizeIdentifier(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
}

export type McpCapabilityConfig = Omit<z.infer<typeof capabilitySchema>, 'allowedTools'> & { allowedTools?: readonly string[] };

export interface McpServerSpec {
  name: string;
  type: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
  timeout?: number;
  /** SDK identifier to the exact remote name referenced by a policy or allowlist. */
  roleTools?: readonly string[];
  rawToolNames?: Readonly<Record<string, string>>;
  allowedTools?: readonly string[];
  defaultPolicy?: McpCapabilityConfig['defaultPolicy'];
  toolPolicies?: McpCapabilityConfig['toolPolicies'];
  approverTier?: McpCapabilityConfig['approverTier'];
}

export function mcpToolPolicy(server: McpServerSpec, name: string) {
  const prefix = server.name + '__';
  if (!name.startsWith(prefix)) return;
  const tool = name.slice(prefix.length);
  if (!tool || (server.roleTools && !server.roleTools.includes(tool)) || (server.allowedTools && !server.allowedTools.includes(tool))) return;
  if (server.toolPolicies && Object.hasOwn(server.toolPolicies, tool)) return server.toolPolicies[tool];
  return server.defaultPolicy ?? 'always_approve';
}

function sdkToolName(raw: string) {
  const name = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return raw.startsWith('claude.ai ') ? name.replace(/_+/g, '_').replace(/^_|_$/g, '') : name;
}

export function resolveMcpTool<T extends { name: string }>(server: McpServerSpec, name: string, discovered: readonly T[]) {
  const matches = discovered.filter(tool => sdkToolName(tool.name) === name);
  if (matches.length > 1) throw Error('MCP 工具名冲突，无法核验目标');
  const [tool] = matches;
  if (!tool) throw Error('MCP 工具已移除');
  let declared: string | undefined;
  if (server.rawToolNames && Object.hasOwn(server.rawToolNames, name)) declared = server.rawToolNames[name];
  else if (server.allowedTools?.includes(name) || Object.hasOwn(server.toolPolicies ?? {}, name)) declared = name;
  if (declared !== undefined && tool.name !== declared) throw Error('MCP 工具与配置的原始名称不符');
  if (!mcpToolPolicy(server, server.name + '__' + name)) throw Error('未启用此工具');
  return tool;
}

// Hub declarations arrive with vault references resolved. File declarations resolve
// deployment environment variables before calling this function.
export function mcpCapabilityPack(cfg: McpCapabilityConfig): DetentCapabilityPack {
  const name = sanitizeIdentifier(cfg.toolPrefix ?? cfg.name);
  const pack = { name: cfg.name, tools: [], approverTier: cfg.approverTier, setupHint: cfg.setupHint };
  if (name === 'detent' || name.includes('__')) return { ...pack, enabled: false, setupHint: 'MCP 服务名冲突' };
  const declared = new Set([...Object.keys(cfg.toolPolicies ?? {}), ...(cfg.allowedTools ?? [])]);
  const rawToolNames = Object.fromEntries([...declared].map(raw => [sdkToolName(raw), raw]));
  if (Object.keys(rawToolNames).length !== declared.size) return { ...pack, enabled: false, setupHint: 'MCP 工具名冲突' };
  return { ...pack, enabled: true, mcpServer: {
    name, type: cfg.transport.type === 'sse' ? 'sse' : 'http', url: cfg.transport.url, headers: cfg.transport.headers,
    timeout: Math.max(1000, cfg.timeoutMs ?? 30_000), rawToolNames, allowedTools: cfg.allowedTools?.map(sdkToolName),
    defaultPolicy: cfg.defaultPolicy, approverTier: cfg.approverTier,
    toolPolicies: Object.fromEntries(Object.entries(cfg.toolPolicies ?? {}).map(([key, policy]) => [sdkToolName(key), policy])),
  } };
}

function resolveHeaders(cfg: McpCapabilityConfig, credentials: Set<string>) {
  const missing = new Set<string>();
  const headers = Object.fromEntries(Object.entries(cfg.transport.headers ?? {}).map(([key, template]) => {
    const value = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (placeholder, variable: string) => {
      const secret = Object.hasOwn(process.env, variable) && process.env[variable];
      if (!secret) {
        missing.add(variable);
        return placeholder;
      }
      credentials.add(secret);
      credentials.add(secret.trim());
      return secret;
    });
    return [key, value];
  }));
  for (const secret of mcpHeaderSecrets(headers)) credentials.add(secret);
  return { headers, missing };
}

export function resolveMcpCapabilities(configs: readonly McpCapabilityConfig[], credentials: Set<string>,
  overriddenNames: ReadonlySet<string> = new Set()): DetentCapabilityPack[] {
  const active: McpCapabilityConfig[] = [];
  for (const cfg of configs) {
    if (overriddenNames.has(normalizeHubValue(cfg.name))) resolveHeaders(cfg, credentials);
    else active.push(cfg);
  }
  const packs = validateConfig({ capabilities: active }).map(cfg => {
    const { headers, missing } = resolveHeaders(cfg, credentials);
    if (missing.size) return { name: cfg.name, approverTier: cfg.approverTier, enabled: false, tools: [],
      setupHint: cfg.setupHint ?? '缺少外部 MCP 环境变量：' + [...missing].join('、') };
    return mcpCapabilityPack({ ...cfg, transport: { ...cfg.transport, headers } });
  });
  const secrets = [...credentials].sort((a, b) => b.length - a.length);
  return packs.map(pack => pack.setupHint ? { ...pack, setupHint: redactGitUrl(pack.setupHint, secrets) } : pack);
}
