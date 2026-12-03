import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { loadConfig, type DecisionClient } from '@detent/core';
import { bareProjects, mockFn } from '../../core/tests/bare-projects.js';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { loadDeliveryConfig, type JumpServerClient } from '../src/index.js';

export const inspectionDecision: DecisionClient = { provider: 'custom', threshold: 0.9, decide: async () => ({
  effect: { type: 'choice', choice: 'pure_readonly' }, zero_side_effect: { type: 'noul', noul: 1 }, impact: { type: 'score', score: 0 },
}) };
export const hub = { id: 1 };
export const issue = { id: 1088, iid: 88, title: 'Reload nginx', description: 'Verify web01', state: 'opened' as const, action: 'open' };
export const developer = { id: 7, username: 'dev' };
export const maintainer = { id: 8, username: 'sre' };
export const hubUsers = {
  version: 1,
  users: [
    { id: 'ops', roles: ['prod_approver'], gitlab: { username: maintainer.username } },
    { id: 'engineer', gitlab: { username: developer.username } },
    { id: 'retired', active: false, roles: ['prod_approver'], gitlab: { username: 'former' } },
  ],
  groups: { team: ['engineer', 'retired'] },
};
export const opened = { object_kind: 'issue' as const, project: hub, user: developer, object_attributes: issue };

export async function deliveryFixture(labels: string[]) {
  const root = await mkdtemp('/tmp/detent-stage4-');
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'fixture-webhook-key', EPHEMERAL_ROOT: path.join(root, 'turns') });
  const repo = new InMemoryDetentRepository();
  const notes: string[] = [];
  const gitlab = {
    ...await bareProjects(root), getMergeRequest: vi.fn<(project: number, iid: number) => Promise<{ iid: number; title: string; web_url: string; source_branch: string; target_branch: string; source_project_id: number; target_project_id: number; state: 'opened' | 'merged'; description: string | null; merge_commit_sha?: string }>>(), isBotUser: () => false,
    listRepositoryTree: async (_project: number, dir: string) => dir === 'skills' ? ['audit', 'env-change', 'release'].map(id =>
      ({ id, name: 'SKILL.md', type: 'blob' as const, path: 'skills/' + id + '/SKILL.md' })) : [],
    getRepositoryFile: async (_project: number, file: string) => file === 'users.json' ? JSON.stringify(hubUsers) : ['capabilities.json', '.claude/settings.json'].includes(file) ? null :
      readFile(new URL('../../../examples/hub-workspace/' + file, import.meta.url), 'utf8'),
    getIssue: vi.fn(async (_project: number, _iid: number) => ({ ...issue, labels })),
    hasApprovalPermission: vi.fn(async (_project: number, user: number, minimum = 30) =>
      (user === maintainer.id ? 40 : user === developer.id ? 30 : 0) >= minimum),
    createIssueNote: async (_project: number, _iid: number, body: string) => ({ id: notes.push(body) }),
    updateIssueNote: async (_project: number, _iid: number, id: number, body: string) => { notes[id - 1] = body; },
    syncIssueStatusLabel: mockFn(),
  };
  const client: JumpServerClient = {
    listAssets: vi.fn<JumpServerClient['listAssets']>().mockResolvedValue([{ id: 'web01', name: 'web01', address: '192.0.2.1' }]),
    runShell: vi.fn<JumpServerClient['runShell']>().mockResolvedValue({
      jobId: 'inspect', jobUrl: 'https://jms.test/inspect', status: 'SUCCESS', outputSummary: 'active',
    }),
    runAnsibleJob: vi.fn<JumpServerClient['runAnsibleJob']>().mockResolvedValue({
      jobId: 'job-88', jobUrl: 'https://jms.test/job-88', status: 'PENDING',
    }),
    getJobResult: vi.fn<JumpServerClient['getJobResult']>().mockResolvedValue({
      jobId: 'job-88', jobUrl: 'https://jms.test/job-88', status: 'SUCCESS', outputSummary: 'nginx reloaded',
    }),
  };
  return { root, config, repo, gitlab, notes, client, deliveryConfig: loadDeliveryConfig({ JUMPSERVER_READONLY_ACCOUNT: 'audit' }) };
}
