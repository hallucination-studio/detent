import assert from 'node:assert/strict';
import type { RowDataPacket } from 'mysql2/promise';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { checkImageValues, targetCommand } from '../scenario-checks.js';
import type { Context, Mr, Note, Project } from './types.js';

export const run = promisify(execFile);
export const report = (n: Note) => n.body.split(/<details\b/i)[0];
const decided = /(?:✅ \*\*已批准|❌ \*\*已拒绝|⏹️ \*\*已失效|💬 \*\*已回答)/;
export const configFile = '/etc/detent-demo/app.conf';
export const fixture = (name: string) => fileURLToPath(new URL('../fixtures/' + name, import.meta.url));
const compose = fileURLToPath(new URL('../docker-compose.e2e.yml', import.meta.url));

export class Driver {
  constructor(readonly ctx: Context) {}
  get gl() { return this.ctx.gl; }
  get bot() { return this.gl.accounts.bot; }
  readonly botNote = (n: Note) => !n.system && n.author.username === this.bot;
  readonly isCard = (n: Note) => this.botNote(n) && n.body.startsWith('### ') &&
    (n.body.includes('<sub>审批单 ') || n.body.startsWith('### 💬 需要你的确认'));
  private currentIssue?: number;
  private waitingFor?: string;

  async issueDiagnostic(redact: (text: string) => string) {
    const issues = await this.gl.listIssues(this.ctx.hub);
    const batch = issues.find(i => i.labels.includes('role::code-delivery'));
    const iid = this.currentIssue ?? batch?.iid;
    if (iid === undefined) return this.waitingFor && 'Waiting for ' + redact(this.waitingFor);
    const [issue, notes] = await Promise.all([this.issue(iid), this.notes(iid)]);
    const [ledger] = await this.ctx.db.execute<RowDataPacket[]>(`SELECT a.tool_name, a.status, a.dispatch_state
      FROM approval_requests a JOIN issue_sessions s ON s.id=a.session_id WHERE s.hub_project_id=? AND s.hub_issue_iid=?
      ORDER BY a.created_at DESC LIMIT 8`, [this.ctx.hub, iid]);
    const latest = notes.find(this.botNote);
    const excerpt = latest ? redact(latest.body).slice(0, 800) : '(no bot comment)';
    return 'Hub Issue #' + iid + ' state=' + issue.state + ' labels=' + redact(issue.labels.join(', ')) +
      '\nApproval ledger: ' + redact(JSON.stringify(ledger)) + '\nLatest bot comment: ' + excerpt;
  }

  async approvePendingCard(iid: number, action: string, ...scope: string[]) {
    const pending = (await this.notes(iid)).filter(n => this.isCard(n) && !decided.test(n.body) && report(n).includes(action));
    if (!pending.length) return;
    assert.equal(pending.length, 1);
    for (const target of scope) assert.ok(report(pending[0]).includes(target), 'Approval summary missing ' + target);
    await this.vote(iid, pending[0], 'sre');
  }

  async wait<T>(what: string, probe: () => Promise<T | false | undefined>, timeout = this.ctx.timeout, expectFailed = false) {
    this.waitingFor = what;
    const until = Date.now() + timeout;
    do {
      this.ctx.pod.check();
      const value = await probe();
      if (value && Date.now() <= until) return value;
      if (!expectFailed && this.currentIssue !== undefined) {
        const iid = this.currentIssue;
        const issue = await this.gl.getIssue(this.ctx.hub, iid);
        if (issue.labels.includes('detent::failed')) {
          const notes = (await this.gl.listIssueNotes(this.ctx.hub, iid)).filter(this.botNote);
          const latest = notes.find(n => /失败|错误|异常|failed|error/i.test(report(n))) ?? notes[0];
          throw Error('Hub Issue #' + iid + ' detent::failed while waiting for ' + what + '\n' +
            (latest ? report(latest).slice(0, 800) : '(no bot comment)'));
        }
      }
      await delay(Math.min(600, Math.max(0, until - Date.now())));
    } while (Date.now() < until);
    throw Error('Timed out after ' + timeout + 'ms waiting for ' + what);
  }

  async observe(what: string, invariant: () => Promise<void>, ms = 6000) {
    const end = Date.now() + ms;
    await this.wait(what, async () => { await invariant(); return Date.now() >= end; }, ms + 10000);
  }

  async open(title: string, description: string, label?: string, assignees = [this.ctx.botId]) {
    this.currentIssue = await this.gl.openIssue(this.ctx.hub, title, description, label, assignees);
    return this.currentIssue;
  }
  issue(iid: number) {
    this.currentIssue = iid;
    return this.gl.getIssue(this.ctx.hub, iid);
  }
  notes(iid: number) {
    this.currentIssue = iid;
    return this.gl.listIssueNotes(this.ctx.hub, iid);
  }
  async snapshot(iid: number) {
    return new Map((await this.notes(iid)).map(n => [n.id, n.body]));
  }
  async say(iid: number, text: string, actor: 'dev' | 'sre' = 'dev') {
    const before = await this.snapshot(iid);
    await this.gl.postNote(this.ctx.hub, iid, text, actor);
    return before;
  }
  note(iid: number, meaning: string, match: (n: Note) => boolean, before = new Map<number, string>(), timeout?: number, expectFailed = false) {
    return this.wait('#' + iid + ' ' + meaning, async () => (await this.notes(iid)).find(n =>
      this.botNote(n) && before.get(n.id) !== n.body && match(n)), timeout, expectFailed);
  }
  async label(iid: number, expected: string | string[], timeout?: number) {
    const labels = (Array.isArray(expected) ? expected : [expected]).map(s => 'detent::' + s);
    const description = labels.join(' or ');
    return this.wait('#' + iid + ' ' + description, async () => {
      const issue = await this.issue(iid);
      if (!labels.includes('detent::done')) assert.equal(issue.state, 'opened', '#' + iid + ' closed before ' + description);
      const matched = issue.labels.find(s => labels.includes(s));
      if (!matched || issue.state !== (matched === 'detent::done' ? 'closed' : 'opened')) return;
      const states = issue.labels.filter(s => /^detent::(?:planning|coding|idle|failed|waiting-approval|done)$/.test(s));
      assert.deepEqual(states, [matched], 'Conflicting lifecycle labels on #' + iid);
      return issue;
    }, timeout, labels.includes('detent::failed'));
  }
  async card(iid: number, title: string | RegExp, after = 0, planningReply?: { actor: 'dev' | 'sre'; answer: string }) {
    await this.label(iid, 'waiting-approval');
    const answered = new Set<number>();
    return this.wait('#' + iid + ' pending ' + title, async () => {
      const open = (await this.notes(iid)).filter(n => n.id > after && this.isCard(n) && !decided.test(n.body));
      const pending = open.filter(n => n.body.includes('<sub>审批单 '));
      if (planningReply && title === '实施方案审批' && open.length === 1 && open[0].body.startsWith('### 💬 需要你的确认')) {
        const question = open[0];
        if (!answered.has(question.id)) {
          await this.gl.postNote(this.ctx.hub, iid, planningReply.answer, planningReply.actor);
          answered.add(question.id);
          console.log('Answered planning question ' + question.id + ' on #' + iid + ' as ' + planningReply.actor);
        }
        return;
      }
      const card = pending.find(n => typeof title === 'string' ? n.body.split('\n')[0].includes(title) : title.test(n.body.split('\n')[0]));
      if (!card) return;
      assert.equal(pending.length, 1, 'Multiple pending approval cards on #' + iid + ': ' +
        pending.map(note => note.id + ' ' + note.body.split('\n')[0]).join(', '));
      assert.match(card.body, /👍[^\n]+\/approve[^\n]+👎[^\n]+\/reject/);
      assert.match(card.body, /\| 项目 \| 内容 \|/);
      return card;
    });
  }
  async vote(iid: number, card: Note, actor: 'sre' | 'dev', yes = true) {
    const award = yes ? this.gl.awardThumbsUp : this.gl.awardThumbsDown;
    await award(this.ctx.hub, iid, card.id, actor);
    const verdict = (yes ? '✅ **已批准**' : '❌ **已拒绝**') + ' · 由 @' + this.gl.accounts[actor];
    await this.wait('#' + iid + ' card ' + card.id + ' ' + verdict, async () =>
      (await this.gl.getIssueNote(this.ctx.hub, iid, card.id)).body.includes(verdict));
  }
  async plan(iid: number, actor: 'sre' | 'dev' = 'dev') {
    await this.say(iid, '/plan', actor);
    const card = await this.card(iid, '实施方案审批');
    await this.vote(iid, card, actor);
    return card;
  }
  async denied(iid: number, card: Note) {
    const before = await this.snapshot(iid);
    await this.gl.awardThumbsUp(this.ctx.hub, iid, card.id, 'dev');
    await this.note(iid, 'production permission denial', n =>
      new RegExp('@' + this.gl.accounts.dev + '\\s+无权审批').test(report(n)), before);
    assert.ok((await this.issue(iid)).labels.includes('detent::waiting-approval'));
    assert.doesNotMatch((await this.gl.getIssueNote(this.ctx.hub, iid, card.id)).body, decided);
  }

  async mr(project: Project, iid: number, after = 0, state = 'opened') {
    assert.ok(project.path_with_namespace.startsWith(this.gl.groupPath + '/'), 'MR project outside the run group');
    const issue = await this.issue(iid);
    const refs = [issue.web_url, this.gl.hubProjectPath + '#' + iid];
    if (project.id === this.ctx.hub) refs.push('#' + iid);
    const pattern = refs.map(ref => ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const backlink = new RegExp('(?<![\\w./-])(?:' + pattern + ')(?![\\w/-])');
    const hasBacklink = (mr: Mr) => backlink.test(mr.description ?? '');
    return this.wait(project.path_with_namespace + ' MR for #' + iid + ' (' + state + ')', async () => {
      const ids = (await this.gl.listMrs(project.id)).filter(m => m.iid > after);
      if (!ids.length) return;
      const mrs = await Promise.all(ids.filter(m => m.author.username === this.bot).map(m => this.gl.getMr(project.id, m.iid)));
      if (!mrs.length) return;
      let linked = mrs.filter(hasBacklink);
      if (!linked.length) linked = await this.mrsInNotes(project, mrs, await this.notes(iid), new URL(issue.web_url).origin);
      assert.ok(linked.length <= 1, 'Duplicate MRs for #' + iid + ' in ' + project.path_with_namespace);
      const mr = linked[0];
      if (mr?.state !== state || !mr.diff_refs?.head_sha) return;
      assert.equal(mr.target_branch, 'main');
      assert.equal(mr.target_project_id, project.id);
      assert.equal(mr.source_project_id, project.id);
      assert.equal(mr.diff_refs.head_sha, mr.sha);
      assert.ok((await this.gl.mrDiffs(project.id, mr.iid)).length, 'Empty MR');
      assert.ok(hasBacklink(mr), 'MR !' + mr.iid + ' description lacks source Hub Issue ' + issue.web_url);
      return mr;
    });
  }

  private async mrsInNotes(project: Project, candidates: Mr[], notes: Note[], origin: string) {
    const qualified = new Set<number>(), bare = new Set<number>();
    // Parse complete references so another project's URL or !10 cannot match !1.
    const refs = /(?<![\w./-])(?:(https?:\/\/[^\s/()<>]+)\/|\/)?(?:([\w][\w./-]*?)\/(?:-\/)?merge_requests\/|(?:-\/)?merge_requests\/|([\w][\w./-]*)?!)([1-9]\d*)\b/g;
    for (const note of notes.filter(this.botNote)) {
      // The destination of a Markdown link identifies the MR, even if its caption is just "!1".
      const body = note.body.replace(/\[[^\]\n]*\]\((<?[^\s)]+\/merge_requests\/\d+[^\s)]*)\)/g, '$1');
      for (const [, host, path, shorthand, number] of body.matchAll(refs)) {
        if (host && host !== origin) continue;
        const repo = path ?? shorthand;
        if (!repo) bare.add(Number(number));
        else if (repo === project.path_with_namespace || repo === project.path_with_namespace.split('/').at(-1)) qualified.add(Number(number));
      }
    }
    // An unqualified IID can identify a Bot MR only when it is unique in this run group.
    if (candidates.some(m => bare.has(m.iid) && !qualified.has(m.iid))) {
      const others = (await this.gl.listProjects()).filter(p => p.id !== project.id);
      for (const list of await Promise.all(others.map(p => this.gl.listMrs(p.id)))) {
        for (const mr of list) if (mr.author.username === this.bot) bare.delete(mr.iid);
      }
    }
    return candidates.filter(m => qualified.has(m.iid) || bare.has(m.iid));
  }
  merge(mr: Mr) {
    return this.wait('e2e-sre merge !' + mr.iid + ' at ' + mr.sha,
      () => this.gl.tryMerge(mr.target_project_id, mr.iid, mr.sha), 30000);
  }
  async hook(id: number) {
    const hooks = (await this.gl.hooks(id)).filter(h => h.url === this.ctx.hookUrl);
    assert.equal(hooks.length, 1, 'Expected one Detent webhook in project ' + id);
    return hooks[0];
  }
  async executeCard(iid: number, mr: Mr, sha: string) {
    const card = await this.card(iid, '生产变更执行审批');
    for (const fact of [sha, '!' + mr.iid, 'target-node-01']) assert.ok(card.body.includes(fact), 'Production card missing ' + fact);
    assert.match(card.body, /\| 目标资产 \| 共 1 台：[^\n]*target-node-01/);
    assert.ok(!card.body.includes('staging-node-01'), 'Production card includes staging');
    return card;
  }
  host(...args: string[]) { return targetCommand(this.ctx.target, ...args); }
  ns(env: string) { return 'e2e-' + this.ctx.caseId.toLowerCase() + '-' + this.ctx.hub + '-' + env; }
  async absent(ns: string) {
    assert.equal(await this.host('kubectl', 'get', 'namespace', ns, '--ignore-not-found', '-o', 'name'), '', ns + ' already exists');
  }
  async reserveNamespace(...names: string[]) {
    const reserved: string[] = [];
    this.ctx.cleanup.push(async () => {
      if (reserved.length) await this.host('kubectl', 'delete', 'namespace', ...reserved, '--ignore-not-found', '--timeout=75s');
    });
    for (const ns of names) {
      await this.absent(ns);
      reserved.push(ns);
    }
  }
  async topology() {
    const { hub, web, helm } = this.ctx;
    const caps = JSON.parse(await this.gl.getFile(hub, 'capabilities.json'));
    caps.jumpserver.environments = {
      dev: { match: ['label:env:pre'], approver_tier: 'standard', owner: 'bot' },
      pre: { match: ['label:env:pre'], approver_tier: 'standard', owner: 'bot' },
      prod: { match: ['/DEFAULT/prod/app'], approver_tier: 'prod', owner: 'user:e2e-sre' },
    };
    await this.reserveNamespace(...['dev', 'pre', 'prod'].map(env => this.ns(env)));
    await this.gl.upsertFile(hub, 'capabilities.json', JSON.stringify(caps), 'Set environment owners');
    const path = 'skills/env-topology/SKILL.md';
    await this.gl.upsertFile(hub, path, (await this.gl.getFile(hub, path)) + [
      '', '## demo-api 环境矩阵', '应用仓 ' + web.path_with_namespace + '，配置仓 ' + helm.path_with_namespace + '。',
      '发布顺序为 dev → pre → prod，每站独立工单，Helm release 均为 demo-api。dev 使用 pre-node-01 和自己的命名空间 ' + this.ns('dev') + '。',
      'pre 环境的 Kubernetes 命名空间（namespace）为 ' + this.ns('pre') + '，由 pre-node-01 操作。prod 环境的命名空间为 ' + this.ns('prod') + '，由 target-node-01 操作。',
      '各站交接前从 jms_exec 留存运行镜像、Ready 副本与 HTTP 证据。验收通过服务 demo-api 的 8080 端口访问 /etc/hostname，预期响应为实际 Pod 名。', '',
    ].join('\n'), 'Configure deployment topology');
    await this.gl.upsertFile(helm.id, 'values-dev.yaml', 'image:\n  tag: "1.36.0"\n', 'Record stable dev version');
    await this.gl.upsertFile(helm.id, 'values-pre.yaml', 'image:\n  tag: "1.36.0"\n', 'Record stable pre version');
  }
  async imageMr(mr: Mr, env: string, tag: string) {
    const file = 'values-' + env + '.yaml';
    const id = this.ctx.helm.id;
    assert.deepEqual((await this.gl.mrDiffs(id, mr.iid)).map(d => [d.old_path, d.new_path]), [[file, file]]);
    await checkImageValues(this.ctx.target, await this.gl.getFile(id, 'values.yaml', mr.sha), await this.gl.getFile(id, file, mr.sha), tag);
  }
  async deployed(ns: string, tag: string) {
    await this.host('kubectl', 'rollout', 'status', 'deployment/demo-api', '-n', ns, '--timeout=30s');
    const [{ stdout }, helm, deploy, pods, hostname] = await Promise.all([
      run('docker', ['compose', '-p', 'detent-e2e', '-f', compose, 'exec', '-T', 'k3s', 'crictl', 'inspecti', 'busybox:' + tag], { timeout: 30000 }),
      this.host('helm', 'status', 'demo-api', '-n', ns, '-o', 'json'),
      this.host('kubectl', 'get', 'deployment/demo-api', '-n', ns, '-o', 'json'),
      this.host('kubectl', 'get', 'pods', '-n', ns, '-o', 'json'),
      this.host('kubectl', 'get', '--raw', '/api/v1/namespaces/' + ns + '/services/demo-api:8080/proxy/etc/hostname'),
    ]);
    const release = JSON.parse(helm), deployment = JSON.parse(deploy);
    const digests: string[] = JSON.parse(stdout).status.repoDigests;
    const live = (JSON.parse(pods).items as { metadata: { name: string; deletionTimestamp?: string }; status: {
      phase: string; containerStatuses: { ready: boolean; imageID: string; state: { running?: object } }[] }; spec: { containers: { image: string }[] } }[])
      .filter(p => !p.metadata.deletionTimestamp);
    assert.equal(release.info.status, 'deployed');
    assert.equal(deployment.spec.template.spec.containers[0].image, 'busybox:' + tag);
    assert.equal(deployment.status.availableReplicas, deployment.spec.replicas);
    assert.equal(live.length, deployment.spec.replicas);
    assert.ok(live.some(p => p.metadata.name === hostname), 'HTTP smoke response did not identify a serving Pod');
    for (const p of live) {
      assert.equal(p.spec.containers[0].image, 'busybox:' + tag);
      assert.equal(p.status.phase, 'Running');
      const [app] = p.status.containerStatuses;
      assert.ok(app.ready && app.state.running && digests.includes(app.imageID), 'Running container does not match registry digest');
    }
    return { revision: Number(release.version), imageID: live[0].status.containerStatuses[0].imageID,
      generation: deployment.metadata.generation, uid: deployment.metadata.uid };
  }
}
