import { logError, type DecisionClient, type DecisionQuestion } from '@detent/core';

const deny = (reason: string) => ({ ok: false as const, reason });
export function validatePlaybookPath(playbookPath: string) {
  if (!playbookPath || playbookPath.startsWith('/') || /[^\w./-]/.test(playbookPath) ||
      playbookPath.split('/').includes('..') || !/\.ya?ml$/.test(playbookPath))
    return deny('Playbook 必须是仓库内的相对 .yml 或 .yaml 文件路径');
  return { ok: true as const };
}

const effects = { pure_readonly: '纯只读诊断', read_sensitive_secret: '读取敏感凭据或密钥',
  state_mutating: '更改文件、服务或系统状态', ambiguous: '无法确定影响' };

const checks = {
  effect: { type: 'choice', criteria: effects },
  zero_side_effect: { type: 'noul', criteria: {
    true: '纯只读诊断，无任何写入、状态变更或凭据泄露', false: '存在写入、状态变更、凭据读取或高危风险',
  } },
  impact: { type: 'score', criteria: ['0: 纯只读诊断，零影响', '1: 轻微只读负载，无状态变更',
    '2: 读取敏感凭据或改变服务/文件状态', '3: 高危破坏、提权或不可逆操作'] },
} satisfies Record<string, DecisionQuestion>;

export async function validateShellCommands(commands: readonly string[], decision?: DecisionClient) {
  if (!Array.isArray(commands) || !commands.length || commands.length > 10) return deny('每次巡检必须传入 1 至 10 条命令');
  for (const cmd of commands) {
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 512 || /[\r\n\0]/.test(cmd))
      return deny('巡检命令必须为非空单行字符串，最多 512 字符且不得包含 NUL');
  }
  if (!decision) return deny('只读巡检未配置 Jev');
  const single = commands.length === 1;
  const suffix = (index: number) => single ? '' : '_' + index;
  const questions: Record<string, DecisionQuestion> = {};
  for (const index of commands.keys()) {
    const instructions = single ? '评估 command' : '单独评估 commands[' + index + ']';
    for (const [key, check] of Object.entries(checks))
      questions[key + suffix(index)] = { ...check, instructions };
  }
  try {
    const answers = await decision.decide({ surface: 'remote_jumpserver_readonly_inspect',
      ...(single ? { command: commands[0] } : { commands }) }, questions);
    for (const index of commands.keys()) {
      const id = suffix(index);
      const effect = answers['effect' + id], safety = answers['zero_side_effect' + id], impact = answers['impact' + id];
      if (effect?.type !== 'choice' || effect.choice !== 'pure_readonly' ||
          safety?.type !== 'noul' || !(safety.noul >= 0.75 && safety.noul <= 1) ||
          impact?.type !== 'score' || !(impact.score >= 0 && impact.score <= 1.35))
        return deny('第 ' + (index + 1) + ' 条命令未通过只读巡检风控');
    }
  } catch (error) {
    return deny('只读巡检 Jev 评估失败：' + logError('jumpserver-guard', error));
  }
  return { ok: true as const, commands };
}

export function buildBatchShellScript(commands: readonly string[]) {
  if (commands.length === 1) return commands[0];
  const lines = ['set +e', 'detent_status=0'];
  for (const [index, cmd] of commands.entries()) {
    const quoted = "'" + cmd.replaceAll("'", "'\\''") + "'";
    lines.push(`printf '=== [%d/%d] %s ===\\n' ${index + 1} ${commands.length} ${quoted}`,
      '(', cmd, ')', 'detent_rc=$?', '[ "$detent_rc" -eq 0 ] || detent_status=$detent_rc', `printf '[rc=%d]\\n' "$detent_rc"`);
  }
  return [...lines, 'exit "$detent_status"'].join('\n');
}
