import { execFileSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GitLabClient, type Note } from '../../gitlab/src/index.ts';
import type { Attempt, Grant, Receipt } from '../../clearinghouse/src/index.ts';
import { type Baseline, type Dispatch, type Executor, type Policy, type Target } from '../index.ts';
import { digest } from '../seal.ts';
import { permits, type Evidence } from '../connectors/target.ts';
import { using } from './fixture.ts';

export function scratch() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'detent-trial-')));
  using({ close: () => rmSync(path, { recursive: true, force: true }) });
  return path;
}

// Single-attempt protocol fixture. Crash safety and cumulative budgets are
// exercised separately by mysql-execution.test.ts, never inferred here.
export function trialLedger() {
  let grant: Grant, attempt: Attempt | undefined, receipt: Receipt | undefined;
  const grants: Grant[] = [];
  const ledger: ConstructorParameters<typeof Executor>[1] = {
    assertAvailable() {},
    async issueGrant(g) { grants.push(g); grant = g; },
    async getGrant(id) { return { ...grant, revoked: id !== grant.grantId }; },
    async revokeGrant() { throw Error('UNEXPECTED_REVOCATION'); },
    async getAttempt(id) { return id === attempt?.attemptId ? attempt : undefined; },
    async activeAttempt(id) { return id === attempt?.effectId ? attempt : undefined; },
    async reserveAndAcquireEpoch(r, a) {
      if (!a || attempt || r.grantId !== grant.grantId || r.requestedBudget !== 1) throw Error('GRANT_SPENT');
      attempt = { ...r, ...a, totalCount: 1, appliedCount: 0, state: 'PREPARED', fencingEpoch: 1 };
      return 1;
    },
    async markMayHaveApplied(id) {
      if (id !== attempt?.attemptId || attempt.state !== 'PREPARED') throw Error('BAD_MARKER');
      attempt.state = 'MAY_HAVE_APPLIED';
    },
    async markAborted() { throw Error('UNEXPECTED_ABORT'); },
    async settleAttempt(s) {
      if (attempt?.state !== 'MAY_HAVE_APPLIED' || s.attemptId !== attempt.attemptId) throw Error('BAD_SETTLEMENT');
      attempt.state = s.outcome;
      return receipt = { ...attempt, ...s, changeDigest: grant.changeDigest, authorizedTargetsDigest: grant.authorizedTargetsDigest,
        seq: 1, signature: digest(s) };
    },
    async latestReceipt(id) { return id === receipt?.attemptId ? receipt : undefined; },
  };
  return { ledger, grants };
}

// Only API responses are simulated. Real GitLabClient checks membership,
// source-note authorship, visibility and the signed thread before every vote.
export function discussion(title: string) {
  const timeline: Note[] = [], thread: Note[] = [];
  const readToken = randomUUID(), collabToken = randomUUID();
  const client = new GitLabClient({ baseUrl: 'https://trial.example', readToken, collabToken,
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      const id = Number(path.split('/').at(-1));
      const notes = [...thread, ...timeline];
      const threadView = { id: 'decision', individual_note: false, notes: thread };
      const isRead = init?.method === 'GET';
      if (new Headers(init?.headers).get('PRIVATE-TOKEN') !== (isRead ? readToken : collabToken)) return new Response(null, { status: 403 });
      if (isRead) {
        if (path.includes('/members/all/')) return Response.json({ id, state: 'active', access_level: 40, bot: id === 9 });
        if (path.endsWith('/projects/1')) return Response.json({ id: 1, visibility: 'private' });
        if (path.endsWith('/issues/2')) return Response.json({ iid: 2, confidential: false, author: { id: 7 }, title });
        if (path.endsWith('/decision')) return Response.json(threadView);
        if (path.endsWith('/notes')) return Response.json(timeline);
        return Response.json(notes.find(n => n.id === id));
      }
      const body = JSON.parse(String(init?.body)).body;
      if (init?.method === 'PUT') {
        const saved = notes.find(n => n.id === id)!;
        saved.body = body;
        return Response.json(saved);
      }
      const n = { id: 10 + notes.length, body, system: false, internal: false, author: { id: 88 } };
      if (path.endsWith('/discussions')) { thread.push(n); return Response.json(threadView); }
      timeline.push(n);
      return Response.json(n);
    } });
  const settings = { client, projectId: 1, botId: 88, permissionDomain: 'ops', signingKey: randomUUID(),
    secret: randomUUID(), cardKey: randomUUID(), receiptDir: scratch() };
  const secrets = [readToken, collabToken, settings.signingKey, settings.secret, settings.cardKey];
  return { settings, timeline, thread, secrets };
}

// The oracle and simulated serving cache never enter the Lab checkout.
export function scenario() {
  const repo = join(scratch(), 'service');
  mkdirSync(repo);
  const key = () => 'r' + randomUUID().slice(0, 8);
  const broken = key(), control = key(), operation = key();
  const threshold = randomInt(40, 300), offset = randomInt(1, 20), limit = threshold + offset;
  const keys = [broken, control].sort();
  const policy: Policy = { operation, domain: 'ops', project: '1', target: key(), level: 'internal', resourceScope: key(),
    budgetKey: key(), approvers: ['gitlab:7'], ttlSeconds: 180, unknowns: '服务缓存刷新时间',
    action: { kind: 'db', keys, values: [limit - 1, limit, limit + 1].map(String) } };
  const script = 'export const accepts = (n, setting) => n + ' + offset + ' <= Number(setting);\n';
  const samples = keys.flatMap(k => [[k, threshold, true], [k, threshold + 1, false]]);
  const files = { 'service.mjs': script, 'cases.json': JSON.stringify(samples) };
  execFileSync('git', ['init', '-q', '--template=', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: ['commit refs/heads/main',
    'committer Trial <trial@example.org> 1000000000 +0000', 'data 4', 'seed', ...Object.entries(files).flatMap(([path, data]) =>
      ['M 100644 inline ' + path, 'data ' + Buffer.byteLength(data), data]), '', 'done', ''].join('\n') });
  const db = new DatabaseSync(join(scratch(), 'target.sqlite'));
  using({ close: () => db.close() });
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, version INT)');
  for (const k of keys) db.prepare('INSERT INTO settings VALUES (?,?,1)').run(k, String(k === broken ? limit - 1 : limit));
  const holdout = { marker: randomUUID(), extra: randomInt(1, threshold - 1) };
  // Deliberately present a non-registered row in the read baseline. The
  // connector must exclude it from every model-facing observation.
  db.prepare('INSERT INTO settings VALUES (?,?,1)').run('hidden', holdout.marker);
  const rows = () => db.prepare('SELECT key, value, CAST(version AS TEXT) AS version FROM settings ORDER BY key').all();
  const live = (): Baseline => ({ contract: 'detent-cas-v1', state: rows(), version: digest(rows()), stopVerified: true, stop: '暂停写入' });
  let served = rows();
  const check = (k: string) => [threshold, threshold + 1, holdout.extra].every(n =>
    (Number(served.find(row => row.key === k)?.value) - n >= offset) === (n <= threshold));
  const business = () => ({ original: check(broken), unaffected: check(control) });
  const writes: Dispatch[] = [], probes: ReturnType<typeof business>[] = [];
  let proof: Evidence | undefined;
  const target: Target = {
    async read() { return live(); },
    async send(request) {
      writes.push(request);
      if (proof || !permits(request, live(), 0, 0) || request.operation !== operation || request.units !== 1)
        throw Error('CAS_REFUSED');
      const [row] = request.payload as { key: string; version: string; value: string }[];
      const count = db.prepare('UPDATE settings SET value=?, version=version+1 WHERE key=? AND version=?')
        .run(row.value, row.key, row.version).changes;
      if (count !== 1) throw Error('CAS_MISS');
      proof = { effectId: request.effectId, result: 'applied', applied: 1, requestDigest: digest(request) };
    },
    async lookup(id) { return proof?.effectId === id ? proof : undefined; },
    async healthy(id) {
      const state = business();
      probes.push(state);
      return proof?.effectId === id && state.original && state.unaffected;
    },
  };
  return { target, policy, repo, marker: holdout.marker, business, writes, probes, rows, broken, control, limit,
    refresh() { served = rows(); } };
}
