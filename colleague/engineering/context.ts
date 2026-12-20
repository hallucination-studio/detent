import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { Session } from '@deepseek-ai/dsh-session';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const states = { ok: 'verified_available', unauthorized: 'exists_no_access', unavailable: 'discovered_unverified',
  unconfigured: 'unconfigured', conflicting_evidence: 'conflicting_evidence' } as const;
const sample = z.object({
  connector: z.string(), source: z.string(), status: z.enum(['ok', 'unavailable', 'unauthorized',
    'unconfigured', 'conflicting_evidence']), observedAt: z.iso.datetime(), summary: z.string(), coverage: z.string(),
  stale: z.boolean().optional(), missingLayers: z.array(z.string()).optional(), data: z.unknown().optional(),
  maxStalenessSeconds: z.number().finite().nonnegative().optional(),
  sampleTime: z.iso.datetime().optional(),
  sampleAgeSeconds: z.number().finite().optional(),
});

interface Fact {
  key: string; status: typeof states[keyof typeof states]; observedAt: string; sampleTime?: string; validWindowMs: number;
  source: string; audience: string; summary: string; gap?: string;
}

const DEFAULT_STALENESS_MS = 60_000;
const MAX_STALENESS_MS = 86_400_000;

export class FieldMap {
  private records = new Map<string, Fact>();
  private sourceTtls = new Map<string, number>();

  setSourceStaleness(sourceKey: string, maxStalenessSeconds: number) {
    if (!Number.isFinite(maxStalenessSeconds) || maxStalenessSeconds < 0) return;
    this.sourceTtls.set(sourceKey, Math.min(maxStalenessSeconds * 1000, MAX_STALENESS_MS));
  }

  private resolveValidWindowMs(key: string, connector: string, source: string,
    explicit?: number, data?: unknown): number {
    if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
      return Math.min(explicit * 1000, MAX_STALENESS_MS);
    }
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const nested = (data as { maxStalenessSeconds?: unknown }).maxStalenessSeconds;
      if (typeof nested === 'number' && Number.isFinite(nested) && nested >= 0) {
        return Math.min(nested * 1000, MAX_STALENESS_MS);
      }
    }
    if (this.sourceTtls.has(key)) return this.sourceTtls.get(key)!;
    const prefix = connector + '/' + source.split('/')[0];
    if (this.sourceTtls.has(prefix)) return this.sourceTtls.get(prefix)!;
    return DEFAULT_STALENESS_MS;
  }

  record(raw: string, audience: string) {
    let input: unknown;
    try { input = JSON.parse(raw); } catch { return; }
    const result = sample.safeParse(input);
    if (!result.success) return;
    const { connector, source, observedAt, sampleTime, status, summary, coverage, stale, missingLayers, data, maxStalenessSeconds } = result.data;
    const key = connector + '/' + source;
    const validWindowMs = this.resolveValidWindowMs(key, connector, source, maxStalenessSeconds, data);
    const fact: Fact = {
      key, source, observedAt, ...(sampleTime ? { sampleTime } : {}), validWindowMs, audience, summary: summary.slice(0, 180),
      status: stale && status === 'ok' ? 'discovered_unverified' : states[status], gap: stale ? coverage : missingLayers?.join(', '),
    };
    const previous = this.records.get(key);
    if (previous && status === 'conflicting_evidence') this.records.set(key + '/' + previous.observedAt, previous);
    this.records.set(key, fact);
    if (connector === 'observe' && source === 'capabilities' && data && typeof data === 'object') {
      const cap = data as { http?: { name?: string; maxStalenessSeconds?: number }[]; adapters?: { adapterId?: string; maxStalenessSeconds?: number }[] };
      for (const item of cap.http ?? []) {
        if (typeof item?.name === 'string' && typeof item.maxStalenessSeconds === 'number') {
          this.setSourceStaleness('http/' + item.name, item.maxStalenessSeconds);
        }
      }
      for (const item of cap.adapters ?? []) {
        if (typeof item?.adapterId === 'string' && typeof item.maxStalenessSeconds === 'number') {
          this.setSourceStaleness('adapter/' + item.adapterId, item.maxStalenessSeconds);
        }
      }
      for (const [name, value] of Object.entries(data))
        if (name !== 'limits' && value && !this.records.has(name))
          this.records.set(name, { ...fact, key: name, status: 'discovered_unverified', summary: '仅登记，先做最小探测' });
    }
    while (this.records.size > 24) this.records.delete(this.records.keys().next().value!);
    return fact;
  }

  current(now = Date.now()) {
    return Array.from(this.records.values(), fact => {
      const baseMs = fact.sampleTime ? Math.min(Date.parse(fact.observedAt), Date.parse(fact.sampleTime)) : Date.parse(fact.observedAt);
      return now - baseMs >= fact.validWindowMs
        ? { ...fact, status: 'discovered_unverified' as const, gap: '证据已过期' } : fact;
    });
  }
}

export const inject = ['tools', 'systemPrompt', 'agents', 'goals'];

// A scheduled activation can bypass the channel's run() call. Ask the existing
// read gateway (which checks eligibility on both sides of every observation).
async function refresh(signal: AbortSignal) {
  try {
    const response = await fetch(process.env.DETENT_OBSERVE_URL!, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { authorization: 'Bearer ' + process.env.DETENT_OBSERVE_TOKEN,
        'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'observe_capabilities', arguments: {} } }),
    });
    if (!response.ok) return;
    const body = await response.json() as { result?: { content: { text: string }[] } };
    const raw = body.result?.content[0].text;
    if (raw && sample.parse(JSON.parse(raw)).status === 'ok') return raw;
  } catch { return; }
}

export function apply(ctx: Context & { goals: { disarm(agent: Agent): unknown } }) {
  const maps = new WeakMap<Session, FieldMap>();
  const resumed = new WeakSet<Session>();
  const awaitingSample = new WeakSet<Session>();
  const active = new Map<ToolExecutionToken, Session>();
  const { audience, repoSnapshots, capabilities }: {
    audience: string;
    repoSnapshots?: { alias: string; project: string; role: string; projectId: number | string;
      defaultBranch: string; revision: string; path: string }[];
    capabilities?: { watch?: boolean };
  } = JSON.parse(readFileSync(process.env.DETENT_CONTEXT_FILE!, 'utf8'));
  const snapshots = repoSnapshots?.length
    ? '本地已只读挂载关联仓快照（可直接读取或复制到 $TMPDIR 修改测试，无需逐文件调 gitlab.file）：' + JSON.stringify(repoSnapshots) + '\n' : '';
  const watch = capabilities?.watch
    ? '等待外部流水线、远端异步作业或人类审批时，优先用 register_watch 登记唤醒并结束本轮，切勿在单轮内用 create_goal 原地轮询等待。\n' : '';
  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'resume') resumed.add(agent.session);
  });
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const session = agent.session;
    const scheduled = messages.some(m => String(m.source.kind) === 'schedule');
    if (resumed.has(session) || scheduled || messages.some(m => String(m.source.kind) === 'goal')) {
      if (resumed.has(session) || scheduled) ctx.goals.disarm(agent);
      maps.delete(session);
      awaitingSample.add(session);
      const raw = await refresh(signal);
      if (!raw) return { kind: 'reject' };
      const field = new FieldMap();
      field.record(raw, audience);
      maps.set(session, field);
      resumed.delete(session);
    }
    return next();
  });
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent) active.set(exec.token, exec.agent.session);
    return next();
  });
  ctx.tools.guard(exec => {
    const session = active.get(exec.token);
    if (exec.signal.aborted || !session || exec.parent && active.get(exec.parent.token) !== session)
      return '调用已失效，或无法确认所属会话。';
    if (exec.host) return '实验只限当前私人副本。';
    if (awaitingSample.has(session) && (exec.name === 'mcp__observe__prepare' || exec.name === 'prepare_workspace'))
      return '恢复后先重新观测现场。历史记录和提醒没有执行权。';
    return undefined;
  });
  ctx.on('tools/result', (exec, result) => {
    const session = active.get(exec.token);
    active.delete(exec.token);
    if (!session || result.isError || !exec.name.startsWith('mcp__observe__observe_')) return;
    const map = maps.get(session) ?? new FieldMap();
    for (const block of result.content) if (block.type === 'text') {
      const fact = map.record(block.text, audience);
      if (fact?.status === 'verified_available' && fact.key !== 'observe/capabilities') awaitingSample.delete(session);
    }
    maps.set(session, map);
  });
  ctx.systemPrompt.context({ name: 'field-map', order: 20, required: true, interpolate: false,
    text: ({ session }) => {
      const facts = session && maps.get(session)?.current();
      const wake = session && awaitingSample.has(session) ? '恢复只带回责任。先重新观测，不能沿用旧授权或旧结论。\n' : '';
      return wake + (facts?.length ? '已核实的范围与缺口，矛盾时并列来源并检查环境、时间窗和采样口径。\n' + JSON.stringify(facts) + '\n' : '')
        + snapshots + watch;
    } });
}
