import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createGitSignatureRevisionVerifier, signedInteractionApprovalVerifier, signInteractionPayload } from '../approvals.ts';
import { createArtifactHistorySync, createGovernanceRepoAccessCheck, createKeyringRepoResolver, createRepoRemoteResolver } from '../config.ts';
import { createRoutedAuthority } from '../../executor/main.ts';
import { hubGovernanceSchema, type Authority } from '../../executor/contracts.ts';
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

it('routes native and unattended approvals by the owner and bound thread with no verifier fallback', async () => {
  const gitlab = vi.fn<Authority>().mockResolvedValue('gitlab:1');
  const im = vi.fn<Authority>().mockResolvedValue('im:2');
  const cli = vi.fn<Authority>().mockResolvedValue('cli:3');
  const routes = { gitlab, im: { channel: 'chat', authority: im }, cli };
  const verify = createRoutedAuthority(routes);
  const room = (channel: string) => proposal({ owner: { ...proposal().owner, channel } });
  const local = { id: 'thread', root: 0, boundAt: 42 };
  const bound = { ...local, approvalLocation: { projectId: 1, topic: { kind: 'issue', iid: 2 } } };
  expect(await verify(room('gitlab'), local, 'source')).toBe('gitlab:1');
  expect(await verify(room('cli'), local, 'source')).toBe('cli:3');
  const chat = room('chat');
  expect(await verify(chat, local, 'signed', 'redelivery')).toBe('im:2');
  expect(im).toHaveBeenCalledWith(chat, local, 'signed', 'redelivery');
  for (const channel of ['schedule', 'webhook']) {
    const p = room(channel);
    expect(await verify(p, bound, 'source')).toBe('gitlab:1');
    expect(await verify(p, local, 'source')).toBe('im:2');
    expect(await verify(p, { ...local, root: 7 }, 'source')).toBe('gitlab:1');
    await expect(createRoutedAuthority({ im: routes.im })(p, bound, 'source')).rejects.toThrow('UNSUPPORTED_AUTHORITY_CHANNEL');
  }
  await expect(verify(room('unknown'), local, 'source')).rejects.toThrow('UNSUPPORTED_AUTHORITY_CHANNEL');
  await expect(createRoutedAuthority({ gitlab })(room('cli'), local, 'source')).rejects.toThrow('UNSUPPORTED_AUTHORITY_CHANNEL');
});

it('resolves snapshots with origin-scoped credentials and checks current project membership and visibility', async () => {
  const resolve = createKeyringRepoResolver({ DETENT_KEYRING: JSON.stringify({ services: [
    { id: 'first', kind: 'git', origin: 'https://code.example/', readTokenEnv: 'READ_PRIMARY' },
    { id: 'other', kind: 'git', origin: 'https://other.example', provider: 'generic', readTokenEnv: 'READ_OTHER' },
    { id: 'gh', kind: 'git', origin: 'https://github.example', provider: 'github', readTokenEnv: 'READ_GH' },
  ] }), READ_PRIMARY: ' first-token ', READ_OTHER: 'second-token', READ_GH: 'gh-token' });
  const repo = { project: 'app', projectId: 'org/repo', role: 'code', alias: 'repo', defaultBranch: 'main' };
  const primary = await resolve(repo);
  expect(primary).toMatchObject({ remoteUrl: 'https://code.example/org/repo.git', readToken: 'first-token' });
  expect(primary?.authHeader).toBeUndefined();
  expect(await resolve({ ...repo, projectId: 'https://other.example/a.git' })).toMatchObject({
    readToken: 'second-token', authHeader: 'Authorization: Bearer second-token' });
  expect(await resolve({ ...repo, projectId: 'https://github.example/org/a.git' })).toMatchObject({
    readToken: 'gh-token', authHeader: 'Authorization: Basic ' + Buffer.from('x-access-token:gh-token').toString('base64') });
  for (const remoteUrl of ['https://code.example:8888/path', 'https://third.example/path', 'file:///tmp/repo',
    'http://code.example/a', 'https://user@code.example/p']) {
    const remote = await resolve({ ...repo, remoteUrl });
    expect(remote?.remoteUrl).toBe(remoteUrl);
    expect(remote?.readToken).toBeUndefined();
    expect(remote?.authHeader).toBeUndefined();
  }
  expect(await resolve({ ...repo, projectId: '../repo' })).toBeUndefined();
  let governance = hubGovernanceSchema.parse({ projects: { app: { owners: ['ops'], repos: ['org/repo', 7], audience: 'internal' } } });
  const access = createGovernanceRepoAccessCheck(() => governance);
  const spec = { ...repo, remoteUrl: primary!.remoteUrl };
  expect(await access(spec, 'one', 'internal')).toBe(true);
  expect(await access({ ...spec, projectId: '7' }, 'one', 'internal')).toBe(true);
  expect(await access({ ...spec, projectId: 99 }, 'one', 'internal')).toBe(false);
  expect(await access({ ...spec, level: 'restricted' }, 'one', 'internal')).toBe(false);
  expect(await access(spec, 'one', 'public')).toBe(false);
  governance = hubGovernanceSchema.parse({});
  expect(await access(spec, 'one', 'restricted')).toBe(false);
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
  // Clock skew relative to boundAt or Date.now() must not reject a valid signed approval before expiry.
  const skewed = signInteractionPayload({
    interactionId: 'int-skew', proposalId: 'D-ABCDEF12', approverId: 'alice', decision: 'approve',
    timestamp: new Date(boundAt - 10 * 60_000).toISOString(), workspaceId: 'ws1', threadId: 't1',
  }, secret);
  expect(await verifier.verify({
    proposal: baseProposal, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(skewed), challengeDigest: 'dig-skew',
  })).toEqual({ challengeDigest: 'dig-skew', approverId: 'im:alice', approved: true, assurance: 'signed-interaction' });
  // Expired approval is still rejected outside redelivery mode.
  const expired = signInteractionPayload({
    interactionId: 'int-exp', proposalId: 'D-ABCDEF12', approverId: 'alice', decision: 'approve',
    timestamp: new Date(Date.parse(baseProposal.expiresAt) + 1000).toISOString(), workspaceId: 'ws1', threadId: 't1',
  }, secret);
  await expect(verifier.verify({
    proposal: baseProposal, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(expired), challengeDigest: 'dig-exp',
  })).rejects.toThrow('UNVERIFIED_DECISION');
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

it('restores sessions while safely retiring learning files in v1 history manifests', async () => {
  const artifacts = new ArtifactStore(makeTempDir('upgrade-artifacts-'));
  const history = makeTempDir('upgrade-history-');
  const ref = artifacts.put('session contents', 'ops');
  const manifest = (rel: string) => JSON.stringify(artifacts.put(JSON.stringify({
    v: 1, files: [{ rel, ref }, { rel: 'sessions/history.jsonl', ref }],
  }), 'ops'));
  let cursor = manifest('learning/legacy.json');
  const sync = createArtifactHistorySync(artifacts, {
    getCursor: async () => cursor, setCursor: async (_, value) => { cursor = value; },
  }, 'ops', 'gitlab');
  await sync.load('s', history);
  expect(readFileSync(join(history, 'sessions/history.jsonl'), 'utf8')).toBe('session contents');
  expect(existsSync(join(history, 'learning'))).toBe(false);
  mkdirSync(join(history, 'learning'));
  writeFileSync(join(history, 'learning/legacy.json'), 'retired');
  await sync.save('s', history);
  expect(artifacts.get(JSON.parse(cursor), 'ops').toString()).not.toContain('learning');
  for (const rel of ['learning/../escape', 'learning//unsafe', 'other/file']) {
    cursor = manifest(rel);
    await expect(sync.load('s', history)).rejects.toThrow('INVALID_HISTORY_PATH');
  }
});
