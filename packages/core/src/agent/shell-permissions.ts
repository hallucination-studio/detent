// Exact local commands only. Arguments and compound shell expressions go through the request hook.
export const localDevCommands = [
  'pwd', 'ls', 'git status', 'git status --short', 'git diff', 'git diff --stat', 'git diff --check', 'npm test', 'npm run test',
  'npm run build', 'npm run check', 'npm run lint', 'npm run typecheck', 'npm run deadcode',
  'pnpm test', 'yarn test', 'cargo test', 'go test ./...', 'pytest', 'vitest run', 'npx vitest run', 'npx --no-install vitest run',
];

export function shellApprovalReason(command: string) {
  // Include nested commands, quoted SQL, absolute executable paths and split/long rm flags.
  const joined = command.replace(/\\\r?\n/g, '');
  const text = joined.replace(/['"\\]/g, '');
  const destructive = /\b(?:rm|rmdir|mkfs(?:\.\w+)?|dd|shutdown|reboot|poweroff|halt|kill|killall|pkill|drop|truncate|delete)\b/i.exec(text);
  if (destructive) return '命中高危操作 ' + destructive[0] + '，可能删除数据、中断进程或服务';
  // Interpreters can execute inline code, scripts or stdin. Their arguments alone cannot establish the effect.
  const interpreter = /(?:^|[\s/;&|(<])(?:(?:python|pypy|perl|ruby|php|lua)(?:\d+(?:\.\d+)*)?|node(?:js)?|deno|bun|bash|dash|ash|[kzc]?sh|fish|pwsh|powershell|[gmn]?awk|osascript|eval|exec|source|xargs|parallel)(?=$|[\s;&|()<>])/i.test(text);
  const indirect = /(?:^|[;&|(\n])\s*\.\s|(?:^|\s)-(?:exec|ok)(?:dir)?\b/.test(text);
  // A wrapper or shell keyword can move the executable past the first word.
  // Only exempt simple commands whose expanded arguments are data.
  const unquoted = joined.replace(/'[^'\n]*'|"(?:\\.|[^"\\\n])*"|\\./g, '_');
  const expansion = unquoted.split(/[;&|\n]/).some(part => /[*?{\[]|[+@!]\(/.test(part) &&
    !/^\s*(?:ls|cat|echo|printf|grep|wc|git\s+(?:diff|status|ls-files))\s+[^()]*$/.test(part));
  const dynamic = /[`$]/.test(text) || /(?:^|[;&|\n])\s*(?:\.\.?\/|[^\s;&|]+\.(?:sh|py|rb|pl|js)\b)/i.test(text);
  if (interpreter || indirect || dynamic || expansion)
    return '间接执行命令或脚本，需人工核验实际操作';
  for (const part of text.split(/[;&|\n]/)) {
    if (/\b(?:systemctl|service)\b/i.test(part) && /\b(?:start|stop|restart|reload|enable|disable|mask)\b/i.test(part))
      return '命中系统服务状态变更规则';
    if (/\bkubectl\b/i.test(part) && /\b(?:apply|patch|scale|rollout|replace|drain|exec)\b/i.test(part))
      return '命中 Kubernetes 集群变更或容器命令规则';
    if (/\bhelm\b/i.test(part) && /\b(?:install|upgrade|uninstall|rollback)\b/i.test(part))
      return '命中 Helm 部署变更规则';
  }
}

export function requiresShellApproval(command: string) {
  return !!shellApprovalReason(command);
}
