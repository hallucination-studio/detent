import { createHash, createHmac, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isSocketReset, loadConfig, type AppConfig } from '@detent/core';
import { z } from 'zod';
import { redactDeliveryOutput, type DeliveryConfig } from '../config.js';
import { buildBatchShellScript } from './guards.js';
import { execKoko } from './koko-ssh.js';
import { LogBuffer } from './log-buffer.js';
import { playbookUpload } from './playbook.js';
import { readTaskLog } from './ws-log.js';

export type JumpServerAuth =
  | { kind: 'signature'; accessKeyId: string; accessKeySecret: string }
  | { kind: 'bearer'; token: string };

export interface JumpServerNode { id: string; name: string; fullPath: string; assetsAmount: number }
export interface NodeQuery { search?: string; limit?: number }
export interface JumpServerAsset {
  id: string; name: string; address: string;
  nodes?: string[]; labels?: string[]; platform?: string; comment?: string; isActive?: boolean;
}
export interface AssetQuery { search?: string; nodeId?: string; labels?: string[]; limit?: number }
export interface ShellRequest { sessionId?: string; write?: boolean; assetIds: string[]; commands: string[]; account?: string; signal?: AbortSignal }
export class PreparationError extends Error {}

export interface AnsibleJobRequest {
  signal?: AbortSignal;
  account?: string;
  assetIds: string[];
  repository: string;
  playbookPath?: string;
  command?: string;
  commitSha: string;
  extraVars?: Record<string, unknown>;
  comment: string;
}
export interface AnsibleJobSubmission {
  jobId: string;
  jobUrl: string;
  status: 'PENDING' | 'RUNNING' | 'SUCCESS' | 'FAILED';
}
export interface JobResultResponse extends AnsibleJobSubmission { outputSummary: string; truncated?: boolean; logPending?: boolean }
type InspectionGroup = AnsibleJobSubmission & { account: string; assetIds: string[] };
export type ReadonlyInspectResult = JobResultResponse | {
  status: 'SUCCESS' | 'FAILED'; outputSummary: string; groups: InspectionGroup[]; truncated?: boolean;
} | {
  status: 'SUCCESS' | 'FAILED'; outputSummary: string; truncated: boolean;
  hosts: { assetId: string; exitCode: number | null; exitSignal?: string; error?: string }[];
};
export interface JumpServerClient {
  listNodes?(query: NodeQuery): Promise<JumpServerNode[]>;
  getAsset?(assetId: string, role?: 'readonly', signal?: AbortSignal): Promise<JumpServerAsset | null>;
  listAssets(query: AssetQuery): Promise<JumpServerAsset[]>;
  runShell(request: ShellRequest): Promise<ReadonlyInspectResult>;
  runAnsibleJob(request: AnsibleJobRequest): Promise<AnsibleJobSubmission>;
  getJobResult(jobId: string, includeLogs?: boolean): Promise<JobResultResponse>;
}

// Keep authorization lookups and execution bounded while a slow asset occupies one worker.
export async function mapAssets<T>(ids: string[], visit: (id: string) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  const pending = ids.entries();
  async function worker() {
    for (const [index, id] of pending) results[index] = await visit(id);
  }
  await Promise.all(Array.from({ length: Math.min(8, ids.length) }, worker));
  return results;
}

function requireAuth(auth: JumpServerAuth | undefined, role: string) {
  if (!auth) throw Error('Missing JumpServer ' + role + ' credentials');
  return auth;
}

// Reject dot-segments before URL normalization can change an authorized endpoint.
const segment = (id: string) => {
  if (!id || id === '.' || id === '..') throw Error('Invalid JumpServer resource ID');
  return encodeURIComponent(id);
};
const statusMap = {
  pending: 'PENDING', running: 'RUNNING', success: 'SUCCESS', failed: 'FAILED', timeout: 'FAILED', canceled: 'FAILED', error: 'FAILED',
} as const;
const detail = z.object({
  status: z.union([z.string(), z.object({ value: z.string() }).transform(s => s.value)])
    .pipe(z.enum(['pending', 'running', 'success', 'failed', 'timeout', 'canceled', 'error'])).transform(s => statusMap[s]),
  summary: z.record(z.string(), z.unknown()).nullable(),
});
const nodeFields = z.object({
  id: z.string().optional(), name: z.string().nullish(), value: z.string().nullish(), full_value: z.string().nullish(),
});
const nodeRows = z.array(nodeFields.extend({ id: z.string(), assets_amount: z.number().nullish() }));
const nodePage = z.union([
  nodeRows.transform(results => ({ results, next: null })),
  z.object({ results: nodeRows, next: z.string().nullish() }),
]);
const asset = z.object({
  id: z.string(), name: z.string(), address: z.string(),
  nodes: z.array(z.union([z.string(), nodeFields])).nullish(),
  nodes_display: z.array(z.string()).nullish(),
  labels: z.array(z.union([z.string().trim(), z.object({ name: z.string().trim(), value: z.string().trim() })
    .transform(label => label.name + ':' + label.value)])).nullish(),
  platform: z.union([z.string(), z.object({ name: z.string() })]).nullish(),
  comment: z.string().nullish(), is_active: z.boolean().nullish(),
});
const assets = z.array(asset);
const assetPage = z.union([assets, z.object({ results: assets }).transform(page => page.results)]);
const resource = z.object({ id: z.string().min(1) });
const jobDefinition = resource.extend({ variable: z.array(z.unknown()).nullish() });
const task = z.object({ task_id: z.string().min(1) });

const connectionTokenPath = 'authentication/connection-token/';
const connectionToken = z.object({ id: z.string().min(1), value: z.string().min(1) });
const logPage = z.object({ data: z.string(), end: z.boolean().optional(), mark: z.string().nullish() });
interface AssetAccount { username: string; alias: string }
const accountItems = z.array(z.union([z.string(), z.object({
  username: z.string().nullish(), name: z.string().nullish(), alias: z.string().nullish(), is_active: z.boolean().optional(),
})]));
const accountPage = z.union([accountItems, z.object({ results: accountItems }).transform(page => page.results)]);
const accountDetail = z.object({ permed_accounts: accountItems.optional(), accounts: accountItems.optional() });

async function readBoundedBody(response: Response, limit: number) {
  const body = new LogBuffer(limit);
  if (response.body) for await (const chunk of response.body) {
    body.append(chunk);
    if (body.truncated) break;
  }
  return body;
}

class ResponseTooLarge extends Error {}

class HttpError extends Error {
  constructor(readonly status: number, snippet: string) {
    super('JumpServer HTTP ' + status + (snippet ? ': ' + snippet : ''));
  }
}

function authPrincipal(auth: JumpServerAuth) {
  return auth.kind === 'signature' ? 'key:' + auth.accessKeyId : 'token:' + createHash('sha256').update(auth.token).digest('hex');
}

export class HttpJumpServerClient implements JumpServerClient {
  private readonly base: string;
  private useWebSocketLogs = false;
  private accountsEndpointSupported = true;
  private readonly nodeCache = new Map<string, { tree: Promise<Map<string, JumpServerNode>>; expiresAt: number; loading?: AbortSignal | null }>();
  private readonly accountCache = new Map<string, { accounts: AssetAccount[]; expiresAt: number }>();

  constructor(
    private readonly config: DeliveryConfig,
    private readonly gitlab: Pick<AppConfig, 'gitlabBaseUrl' | 'gitlabToken'> & Partial<AppConfig> = loadConfig(),
  ) {
    if (!config.jumpserverBaseUrl) throw Error('JumpServer base URL is not configured');
    this.base = config.jumpserverBaseUrl.replace(/\/$/, '');
  }

  private redact(value: string) {
    return redactDeliveryOutput(value, this.config, this.gitlab);
  }

  private authHeaders(auth: JumpServerAuth, method: string, url: URL) {
    const date = new Date().toUTCString();
    const headers = new Headers({ Accept: 'application/json', Date: date });
    if (this.config.jumpserverOrgId) headers.set('X-JMS-ORG', this.config.jumpserverOrgId);
    if (auth.kind === 'signature') {
      const target = method.toLowerCase() + ' ' + url.pathname + url.search;
      const signature = createHmac('sha256', auth.accessKeySecret)
        .update('(request-target): ' + target + '\naccept: application/json\ndate: ' + date).digest('base64');
      headers.set('Authorization', `Signature keyId="${auth.accessKeyId}",algorithm="hmac-sha256",headers="(request-target) accept date",signature="${signature}"`);
    } else headers.set('Authorization', 'Bearer ' + auth.token);
    return headers;
  }

  private async errorBody(response: Response, tokenIssuer: boolean) {
    const raw = await readBoundedBody(response, 65536);
    const text = raw.text;
    let value = '';
    if (tokenIssuer) {
      if (raw.truncated) return 'Token issuer error body exceeds 64 KiB';
      if (text.trimStart().startsWith('{')) {
        try { value = JSON.parse(text)?.value; }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          // Parser messages can quote part of an unknown token.
          return 'Invalid token issuer error JSON' + (error.message.match(/ at position \d+/)?.[0] ?? '');
        }
      }
    }
    return redactDeliveryOutput(text, this.config, this.gitlab, raw.truncated, typeof value === 'string' ? value : '').slice(0, 1000);
  }

  private async request<S extends z.ZodTypeAny>(
    auth: JumpServerAuth, path: string, schema: S, body?: object,
    { signal: caller, fallbackOn404 = false, maxBytes }:
      { signal?: AbortSignal; fallbackOn404?: boolean; maxBytes?: number } = {},
  ): Promise<z.output<S>> {
    const timeout = AbortSignal.timeout(this.config.jumpserverTimeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    const method = body ? 'POST' : 'GET';
    try {
      const url = new URL(this.base + '/api/v1/' + path);
      const headers = this.authHeaders(auth, method, url);

      if (body && !(body instanceof FormData)) headers.set('Content-Type', 'application/json');
      const send = () => fetch(url, {
        method, headers, signal, redirect: 'error', body: body instanceof FormData ? body : JSON.stringify(body),
      });
      const response = await send().catch(error => {
        if (body || signal.aborted || !isSocketReset(error)) throw error;
        console.error('[detent:jumpserver]', 'GET', this.redact(url.pathname), 'retry socket_reset');
        return send();
      });
      if (!response.ok) {
        const safeSnippet = await this.errorBody(response, path === connectionTokenPath).catch(error => {
          const reason = signal.aborted ? signal.reason : error;
          return this.redact('Reading error response failed: ' + String(reason)).slice(0, 1000);
        });
        if (!(fallbackOn404 && response.status === 404))
          console.error('[detent:jumpserver]', method, this.redact(path), response.status, safeSnippet);
        throw new HttpError(response.status, safeSnippet.slice(0, 300));
      }
      let json;
      try {
        if (maxBytes) {
          const raw = await readBoundedBody(response, maxBytes);
          if (raw.truncated) throw new ResponseTooLarge('JumpServer ' + this.redact(path.split('?')[0]) + ' response exceeds ' + maxBytes + ' bytes');
          json = JSON.parse(raw.text);
        } else json = await response.json();
      } catch (error) {
        if (error instanceof SyntaxError) throw Error('Invalid JumpServer JSON');
        throw error;
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw Error('Invalid JumpServer response: ' + parsed.error.message);
      return parsed.data;
    } catch (error) {
      if (error instanceof HttpError || error instanceof ResponseTooLarge) throw error;
      const cause = signal.aborted ? signal.reason : error;
      const detail = this.redact(cause instanceof Error
        ? cause.message + (cause.cause instanceof Error ? ': ' + cause.cause.message : '') : String(cause));
      console.error('[detent:jumpserver]', method, this.redact(path), detail.slice(0, 1000));
      throw Error(detail.slice(0, 300));
    }
  }

  private async loadNodeTree(auth: JumpServerAuth, signal = AbortSignal.timeout(this.config.jumpserverTimeoutMs)) {
    const tree = new Map<string, JumpServerNode>();
    const endpoint = 'perms/users/self/nodes/';
    const seen = new Set<string>();
    let query = '';
    do {
      if (seen.has(query)) throw Error('Repeated JumpServer node page');
      seen.add(query);
      let page;
      try {
        page = await this.request(auth, endpoint + query, nodePage, undefined, { signal, fallbackOn404: !query });
      } catch (error) {
        // Older installations only expose node names inline on assets.
        if (!query && error instanceof HttpError && error.status === 404) return tree;
        throw error;
      }
      for (const row of page.results) {
        const fullPath = row.full_value?.trim();
        if (row.id !== 'favorite' && fullPath) tree.set(row.id, {
          id: row.id, name: row.name?.trim() || row.value?.trim() || fullPath, fullPath, assetsAmount: row.assets_amount ?? 0,
        });
      }
      // Use only the pagination query. Keep credentials on the original permitted endpoint.
      query = page.next ? new URL(page.next, this.base).search : '';
    } while (query);
    return tree;
  }

  private async nodeTree(auth: JumpServerAuth, signal?: AbortSignal) {
    const principal = authPrincipal(auth);
    const cached = this.nodeCache.get(principal);
    if (cached && Date.now() < cached.expiresAt && (cached.loading === null || cached.loading === signal)) return cached.tree;
    // Only share an unfinished lookup with callers in the same cancellation scope.
    const tree = this.loadNodeTree(auth, signal);
    const entry = { tree, expiresAt: Date.now() + 60000, loading: signal as AbortSignal | undefined | null };
    this.nodeCache.set(principal, entry);
    try {
      const nodes = await tree;
      entry.loading = null;
      return nodes;
    } catch (error) {
      if (this.nodeCache.get(principal)?.tree === tree) this.nodeCache.delete(principal);
      throw error;
    }
  }

  async listNodes({ search, limit = 100 }: NodeQuery = {}): Promise<JumpServerNode[]> {
    const tree = await this.nodeTree(requireAuth(this.config.jumpserverReadonlyAuth, 'readonly'));
    const needle = search?.trim().toLowerCase();
    return [...tree.values()]
      .filter(node => !needle || node.fullPath.toLowerCase().includes(needle) || node.name.toLowerCase().includes(needle))
      .slice(0, limit).map(node => ({
        ...node, id: this.redact(node.id), name: this.redact(node.name), fullPath: this.redact(node.fullPath),
      }));
  }

  private normalizeAsset(raw: z.infer<typeof asset>, tree?: Map<string, JumpServerNode>): JumpServerAsset {
    const nodes = new Set<string>();
    for (const node of raw.nodes ?? []) {
      const path = typeof node === 'string' ? tree?.get(node)?.fullPath || node :
        tree?.get(node.id ?? '')?.fullPath || node.full_value || node.value || node.name || node.id;
      if (path?.trim()) nodes.add(path.trim());
    }
    for (const display of raw.nodes_display ?? []) {
      const path = display.trim();
      if (path) nodes.add(path);
    }
    const leafNames = new Set([...nodes].filter(path => path.startsWith('/')).map(path => path.split('/').at(-1)));
    const paths = [...nodes].filter(path => !leafNames.has(path));
    const platform = (typeof raw.platform === 'string' ? raw.platform : raw.platform?.name)?.trim();
    const comment = raw.comment?.trim();
    return {
      id: this.redact(raw.id), name: this.redact(raw.name), address: this.redact(raw.address), isActive: raw.is_active !== false,
      ...(paths.length > 0 && { nodes: paths.map(path => this.redact(path)) }),
      ...(raw.labels && { labels: raw.labels.map(label => this.redact(label)) }),
      ...(platform && { platform: this.redact(platform) }),
      ...(comment && { comment: this.redact(comment) }),
    };
  }

  async listAssets({ search, nodeId, labels, limit = 50 }: AssetQuery) {
    const auth = requireAuth(this.config.jumpserverReadonlyAuth, 'readonly');
    const query = new URLSearchParams({ limit: String(labels?.length ? Math.max(limit, 200) : limit) });
    if (search) query.set('search', search);
    const scope = nodeId ? 'nodes/' + segment(nodeId) + '/' : '';
    const rows = await this.request(auth, 'perms/users/self/' + scope + 'assets/?' + query, assetPage);
    const required = labels?.map(label => label.trim().toLowerCase()) ?? [];
    const matches = rows.filter(row => row.is_active !== false &&
      required.every(label => row.labels?.some(value => value.toLowerCase() === label))).slice(0, limit);
    const tree = matches.some(row => row.nodes?.length) ? await this.nodeTree(auth) : undefined;
    return matches.map(row => this.normalizeAsset(row, tree));
  }

  async getAsset(assetId: string, auth?: JumpServerAuth | 'readonly', signal?: AbortSignal) {
    const credential = auth === 'readonly' ? requireAuth(this.config.jumpserverReadonlyAuth, 'readonly') :
      auth ?? requireAuth(this.config.jumpserverJobAuth ?? this.config.jumpserverReadonlyAuth, 'asset');
    let row;
    try {
      row = await this.request(credential, 'perms/users/self/assets/' + segment(assetId) + '/', asset, undefined, { signal, fallbackOn404: true });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
    return this.normalizeAsset(row, row.nodes?.length ? await this.nodeTree(credential, signal) : undefined);
  }

  async listAssetAccounts(assetId: string, auth = requireAuth(this.config.jumpserverReadonlyAuth, 'readonly'), signal?: AbortSignal): Promise<AssetAccount[]> {
    const path = 'perms/users/self/assets/' + segment(assetId) + '/';
    const key = JSON.stringify([authPrincipal(auth), assetId]);
    const now = Date.now();
    const cached = this.accountCache.get(key);
    if (cached && now < cached.expiresAt) return cached.accounts.map(account => ({ ...account }));
    // Entries are inserted in expiry order. Reclaim expired assets without a timer.
    for (const [id, entry] of this.accountCache) {
      if (entry.expiresAt > now) break;
      this.accountCache.delete(id);
    }
    let accounts;
    if (this.accountsEndpointSupported) {
      try {
        accounts = await this.request(auth, path + 'accounts/', accountPage, undefined, { signal, fallbackOn404: true });
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
        this.accountsEndpointSupported = false;
      }
    }
    if (!accounts) {
      const detail = await this.request(auth, path, accountDetail, undefined, { signal });
      accounts = detail.permed_accounts ?? detail.accounts ?? [];
    }
    const byName = new Map<string, AssetAccount>();
    for (const item of accounts) {
      if (typeof item !== 'string' && item.is_active === false) continue;
      const username = typeof item === 'string' ? item.trim() : item.username?.trim() || item.name?.trim() || item.alias?.trim();
      if (!username || username.startsWith('@') || byName.has(username)) continue;
      byName.set(username, { username, alias: typeof item === 'string' ? username : item.alias?.trim() || username });
    }
    const active = [...byName.values()];
    this.accountCache.delete(key);
    this.accountCache.set(key, { accounts: active, expiresAt: Date.now() + 60000 });
    return active.map(account => ({ ...account }));
  }

  private async selectAccount(id: string, account: string | undefined, auth: JumpServerAuth, signal: AbortSignal) {
    signal.throwIfAborted();
    const accounts = await this.listAssetAccounts(id, auth, signal);
    if (!accounts.length) throw Error(this.redact(`资产 ${id} 在 JumpServer 中未给当前 API Key 授权任何登录账号`));
    const selected = account === undefined ? accounts[0] : accounts.find(row => row.username === account);
    if (!selected) throw Error(this.redact(`资产 ${id} 未授权账号 ${account}；可用授权账号：${accounts.map(a => a.username).join('、')}`));
    return selected;
  }

  private async resolveAccountGroups(assetIds: string[], account: string | undefined, auth: JumpServerAuth, signal: AbortSignal) {
    if (!assetIds.length) throw Error('必须指定目标资产');
    const groups = new Map<string, string[]>();
    const accounts = await mapAssets([...new Set(assetIds)], async id =>
      [id, (await this.selectAccount(id, account, auth, signal)).username] as const);
    for (const [id, selected] of accounts) {
      const group = groups.get(selected);
      if (group) group.push(id);
      else groups.set(selected, [id]);
    }
    return groups;
  }

  private jobUrl(id: string) { return this.base + '/ui/#/workbench/ops/executions/' + segment(id); }

  private async submit(
    auth: JumpServerAuth, body: object, signal: AbortSignal, variables?: Record<string, unknown>,
  ): Promise<AnsibleJobSubmission> {
    let execution: z.infer<typeof task>;
    const jobBody = { ...body, is_periodic: false };
    if (variables && Object.keys(variables).length) {
      // Definitions exposing the variable relation use native parameter objects.
      // Older Job Centers consume JSON text. Keep their variables in the same jms_ namespace.
      const job = await this.request(auth, 'ops/jobs/', jobDefinition, { ...jobBody, name: 'detent-' + randomUUID() }, { signal })
        .catch(cause => { throw new PreparationError(this.redact(cause instanceof Error ? cause.message : String(cause)), { cause }); });
      const namespaced = Object.fromEntries(Object.entries(variables).map(([name, value]) =>
        [name.startsWith('jms_') ? name : 'jms_' + name, value]));
      execution = await this.request(auth, 'ops/job-executions/', task, {
        job: job.id, parameters: job.variable === undefined ? JSON.stringify(namespaced) : namespaced,
      }, { signal });
    } else {
      execution = await this.request(auth, 'ops/jobs/', task, { ...jobBody, instant: true }, { signal });
    }
    const jobId = execution.task_id;
    if (this.redact(jobId) !== jobId) throw Error('Unsafe JumpServer execution ID');
    return { jobId, jobUrl: this.jobUrl(jobId), status: 'PENDING' };
  }

  async runShell(request: ShellRequest): Promise<ReadonlyInspectResult> {
    const auth = request.write ? requireAuth(this.config.jumpserverJobAuth, 'job') : requireAuth(this.config.jumpserverReadonlyAuth, 'readonly');
    const script = request.write ? request.commands.map(cmd => '(\n' + cmd + '\n)').join(' &&\n') : buildBatchShellScript(request.commands);
    const { kokoHost, kokoPort, kokoHostKey } = this.config;
    if (kokoHost) {
      if (!request.assetIds.length) throw Error('必须指定目标资产');
      let signal = request.signal ?? new AbortController().signal;
      if (request.write) signal = AbortSignal.any([signal, AbortSignal.timeout(this.config.jumpserverTimeoutMs)]);
      const ids = [...new Set(request.assetIds)];
      const issueToken = async (id: string) => {
        const { alias } = await this.selectAccount(id, request.account, auth, signal);
        return this.request(auth, connectionTokenPath, connectionToken, {
          asset: id, account: alias, protocol: 'ssh', connect_method: 'ssh_client',
        }, { signal, maxBytes: 65536 });
      };
      // A token validates live account authorization. Obtain the entire set before the first mutation.
      const tokens = request.write ? new Map(await mapAssets(ids, async id => [id, await issueToken(id)] as const)
        .catch(error => { throw new PreparationError(this.redact(error instanceof Error ? error.message : String(error)), { cause: error }); })) : undefined;
      const summary = new LogBuffer();
      let truncated = false;
      const hosts = await mapAssets(ids, async id => {
        const assetId = this.redact(id);
        const result = await execKoko(kokoHost, kokoPort, kokoHostKey, script, signal, async () => tokens?.get(id) ?? issueToken(id),
          (text, cut, secret) => redactDeliveryOutput(text, this.config, this.gitlab, cut, secret));
        const { output, truncated: cut, attempted, ...exit } = result;
        if (exit.error) console.error('[detent:jumpserver]', assetId, exit.error);
        summary.append(`[${assetId}] ${exit.error ?? 'exit 0'}\n${output}\n`);
        truncated ||= cut;
        return { assetId, attempted, ...exit };
      });
      if (request.write && hosts.some(host => host.attempted && host.error && host.exitCode === null && !host.exitSignal))
        throw Error('远端执行结果待核对：' + summary.text);
      if (request.write && hosts.every(host => !host.attempted)) throw new PreparationError(summary.text);
      return { status: hosts.some(host => host.error) ? 'FAILED' : 'SUCCESS', hosts,
        outputSummary: summary.text, truncated: truncated || summary.truncated };
    }
    const timeout = AbortSignal.timeout(this.config.jumpserverTimeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const groups = await this.resolveAccountGroups(request.assetIds, request.account, auth, signal).catch(error => {
      throw new PreparationError(this.redact(error instanceof Error ? error.message : String(error)), { cause: error });
    });
    const results: InspectionGroup[] = [];
    const summary = new LogBuffer();
    let truncated = false;
    for (const [account, assetIds] of groups) {
      const result = await this.inspectGroup(auth, assetIds, account, script, signal, request.sessionId);
      if (groups.size === 1) return result;
      const { outputSummary, truncated: cut, ...job } = result;
      results.push({ account: this.redact(account), assetIds: assetIds.map(id => this.redact(id)), ...job });
      summary.append(this.redact(`${results.length > 1 ? '\n\n' : ''}[${account} · ${assetIds.join(', ')}]\n`) + outputSummary);
      truncated ||= !!cut;
    }
    return { status: results.some(job => job.status === 'FAILED') ? 'FAILED' : 'SUCCESS',
      groups: results, outputSummary: summary.text, ...(truncated || summary.truncated ? { truncated: true } : {}) };
  }

  private async inspectGroup(auth: JumpServerAuth, assetIds: string[], account: string, command: string, signal: AbortSignal, sessionId?: string) {
    const job = await this.submit(auth, {
      type: 'adhoc', module: 'shell', args: command, assets: assetIds,
      ...(sessionId && { comment: 'Detent session ' + sessionId }),
      runas: account, runas_policy: 'skip', timeout: Math.ceil(this.config.jumpserverTimeoutMs / 1000),
    }, signal);
    const intervals = [300, 500, 1000];
    for (let poll = 0; ; poll++) {
      const result = await this.result(auth, job.jobId, signal);
      if (result.status === 'SUCCESS' || result.status === 'FAILED') return result;
      try { await delay(intervals[Math.min(poll, intervals.length - 1)], undefined, { signal }); }
      catch (error) { signal.throwIfAborted(); throw error; }
    }
  }

  async runAnsibleJob(request: AnsibleJobRequest) {
    const auth = requireAuth(this.config.jumpserverJobAuth, 'job');
    const timeout = AbortSignal.timeout(this.config.jumpserverTimeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let submitting = false;
    try {
      signal.throwIfAborted();
      const groups = await this.resolveAccountGroups(request.assetIds, request.account, auth, signal);
      if (groups.size !== 1) throw Error('目标资产的首个授权账号不同，请指定共同的 account 或按账号分组执行');
      const [account] = groups.keys();
      const form = await playbookUpload(request, this.gitlab, signal).catch(error => {
        const detail = this.redact(error instanceof Error ? error.message : String(error));
        console.error('[detent:playbook]', detail.slice(0, 1000));
        throw Error(detail.slice(0, 300));
      });
      const playbook = await this.request(auth, 'ops/playbooks/', resource, form, { signal });
      signal.throwIfAborted();
      submitting = true;
      return await this.submit(auth, { type: 'playbook', playbook: playbook.id,
        runas: account, runas_policy: 'skip', assets: request.assetIds, comment: request.comment }, signal, request.extraVars);
    } catch (error) {
      if (error instanceof PreparationError) throw error;
      if (!submitting) throw new PreparationError(this.redact(error instanceof Error ? error.message : String(error)), { cause: error });
      if (error instanceof HttpError) throw error;
      throw Error(this.redact(String(error)));
    }
  }

  private async jobLog(auth: JumpServerAuth, jobId: string, signal: AbortSignal) {
    const id = segment(jobId);
    if (!this.useWebSocketLogs) {
      try {
        const reply = await this.request(auth, 'ops/job-execution/result/' + id + '/',
          z.object({ result: z.record(z.string(), z.unknown()).nullable() }), undefined, { signal, fallbackOn404: true, maxBytes: 512 * 1024 });
        return { output: JSON.stringify(reply.result), truncated: false };
      } catch (error) {
        if (error instanceof ResponseTooLarge) console.error('[detent:jumpserver]', error.message);
        else if (!(error instanceof HttpError) || error.status !== 404) throw error;
      }
      const output = new LogBuffer();
      const endpoint = 'ops/ansible/job-execution/' + id + '/log/';
      let query = '';
      for (let page = 1; ; page++) {
        let log;
        try {
          // Allow for JSON escapes while bounding the decoded HTTP body before JSON.parse.
          log = await this.request(auth, endpoint + query, logPage, undefined, { signal, fallbackOn404: page === 1, maxBytes: 512 * 1024 });
        } catch (error) {
          if (error instanceof ResponseTooLarge) {
            console.error('[detent:jumpserver]', error.message);
            output.append('\n[' + error.message + ']');
            return { output: output.text, truncated: true };
          }
          if (page !== 1 || !(error instanceof HttpError) || error.status !== 404) throw error;
          this.useWebSocketLogs = true;
          break;
        }
        output.append(log.data.replaceAll('\0', ''));
        if (log.end !== false) return { output: output.text, truncated: output.truncated };
        if (!log.mark?.trim() || output.full || page >= 50) return { output: output.text, truncated: true };
        query = '?' + new URLSearchParams({ mark: log.mark });
      }
    }

    const url = new URL(this.base + '/ws/ops/tasks/log/');
    try {
      for (const type of ['ansible', 'celery'] as const) {
        const log = await readTaskLog(url, this.authHeaders(auth, 'GET', url), jobId, type, signal);
        if (log) return log;
      }
      throw Error('JumpServer Ansible and Celery task logs unavailable');
    } catch (error) {
      const message = this.redact(error instanceof Error ? error.message : String(error));
      console.error('[detent:jumpserver]', 'GET', this.redact(url.pathname), message.slice(0, 1000));
      throw Error(message.slice(0, 300));
    }
  }

  private async result(auth: JumpServerAuth, jobId: string, signal: AbortSignal, includeLogs = true): Promise<JobResultResponse> {
    const id = segment(jobId);
    const { status, summary } = await this.request(auth, 'ops/job-execution/task-detail/' + id + '/', detail, undefined, { signal });
    let output = JSON.stringify(summary ?? {});
    let truncated = false;
    const terminal = status === 'SUCCESS' || status === 'FAILED';
    let logPending = terminal && !includeLogs;
    if (terminal && includeLogs) {
      const log = await this.jobLog(auth, jobId, signal).catch(error => {
        logPending = true;
        return { output: '日志读取失败：' + this.redact(String(error)).slice(0, 250) + ' · ' + this.jobUrl(jobId), truncated: false };
      });
      output += '\n' + log.output;
      truncated = log.truncated;
    }
    const safe = new LogBuffer();
    safe.append(redactDeliveryOutput(output, this.config, this.gitlab, truncated));
    if (truncated) safe.append('…');
    return { jobId, jobUrl: this.jobUrl(jobId), status, outputSummary: safe.text, ...(logPending ? { logPending: true } : {}),
      ...(truncated || safe.truncated ? { truncated: true } : {}) };
  }

  async getJobResult(jobId: string, includeLogs = true) {
    const auth = requireAuth(this.config.jumpserverJobAuth ?? this.config.jumpserverReadonlyAuth, 'result');
    return this.result(auth, jobId, AbortSignal.timeout(this.config.jumpserverTimeoutMs), includeLogs);
  }
}
