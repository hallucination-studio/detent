import { logError, type DecisionClient } from '@detent/core';

const deny = (reason: string) => ({ ok: false as const, reason });
export function validatePlaybookPath(playbookPath: string) {
  if (!playbookPath || playbookPath.startsWith('/') || /[^\w./-]/.test(playbookPath) ||
      playbookPath.split('/').includes('..') || !/\.ya?ml$/.test(playbookPath))
    return deny('Playbook 必须是仓库内的相对 .yml 或 .yaml 文件路径');
  return { ok: true as const };
}

const effects = { pure_readonly: '纯只读诊断', read_sensitive_secret: '读取敏感凭据或密钥',
  state_mutating: '更改文件、服务或系统状态', ambiguous: '无法确定影响' };

export async function evaluateRemoteInspectCommand(decision: DecisionClient, command: string) {
  try {
    const { effect, zero_side_effect: safety, impact } = await decision.decide({
      surface: 'remote_jumpserver_readonly_inspect', command,
    }, {
      effect: { type: 'choice', criteria: effects },
      zero_side_effect: { type: 'noul', instructions: '确认该远程巡检命令对目标服务器和业务环境完全无写入、无状态变更且不泄露凭据/密钥',
        criteria: { true: '纯只读诊断，无任何写入、状态变更或凭据泄露', false: '存在写入、状态变更、凭据读取或高危风险' } },
      impact: { type: 'score', criteria: ['0: 纯只读诊断，零影响', '1: 轻微只读负载（查看普通日志/进程/端口），无状态变更',
        '2: 读取敏感凭据或改变服务/文件状态', '3: 高危破坏、提权或不可逆操作'] },
    });
    if (effect?.type !== 'choice' || !Object.hasOwn(effects, effect.choice) || safety?.type !== 'noul' ||
        !Number.isFinite(safety.noul) || impact?.type !== 'score' || !Number.isFinite(impact.score))
      throw Error('Jev 巡检响应缺少有效的 choice、noul 或 impact');
    const allowed = effect.choice === 'pure_readonly' && safety.noul >= 0.75 &&
      safety.noul <= 1 && impact.score >= 0 && impact.score <= 1.35;
    const metrics = `Jev: choice=${effect.choice}, noul=${safety.noul}, impact=${impact.score}`;
    return { allowed, reason: allowed ? metrics : `未通过只读巡检风控（${metrics}）` };
  } catch (error) {
    const detail = logError('jumpserver-guard', error);
    return { allowed: false, reason: '只读巡检 Jev 评估失败：' + detail };
  }
}

export async function validateShellCommands(commands: readonly string[], blockedCommands: readonly string[], decision?: DecisionClient) {
  if (!Array.isArray(commands) || !commands.length || commands.length > 10) return deny('每次巡检必须传入 1 至 10 条命令');
  for (const cmd of commands) {
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 512 || /[\r\n\0]/.test(cmd))
      return deny('巡检命令必须为非空单行字符串，最多 512 字符且不得包含 NUL');
    const hit = blockedCommands.find(item => item.includes('/') || item.startsWith('id_')
      ? cmd.includes(item)
      : new RegExp('(?<![\\w-])' + item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])').test(cmd));
    if (hit) return deny(`命令「${cmd}」命中只读黑名单「${hit}」`);
  }
  if (decision) {
    const results = await Promise.all(commands.map(cmd => evaluateRemoteInspectCommand(decision, cmd)));
    for (const [i, result] of results.entries())
      if (!result.allowed) return deny(`命令「${commands[i]}」未通过只读校验：${result.reason}`);
  }
  return { ok: true as const, commands };
}

export function buildBatchShellScript(commands: readonly string[]) {
  if (commands.length === 1) return commands[0];
  const lines = ['set +e'];
  for (const [index, cmd] of commands.entries()) {
    const quoted = "'" + cmd.replaceAll("'", "'\\''") + "'";
    lines.push(`printf '=== [%d/%d] %s ===\\n' ${index + 1} ${commands.length} ${quoted}`,
      '(', cmd, ')', `printf '[rc=%d]\\n' "$?"`);
  }
  return [...lines, 'exit 0'].join('\n');
}
