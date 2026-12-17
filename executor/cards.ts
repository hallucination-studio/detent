import { outbound, type OutboundPart } from '../gitlab/src/index.ts';
import type { PreparedChange, Result } from './change.ts';
import { canonical } from './seal.ts';

const literal = (value: string) => value.replace(/[`*<>\r\n\[\]\\]/g, ' ');
export function renderApprovalCard(c: PreparedChange, registered: boolean, key: string, progress?: { approvedCount: number; requiredCount: number }): OutboundPart[] {
  const rule = c.condition;
  const deadline = c.expiresAt.slice(0, 19).replace('T', ' ') + ' UTC';
  const where = c.owner.channel === 'cli' ? '在当前终端' : '在这条讨论里';
  const condition = rule ? '仅当 ' + rule.source + ' 从授权后连续 ' + rule.windows + ' 个完整窗口都高于 ' +
    rule.threshold + '，才退回固定锚点一次。每窗 ' + rule.windowMs / 1000 + ' 秒，须有 ' + rule.samples + ' 个样本。' : '';
  const decision = registered ? '确认执行 ' + c.operation + '，请在 ' + deadline + ' 前' + where +
    '单独回复 `同意 ' + c.id + '`。' : '正在核对讨论串，暂不能批准。';
  const raw = canonical(c.steps?.map(s => s.payload) ?? c.payload);
  const rows = c.steps?.map((s, i) => '| Step ' + (i + 1) + ' · ' + s.target + ' | ' + s.operation + ' · ' +
    literal(s.impact).replaceAll('|', '｜') + ' | ' + literal(s.expectedVersion).replaceAll('|', '｜') + ' |');
  const table = rows ? '\n\n| 步骤与目标 | 操作与影响 | 锁定版本 |\n| --- | --- | --- |\n' + rows.join('\n') : '';
  const required = progress?.requiredCount ?? c.minApprovers ?? 1;
  const count = progress?.approvedCount ?? 0;
  const preview = Buffer.byteLength(raw) <= 48 * 1024 ? '冻结内容（敏感值已隐藏）\n\n~~~json\n' + raw + '\n~~~'
    : '冻结内容较大。本卡仅列出路径和签名，请按编号核对执行端保存的完整变更后再决定。';
  const facts = [
    '**预计会发生什么**\n\n' + c.target + ' · ' + c.operation + '。' + literal(c.impact) + condition + table,
    '**哪些边界已锁定**\n\n只允许这个目标和这份内容，最多 ' + c.units + ' 项。其他目标没有授权。基线 ' +
      literal(c.expectedVersion.slice(0, 16)) + ' 或保护状态变化就停。',
    '**还有哪些没验证**\n\n' + literal(c.unknowns) + '。业务恢复还要独立复查。已核实的止血或退路是' + literal(c.stop) + '。',
    decision + (registered && required > 1 ? '\n\n已有 ' + count + ' 人同意，还差 ' + (required - count) + ' 位独立审批人。' : ''),
    preview,
  ];
  return [outbound.prose(facts.join('\n\n')), ...outbound.evidence(canonical(c), key)];
}

export function renderReceiptCard(c: PreparedChange, result: Result, key: string): OutboundPart[] {
  const { execution, receipt, delivery } = result;
  const candidate = c.payload && typeof c.payload === 'object' && 'createBranch' in c.payload &&
    'openRequestAgainst' in c.payload && 'merge' in c.payload && c.payload.merge === false;
  const summary = {
    waiting: '已取得条件授权，尚未满足全部条件，没有发出请求。观察截止到 ' +
      c.expiresAt.slice(0, 19).replace('T', ' ') + ' UTC。',
    confirmed: candidate ? delivery === 'done' ? '**已核实合并请求。** 执行端没有合入代码，业务状态仍需独立复查。' :
      '**已提出候选，交付未完成。** 尚未核实合并请求的当前状态。' :
      delivery === 'done' ? '**执行成功，独立复查已确认业务恢复。**' :
        '**执行成功，交付未完成**。独立复查还不能确认业务恢复。',
    stale: '前提发生变化，原批准已失效。请重新核对现场和预览。',
    failed: receipt ? '目标已明确拒绝，确认没有生效。' : '本次未取得发送资格，没有发出请求。请先核对预算和已有尝试。',
    partial: '只有部分变更已确认，剩余部分待查证。请勿整批重发。',
    unknown: '**还不能确认是否生效，请勿重发。** 先按原编号查证目标回执。',
  }[execution];
  const count = receipt ? '已确认生效 ' + receipt.appliedCount + ' / ' + receipt.totalCount + ' 项。' : '';
  const advance = receipt?.evidenceSummary.startsWith('CONCURRENT_TARGET_ADVANCE:') ?
    '合并时目标分支已前移，实际第一父提交为 ' + receipt.evidenceSummary.split(':')[1].slice(0, 12) + '。请复核合并结果。' : '';
  const body = summary + advance + '\n\n' + c.target + ' · ' + c.operation + '。' + count + '复查请单独输入 `查证 ' + c.id + '`。';
  return [outbound.prose(body), ...outbound.evidence(canonical({ id: c.id, result }), key)];
}
