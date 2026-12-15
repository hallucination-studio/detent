import type { AggregateReceipt, ItemException as ItemExceptionRecord } from '../../clearinghouse/src/index.js';
import type { VerificationReport } from './oracles.js';

const cell = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/[\r\n]+/g, ' ').replace(/\|/g, '&#124;').replace(/@/g, '&#64;');

export function renderApprovalCard(report: VerificationReport) {
  if (!report.passed) return '';
  const { negativeProof: proof, egressSummary, boundarySamples, diff } = report;
  return [
    '### 已实现的预期变化',
    `${report.shortApprovalCode} · ${report.verificationDepth} · 孪生捕获 ${egressSummary.requests} 次作用，覆盖 ${egressSummary.uniqueTargets} 个对象。验证器自检 ${report.verifierMutationScore}。`,
    '观测到变化的维度 ' + (Object.entries(diff).filter(([,s]) => s === 'changed').map(([k]) => k).join('、') || '无'),
    '### 已证实保持不变的负向范围',
    `窗口外 ${proof.outsideWindow} 个，规则排除 ${proof.excluded} 个，未触碰 ${proof.untouched} 个，越界请求 ${proof.unauthorizedRequests} 次。`,
    '### 尚未验证的未知项', ...report.unknowns.map(u => '- ' + cell(u)),
    '', '| 边界 | 基线 | 预期结果 | 依据 |', '|---|---|---|---|',
    ...boundarySamples.map(s => `| ${s.included ? '纳入' : '排除'} | ${cell(s.before)} | ${cell(s.after)} | ${cell(s.reason)} |`),
    '', '<details><summary>冻结摘要</summary>', '',
    '变更 ' + report.changeDigest, '', '授权对象 ' + report.authorizedTargetsDigest,
    '', '出站捕获 ' + egressSummary.captureDigest, '', '</details>',
  ].join('\n');
}

export function projectReceiptException(exception: ItemExceptionRecord) {
  const { seq, targetRef, attemptId, kind, reasonCode, detail, signature } = exception;
  return { seq, targetRef, attemptId, kind, reasonCode, detail, signature };
}

export function renderReceiptCard(receipt: AggregateReceipt) {
  const exceptions = receipt.exceptions.map(projectReceiptException);
  const c = receipt.coverage;
  return [
    '### ' + (receipt.settled ? '已结清' : '待对账'),
    `预期 ${receipt.expected}，已确认 ${receipt.confirmed}，未结清 ${receipt.pending}。`,
    ...(c ? [`覆盖证明：${c.complete ? '完整覆盖' : '未完整覆盖'} · 本次确认 ${c.confirmedHere}，历史复核 ${c.verifiedPrior}，残余 ${c.remainder}，未覆盖 ${c.uncovered}。`] : []),
    '脱敏引用仅用于审计定位和对账关联，不提供原始身份反查；原始身份由获授权的资源所有者查询。',
    '', '| 脱敏对象 | 尝试 | 结果 | 原因码 | 说明 |', '|---|---|---|---|---|',
    ...exceptions.map(e =>
      '| ' + [e.targetRef, e.attemptId, e.kind, e.reasonCode, e.detail].map(cell).join(' | ') + ' |'),
    '', '<details><summary>签名及检查点</summary>', '',
    ...exceptions.map(e => '异常签名 ' + e.seq + ' · ' + cell(e.attemptId) + ' · ' + cell(e.signature)),
    '回执摘要 ' + receipt.signedReceipts.digest, '', '汇总签名 ' + receipt.signature,
    ...(c ? ['', '覆盖摘要 ' + c.evidenceDigest, '', '覆盖签名 ' + c.signature] : []),
    '', '检查点 ' + receipt.checkpointDigest, '', '检查点签名 ' + receipt.checkpointSignature, '', '</details>',
  ].join('\n');
}
