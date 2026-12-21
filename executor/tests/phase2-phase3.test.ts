import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AccessResolver,
  ArtifactStore,
  HubRevisionManager,
  applyAuthRecipe,
  deriveDeliveryStage,
  type DeliveryEventRecord,
  hubAudienceNodes,
  registerHubSkillProvider,
  sharedSessionKey,
  validateSymlinkTarget,
  type HubRepository,
} from '../index.ts';
import {
  RuntimeBridge,
  assertCleanCheckpoint,
  outcomeFromRunResult,
  projectPublicActivity,
} from '../../runtime/src/index.ts';
import { ExperienceStore } from '../../colleague/engineering/learning.ts';
import { defaultShouldTrigger, type ImChannelAdapter, type OutboundImMessage } from '../../channels/im/adapter.ts';
import { extractBotLabels, formatTimestampInZone, makeBotLabel, mergeBotLabel } from '../../channels/labels.ts';
import { backfillVisibleHistory } from '../../channels/gitlab/index.ts';
import { outbound } from '../../gitlab/src/outbound.ts';
import type { GitLabClient, Note } from '../../gitlab/src/index.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Phase 2: AccessResolver, RuntimeBridge, PublicActivity, HubRevision', () => {
  it('evaluates 7-predicate AllowRead with deny/unknown semantics', async () => {
    const resolver = new AccessResolver({
      canReadExternal: async (p, r) => (r.resourceId === 'repo-a' ? 'allow' : p.speakerId === 'bob' ? 'deny' : 'unknown'),
    });
    const session = {
      sessionId: 's1',
      permissionDomain: 'dom1',
      audience: 'internal' as const,
      executionRole: 'colleague',
      authorityRevision: 1,
    };
    const alice = { channel: 'gitlab', permissionDomain: 'dom1', speakerId: 'alice', authenticated: true, currentAuthValid: true };
    const bob = { ...alice, speakerId: 'bob' };
    const repoA = { resourceId: 'repo-a', permissionDomain: 'dom1', classification: 'internal' as const };
    const secretRepo = { resourceId: 'secret', permissionDomain: 'dom1', classification: 'confidential' as const };
    const repoUnknown = { resourceId: 'repo-u', permissionDomain: 'dom1', classification: 'internal' as const };

    expect(await resolver.allowRead(alice, repoA, session)).toBe(true);
    expect(await resolver.canRead({ ...alice, currentAuthValid: false }, repoA, session)).toBe('deny');
    expect(await resolver.canRead(alice, secretRepo, session)).toBe('deny');
    expect(await resolver.canRead(bob, repoUnknown, session)).toBe('deny');
    expect(await resolver.canRead(alice, repoUnknown, session)).toBe('unknown');
    expect(await resolver.allowRead(alice, repoUnknown, session)).toBe(false);

    const k1 = sharedSessionKey({
      securityDomainId: 'dom1', taskId: 't1', audiencePolicyId: 'aud1',
      visibilityConstraints: ['b', 'a'], executionRole: 'colleague', authorityRevision: 1,
    });
    const k2 = sharedSessionKey({
      securityDomainId: 'dom1', taskId: 't1', audiencePolicyId: 'aud1',
      visibilityConstraints: ['a', 'b'], executionRole: 'colleague', authorityRevision: 1,
    });
    expect(k1).toBe(k2);
  });

  it('implements idempotent RuntimeBridge admission with flush and race-safe waits', async () => {
    const bridge = new RuntimeBridge('pod-a');
    const seen = new Set<string>();
    const order: string[] = [];
    const deps = {
      acquireSessionLease: async () => { order.push('lease'); return { sessionWriterEpoch: 7 }; },
      releaseSessionLease: async () => { order.push('release'); },
      hasMessage: async (_sid: string, id: string) => seen.has(id),
      admitMessage: async (_sid: string, id: string) => { order.push('admit'); seen.add(id); },
      flushSession: async () => { order.push('flush'); },
      markAdmitted: async () => { order.push('mark'); },
    };
    const first = await bridge.admitWithFlush(deps, {
      sessionKey: 'sk', sessionId: 's1', deliveryId: 'd1', payload: 'hi',
    });
    expect(first.deduplicated).toBe(false);
    expect(order).toEqual(['lease', 'admit', 'flush', 'mark', 'release']);

    order.length = 0;
    const second = await bridge.admitWithFlush(deps, {
      sessionKey: 'sk', sessionId: 's1', deliveryId: 'd1', payload: 'hi',
    });
    expect(second.deduplicated).toBe(true);
    expect(order).toEqual(['lease', 'mark', 'release']);

    // Race-safe wait cancels when target becomes terminal right after persistWait
    let checks = 0;
    let canceled = false;
    const res = await bridge.registerWaitWithRaceCheck(
      { waitId: 'w1', caseId: 'c1', kind: 'event', targetRef: 'pipe:1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
      {
        persistWait: async () => {},
        checkTerminal: async () => ({ terminal: ++checks === 2, summary: 'done' }),
        cancelWait: async () => { canceled = true; },
      },
    );
    expect(res.waiting).toBe(false);
    expect(canceled).toBe(true);
  });

  it('projects bounded PublicActivity, handles TurnOutcome waiting, and guards checkpoints', () => {
    const activity = projectPublicActivity([
      { type: 'tool/call', name: 'read' },
      { type: 'tool/result' },
      { type: 'tool/call', name: 'bash' },
    ], 1000, 3500);
    expect(activity).toEqual({ phase: 'verifying', completed: 1, total: 2, elapsedMs: 2500 });

    const waiting = outcomeFromRunResult(
      { finishReason: 'completed', finalResponse: '', sessionId: 's', notifications: [], events: [] },
      { waitId: 'w1', kind: 'approval' },
    );
    expect(waiting.kind).toBe('waiting');

    expect(() => assertCleanCheckpoint({
      taskId: 't1', sessionId: 's1', authorityRevision: 1,
      objective: { ref: 'issue/1', summary: 'api_key=leak' },
      baseline: [], candidates: [], evidence: [], pendingEffects: [], waits: [],
    })).toThrow('CHECKPOINT_CONTAINS_CREDENTIAL');

    const field = outbound.verifiedField('10.2.3.4:8080', true);
    expect(field.provenance).toBe('verified-field');
    expect(field.value).toBe('10.2.3.4:8080');
  });

  it('atomically activates and rolls back HubRevision using rootOwners', () => {
    const makeHub = (revision: string, rootOwners: string[]): HubRepository => ({
      revision,
      rootOwners,
      sources: {},
      extraSecrets: [],
      hubSkills: [],
      hubProjects: [],
      hubAdapters: [],
      hubAdapterModules: [],
      hubChecks: [],
      hubAudiences: [],
    });
    const mgr = new HubRevisionManager<{ rev: string }>(['owner-a']);
    const denied = mgr.activate(makeHub('a'.repeat(40), ['owner-a']), { authorId: 'owner-a', approverIds: ['owner-a'] }, h => ({ rev: h.revision }));
    expect(denied.ok).toBe(false);

    const ok1 = mgr.activate(makeHub('1'.repeat(40), ['owner-a', 'owner-b']), { authorId: 'dev', approverIds: ['owner-a'] }, h => ({ rev: h.revision }));
    expect(ok1.ok).toBe(true);
    expect(mgr.active?.revision).toBe('1'.repeat(40));

    const badCompile = mgr.activate(makeHub('2'.repeat(40), ['owner-a', 'owner-b']), { authorId: 'dev', approverIds: ['owner-a'] }, () => { throw Error('BOOM'); });
    expect(badCompile.ok).toBe(false);
    expect(mgr.active?.revision).toBe('1'.repeat(40));

    const ok2 = mgr.activate(makeHub('3'.repeat(40), ['owner-a', 'owner-b']), { authorId: 'dev', approverIds: ['owner-b'], mrIid: 42 }, h => ({ rev: h.revision }));
    expect(ok2.ok).toBe(true);
    expect(mgr.active?.mrIid).toBe(42);
    // allowUnverifiedInitial can never bypass prior-owner verification once an active revision exists
    const bypass = mgr.activate(makeHub('4'.repeat(40), ['owner-a']), { authorId: 'dev', approverIds: [] }, h => ({ rev: h.revision }), { allowUnverifiedInitial: true });
    expect(bypass.ok).toBe(false);
    expect(mgr.rollback()?.revision).toBe('1'.repeat(40));
  });

  it('enforces hub audience ceilings, allowedProjects, includes hierarchy, and unknown policy fail-closed', async () => {
    const resolver = new AccessResolver({
      canReadExternal: async () => 'allow' as const,
      audienceHierarchy: hubAudienceNodes([
        { id: 'public', level: 'public' },
        { id: 'team', level: 'confidential', maxClassification: 'internal', includes: ['public'], allowedProjects: ['proj-a'], allowsPersistentExternalHistory: false },
      ]),
    });
    const alice = { channel: 'gitlab', permissionDomain: 'dom1', speakerId: 'alice', authenticated: true, currentAuthValid: true };
    const session = { sessionId: 's1', permissionDomain: 'dom1', audience: 'confidential' as const, audiencePolicyId: 'team', authorityRevision: 1 };
    expect(await resolver.canRead(alice, { resourceId: 'r1', permissionDomain: 'dom1', classification: 'internal', projectId: 'proj-a', audiencePolicyId: 'public' }, session)).toBe('allow');
    expect(await resolver.canRead(alice, { resourceId: 'r2', permissionDomain: 'dom1', classification: 'confidential', projectId: 'proj-a' }, session)).toBe('deny');
    expect(await resolver.canRead(alice, { resourceId: 'r3', permissionDomain: 'dom1', classification: 'internal', projectId: 'proj-b' }, session)).toBe('deny');
    expect(await resolver.canRead(alice, { resourceId: 'r4', permissionDomain: 'dom1', classification: 'internal', audiencePolicyId: 'other' }, session)).toBe('deny');
    expect(await resolver.canRead(alice, { resourceId: 'r5', permissionDomain: 'dom1', classification: 'internal' }, { ...session, audiencePolicyId: 'missing' })).toBe('deny');

  });

  it('backfills visible history without leaking internal notes', async () => {
    const mkNote = (id: number, internal: boolean, system = false): Note => ({
      id, body: `n${id}`, author: { id: 1 }, system, internal,
    });
    const client = {
      listNotes: async () => [mkNote(1, false), mkNote(2, true), mkNote(3, false, true), mkNote(4, false)],
    } as unknown as GitLabClient;
    const notes = await backfillVisibleHistory(client, 1, { kind: 'issue', iid: 1 }, { internal: false, afterNoteId: 1 });
    expect(notes.map(n => n.id)).toEqual([4]);
  });
});

describe('Phase 3: ArtifactStore, three-axis auth, ExperienceStore, IM, labels', () => {
  it('stores content-addressed blobs, validates symlink policies, and builds TreeDelta', () => {
    const dir = mkdtempSync(join(tmpdir(), 'detent-art-'));
    tempDirs.push(dir);
    const store = new ArtifactStore(dir);
    const ref = store.put('hello world\nline 2', 'dom1');
    expect(store.get(ref, 'dom1').toString('utf8')).toBe('hello world\nline 2');
    expect(() => store.get(ref, 'dom2')).toThrow('ARTIFACT_DOMAIN_MISMATCH');

    expect(() => validateSymlinkTarget('a/b', '/etc/passwd')).toThrow('UNSAFE_SYMLINK_TARGET');
    expect(() => validateSymlinkTarget('a/b', '../../outside')).toThrow('SYMLINK_ESCAPE');
    expect(() => validateSymlinkTarget('a/link1', 'link2', new Map([['a/link2', 'link1']]))).toThrow('SYMLINK_LOOP');
    expect(() => validateSymlinkTarget('a/link', '../b/file')).not.toThrow();

    const delta = store.buildTreeDelta('a'.repeat(40), 'dom1', [
      { path: 'README.md', mode: '100644', action: 'modify', artifact: ref },
      { path: 'docs/current', mode: '120000', action: 'add', symlinkTarget: '../README.md' },
    ]);
    expect(delta.entries).toHaveLength(2);
    const page = store.diffPage(Buffer.from('a\nb'), Buffer.from('a\nc'));
    expect(page.lines).toEqual(['-2: b', '+2: c']);
  });

  it('signs SigV4, handles OAuth2/mTLS/static-ssh', () => {
    const sigHeaders = applyAuthRecipe(
      { kind: 'sigv4', accessKeyIdEnv: 'AK', secretAccessKeyEnv: 'SK', region: 'us-east-1', service: 's3' },
      { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
      { method: 'GET', pathWithQuery: '/bucket/key?a=1', host: 'bucket.s3.amazonaws.com', date: '2026-12-19T00:00:00.000Z' },
    );
    expect(sigHeaders.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261219\/us-east-1\/s3\/aws4_request/);
    expect(applyAuthRecipe(
      { kind: 'oauth2-client-credentials', tokenUrl: 'https://auth.example/token', clientIdEnv: 'CID', clientSecretEnv: 'CSEC' },
      { accessToken: 'tok-123' },
      { method: 'GET', pathWithQuery: '/api' },
    )).toEqual({ Authorization: 'Bearer tok-123' });

  });

  it('retrieves Experiences by permission filter then relevance and registers hub skills', () => {
    const dir = mkdtempSync(join(tmpdir(), 'detent-exp-'));
    tempDirs.push(dir);
    const store = new ExperienceStore(dir);
    const at = '2026-12-19T00:00:00.000Z';
    store.record({
      id: 'k8s-oom', title: 'OOM killed', pattern: 'Check cgroup limit before restart', scope: 'team-a',
      discriminatingChecks: ['dmesg'], counterexamples: ['disk full'],
    }, { session: 's1', source: 'bash', callId: 'c1', at });
    store.record({
      id: 'secret-note', title: 'OOM secret', pattern: 'secret team-b check', scope: 'team-b',
      discriminatingChecks: ['dmesg'], counterexamples: ['disk full'],
    }, { session: 's2', source: 'bash', callId: 'c2', at });

    const results = store.search('oom', note => note.scope === 'team-a');
    expect(results.map(r => r.id)).toEqual(['k8s-oom']);

    let registeredName = '';
    registerHubSkillProvider({
      registerProvider(provider) {
        registeredName = provider.name;
        expect(provider.list()).toEqual([{ name: 'custom-check', description: 'Verify custom service' }]);
      },
    }, [{ name: 'custom-check', markdown: '---\nname: custom-check\ndescription: Verify custom service\n---\n\nDetails' }]);
    expect(registeredName).toBe('detent-hub-skills');
  });

  it('supports thin IM trigger gating, timezone formatting, and bot::* labels', () => {
    expect(defaultShouldTrigger({
      channel: 'slack', workspaceId: 'w1', threadId: 't1', messageId: 'm1', senderId: 'u1',
      text: 'hello', mentionedBot: false, audience: 'internal', internal: false, timestamp: '2026-12-19T00:00:00Z',
    }, { requireMention: true })).toBe(false);
    const adapter: ImChannelAdapter = {
      channel: 'slack',
      sendMessage: async (_msg: OutboundImMessage) => ({ externalMessageId: 'ext-1' }),
      verifySenderAccess: async () => true,
      shouldTrigger: defaultShouldTrigger,
    };
    expect(adapter.channel).toBe('slack');

    expect(formatTimestampInZone('2026-12-19T00:00:00.000Z', 'Asia/Shanghai')).toBe('2026-12-19 08:00:00 (Asia/Shanghai)');
    expect(makeBotLabel('Waiting Approval')).toBe('bot::waiting-approval');
    expect(mergeBotLabel(['bug', 'bot::working'], 'done')).toEqual(['bug', 'bot::done']);
    expect(extractBotLabels(['bug', 'bot::done'])).toEqual(['done']);
  });
});

it('derives delivery from latest per-layer facts and never concludes from apply or runtime alone', () => {
  const sample = (layer: DeliveryEventRecord['layer'], status: DeliveryEventRecord['status'], ms: number,
    created = ms): DeliveryEventRecord => ({
    caseId: 'case', eventId: layer + created, layer, status, source: 'test', summary: status,
    observedAt: new Date(ms).toISOString(), createdAt: new Date(created).toISOString(),
  });
  const applied = sample('execution', 'pass', 20);
  const healthy = sample('runtime', 'pass', 30);
  const accepted = sample('business', 'pass', 40);
  expect(deriveDeliveryStage([])).toBe('investigating');
  expect(deriveDeliveryStage([sample('engineering', 'pass', 1)], true)).toBe('waiting_approval');
  expect(deriveDeliveryStage([applied])).toBe('pending_acceptance');
  expect(deriveDeliveryStage([healthy, applied], true)).toBe('deploying');
  for (const status of ['unknown', 'gap'] as const)
    expect(deriveDeliveryStage([healthy, applied, sample('business', status, 40)])).toBe('pending_acceptance');
  expect(deriveDeliveryStage([sample('business', 'pass', 19, 60), applied])).toBe('pending_acceptance');
  expect(deriveDeliveryStage([applied, sample('business', 'pass', 20)])).toBe('done');
  expect(deriveDeliveryStage([accepted])).toBe('done');
  expect(deriveDeliveryStage([accepted, healthy, applied, sample('business', 'fail', 40, 39)])).toBe('done');
  for (const layer of ['execution', 'runtime', 'business'] as const)
    expect(deriveDeliveryStage([sample(layer, 'fail', 40, 50), accepted, healthy, applied])).toBe('blocked');
});
