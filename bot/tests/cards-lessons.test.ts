import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { DeliveryTools } from '../src/tools/index.js';
import { Lessons } from '../src/lessons.js';
import type { Binding } from '../src/auth.js';
import { Fixture, url, sha, digest } from './gitlab-fixture.js';

const alice: Binding = {
  projectId: 1,
  issueIid: 320,
  speakerId: 1,
  speakerUsername: 'alice',
  triggerEventId: 'release',
  eventKind: 'issue_comment',
};
it('invalidates superseded and expired cards in place and rejects approval of the old hash', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = new Fixture(),
      tools = new DeliveryTools(db, f.gl, resolve(import.meta.dirname, '../..'), 1);
    const p = {
      service: 'orders',
      target_env: 'dev',
      git_sha: sha,
      image_digest: digest,
      linked_issues: [],
      pre_env_evidence: [],
      analysis_summary: 'analysis',
      rollback_plan: 'rollback',
      checks: [],
    };
    const first = await tools.call(alice, 'propose_release', p);
    const next = await tools.call(alice, 'propose_release', { ...p, target_env: 'staging' });
    expect(next.manifest_sha256).not.toBe(first.manifest_sha256);
    expect(f.notes.get(320)?.filter((n) => n.body.startsWith('**已作废 · superseded'))).toHaveLength(1);
    await expect(tools.approve(alice, first.manifest_sha256)).rejects.toThrow('inactive');
    db.prepare(
      "UPDATE proposals SET manifest=json_set(manifest,'$.evidence_expires_at',?) WHERE state='active'",
    ).run(new Date(0).toISOString());
    await tools.refreshAll();
    expect(tools.active(alice)).toBeUndefined();
    expect(f.notes.get(320)?.filter((n) => n.body.startsWith('**已作废 · expired'))).toHaveLength(1);
    expect(f.labels.get(320)).toEqual(['bot::blocked']);
  } finally {
    db.close();
  }
});
it('supersedes only an active lesson in the same permission and service domain', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const f = new Fixture(),
      index = new Lessons(db, f.gl, 1);
    const data = {
      service: 'orders',
      env: 'dev',
      task_type: 'release',
      conclusion: '原结论',
      applicability: '新版本',
      evidence_urls: [url + '/-/jobs/7'],
    };
    const record = (execution_id: string, extra: object = {}) =>
      index.record(
        {
          ...alice,
          speakerId: 0,
          eventKind: 'verification_result',
          triggerEventId: 'execution:' + execution_id,
        },
        { ...data, execution_id, ...extra },
        data.evidence_urls,
      );
    const a = await record('1');
    await expect(record('2', { env: 'prod', supersedes_lesson_id: a.lesson_id })).rejects.toThrow('domain');
    const b = await record('2', { supersedes_lesson_id: a.lesson_id, conclusion: '新结论' });
    expect((await index.find(alice, {})).lessons.map((l) => l.lesson_id)).toEqual([b.lesson_id]);
    expect(f.notes.get(320)?.at(-1)?.body).toContain('取代的经验');
    f.denied.add('1:1');
    expect((await index.find(alice, {})).lessons).toEqual([]);
  } finally {
    db.close();
  }
});
