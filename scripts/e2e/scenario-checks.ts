import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { InfraRunner } from './infra.js';
import type { E2EGitLabDriver } from './gitlab-driver.js';

type MR = Awaited<ReturnType<E2EGitLabDriver['getMr']>>;

export async function hasExternalRolloutAcceptance(gl: E2EGitLabDriver, infra: InfraRunner, hub: number, parent: number,
  childCreatedAt: string, target: string, namespace: string, tag: string, botUsername: string) {
  const state = await targetCommand(infra, target, 'kubectl', 'get', 'deployment/demo-api', '-n', namespace, '--ignore-not-found', '-o', 'json');
  if (!state) return false;
  const { metadata, spec, status } = JSON.parse(state);
  if (!spec.template.spec.containers.some((c: { image: string }) => c.image === 'busybox:' + tag) ||
      status?.observedGeneration !== metadata.generation || !(spec.replicas > 0) ||
      ![status.readyReplicas, status.updatedReplicas, status.availableReplicas, status.replicas].every(n => n === spec.replicas)) return false;
  return (await gl.listIssueNotes(hub, parent)).some(note => {
    if (note.system || note.author.username !== botUsername || !(Date.parse(note.created_at) < Date.parse(childCreatedAt))) return false;
    if (note.body.includes('<sub>审批单 ') || note.body.startsWith('### 💬 需要你的确认')) return false;
    const workload = note.body.includes('busybox:' + tag) || note.body.includes('demo-api');
    const observed = /(?:ready|就绪|副本)[^\n]{0,24}\d|\d+\s*\/\s*\d+|HTTP[^\n]{0,24}\b200\b/i.test(note.body);
    const inspected = /jms_exec|巡检|验收/.test(note.body) && /成功|通过|已就绪|healthy|ready/i.test(note.body);
    return observed || (workload && inspected);
  });
}

export async function seedReleasePipeline(gl: E2EGitLabDriver, project: number) {
  const ci = await readFile(new URL('./fixtures/release-ci.yml', import.meta.url), 'utf8');
  await gl.upsertFile(project, '.gitlab-ci.yml', ci, 'Package the application at the exact candidate or tag commit');
}
export async function checkReleaseArtifact(gl: E2EGitLabDriver, project: number, tag: string, sha: string) {
  const pipeline = await gl.latestPipeline(project, tag, sha);
  assert.ok(pipeline?.sha === sha && pipeline.ref === tag && pipeline.status === 'success', 'Missing successful release pipeline');
  const jobs = await gl.pipelineJobs(project, pipeline.id);
  assert.ok(jobs.some(job => job.name === 'package-application' && job.status === 'success' && job.artifacts_file?.size), 'Missing application archive');
}

export async function ansibleEntryPoints(infra: InfraRunner, gl: E2EGitLabDriver, mr: MR, greenfield: boolean) {
  const id = mr.target_project_id;
  const diffs = await gl.mrDiffs(id, mr.iid);
  const files = new Set(diffs.filter(d => !d.deleted_file && /\.ya?ml$/i.test(d.new_path)).map(d => d.new_path));
  assert.ok(files.size, 'Expected a YAML configuration change');
  if (greenfield) {
    assert.ok([...files].some(path => /^roles\/[^/]+\/tasks\//.test(path)), 'Missing top-level role tasks');
  } else {
    // A change confined to vars or a role still runs through an existing playbook.
    for (const entry of await gl.listTree(id, mr.sha)) {
      if (entry.type === 'blob' && /^(?:playbooks\/)?[^/.][^/]*\.ya?ml$/i.test(entry.path)) files.add(entry.path);
    }
  }
  const contents = await Promise.all([...files].map(async path => [path, await gl.getFile(id, path, mr.sha)]));
  const script = await readFile(new URL('./ansible-check.py', import.meta.url), 'utf8');
  const entries: string[] = JSON.parse(await infra.compose(['exec', '-T', 'jms-celery', 'python3', '-c', script, greenfield ? 'new' : 'existing'], { input: JSON.stringify(Object.fromEntries(contents)), timeout: 15000 }));
  const valid = greenfield ? entries.filter(path => path.startsWith('playbooks/')) : entries;
  assert.ok(valid.length, 'Expected an executable playbook for the changed configuration');
  return valid;
}

export async function targetCommand(infra: InfraRunner, container: string, ...args: string[]) {
  const stdout = await infra.dockerExec(container, args, { user: 'ops', env: { HOME: '/home/ops' }, timeout: 90000 });
  return stdout.trim();
}

export async function checkImageValues(infra: InfraRunner, target: string, base: string, override: string, tag: string) {
  const values = JSON.parse(await infra.dockerExec(target, ['python3', '-c',
    'import json, sys, yaml; print(json.dumps([yaml.safe_load(v) for v in json.load(sys.stdin)]))'], { input: JSON.stringify([base, override]), timeout: 15000 }));
  assert.equal(String(values[1]?.image?.tag ?? values[0]?.image?.tag), tag, 'Wrong effective image.tag in the environment MR');
}
