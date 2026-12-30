import { outbound, redactOutbound, type OutboundPart } from '../gitlab/src/index.ts';
import type { ActionProposal, ExecutionReceipt, GatewayActionRequest } from './contracts.ts';
import { canonical } from './seal.ts';

const SECRET_KEY_RE = /^(?:authorization|proxy-authorization|cookie|private-token|password|secret|token|(?:x-)?api[-_]?key|private[-_]?key)$/i;
const MAX_RECEIPT_OUTPUT_CHARS = 4000;
const STATUS_LABELS: Record<string, string> = {
  waiting: '等待执行', stale: '前提失效', failed: '执行失败', rejected: '已拒绝',
  partial: '部分执行', unknown: '状态未明', confirmed: '已执行',
};

export function sanitizeCardText(value: string, signingKey: string | readonly string[]): string {
  return redactOutbound(value, typeof signingKey === 'string' ? [signingKey] : signingKey)
    .replace(/\bBasic\s+[^\s,]+/gi, '[redacted]')
    .replace(/(--[\w-]*(?:token|password|secret|key))(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1 [redacted]');
}

function field(value: string, signingKey: string) {
  return '`' + sanitizeCardText(value, signingKey).replace(/[`\r\n<>]/g, ' ').trim() + '`';
}

function redactPreview(value: unknown, signingKey: string, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') {
    const clean = sanitizeCardText(value, signingKey);
    return clean.length > 256 ? clean.slice(0, 256) + '…' : clean;
  }
  if (Array.isArray(value)) return value.slice(0, 16).map(v => redactPreview(v, signingKey, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).slice(0, 24).map(([k, v]) =>
    [k, SECRET_KEY_RE.test(k) ? '[redacted]' : redactPreview(v, signingKey, depth + 1)]));
}

function requestDetails(r: GatewayActionRequest, signingKey: string): OutboundPart[] {
  if (r.carrier === 'plan') {
    return outbound.details('待审方案全文', [outbound.prose(sanitizeCardText(r.plan, signingKey).replace(/\r\n?/g, '\n'))]);
  }
  if (r.carrier === 'cli' && r.bundle?.length) {
    const lines = r.bundle.slice(0, 32).map(file => '- ' + field(file.path, signingKey) + ' · ' +
      (file.mode ?? '100644') + ' · ' + Buffer.byteLength(file.content, file.encoding) + ' 字节');
    if (r.bundle.length > 32) lines.push('另有 ' + (r.bundle.length - 32) + ' 个文件未列出。');
    return outbound.details('冻结目录文件清单', [outbound.prose(lines.join('\n'))]);
  }
  if (r.carrier !== 'http') return [];
  const material: Record<string, unknown> = {};
  if (r.query && Object.keys(r.query).length) material.query = redactPreview(r.query, signingKey);
  if (r.headers && Object.keys(r.headers).length) material.headers = redactPreview(r.headers, signingKey);
  if (r.body !== undefined) material.body = redactPreview(r.body, signingKey);
  if (r.multipart?.length) material.multipart = r.multipart.map(part => ({
    name: part.name, filename: part.filename, contentType: part.contentType,
    ...(part.value !== undefined && { value: redactPreview(part.value, signingKey) }),
    ...(part.base64 !== undefined && { base64Bytes: Math.floor(part.base64.length * 3 / 4) }),
  }));
  return Object.keys(material).length
    ? outbound.details('冻结请求参数（敏感值已脱敏）', [outbound.prose('~~~json\n' + JSON.stringify(material, null, 2).slice(0, 4096) + '\n~~~')])
    : [];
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
    case 'plan': return '实施计划评审（批准后按方案推进）';
    case 'sql': return r.serviceId;
    case 'git': {
      const parts: (string | number)[] = [r.action];
      if ('repo' in r && r.repo) parts.push(r.repo);
      if ('mrIid' in r) parts.push('!' + r.mrIid);
      if ('branch' in r) parts.push(r.branch);
      if ('tagName' in r) parts.push(r.tagName);
      if ('ref' in r && r.ref) parts.push(r.ref);
      if (r.action === 'open_mr') parts.push(r.sourceBranch, '→', r.targetBranch, r.title);
      if (r.action === 'update_mr') parts.push(r.stateEvent ?? '', r.title ?? '', r.description === undefined ? '' : '更新描述');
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
  progress?: { approvedCount: number; requiredCount: number }): OutboundPart[] {
  const safe = (s: string) => field(s, signingKey);
  const remaining = Math.max(0, (progress?.requiredCount ?? p.minApprovers) - (progress?.approvedCount ?? 0));
  const when = p.expiresAt.slice(0, 19).replace('T', ' ') + ' UTC';
  const instructions = !registered ? '讨论串还未登记，暂不能批准。' : !remaining ? '已收到所需批准。' :
    '还需要 ' + remaining + ' 位独立审批人。请在 ' + when + ' 前回复「同意」批准执行，或「拒绝」取消（可选填原因：拒绝 原因）。';
  const body = [
    '**预计会发生什么**\n\n' + safe(p.serviceId) + ' 将执行 ' + safe(target(p.frozenRequest)) + '。\n\n申请说明为 ' + safe(p.summary) + '。',
    '**哪些边界已锁定**\n\n范围为 ' + safe(p.resourceScope) + '，仅授权请求 ' + safe(p.requestDigest.slice(0, 16)) + ' 一次。' +
      (p.baselineDigest ? '预检摘要为 ' + safe(p.baselineDigest.slice(0, 16)) + '，现场变化就停。' : ''),
    '**还有哪些没验证**\n\n' + safe(p.unknowns) + (p.rollbackHint ? ' 申请方建议的退路为 ' + safe(p.rollbackHint) + '。' : ' 尚未提供退路。'),
    instructions,
  ];
  return [outbound.prose(body.join('\n\n')), ...requestDetails(p.frozenRequest, signingKey), ...outbound.evidence(canonical(p), signingKey)];
}

function formatReceiptOutput(output: unknown, signingKey: string): string | undefined {
  if (output === undefined) return undefined;
  let text: string;
  if (typeof output === 'string') text = sanitizeCardText(output, signingKey);
  else if (output && typeof output === 'object' && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    if (typeof rec.output === 'string') text = (rec.timedOut === true ? '[已超时]\n' : '') + sanitizeCardText(rec.output, signingKey);
    else if ('stdout' in rec || 'stderr' in rec) text = [
      rec.timedOut === true ? '[已超时]' : '',
      typeof rec.stdout === 'string' && rec.stdout ? (rec.stderr ? '[stdout]\n' : '') + sanitizeCardText(rec.stdout, signingKey) : '',
      typeof rec.stderr === 'string' && rec.stderr ? '[stderr]\n' + sanitizeCardText(rec.stderr, signingKey) : '',
      rec.truncated === true ? '[输出已截断]' : '',
    ].filter(Boolean).join('\n\n');
    else text = sanitizeCardText(JSON.stringify(redactPreview(output, signingKey), null, 2), signingKey);
  } else text = sanitizeCardText(JSON.stringify(redactPreview(output, signingKey), null, 2), signingKey);
  const normalized = text.replace(/\r\n?/g, '\n').trimEnd();
  if (!normalized) return undefined;
  const excerpt = normalized.length > MAX_RECEIPT_OUTPUT_CHARS ? normalized.slice(0, MAX_RECEIPT_OUTPUT_CHARS) + '\n…' : normalized;
  let maxBackticks = 2;
  for (const [run] of excerpt.matchAll(/`+/g)) maxBackticks = Math.max(maxBackticks, run.length);
  const fence = '`'.repeat(maxBackticks + 1);
  return fence + 'text\n' + excerpt + '\n' + fence;
}

export function renderReceiptCard(p: ActionProposal, receipt: ExecutionReceipt, signingKey: string): OutboundPart[] {
  if (p.id !== receipt.proposalId || p.effectId !== receipt.effectId || p.requestDigest !== receipt.requestDigest)
    throw Error('RECEIPT_MISMATCH');
  const detail = receipt.status === 'confirmed' && p.carrier === 'plan' ? '方案已获批准，开始按方案推进执行。'
    : receipt.status === 'stale' ? '前提已变化，原批准已失效，请重新核对现场。'
    : receipt.status === 'unknown' ? '还不能确认是否生效，请勿重发。'
    : receipt.status === 'partial' ? '只确认了部分变更，请勿整批重发。' : undefined;
  const meta = [
    receipt.exitCode !== undefined ? `exitCode=${receipt.exitCode}` : '',
    receipt.httpStatus !== undefined ? `httpStatus=${receipt.httpStatus}` : '',
  ].filter(Boolean).join(' · ');
  const lines = [
    '**' + (STATUS_LABELS[receipt.status] ?? receipt.status) + '**',
    field(p.serviceId, signingKey) + ' · ' + field(target(p.frozenRequest), signingKey) +
      (meta ? ' · ' + meta : '') + '，已确认 ' + receipt.appliedCount + ' / ' + receipt.totalCount + ' 项。',
    ...(detail ? [detail] : []),
    '记录时间为 ' + field(receipt.executedAt, signingKey) + '。',
  ];
  const outputBlock = formatReceiptOutput(receipt.output, signingKey);
  if (outputBlock) lines.push(outputBlock);
  return [outbound.prose(lines.join('\n\n')), ...outbound.evidence(canonical({ id: p.id, receipt }), signingKey)];
}
