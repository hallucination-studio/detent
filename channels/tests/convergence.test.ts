import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createGitSignatureRevisionVerifier, signedInteractionApprovalVerifier, signInteractionPayload } from '../approvals.ts';
import { createArtifactHistorySync, createRepoRemoteResolver } from '../config.ts';
import { proposal } from './fixtures.ts';
import { ArtifactStore } from '../../executor/artifact-store.ts';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('verifies signed-interaction approvals, SSH-signed hub commits, ArtifactStore historySync, repo remotes', async () => {
  const secret = 'interaction-secret-' + randomUUID();
  const baseProposal = proposal({
    id: 'D-ABCDEF12',
    owner: { channel: 'im', permissionDomain: 'ops', projectId: 'ws1', topic: 'thread/t1', threadScope: 't1', speakerId: 'alice', audience: 'internal', internal: false },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const verifier = signedInteractionApprovalVerifier({
    signingSecret: secret,
    botId: 'bot',
    verifyApprover: async ({ approverId }) => approverId === 'alice',
  });
  const boundAt = Date.now() - 5000;
  const signed = signInteractionPayload({
    interactionId: 'int-1', proposalId: 'D-ABCDEF12', approverId: 'alice', decision: 'approve',
    timestamp: new Date().toISOString(), workspaceId: 'ws1', threadId: 't1',
  }, secret);
  const ok = await verifier.verify({
    proposal: baseProposal, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(signed), challengeDigest: 'dig-1',
  });
  expect(ok).toEqual({ challengeDigest: 'dig-1', approverId: 'im:alice', approved: true, assurance: 'signed-interaction' });
  await expect(verifier.verify({
    proposal: baseProposal, thread: { id: 't1', root: 0, boundAt },
    source: JSON.stringify({ ...signed, approverId: 'mallory' }), challengeDigest: 'dig-1',
  })).rejects.toThrow('UNVERIFIED_DECISION');
  await expect(verifier.verify({
    proposal: baseProposal, thread: { id: 'other', root: 0, boundAt },
    source: JSON.stringify(signed), challengeDigest: 'dig-1',
  })).rejects.toThrow('WRONG_TARGET');
  const bobSigned = signInteractionPayload({
    interactionId: 'int-2', proposalId: 'D-ABCDEF12', approverId: 'bob', decision: 'approve',
    timestamp: new Date().toISOString(), workspaceId: 'ws1', threadId: 't1',
  }, secret);
  await expect(verifier.verify({
    proposal: baseProposal, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(bobSigned), challengeDigest: 'dig-1',
  })).rejects.toThrow('INELIGIBLE');
  // Spoofed cross-channel identity prefix must fail closed.
  const spoofPrefixVerifier = signedInteractionApprovalVerifier({
    signingSecret: secret,
    verifyApprover: async () => true,
  });
  const spoofSigned = signInteractionPayload({
    interactionId: 'int-3', proposalId: 'D-ABCDEF12', approverId: 'gitlab:alice', decision: 'approve',
    timestamp: new Date().toISOString(), workspaceId: 'ws1', threadId: 't1',
  }, secret);
  await expect(spoofPrefixVerifier.verify({
    proposal: baseProposal, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(spoofSigned), challengeDigest: 'dig-1',
  })).rejects.toThrow('INELIGIBLE');

  // Real SSH-signed commit verification via ssh-keygen + allowed_signers.
  const gitDir = makeTempDir('hub-ssh-sign-');
  const keyPath = join(gitDir, 'alice_ed25519');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q']);
  const pubKey = readFileSync(keyPath + '.pub', 'utf8').trim();
  const allowedSignersFile = join(gitDir, 'allowed_signers');
  writeFileSync(allowedSignersFile, `alice@example.invalid ${pubKey}\n`);
  const repoDir = join(gitDir, 'repo');
  mkdirSync(repoDir);
  const gitEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: gitDir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  execFileSync('git', ['init', '-b', 'main', repoDir], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'alice@example.invalid'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Alice'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'gpg.format', 'ssh'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'user.signingkey', keyPath], { env: gitEnv });
  writeFileSync(join(repoDir, 'README.md'), 'signed hub');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'commit', '-S', '-m', 'signed init'], { env: gitEnv });
  const signedSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: gitEnv }).trim();
  const revVerifier = createGitSignatureRevisionVerifier({
    allowedSignersFile,
    keyOwnerMap: { 'alice@example.invalid': 'im:alice' },
  });
  expect(await revVerifier.verify({ repoPath: repoDir, revision: signedSha, rootOwners: ['im:alice'] }))
    .toBeUndefined();
  expect(await revVerifier.verify({ repoPath: repoDir, revision: signedSha, rootOwners: ['im:bob'] }))
    .toBeUndefined();
  expect(await revVerifier.verify({ repoPath: repoDir, revision: signedSha, rootOwners: [] }))
    .toBeUndefined();

  // Cross-pod ArtifactStore historySync round-trip.
  const store = new ArtifactStore(makeTempDir('history-artifacts-'));
  const cursorMap = new Map<string, string>();
  const sync = createArtifactHistorySync(store, {
    getCursor: async k => cursorMap.get(k),
    setCursor: async (k, v) => { cursorMap.set(k, v); },
  }, 'ops', 'gitlab');
  const srcHist = makeTempDir('hist-src-');
  mkdirSync(join(srcHist, 'sessions'), { recursive: true });
  mkdirSync(join(srcHist, 'rooms'), { recursive: true });
  writeFileSync(join(srcHist, 'sessions/s1.jsonl'), '{"type":"msg","text":"remember"}\n');
  writeFileSync(join(srcHist, 'rooms/todo.json'), '["step-1"]');
  await sync.save('sess-1', srcHist);
  const dstHist = makeTempDir('hist-dst-');
  await sync.load('sess-1', dstHist);
  expect(readFileSync(join(dstHist, 'sessions/s1.jsonl'), 'utf8')).toContain('remember');
  expect(readFileSync(join(dstHist, 'rooms/todo.json'), 'utf8')).toBe('["step-1"]');
  // Symlink inside nested history dir must be rejected on restore.
  const evilHist = makeTempDir('hist-evil-');
  mkdirSync(join(evilHist, 'sessions'), { recursive: true });
  const targetFile = join(makeTempDir('hist-outside-'), 'victim.txt');
  writeFileSync(targetFile, 'intact');
  symlinkSync(targetFile, join(evilHist, 'sessions/s1.jsonl'));
  await expect(sync.load('sess-1', evilHist)).rejects.toThrow('UNSAFE_HISTORY_SYMLINK');
  expect(readFileSync(targetFile, 'utf8')).toBe('intact');

  // resolveRepoRemote supports both org/repo slugs and numeric IDs, and never leaks readToken to other origins or file://.
  const resolver = createRepoRemoteResolver({
    baseUrl: 'https://git.example/api/v4',
    readToken: 'tok',
    lookupProject: async pid => pid === 42 ? { pathWithNamespace: 'team/order-api', defaultBranch: 'main' } : undefined,
  });
  expect(await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 'org/service', defaultBranch: 'main' }))
    .toMatchObject({ remoteUrl: 'https://git.example/org/service.git', readToken: 'tok' });
  expect(await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 42, defaultBranch: 'main' }))
    .toMatchObject({ remoteUrl: 'https://git.example/team/order-api.git', readToken: 'tok' });
  expect((await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 'x', remoteUrl: 'https://evil.example/a/b.git', defaultBranch: 'main' }))?.readToken)
    .toBeUndefined();
  expect((await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 'file:///tmp/local.git', defaultBranch: 'main' }))?.readToken)
    .toBeUndefined();
});
