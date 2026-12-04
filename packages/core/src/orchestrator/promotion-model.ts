import type { HubUser } from '../workflows/hub-users.js';
import { workspacePathFilter } from '../gitlab/redact.js';
import { z } from 'zod';
import type { SessionMergeRequestRow } from '../types.js';

const sha = z.string().regex(/^[0-9a-f]{40,64}$/);
const unit = z.object({
  action: z.enum(['append', 'create']), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/).optional(),
  mrIid: z.number().int().positive().optional(), title: z.string().trim().min(1).max(220),
  summary: z.string().trim().min(1), changes: z.string().trim().min(1), impact: z.string().trim().min(1),
  commitShas: z.array(sha).nonempty(),
  dependsOn: z.array(sha).optional(),
  queueLabel: z.string().regex(/^queue::(?:[a-z0-9][a-z0-9-]*-)?[1-9]\d{0,5}$/).nullish(),
});
export const splitOutput = z.object({ units: z.array(unit).nonempty() });
export const reviewOutput = z.object({ verdict: z.enum(['PASSED', 'BLOCKED']), reason: z.string().min(1),
  requiresDecision: z.boolean(), falsePositiveEvidence: z.string().nullable(), responsibleSha: sha.nullable() });
export const fixOutput = z.object({ summary: z.string().min(1), requiresDecision: z.boolean() });
export type Unit = z.infer<typeof unit> & { preparedHead?: string };
export type Original = { sha: string; name: string; email: string; message: string; paths: string[]; diff: string; integratedBy?: string };
export type Batch = {
  project: number; source: string; target: string; lastTip?: string; auto?: boolean;
  plan?: Unit[];
};
export const choices = {
  fix: ['授权 Bot 自动修复', 'Bot 将在此 MR 修改并重新验证。'],
  develop: ['我将往 develop 补推修复', '保留当前 MR，等待你的后续提交。'],
  waive: ['豁免误报并继续合并', '仅对这次已通过流水线的提交豁免审查发现。'],
  wait: ['暂缓处理', '保留现场，等待人工核对。'],
};
export type Choice = keyof typeof choices;
export type PromotionState =
  | { phase: 'VERIFYING'; head: string }
  | { phase: 'AWAITING_USER'; head: string; options: Choice[]; reviewKey?: string; terminal?: 'merged' | 'closed'; conflictTip?: string }
  | { phase: 'AUTHORIZED_FIX'; head: string }
  | { phase: 'WAIVED'; head: string; reviewKey: string }
  | { phase: 'PARKED'; head: string; terminal?: 'merged' | 'closed'; conflictTip?: string; waitOnly?: boolean }
  | { phase: 'SETTLED'; outcome: 'merged' | 'closed'; maintenanceSha?: string };

export type Promotion = Pick<Unit, 'summary' | 'changes' | 'impact' | 'queueLabel'> & {
  source: string; originals: Omit<Original, 'diff'>[]; initialHead: string; attempts: number; state: PromotionState;
  review?: { key: string; sha: string; base: string; pipeline: number; status: string; ocr: string; decision?: z.infer<typeof reviewOutput>; log: string; noteId?: number };
};
export function committerUser(c: Promotion['originals'][number], directory: HubUser[]) {
  const email = c.email.toLowerCase();
  const matches = directory.filter(u => [u.channels?.email].flat().some(contact => {
    const address = typeof contact === 'string' ? contact : contact?.email ?? contact?.address;
    return typeof address === 'string' && address.toLowerCase() === email;
  }));
  if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  const names = [c.name, /^\d+\+([^@]+)@/.exec(email)?.[1]].filter(Boolean).map(n => n!.toLowerCase());
  const named = directory.filter(u => names.includes(u.gitlab.username.toLowerCase()) || u.display_name?.toLowerCase() === c.name.toLowerCase());
  return named.length === 1 ? named[0] : undefined;
}

export function release(meta: Promotion, title: string, hubRef: string, root: string, verification = '待流水线与原生 OCR 核验') {
  const authors = new Set(meta.originals.flatMap(c => [c.name + ' <' + c.email + '>',
    ...Array.from(c.message.matchAll(/^Co-authored-by:[ \t]*(.+)$/gim), m => m[1].trim())]));
  const filter = workspacePathFilter(root);
  return {
    description: filter(['> 💡 **晋级说明**：合并后将自动同步回开发分支；直接关闭（Close）此 MR 将在开发分支正向回退所含源提交。若仅需暂缓，请转为 Draft 或在确认卡选择「暂缓处理」。',
      '## Summary', meta.summary, hubRef, '## Changes', meta.changes, meta.originals.map(c => '- ' + c.sha + ' · ' + c.name).join('\n'),
      '## Impact', meta.impact, '## Verification', verification].join('\n\n')),
    squash: filter([title, meta.summary, [...authors].map(a => 'Co-authored-by: ' + a).join('\n')].join('\n\n')),
  };
}

export function validateUnits(units: Unit[], originals: Original[], rows: SessionMergeRequestRow[]) {
  const order = new Map(originals.map((c, i) => [c.sha, i]));
  const seen = new Set<string>(), destinations = new Set<string>();
  for (const u of units) {
    const dest = u.action === 'create' ? u.slug : u.mrIid;
    if (!dest || destinations.has(String(dest)) || (u.action === 'append' && !rows.some(row => row.mrIid === dest && row.mrState === 'opened')))
      throw Error('拆单包含重复或无效的 MR 目标');
    destinations.add(String(dest));
    let previous = -1;
    for (const sha of u.commitShas) {
      const index = order.get(sha);
      if (index === undefined || seen.has(sha) || index <= previous) throw Error('拆单包含未知、重复或乱序的提交');
      seen.add(sha);
      previous = index;
    }
  }
  if (seen.size !== order.size) throw Error('拆单遗漏源提交');
  const paths = new Map(originals.map(c => [c.sha, c.paths]));
  const slots = new Map<string, string[]>();
  const labels = new Map<string, string>();
  for (const row of rows) {
    const meta = row.promotion;
    if (!meta?.queueLabel) continue;
    const commits = meta.originals.map(c => c.sha);
    slots.set(meta.queueLabel, commits);
    for (const c of meta.originals) {
      paths.set(c.sha, c.paths);
      labels.set(c.sha, meta.queueLabel);
    }
  }
  for (const u of units) {
    const existing = u.action === 'append' && rows.find(r => r.mrIid === u.mrIid)?.promotion?.queueLabel;
    if (existing && u.queueLabel && existing !== u.queueLabel) throw Error('追加提交不能改变既有队列位置');
    u.queueLabel ||= existing || null;
    if (!u.queueLabel) continue;
    if (!existing && slots.has(u.queueLabel)) throw Error('队列位置重复');
    slots.set(u.queueLabel, [...slots.get(u.queueLabel) ?? [], ...u.commitShas]);
    for (const sha of u.commitShas) labels.set(sha, u.queueLabel);
  }
  const dependencies = new Set<string>();
  for (const u of units) {
    const q = queuePosition(u.queueLabel);
    for (const sha of u.dependsOn ?? []) {
      const before = queuePosition(labels.get(sha));
      if (!before || !q || before.chain !== q.chain || before.position >= q.position)
        throw Error('依赖提交须位于同一队列的较早位置');
      dependencies.add(u.queueLabel!);
      dependencies.add(labels.get(sha)!);
    }
    for (const c of originals.filter(c => c.integratedBy && u.commitShas.includes(c.sha))) {
      if (!u.commitShas.includes(c.integratedBy!)) throw Error('冲突解决提交与引入的历史必须共同晋级');
    }
  }
  for (const u of units) {
    const q = queuePosition(u.queueLabel);
    if (!q || dependencies.has(u.queueLabel!)) continue;
    const overlap = new Set([...slots].filter(([label]) => label !== u.queueLabel && queuePosition(label)?.chain === q.chain)
      .flatMap(([, commits]) => commits.flatMap(sha => paths.get(sha) ?? [])));
    if (!u.commitShas.some(sha => paths.get(sha)?.some(path => overlap.has(path))) &&
      !(u.action === 'append' && rows.some(r => r.mrIid === u.mrIid && r.promotion?.queueLabel === u.queueLabel)))
      throw Error('缺少交付依赖或文件重叠的独立单元不能排队');
  }
  return [...units].sort((a,b) => (queuePosition(a.queueLabel)?.position ?? 0) - (queuePosition(b.queueLabel)?.position ?? 0));
}
export function queuePosition(label?: string | null) {
  const parts = /^queue::(?:(.+)-)?(\d+)$/.exec(label ?? '');
  return parts && { chain: parts[1] ?? '', position: Number(parts[2]) };
}

// Relative positions are meaningful only within the same delivery queue.
export function queueDistance(label?: string | null, relativeTo?: string | null) {
  const entry = queuePosition(label), anchor = queuePosition(relativeTo);
  return entry && anchor && entry.chain === anchor.chain ? entry.position - anchor.position : 0;
}
