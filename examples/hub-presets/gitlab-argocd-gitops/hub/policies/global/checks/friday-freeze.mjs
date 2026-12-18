export default function check({ timestampIso }) {
  const day = new Date(timestampIso).getUTCDay();
  if (!Number.isInteger(day)) return { verdict: 'refuse', reason: '无法核对执行时间。' };
  return day === 5 ? { verdict: 'require', minDistinctApprovers: 2, reason: '周五（UTC）需两位负责人独立确认。' }
    : { verdict: 'pass' };
}
