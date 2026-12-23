import { outbound, redactOutbound, type OutboundPart } from '../gitlab/src/index.ts';
import type { ActionProposal, ExecutionReceipt, GatewayActionRequest, ReviewSummary } from './contracts.ts';
import { canonical } from './seal.ts';

function field(value: string, signingKey: string) {
  const clean = redactOutbound(value, [signingKey])
    .replace(/\bBasic\s+[^\s,]+/gi, '[redacted]')
    .replace(/(--[\w-]*(?:token|password|secret|key))\s+(?:"[^"]*"|'[^']*'|\S+)/gi, '$1 [redacted]');
  return '`' + clean.replace(/[`\r\n<>]/g, ' ').trim() + '`';
}

function redactPreview(value: unknown, signingKey: string, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') {
    const clean = redactOutbound(value, [signingKey])
      .replace(/\bBasic\s+[^\s,]+/gi, '[redacted]')
      .replace(/(--[\w-]*(?:token|password|secret|key))\s+(?:"[^"]*"|'[^']*'|\S+)/gi, '$1 [redacted]');
    return clean.length > 256 ? clean.slice(0, 256) + '…' : clean;
  }
  if (Array.isArray(value)) return value.slice(0, 16).map(v => redactPreview(v, signingKey, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value).slice(0, 24)) {
    out[k] = /^(?:authorization|proxy-authorization|cookie|private-token|password|secret|token|(?:x-)?api[-_]?key|private[-_]?key)$/i.test(k)
      ? '[redacted]' : redactPreview(v, signingKey, depth + 1);
  }
  return out;
}

function httpDetails(r: Extract<GatewayActionRequest, { carrier: 'http' }>, signingKey: string): OutboundPart[] {
  const material: Record<string, unknown> = {};
  if (r.query && Object.keys(r.query).length) material.query = redactPreview(r.query, signingKey);
  if (r.headers && Object.keys(r.headers).length) material.headers = redactPreview(r.headers, signingKey);
  if (r.body !== undefined) material.body = redactPreview(r.body, signingKey);
  if (r.multipart?.length) material.multipart = r.multipart.map(part => ({
    name: part.name, filename: part.filename, contentType: part.contentType,
    ...(part.value !== undefined && { value: redactPreview(part.value, signingKey) }),
    ...(part.base64 !== undefined && { base64Bytes: Math.floor(part.base64.length * 3 / 4) }),
  }));
  if (!Object.keys(material).length) return [];
  const text = JSON.stringify(material, null, 2).slice(0, 4096);
  return outbound.details('冻结请求参数（敏感值已脱敏）', [outbound.prose('~~~json\n' + text + '\n~~~')]);
}
function cliDetails(r: Extract<GatewayActionRequest, { carrier: 'cli' }>, signingKey: string): OutboundPart[] {
  if (!r.bundle?.length) return [];
  const lines = r.bundle.slice(0, 32).map(file => '- ' + field(file.path, signingKey) + ' · ' +
    (file.mode ?? '100644') + ' · ' + Buffer.byteLength(file.content, file.encoding) + ' 字节');
  if (r.bundle.length > 32) lines.push('另有 ' + (r.bundle.length - 32) + ' 个文件未列出。');
  return outbound.details('冻结目录文件清单', [outbound.prose(lines.join('\n'))]);
}

function target(r: GatewayActionRequest) {
  switch (r.carrier) {
    case 'http': {
      const keys = r.multipart?.map(part => part.name) ??
        (r.body && typeof r.body === 'object' && !Array.isArray(r.body) ? Object.keys(r.body) : []);
      return r.method + ' ' + r.path + (keys.length ? ' · ' + keys.slice(0, 16).join('、') : '');
    }
    case 'ssh': return [r.targetHost ?? r.serviceId, r.assetId, r.command].filter(Boolean).join(' ');
    case 'cli': return r.args.map((arg, i) => i && /^--[\w-]*(?:token|password|secret|key)$/i.test(r.args[i - 1])
      ? '[redacted]' : JSON.stringify(arg)).join(' ') + (r.bundle?.length ? ' · 冻结目录 ' + r.bundle.length + ' 个文件' : '');
    case 'sql': return r.serviceId;
    case 'git': {
      const parts: (string | number)[] = [r.action];
      if ('repo' in r && r.repo) parts.push(r.repo);
      if ('mrIid' in r) parts.push('!' + r.mrIid);
      if ('branch' in r) parts.push(r.branch);
      if ('tagName' in r) parts.push(r.tagName);
      if ('ref' in r && r.ref) parts.push(r.ref);
      if (r.action === 'merge_mr') parts.push(r.expectedSourceSha);
      if (r.action === 'push_files') parts.push(r.force ? '强制写入' : '写入', r.changes.length + ' 个文件',
        ...r.changes.slice(0, 8).map(c => (c.content === null ? '删除 ' : '') + c.path));
      if (r.action === 'create_project') parts.push(r.name);
      if (r.action === 'configure_webhook') parts.push(new URL(r.url).host);
      return parts.join(' ');
    }
  }
}

export function renderApprovalCard(p: ActionProposal, registered: boolean, signingKey: string,
  progress?: { approvedCount: number; requiredCount: number },
  review?: Pick<ReviewSummary, 'verdict' | 'summary' | 'findings' | 'escalated'>): OutboundPart[] {
  const safe = (s: string) => field(s, signingKey);
  const remaining = Math.max(0, (progress?.requiredCount ?? p.minApprovers) - (progress?.approvedCount ?? 0));
  const when = p.expiresAt.slice(0, 19).replace('T', ' ') + ' UTC';
  const instructions = !registered ? '讨论串还未登记，暂不能批准。' : !remaining ? '已收到所需批准。' :
    '还需要 ' + remaining + ' 位独立审批人。请在 ' + when + ' 前单独回复 ' + safe('同意 ' + p.id) +
    ' 或 ' + safe('拒绝 ' + p.id) + '。';
  const body = [
    '**预计会发生什么**\n\n' + safe(p.serviceId) + ' 将执行 ' + safe(target(p.frozenRequest)) + '。\n\n申请说明为 ' + safe(p.summary) + '。',
    '**哪些边界已锁定**\n\n范围为 ' + safe(p.resourceScope) + '，仅授权请求 ' + safe(p.requestDigest.slice(0, 16)) + ' 一次。' +
      (p.baselineDigest ? '预检摘要为 ' + safe(p.baselineDigest.slice(0, 16)) + '，现场变化就停。' : ''),
    '**还有哪些没验证**\n\n' + safe(p.unknowns) + (p.rollbackHint ? ' 申请方建议的退路为 ' + safe(p.rollbackHint) + '。' : ' 尚未提供退路。'),
    ...(review ? [
      '**独立审查摘要**',
      { pass: '独立审查通过', revise: '独立审查仍有阻塞意见（已达上限，已禁止自动放行，请人工裁决）',
        inconclusive: '独立审查未完成（已禁止自动放行，请人工裁决）' }[review.verdict] + '。' + safe(review.summary),
      ...review.findings.slice(0, 8).map(f => '- ' + (f.severity === 'blocking' ? '阻塞' : '提醒') +
        (f.proposalId ? ' ' + safe(f.proposalId) : '') + ' · ' + safe(f.evidence) + '。建议 ' + safe(f.recommendation)),
    ] : []),
    instructions,
  ];
  const extra = p.frozenRequest.carrier === 'http' ? httpDetails(p.frozenRequest, signingKey)
    : p.frozenRequest.carrier === 'cli' ? cliDetails(p.frozenRequest, signingKey) : [];
  return [outbound.prose(body.join('\n\n')), ...extra, ...outbound.evidence(canonical(p), signingKey)];
}

export function renderReceiptCard(p: ActionProposal, receipt: ExecutionReceipt, signingKey: string): OutboundPart[] {
  if (p.id !== receipt.proposalId || p.effectId !== receipt.effectId || p.requestDigest !== receipt.requestDigest)
    throw Error('RECEIPT_MISMATCH');
  const status = {
    waiting: '仍在等待执行。',
    stale: '前提已变化，原批准已失效。请重新核对现场。',
    failed: '执行失败。请先核对目标回执。',
    partial: '只确认了部分变更，请勿整批重发。',
    unknown: '还不能确认是否生效。请勿重发，先按原编号查证。',
    confirmed: '目标已确认执行。业务结果仍需独立复查。',
  }[receipt.status];
  const body = '**' + status + '**\n\n' + field(p.id, signingKey) + ' · ' + field(p.serviceId, signingKey) +
    '，已确认 ' + receipt.appliedCount + ' / ' + receipt.totalCount + ' 项。\n\n记录时间为 ' +
    field(receipt.executedAt, signingKey) + '。';
  return [outbound.prose(body), ...outbound.evidence(canonical({ id: p.id, receipt }), signingKey)];
}
