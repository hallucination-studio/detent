import { expect, it, vi } from 'vitest';
import type { CaseRecord, RelayStore } from '../../executor/relay/store.ts';
import type { GitLabClient } from '../../gitlab/src/index.ts';
import { relayEvents } from '../gitlab/relay.ts';
import { resolveGitLabRevisionApproval } from '../executor.ts';
import { loadKeyring, loadRootOwners } from '../config.ts';

it('coalesces only matching repo, domain, SHA and terminal status watches', async () => {
  const sha = 'a'.repeat(40);
  const w = { kind: 'gitlab_pipeline', watchId: 'one', projectId: 2, targetId: '123', targetSha: sha };
  const c = { permissionDomain: 'ops', caseId: 'task', watches: [w, { ...w, watchId: 'two', targetId: 'topic' },
    { ...w, watchId: 'other', repo: 3 }, { ...w, watchId: 'old', targetSha: 'b'.repeat(40) },
    { ...w, watchId: 'not-ready', terminalStatuses: ['canceled'] }] } as unknown as CaseRecord;
  const satisfyWatch = vi.fn();
  const relay = { findCasesByWatch: async () => [c, { ...c, caseId: 'other', permissionDomain: 'other' }],
    satisfyWatch } as unknown as RelayStore;
  const events = relayEvents({ relay, permissionDomain: 'ops', client: {} as GitLabClient },
    pid => pid === 2, vi.fn(), vi.fn());
  await events.pipeline({ object_kind: 'pipeline', project: { id: 2 }, object_attributes: {
    id: 123, ref: 'topic', sha, status: 'success' } });
  expect(satisfyWatch).toHaveBeenCalledExactlyOnceWith('task', 'one', expect.objectContaining({ kind: 'WATCH_MATCH' }), ['two']);
});

it('loads keyring service metadata and root owners without resolving credentials', () => {
  const service = { id: 'git', kind: 'git', origin: 'https://code.example', readTokenEnv: 'READ_TOKEN' };
  const load = (services: unknown[]) => loadKeyring({ DETENT_KEYRING: JSON.stringify({ services }) });
  expect(load([service]).services[0]).toMatchObject(service);
  expect(() => load([service, service])).toThrow('DUPLICATE_SERVICE');
  expect(loadRootOwners({ DETENT_ROOT_OWNERS: 'im:ops, gitlab:42' })).toEqual(['im:ops', 'gitlab:42']);
});

it('requires exactly one merged revision and an independent active human approver', async () => {
  const sha = 'c'.repeat(40);
  const merged = { iid: 14, state: 'merged', author: { id: 50 }, merge_commit_sha: sha };
  const list = vi.fn().mockResolvedValueOnce([merged, merged]).mockResolvedValue([merged]);
  const approvals = vi.fn().mockResolvedValue({ approved: true,
    approved_by: [50, 11, 12, 13, 13].map(id => ({ user: { id } })) });
  const client = { listMergedMergeRequestsForCommit: list, getMergeRequestApprovals: approvals,
    humanMember: async (_: number, id: number) => id === 13 } as unknown as GitLabClient;
  expect(await resolveGitLabRevisionApproval(client, 'hub/core', sha, '11')).toBeUndefined();
  expect(approvals).not.toHaveBeenCalled();
  expect(await resolveGitLabRevisionApproval(client, 'hub/core', sha, '11')).toEqual({
    authorId: 'gitlab:50', approverIds: ['gitlab:13'], sourceSha: sha, botId: 'gitlab:11', mrIid: 14,
  });
  approvals.mockResolvedValueOnce({ approved: false, approved_by: [{ user: { id: 13 } }] });
  expect(await resolveGitLabRevisionApproval(client, 'hub/core', sha, '11')).toBeUndefined();
});
