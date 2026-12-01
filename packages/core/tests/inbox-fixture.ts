import path from 'node:path';
import { vi } from 'vitest';
import { loadConfig, SessionOrchestrator, type TurnInput } from '../src/index.js';
import { bareProjects, mockFn } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';

export async function setup(root: string) {
  const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns'), JEV_API_KEY: 'private-key' });
  const repo = new InMemoryDetentRepository();
  const gitlab = { ...await bareProjects(root), createIssueNote: vi.fn(async () => ({ id: 3 })),
    updateIssueNote: mockFn(), syncIssueStatusLabel: mockFn(), getIssue: mockFn(), hasApprovalPermission: mockFn() };
  const run = vi.fn<((t: TurnInput) => Promise<string>)>().mockResolvedValue('done');
  const pod = new SessionOrchestrator(config, repo, gitlab, { run });
  const other = new SessionOrchestrator({ ...config, podId: 'other' }, repo, gitlab, { run });
  return { config, repo, gitlab, run, pod, other };
}
