import path from 'node:path';

export function isHubPathSegment(value: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
}

export const hubGovernancePaths = ['AGENT.md', 'agents', 'skills', 'events.json', 'capabilities.json', 'users.json', 'notify.json', 'workflows'];
const governanceNames = new Set(hubGovernancePaths.map(name => name.toLowerCase()));

export function isHubScopePath(relativePath: string) {
  return governanceNames.has(relativePath.toLowerCase().split(path.sep, 1)[0]);
}
