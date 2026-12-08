import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { caseRepositories, liveGitLab, purgeScheduledGroups } from './live-gitlab.js';
import { gitlabApi } from './gitlab-driver.js';
import { seedFixture } from './fixtures.js';
import { loadStackState, stackEnvironments, verifyLiveStackAndDetent, resetTargetNode, type RealE2EStackState } from './stack.js';
import { Driver, run } from './blackbox/driver.js';
import { startMcpServer } from './blackbox/mcp-mock-server.js';
import * as autonomy from './blackbox/suite-autonomy.js';
import * as core from './blackbox/suite-core.js';
import * as resilience from './blackbox/suite-resilience.js';
import * as security from './blackbox/suite-security.js';
import * as extensibility from './blackbox/suite-extensibility.js';
import * as promotion from './blackbox/suite-promotion.js';
import { infraFromState } from './infra.js';
import type { Context } from './blackbox/types.js';

const suites = { core, resilience, security, extensibility, autonomy, promotion };
const root = fileURLToPath(new URL('../../', import.meta.url));
const cases = Object.entries(suites).flatMap(([suite, entries]) =>
  Object.entries(entries).map(([id, execute]) => ({ suite, id, execute })));
type TestCase = typeof cases[number];

function select() {
  const { values } = parseArgs({ options: { suite: { type: 'string' }, case: { type: 'string' }, keep: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('npm run e2e -- [--suite=core|resilience|security|extensibility|autonomy|promotion|all] [--case=C1,C3] [--keep]\nDefault suite: core. --case alone selects across all suites.');
    for (const [name, entries] of Object.entries(suites)) console.log(name + '  ' + Object.keys(entries).join(', '));
    return { selected: [], keep: false };
  }
  const groups = (values.suite ?? (values.case === undefined ? 'core' : 'all')).split(',').map(s => s.trim());
  for (const name of groups) if (name !== 'all' && !Object.hasOwn(suites, name)) throw Error('Unknown suite: ' + name);
  let selected = cases.filter(c => groups.includes('all') || groups.includes(c.suite));
  if (values.case !== undefined) {
    const ids = values.case.split(',').map(s => s.trim());
    for (const id of ids) if (!selected.some(c => c.id === id)) throw Error('Unknown case or case outside selected suites: ' + id);
    selected = selected.filter(c => ids.includes(c.id));
  }
  return { selected, keep: values.keep ?? false };
}

class Audit {
  private readonly diagnostics = { gitlabAccess: 0, planInput: 0, model400: 0, gitlab404: 0 };
  private forms = new Set<string>();
  private locations = new Set<string>();
  add(...secrets: (string | undefined)[]) {
    for (const s of secrets) if (s) {
      for (const v of [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1), Buffer.from(s).toString('base64'),
        Buffer.from('oauth2:' + s).toString('base64')]) this.forms.add(v);
    }
  }
  private hideCredentials(text: string) {
    for (const s of this.forms) text = text.replaceAll(s, '[REDACTED]');
    return text.replace(/\bglpat-[\w-]{16,}|https?:\/\/oauth2:(?!\*\*\*@)[^\s/@]+@/gi, '[REDACTED]');
  }
  private hidePaths(text: string) {
    return text.replaceAll('/tmp/detent-sandboxes', '[SANDBOX]')
      .replace(/\/(?:private\/)?(?:var|tmp)\/[^\s"'<>]*?\/turn-[a-f\d-]{36}\b/gi, '[SANDBOX]');
  }
  redact(text: string) { return this.hidePaths(this.hideCredentials(text)); }
  scan(text: string, where: string) {
    if (text.includes('发言人缺少此 GitLab 资源的访问权限')) this.diagnostics.gitlabAccess++;
    if (text.includes('请先写好精炼方案')) this.diagnostics.planInput++;
    if (text.includes('Model HTTP 400')) this.diagnostics.model400++;
    if (text.includes('[detent:gitlab]') && text.includes('HTTP 404')) this.diagnostics.gitlab404++;
    const safe = this.hideCredentials(text);
    if (safe !== text) this.locations.add(where + ' (credential)');
    if (this.hidePaths(safe) !== safe) this.locations.add(where + ' (sandbox path)');
  }
  verify(caseId: string) {
    console.log(caseId + ' diagnostic matches ' + JSON.stringify(this.diagnostics));
    if (this.locations.size) throw Error('Leak audit failed at ' + [...this.locations].join(', '));
  }
}

const hubFiles = ['users.json', 'capabilities.json', 'AGENTS.md', 'skills/env-topology/SKILL.md', 'skills/triage/SKILL.md',
  '.claude/agents/code-delivery.md', 'skills/release-notes/SKILL.md', '.claude/agents/change-manager.md'];

async function runCase(test: TestCase, stack: RealE2EStackState, env: NodeJS.ProcessEnv, keep: boolean, signal: AbortSignal) {
  let currentSignal: AbortSignal | undefined = signal;
  const activeSignal = () => currentSignal;
  const infra = infraFromState(stack, activeSignal);
  const gl = liveGitLab(stack.gitlabUrl, stack.gitlabAdminToken, { caseId: test.id, hubProjectPath: stack.hubProjectPath, infra, activeSignal });
  const hub = stack.hubProjectId, hookUrl = stack.detentPublicUrl + '/webhooks/gitlab';
  const groupLink = stack.gitlabUrl + '/' + gl.groupPath;
  const audit = new Audit();
  audit.add(stack.gitlabAdminToken, stack.mysql.password, stack.jumpserverAccessKeyId, stack.jumpserverAccessKeySecret,
    stack.botToken, stack.webhookSecret, stack.customMcpToken, env.AGENT_API_KEY, env.JEV_API_KEY, env.OCR_API_KEY);
  const cleanup: Context['cleanup'] = [];
  const errors: string[] = [];
  const detail = (e: unknown): string => e instanceof AggregateError ? [e.message, ...e.errors.map(detail)].join('\n') :
    e instanceof Error ? e.message : String(e);
  async function finish(name: string, fn: () => Promise<unknown>) {
    try { await fn(); } catch (error) { errors.push(name + ': ' + detail(error)); }
  }
  const timeout = Number(process.env.E2E_PHASE_TIMEOUT_MS ?? 240000);
  assert.ok(Number.isSafeInteger(timeout) && timeout > 0, 'Invalid E2E_PHASE_TIMEOUT_MS');
  const hubBaselineIid = (await gl.listIssues(hub)).reduce((max, i) => Math.max(max, i.iid), 0);
  const restoreHub = await gl.snapshotFiles(hub, hubFiles);
  let driver: Driver | undefined;
  let mcp: Context['mcp'];
  const reset = ['C3', 'R1', 'S3'].includes(test.id);
  let resetStarted = false;
  const issuesLink = stack.gitlabUrl + '/' + stack.hubProjectPath + '/-/issues';
  console.log(test.id + '  ' + groupLink);
  try {
    signal.throwIfAborted();
    await gl.ensureUsers();
    audit.add(...gl.credentials);
    const repos = caseRepositories(gl, test.id);
    await gl.provisionTargetRepos(repos.names, hookUrl, stack.webhookSecret, stack.botUserId);
    const { hub: project, targets, api, web, ansible, helm } = await repos.load();
    assert.equal(project.id, hub, 'Saved Hub project ID differs from its GitLab path');
    if (api.id) await gl.upsertFile(api.id, 'service.conf', 'port=19092\n', 'Import service configuration');
    if (['C3', 'R1'].includes(test.id)) await seedFixture(gl, ansible.id, 'ansible-infra');
    if (['C4', 'R2', 'S1'].includes(test.id)) await seedFixture(gl, helm.id, 'helm-charts');
    if (test.id === 'AUTO3') {
      const caps = JSON.parse(await gl.getFile(hub, 'capabilities.json'));
      caps.jumpserver.environments = stackEnvironments('user:e2e-sre');
      caps.jumpserver.default_account = 'ops';
      await gl.upsertFile(hub, 'capabilities.json', JSON.stringify(caps), 'Configure release owners');
    }
    if (reset) { resetStarted = true; resetTargetNode(stack); }
    if (test.id === 'E1') mcp = await startMcpServer(stack.customMcpToken);
    driver = new Driver({ gl, hub, infra, caseId: test.id, hubBaselineIid, runToken: gl.groupPath.split('-').at(-1)!,
      signal, timeout, botId: stack.botUserId, web, api, ansible, helm, hookUrl, hookSecret: stack.webhookSecret,
      target: stack.targetContainerName, mcp, cleanup, addSecrets: (...values) => audit.add(...values) });
    if (test.suite === 'autonomy') {
      for (const id of [hub, ...targets.map(p => p.id)]) {
        for (const actor of ['dev', 'sre'] as const)
          await driver.wait('project visible to ' + actor, () => gl.projectVisibleTo(id, actor), 60000);
      }
    }
    const hook = await driver.hook(hub);
    assert.ok(hook.issues_events && hook.note_events && hook.emoji_events, 'Hub webhook lacks required events');
    signal.throwIfAborted();
    await test.execute(driver);
    signal.throwIfAborted();
  } catch (error) {
    currentSignal = undefined;
    errors.push(detail(error));
    await finish('Hub diagnosis', async () => {
      const info = await driver?.issueDiagnostic(text => audit.redact(text));
      if (info) errors.push(info);
    });
  } finally {
    currentSignal = undefined;
    audit.add(...gl.credentials);
    await finish('Hub audit', async () => {
      const issues = (await gl.listIssues(hub)).filter(i => i.iid > hubBaselineIid);
      for (const issue of issues) {
        audit.scan(issue.title + '\n' + issue.description, hub + '#' + issue.iid);
        if (errors.length) console.error(test.id + '  ' + issue.web_url);
      }
      await gl.auditNotes(hub, (body, ref) => audit.scan(body, ref), issues);
    });
    await finish('Target repository audit', async () => {
      for (const p of await gl.listProjects()) await finish('Audit project ' + p.id, async () => {
        for (const i of await gl.listIssues(p.id)) audit.scan(i.title + '\n' + i.description, p.id + '#' + i.iid);
        for (const { iid } of await gl.listMrs(p.id)) {
          const mr = await gl.getMr(p.id, iid), ref = p.id + '!' + iid;
          audit.scan(mr.title + '\n' + mr.description, ref);
          for (const diff of await gl.mrDiffs(p.id, iid)) audit.scan([diff.old_path, diff.new_path, diff.diff].join('\n'), ref + ' diff');
        }
        await gl.auditNotes(p.id, (body, ref) => audit.scan(body, ref));
      });
    });
    await finish('Leak audit', async () => audit.verify(test.id));
    await finish('Restore Hub', restoreHub);
    for (const action of cleanup.reverse()) await finish('Fixture cleanup', action);
    if (resetStarted) await finish('Reset host', async () => resetTargetNode(stack));
    if (mcp) await finish('Close MCP', mcp.close);
    const keepGroup = keep || errors.length > 0 || signal.aborted;
    await finish('GitLab cleanup', () => gl.close({ keepGroup }));
    if (keepGroup || errors.length) console.log(test.id + '  ' + groupLink + '  ' + issuesLink);
  }
  if (errors.length) throw Error(audit.redact(errors.join('\n')));
}

async function main() {
  const { selected, keep } = select();
  if (!selected.length) return;
  const stack = loadStackState();
  const env = parseEnv(await readFile(join(root, '.env.e2e'), 'utf8'));
  if (selected.some(c => ['S3', 'AUTO3'].includes(c.id)))
    assert.ok(['bailian', 'typesafe', 'custom'].includes(env.JEV_PROVIDER ?? ''), 'S3/AUTO3 require JEV_PROVIDER=bailian, typesafe or custom in .env.e2e');
  const stop = new AbortController();
  const interrupt = () => stop.abort(Error('Interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    await verifyLiveStackAndDetent(stack);
    if (selected.some(c => c.suite === 'promotion')) {
      const runners = await gitlabApi(stack.gitlabUrl, stack.gitlabAdminToken).all<{ paused: boolean }>('/runners/all?type=instance_type&status=online');
      assert.ok(runners.some(r => !r.paused), 'Promotion requires an online, unpaused GitLab instance runner');
      await run('ocr', ['--version'], { timeout: 10000, signal: stop.signal });
    }
    const failures: string[] = [];
    for (const test of selected) {
      stop.signal.throwIfAborted();
      try {
        await runCase(test, stack, env, keep, stop.signal);
        console.log('PASS ' + test.id);
      } catch (error) {
        failures.push(test.id);
        console.error('FAIL ' + test.id + '\n' + (error instanceof Error ? error.message : String(error)));
      }
    }
    stop.signal.throwIfAborted();
    if (failures.length) throw Error('Failed cases: ' + failures.join(', '));
  } finally {
    try { await purgeScheduledGroups(infraFromState(stack)); }
    finally { process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
