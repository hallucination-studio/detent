import { renderReplayCounts, type ShadowReplayReport } from '../../policy/compile-sop.js';
import { redact, renderSkillReview } from '../../policy/skill-verify.js';
import { canonicalJson } from '../../policy/release.js';
export { redact };

export const labels = [
  'bot::working',
  'bot::waiting-approval',
  'bot::deploying',
  'bot::done',
  'bot::blocked',
] as const;
export type Label = (typeof labels)[number];
export function labelChange(label: Label, current: string[]) {
  if (!labels.includes(label)) throw new Error('invalid bot state');
  return {
    add_labels: label,
    remove_labels: current.filter((s) => s.startsWith('bot::') && s !== label).join(','),
  };
}

export function plain(text: string): string {
  return redact(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/^(\s*)\//gm, '$1&#47;')
    .replace(/([\\`*_\[\]~|#!])/g, '\\$1');
}
type CardManifest = import('../../policy/release.js').Manifest;
export function releaseCard(
  m: CardManifest,
  hash: string,
  analysis: string,
  hint: string,
  source: string,
  citations: Array<{ conclusion: string; note: string; evidence: string[] }> = [],
  mrUrls: string[] = [],
) {
  const project = source.split('/-/issues/')[0];
  const linked = m.linked_issues
    .map((ref) => {
      const url = ref.startsWith('#') ? project + '/-/issues/' + ref.slice(1) : ref;
      return `[工单 #${url.split('/').at(-1)}](${url})`;
    })
    .join(' · ');
  const baseline = m.rollback_sha !== m.expected_prod_base_sha
    ? `生产基线 \`${m.expected_prod_base_sha}\` · 目标基线与回退锚点 \`${m.rollback_sha}\``
    : `线上基线与回退锚点 \`${m.expected_prod_base_sha}\``;
  const proofs = Object.entries(m.pre_env_evidence ?? (m.staging ? { staging: m.staging } : {}));
  const fields = [
    `**${plain(m.service)} → ${m.target_env}** · 风险 ${m.risk_tier === 'high' ? '高' : '常规'}`,
    `[发起工单](${source}) · ${linked}`,
    mrUrls.map((url) => `[已合入 MR !${url.split('/').at(-1)}](${url})`).join(' · '),
    `[构建实证](${m.build.url}) · 提交 \`${m.git_sha}\` · 制品 \`${m.image_digest}\``,
    `${baseline}，证据有效至 ${m.evidence_expires_at}。`,
    proofs.map(([env, proof]) => `[${env === 'staging' ? 'Staging' : plain(env)} 绿灯](${proof.url})`)
      .join(' · ') || '当前目标无需前置环境绿灯。',
    `风险命中 · ${m.escalation_flags.join('、') || '无'}。审批 · ${m.required_roles.join('、') || '工单确认'}。`,
    `放量 ${m.rollout.map((n) => n + '%').join(' → ')}。错误率上限 ${100 * m.auto_rollback_on.error_rate_gt}%，P99 上限 ${m.auto_rollback_on.p99_ms_gt} ms。`,
    `固定验收 · ${m.checks.join('、')}。摘要 \`${hash}\``,
    hint,
  ];
  const refs = citations.map(
    (c) =>
      `[历史复盘](${c.note}) · ${plain(c.conclusion)} · ${c.evidence.map((u, i) => `[实证 ${i + 1}](${u})`).join(' · ')}`,
  );
  const json = JSON.stringify(JSON.parse(canonicalJson(m)), null, 2).replace(
    /[<>&]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!,
  );
  return [
    '### 发布确认',
    '**机械实证**',
    ...fields.filter(Boolean),
    '**AI 研判**',
    plain(analysis),
    ...refs,
    '<details><summary>冻结清单 JSON</summary>',
    `<pre>${json}</pre>`,
    '</details>',
  ].join('\n\n');
}
export function sopCard(summary: string, graph: string, replay: ShadowReplayReport, mode: string, url: string) {
  return `### SOP 变更审查\n\n${plain(summary)}\n\n${graph}\n\nL0 宪法校验通过。历史回放 ${renderReplayCounts(replay)}。建议生效范围 ${plain(mode)}。\n\n等待受保护分支 Maintainer 或 CODEOWNERS 审批。 [候选 MR](${url})`;
}
export function clarification(question: string, options: string[]) {
  if (options.length < 2 || options.length > 3) throw new Error('expected 2–3 choices');
  return `### 请确认\n\n${plain(question)}\n\n${options.map((o, i) => `${i + 1}. ${plain(o)}`).join('\n')}`;
}
function evidenceLinks(label: string, urls: string[]) {
  return urls.map((url, i) => `[${label} ${i + 1}](${url})`).join(' · ');
}

export function lessonCard(
  conclusion: string, scope: string, urls: string[], links: string[], level = 'execution', recovery: string[] = [],
) {
  return [
    '### 验收复盘',
    plain(conclusion),
    '核验来源 · ' + level + ' · 适用范围 · ' + plain(scope),
    evidenceLinks(level === 'execution' ? '验收证据' : '故障证据', urls),
    evidenceLinks('恢复证据', recovery),
    ...links,
  ].filter(Boolean).join('\n\n');
}

export function skillProposalCard(
  input: { title: string; target_path: string; rationale: string; cited_evidence_urls: string[] },
  review: Parameters<typeof renderSkillReview>[1],
  citations: { note: string; conclusion: string }[],
  mr: string,
) {
  return [
    '### 知识契约提案',
    '**' + plain(input.title) + '**',
    plain(input.rationale),
    ...citations.map((c, i) => `[历史复盘 ${i + 1}](${c.note}) · ${plain(c.conclusion)}`),
    evidenceLinks('实证', input.cited_evidence_urls),
    renderSkillReview(input.target_path, review),
    '[候选 MR](' + mr + ') · 等待人工审核',
  ].filter(Boolean).join('\n\n');
}
