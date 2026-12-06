import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { git } from '../src/workspace/ephemeral-sandbox.js';
import type { LiveMr } from '../src/gitlab/client.js';
import { bareProjects, mockFn } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';

const bot = { id: 9, username: 'bot', name: 'Bot' };
const user = { id: 7, username: 'dev' };
export async function setup(draft = true) {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-stage11-'));
  const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns'), GITLAB_WEBHOOK_SECRET: 'hook',
    JEV_API_KEY: 'test-secret' });
  const projects = await bareProjects(root);
  for (const id of [1, 2, 3]) await git(['branch', 'feature', 'main'], path.join(root, id + '.git'), root);
  const repo = new InMemoryDetentRepository();
  const mr = { iid: 1, target_project_id: 2, source_project_id: 2, source_branch: 'feature', target_branch: 'main',
    sha: 'head', assignees: [bot], state: 'opened' as LiveMr['state'], title: 'Review me', description: 'Update parser',
    web_url: 'https://git/org/app/-/merge_requests/1', draft, has_conflicts: true, detailed_merge_status: 'conflict',
    head_pipeline: { id: 42, status: 'failed', ref: 'feature' } } satisfies LiveMr;
  let noteId = 0;
  const create = async () => ({ id: ++noteId });
  const gitlab = { ...projects, getDeployment: mockFn(), listDeployments: mockFn(), getMergeRequestApprovals: mockFn(),
    getTag: mockFn(), listTags: mockFn(), getPipeline: mockFn(), listProjectHooks: mockFn(), getBotIdentity: () => bot, isBotUser: (id?: number, name?: string) => id === bot.id || name === bot.username,
    hasApprovalPermission: vi.fn(async (_project: number, id: number, _level?: number) => id === user.id),
    getMergeRequest: vi.fn(async () => mr), listOpenMergeRequestsByBranch: mockFn().mockResolvedValue([mr]),
    listOpenMergeRequests: mockFn(), updateMergeRequest: mockFn(), mergeMergeRequest: mockFn(),
    listMergeRequestDiffs: mockFn().mockResolvedValue([{ old_path: 'a', new_path: 'a', diff: 'test-secret' + '改'.repeat(40000) }]),
    listMergeRequestDiscussions: mockFn().mockResolvedValue([{ id: 'thread-a', notes: [{ id: 12, body: 'review test-secret',
      type: 'DiffNote', author: user, system: false, resolvable: true, resolved: false, position: { new_path: 'tracked', new_line: 7 } }] }]),
    listPipelines: mockFn().mockResolvedValue([mr.head_pipeline]), getPipelineJobs: mockFn().mockResolvedValue([{ id: 33, name: 'lint', status: 'failed' }]),
    getRepositoryFile: mockFn().mockResolvedValue(null), createIssue: mockFn().mockResolvedValue({ iid: 12, title: 'Branch failure' }),
    createCommitComment: mockFn(), createIssueNote: vi.fn(create), updateIssueNote: mockFn(), getIssue: mockFn(),
    syncIssueStatusLabel: mockFn(), createMergeRequestNote: vi.fn(create), updateMergeRequestNote: mockFn(),
    createMergeRequestDiscussionNote: vi.fn(create), updateMergeRequestDiscussionNote: mockFn() };
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return { root, config, repo, mr, gitlab };
}
