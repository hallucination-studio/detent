export function isHubPathSegment(value: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
}

export const hubGovernancePaths = ['AGENTS.md', 'AGENT.md', 'CLAUDE.md', '.detent-template-baseline.json', 'agents', 'skills', 'capabilities.json', 'users.json', 'notify.json', 'workflows'];
const governanceNames = new Set(hubGovernancePaths.map(name => name.toLowerCase()));

export function isHubScopePath(relativePath: string) {
  return governanceNames.has(relativePath.toLowerCase().split('/', 1)[0]);
}

export function protectedRepositoryPath(relativePath: string, hubRoot: boolean) {
  return (hubRoot && isHubScopePath(relativePath)) ||
    relativePath.toLowerCase().split('/').some(part => ['.git', '.agent', '.claude', '.mcp.json'].includes(part));
}

export function hasCompleteMergePaths(count: string | undefined | null, diffs: readonly unknown[]) {
  return !!count && /^\d+$/.test(count) && Number(count) === diffs.length;
}

export function hasUnsafeMergePaths(diffs: readonly { old_path: string; new_path: string }[]) {
  const productionPath = /(^|[/._-])prod(uction)?([/._-]|$)/i;
  return !diffs.length || diffs.some(({ old_path, new_path }) =>
    [old_path, new_path].some(path => !path || productionPath.test(path)));
}
