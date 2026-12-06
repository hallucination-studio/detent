import { expect, it } from 'vitest';
import { encodeEnvOpsSourceKey, encodeProjectRoleSourceKey, encodeRolloutSourceKey,
  parseEnvOpsSourceKey, parseProjectRoleSourceKey, parseRolloutSourceKey, rolloutRootForNextStation, sourceHash } from '../src/orchestrator/source-key.js';

it('round trips persisted bindings and rejects ambiguous segments', () => {
  const root = 'a2b075bc-bbd6-4e3f-9f55-69e9f5db3a11', sha = 'a'.repeat(40), tagHash = sourceHash('v1');
  const deploy = { project: 2, root, sha, tagHash, environment: 'dev' as const };
  const sourceKey = encodeRolloutSourceKey(deploy);
  expect(sourceKey).toBe(['project', 2, 'rollout', root, sha, tagHash, 'dev'].join('/'));
  expect(parseRolloutSourceKey(sourceKey)).toEqual(deploy);
  const relay = { project: 2, commit_sha: sha, tag: 'v1', environment: 'pre' };
  expect(rolloutRootForNextStation({ id: root, sourceKey }, relay)).toBe(root);
  for (const change of [{ tag: 'v2' }, { project: 3 }, { environment: 'prod' }, { commit_sha: 'b'.repeat(40) }])
    expect(rolloutRootForNextStation({ id: root, sourceKey }, { ...relay, ...change })).toBeUndefined();
  const prodKey = encodeRolloutSourceKey({ ...deploy, environment: 'prod' });
  for (const next of [null, 'dev', 'pre', 'prod'])
    expect(rolloutRootForNextStation({ id: root, sourceKey: prodKey }, { ...relay, environment: next })).toBeUndefined();
  for (const invalid of [sourceKey + '/', sourceKey.replace('/2/', '/02/'), sourceKey.replace(sha, 'short'), sourceKey.replace(tagHash, 'short')])
    expect(parseRolloutSourceKey(invalid)).toBeUndefined();
  const ops = { sessionId: root, environment: 'prod' as const };
  expect(parseEnvOpsSourceKey(encodeEnvOpsSourceKey(ops))).toEqual(ops);
  expect(parseEnvOpsSourceKey('env-ops/' + root + '/unknown')).toBeUndefined();
  for (const role of [{ project: 2, role: 'branch-sync' }, { project: 2, role: 'mr-assist', scope: '42' },
    { project: 2, role: 'release', scope: tagHash }] as const)
    expect(parseProjectRoleSourceKey(encodeProjectRoleSourceKey(role))).toEqual(role);
  for (const key of ['project/2/branch-sync/', 'project/2/mr-assist', 'project/2/release/bad', sourceKey])
    expect(parseProjectRoleSourceKey(key)).toBeUndefined();
});
