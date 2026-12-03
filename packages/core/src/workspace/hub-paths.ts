export function isHubPathSegment(value: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
}

export const hubGovernancePaths = ['AGENTS.md', 'AGENT.md', 'CLAUDE.md', 'agents', 'skills', 'events.json', 'capabilities.json', 'users.json', 'notify.json', 'workflows'];
const governanceNames = new Set(hubGovernancePaths.map(name => name.toLowerCase()));

export function isHubScopePath(relativePath: string) {
  return governanceNames.has(relativePath.toLowerCase().split('/', 1)[0]);
}

export function protectedRepositoryPath(relativePath: string, hubRoot: boolean) {
  return (hubRoot && isHubScopePath(relativePath)) ||
    relativePath.toLowerCase().split('/').some(part => ['.git', '.agent', '.claude', '.mcp.json'].includes(part));
}
