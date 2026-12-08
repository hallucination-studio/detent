import { healthCheck, passedHealthCheck, repositoryCheck, seedHealthCheck } from './repository-check.js';
import { fixtureDir } from './fixtures.js';
import assert from 'node:assert/strict';
import { encodeRolloutSourceKey, sourceHash } from '../../packages/core/src/orchestrator/source-key.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { E2EGitLabDriver } from './gitlab-driver.js';
import { resetTargetNode, type RealE2EStackState } from './stack.js';
import { seedReleasePipeline, checkReleaseArtifact, hasInspection, hasRolloutAcceptance, ansibleEntryPoints, checkChart, checkImageValues, checkRelease, targetCommand } from './scenario-checks.js';

const run = promisify(execFile);
type Project = Awaited<ReturnType<E2EGitLabDriver['project']>>;
type MR = Awaited<ReturnType<E2EGitLabDriver['getMr']>>;
type SessionStatus = 'IDLE' | 'WAITING_PLAN' | 'WAITING_TOOL' | 'DONE';
type Session = RowDataPacket & {
  id: string; status: string; locked_by_pod: string | null; last_message_seq: number;
};
type Context = {
  db: Pool; gitlab: E2EGitLabDriver; stack: RealE2EStackState;
  hub: number; web: Project; api: Project; ansible: Project; helm: Project; groupPath: string; helmPath: string; botId: number;
  redact(text: string): string; webhookUrl: string; checkRunning(): void; registerProject(id: number): void; timeoutMs: number;
};

class UnexpectedParkedState extends Error {}

export async function openingPlanTools(db: Pick<Pool, 'execute'>, hub: number, iid: number, configProject: Project) {
  const [messages] = await db.execute<RowDataPacket[]>(`SELECT m.raw_json_line FROM session_messages m
    JOIN issue_sessions s ON s.id=m.session_id WHERE s.hub_project_id=? AND s.hub_issue_iid=? ORDER BY m.seq`, [hub, iid]);
  const ids = new Set<string>();
  const opening = { tools: 0, contextReads: 0, fullGlobs: 0, workspaceGlobs: 0, currentIssueReads: 0,
    configCalls: 0, jumpserverCalls: 0, exitPlan: false };
  for (const row of messages) {
    const blocks = JSON.parse(row.raw_json_line).message?.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (block.type !== 'tool_use' || ids.has(block.id)) continue;
      ids.add(block.id);
      opening.tools++;
      const name = String(block.name).replace(/^mcp__detent__/, '');
      const input = block.input ?? {};
      if (name === 'ExitPlanMode') { opening.exitPlan = true; return opening; }
      if (name === 'Read' && /(?:^|\/)(?:AGENTS|CLAUDE|code-delivery)\.md$/.test(input.file_path)) opening.contextReads++;
      if (name === 'Glob' && input.pattern === '**/*') {
        opening.fullGlobs++;
        if (!input.path || input.path === '.' || String(input.path).endsWith('/workspace')) opening.workspaceGlobs++;
      }
      if (name === 'detent_read_hub_issue' && Number(input.issue_iid) === iid) opening.currentIssueReads++;
      if (name.startsWith('jms_')) opening.jumpserverCalls++;
      const resource = String(input.path ?? '').split('/projects/')[1]?.split(/[/?]/)[0];
      const project = String(input.project ?? input.target_project_id ?? resource ?? '');
      if ([String(configProject.id), configProject.path_with_namespace, encodeURIComponent(configProject.path_with_namespace)].includes(project) ||
          String(input.file_path ?? input.path ?? '').includes('projects/' + configProject.path_with_namespace.split('/').at(-1) + '__')) opening.configCalls++;
    }
  }
  return opening;
}

export class Scenario {
  private noteTarget?: { iid: number; mrProject?: number };
  constructor(readonly ctx: Context) {}
  get gl() {
    this.ctx.checkRunning();
    return this.ctx.gitlab;
  }

  async rows<T extends RowDataPacket = RowDataPacket>(sql: string, params: (string | number)[]) {
    this.ctx.checkRunning();
    return (await this.ctx.db.execute<T[]>({ sql, timeout: this.ctx.timeoutMs }, params))[0];
  }

  async until<T>(label: string, probe: () => Promise<T | undefined | false>, timeoutMs: number) {
    console.log('  Waiting for ' + label);
    const deadline = Date.now() + timeoutMs;
    do {
      this.ctx.checkRunning();
      const result = await probe();
      if (result) return result;
      await delay(750);
    } while (Date.now() < deadline);
    throw Error('Timed out after ' + timeoutMs + 'ms waiting for ' + label);
  }

  mergeMr(id: number, iid: number, sha?: string) {
    return this.until('SRE merge of ' + id + '!' + iid + (sha ? ' at ' + sha : ''),
      () => this.gl.tryMerge(id, iid, sha), 30000);
  }

  async open(title: string, description: string, label?: string, assigneeIds?: number[], actor: 'dev' | 'sre' = 'dev') {
    const iid = await this.gl.openIssue(this.ctx.hub, title, description, label, assigneeIds ?? [this.ctx.botId], actor);
    this.trackNotes(iid);
    return iid;
  }

  async openPlan(title: string, description: string, label?: string, assigneeIds?: number[], actor: 'dev' | 'sre' = 'dev') {
    const iid = await this.open(title, description, label, assigneeIds, actor);
    await this.requestPlan(iid, description, actor);
    return iid;
  }

  async requestPlan(iid: number, description = '', actor: 'dev' | 'sre' = 'dev') {
    const note = await this.gl.postNote(this.ctx.hub, iid, description ? '/plan ' + description : '/plan', actor);
    await this.until('receipt for /plan on Issue #' + iid, async () => {
      const [receipt] = await this.rows(`SELECT i.id FROM session_inbox i JOIN issue_sessions s ON s.id=i.session_id
        WHERE s.hub_project_id=? AND s.hub_issue_iid=? AND i.source_kind='plan' AND i.event_id=?`,
      [this.ctx.hub, iid, 'plan-note:' + note.id]);
      return !!receipt;
    }, this.ctx.timeoutMs);
  }

  trackNotes(iid: number, mrProject?: number) {
    this.noteTarget = { iid, mrProject };
  }

  async latestNote() {
    if (!this.noteTarget) return;
    const { iid, mrProject } = this.noteTarget;
    const ref = mrProject === undefined ? 'Issue ' + this.ctx.hub : 'MR ' + mrProject;
    try {
      const notes = mrProject === undefined ? await this.ctx.gitlab.listIssueNotes(this.ctx.hub, iid) : await this.ctx.gitlab.listMrNotes(mrProject, iid);
      const latest = notes.find(n => !n.system && n.author.username === 'detent-bot');
      return 'Latest bot note on ' + ref + '/' + iid + '\n' + (latest ? this.ctx.redact(latest.body) : '(none)');
    } catch (error) {
      return 'Could not read latest bot note on ' + ref + '/' + iid + ': ' + this.ctx.redact(String(error));
    }
  }

  state(iid: number, status: SessionStatus | SessionStatus[], afterSeq = 0, mrProject?: number, discussion?: string) {
    this.trackNotes(iid, mrProject);
    const expected = Array.isArray(status) ? status : [status];
    const kind = mrProject === undefined ? 'issue' : 'mr';
    const project = mrProject ?? this.ctx.hub;
    const ref = kind + ' ' + project + '/' + iid;
    let held: { owner: string; since: number } | undefined;
    let lastState = '';
    return this.until(ref + ' ' + expected.join(' or ') + ' with released lease', async () => {
      const [row] = await this.rows<Session>(
        mrProject === undefined ? 'SELECT * FROM issue_sessions WHERE hub_project_id=? AND hub_issue_iid=?' :
          'SELECT s.* FROM issue_sessions s JOIN session_merge_requests m ON m.session_id=s.id WHERE m.target_project_id=? AND m.mr_iid=?',
        [project, iid]);
      if (!row) return;
      const observed = row.status + (row.locked_by_pod ? ' (leased)' : ' (released)');
      if (lastState !== observed) console.log('    ' + ref + ' ' + observed);
      lastState = observed;
      assert.notEqual(row.status, 'FAILED', ref + ' failed');
      const released = row.locked_by_pod === null && row.last_message_seq > afterSeq;
      if (row.status === 'WAITING_TOOL' && row.locked_by_pod !== null) {
        if (held?.owner !== row.locked_by_pod) held = { owner: row.locked_by_pod, since: Date.now() };
        assert.ok(Date.now() - held.since < 15000, ref + ' kept the tool approval lease for 15s');
      } else held = undefined;
      if (!expected.some(s => s === row.status)) {
        assert.notEqual(row.status, 'DONE', ref + ' closed before reaching ' + status);
        if (released && (row.status === 'WAITING_TOOL' || row.status === 'WAITING_PLAN')) {
          const [pending] = await this.rows(
            "SELECT approval_type, tool_name, tool_input FROM approval_requests WHERE session_id=? AND status='PENDING' LIMIT 1", [row.id]);
          const detail = pending
            ? pending.approval_type + ' ' + pending.tool_name + ': ' + this.ctx.redact(JSON.stringify(pending.tool_input)).slice(0, 200)
            : 'no pending approval';
          throw new UnexpectedParkedState('Unexpected parked state ' + row.status + ' (' + detail + ') while waiting for ' + expected.join('|'));
        }
        if (released && row.status === 'IDLE') {
          const [pending] = await this.rows(
            `SELECT EXISTS(SELECT 1 FROM delivery_executions WHERE session_id=? AND (status IN ('PENDING','RUNNING') OR callback_pending=1))
              OR EXISTS(SELECT 1 FROM session_watches WHERE session_id=? AND status='PENDING')
              OR EXISTS(SELECT 1 FROM session_inbox WHERE session_id=? AND status='PENDING') AS waiting`, [row.id, row.id, row.id]);
          if (!pending.waiting) throw new UnexpectedParkedState(ref + ' is IDLE with no pending callback while waiting for ' + expected.join('|'));
        }
        return;
      }
      if (released && discussion) {
        const [consumed] = await this.rows(
          "SELECT id FROM session_inbox WHERE session_id=? AND discussion_id=? AND status='CONSUMED'", [row.id, discussion]);
        if (!consumed) return;
      }
      if (released) return row;
    }, this.ctx.timeoutMs);
  }

  async done(iid: number, { failOnIdle = false, afterSeq = 0, requireWorktree = false } = {}) {
    const session = await this.state(iid, failOnIdle ? ['DONE', 'IDLE'] : 'DONE', afterSeq);
    assert.equal(session.status, 'DONE', 'Issue ' + iid + ' settled in IDLE before closing');
    const issue = await this.gl.getIssue(this.ctx.hub, iid);
    assert.equal(issue.state, 'closed');
    assert.ok(issue.labels.includes('detent::done'), 'Closed Issue lacks detent::done');
    assert.equal((await this.activeWatches(session.id)).length, 0, 'Completed Issue retained pending watches');
    const trees = await this.rows('SELECT status FROM session_worktrees WHERE session_id=?', [session.id]);
    if (requireWorktree) assert.ok(trees.length > 0, 'Expected at least one archived worktree');
    assert.ok(trees.every(tree => tree.status === 'ARCHIVED'), 'Completed Issue retained an active worktree');
    console.log(`  Issue #${iid} closed, detent::done, MySQL DONE, ${trees.length} worktree(s) archived`);
    return session;
  }

  async card(session: Session, type: 'PLAN' | 'TOOL_USE' | 'ASK_USER', tool?: string) {
    const pending = await this.rows("SELECT * FROM approval_requests WHERE session_id=? AND status='PENDING'", [session.id]);
    assert.equal(pending.length, 1, 'Expected one pending approval');
    const [card] = pending;
    assert.equal(card.approval_type, type);
    if (tool) assert.equal(card.tool_name, tool);
    assert.ok(card.gitlab_note_id > 0, 'Approval has no posted GitLab card');
    return card;
  }

  async approve(iid: number, card: RowDataPacket, actor: 'dev' | 'sre') {
    await this.gl.awardThumbsUp(this.ctx.hub, iid, card.gitlab_note_id, actor);
    await this.until(actor + ' approval of ' + card.tool_name, async () => {
      const [decision] = await this.rows('SELECT status, decided_by FROM approval_requests WHERE id=?', [card.id]);
      if (decision.status === 'PENDING') return;
      assert.equal(decision.status, 'APPROVED');
      assert.equal(decision.decided_by, 'e2e-' + actor);
      return true;
    }, this.ctx.timeoutMs);
  }

  async approvePlan(iid: number, afterSeq = 0, actor: 'dev' | 'sre' = 'dev') {
    const session = await this.state(iid, 'WAITING_PLAN', afterSeq);
    await this.approve(iid, await this.card(session, 'PLAN'), actor);
    return session;
  }

  async approveProduction(iid: number, afterSeq: number, tool: string, beforeApproval: (card: RowDataPacket) => Promise<void>,
    denial = (body: string) => /指定生产审批人|生产审批权限|Maintainer/i.test(body)) {
    const session = await this.state(iid, 'WAITING_TOOL', afterSeq);
    assert.equal(session.locked_by_pod, null, 'Worker is still holding the lease for ' + tool);
    const card = await this.card(session, 'TOOL_USE', tool);
    const notes = () => this.gl.listIssueNotes(this.ctx.hub, iid);
    const existing = new Set((await notes()).map(n => n.id));
    await this.gl.awardThumbsUp(this.ctx.hub, iid, card.gitlab_note_id, 'dev');
    await this.until('production permission denial on Issue #' + iid, async () => {
      assert.equal((await this.card(session, 'TOOL_USE', tool)).id, card.id, 'Developer bypassed production approval');
      return (await notes()).find(n => !existing.has(n.id) && !n.system && n.author.username === 'detent-bot' && denial(n.body));
    }, this.ctx.timeoutMs);
    const stillPending = await this.card(await this.state(iid, 'WAITING_TOOL'), 'TOOL_USE', tool);
    assert.equal(stillPending.id, card.id);
    await beforeApproval(stillPending);
    await this.approve(iid, card, 'sre');
    console.log(`  Issue #${iid} ${tool}: e2e-dev vote left the card PENDING, approved by e2e-sre`);
    return { card, session };
  }

  activeWatches(sessionId: string) {
    return this.rows("SELECT * FROM session_watches WHERE session_id=? AND status='PENDING'", [sessionId]);
  }

  async mrWatch(session: Session, mr: MR, status: 'PENDING' | 'RESOLVED') {
    const watches = await this.rows(`SELECT w.id, w.status, w.result_summary, EXISTS (
      SELECT 1 FROM session_inbox i WHERE i.session_id=w.session_id AND i.source_kind='system' AND i.status='CONSUMED'
      AND i.continues_turn=1 AND i.consumed_at>=w.resolved_at AND LOCATE(w.result_summary, i.content)>0
      ) AS woke FROM session_watches w WHERE w.session_id=? AND w.watch_kind='merge_request'
      AND w.target_project_id=? AND w.resource_iid=?`, [session.id, mr.target_project_id, mr.iid]);
    const pending = watches.filter(w => w.status === 'PENDING');
    const target = mr.target_project_id + '!' + mr.iid;
    if (status === 'PENDING') {
      assert.equal(pending.length, 1, 'Expected one active MR watch for ' + target);
      return pending[0];
    }
    assert.equal(pending.length, 0, 'Merged MR retained an active watch for ' + target);
    const merged = watches.find(w => w.status === 'RESOLVED' && w.woke && w.result_summary?.split(' · ').includes('merged'));
    assert.ok(merged, 'Missing consumed merge wake for ' + target);
    console.log('  Consumed merge wake for ' + target + ' (' + watches.filter(w => w.status === 'CANCELED').length + ' canceled, 0 pending)');
    return merged;
  }

  async linkedMrs(session: Session, projects: Project[]) {
    const links = await this.rows('SELECT * FROM session_merge_requests WHERE session_id=?', [session.id]);
    assert.deepEqual(links.map(m => m.target_project_id).sort(), projects.map(p => p.id).sort());
    return Promise.all(projects.map(async p => {
      const link = links.find(m => m.target_project_id === p.id)!;
      const mr = await this.gl.getMr(p.id, link.mr_iid);
      assert.equal(mr.state, 'opened');
      assert.equal(mr.source_project_id, p.id);
      assert.equal(mr.target_branch, 'main');
      assert.equal(mr.source_branch, link.source_branch);
      assert.notEqual(mr.sha, await this.gl.headSha(p.id));
      return mr;
    }));
  }

  async *transcriptBlocks(session: Session, afterSeq = 0) {
    const messages = await this.rows('SELECT raw_json_line FROM session_messages WHERE session_id=? AND seq>? ORDER BY seq',
      [session.id, afterSeq]);
    for (const m of messages) {
      const entry = JSON.parse(m.raw_json_line);
      const content = entry.message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) yield { role: entry.type, timestamp: entry.timestamp, block };
    }
  }

  async toolEvidence(session: Session, afterSeq: number, names: string[], evidence: string[]) {
    const calls = new Set<string>();
    const matched = new Set<string>();
    for await (const { block } of this.transcriptBlocks(session, afterSeq)) {
      if (block.type === 'tool_use' && names.includes(block.name.replace(/^mcp__detent__/, ''))) calls.add(block.id);
      if (block.type === 'tool_result' && calls.has(block.tool_use_id) && !block.is_error) {
        const result = JSON.stringify(block.content);
        for (const value of evidence) if (result.includes(value)) matched.add(value);
        if (matched.size === evidence.length) return;
      }
    }
    assert.fail('Missing successful ' + names.join('/') + ' result containing ' + evidence.join(', ') + ' after seq ' + afterSeq);
  }

  async verifyFileRead(session: Session, afterSeq: number, project: number, file: string, revision: string, values: string[]) {
    const [content, target] = await Promise.all([this.gl.getFile(project, file, revision), this.gl.project(String(project))]);
    const filePaths = [String(project), encodeURIComponent(target.path_with_namespace)].map(ref =>
      '/api/v4/projects/' + ref + '/repository/files/' + encodeURIComponent(file));
    const encodedContent = Buffer.from(content).toString('base64');
    for (const value of values) assert.ok(content.includes(value), file + ' differs at ' + revision);
    const reads = new Set<string>();
    const apiReads = new Set<string>();
    const found = new Set<string>();
    for await (const { block } of this.transcriptBlocks(session, afterSeq)) {
      if (block.type === 'tool_use' && block.name === 'Bash') {
        const command: string = block.input.command;
        const readsBlob = /\bgit\b[^|;&\n]*\bshow\s/.test(command) && command.includes(revision + ':' + file);
        const fileApi = '/repository/files/' + encodeURIComponent(file);
        const readsApi = command.includes(fileApi) && command.includes('ref=' + revision);
        if ((readsBlob || readsApi) && !values.some(value => command.includes(value))) reads.add(block.id);
      }
      if (block.type === 'tool_use' && block.name.replace(/^mcp__detent__/, '') === 'detent_gitlab_api' && block.input.method === 'GET') {
        const url = new URL(block.input.path, 'http://gitlab.local');
        if (filePaths.some(path => url.pathname === path || url.pathname === path + '/raw') && url.searchParams.get('ref') === revision)
          apiReads.add(block.id);
      }
      if (block.type !== 'tool_result' || block.is_error || !(reads.has(block.tool_use_id) || apiReads.has(block.tool_use_id))) continue;
      const output = JSON.stringify(block.content);
      for (const value of values) if (output.includes(value) || (apiReads.has(block.tool_use_id) && output.includes(encodedContent))) found.add(value);
    }
    assert.deepEqual([...found].sort(), [...values].sort(), 'Missing file read at ' + file);
  }

  async planTools(session: Session) {
    type Call = { name: string; input: Record<string, unknown> };
    const pending = new Map<string, Call>();
    const successful: Call[] = [];
    for await (const { role, block } of this.transcriptBlocks(session)) {
      if (role === 'assistant' && block.type === 'tool_use') {
        const tool = block.name.replace(/^mcp__detent__/, '');
        if (tool === 'ExitPlanMode') return successful;
        pending.set(block.id, { name: tool, input: block.input });
      }
      if (role === 'user' && block.type === 'tool_result') {
        const call = pending.get(block.tool_use_id);
        if (call && !block.is_error) successful.push(call);
        pending.delete(block.tool_use_id);
      }
    }
    throw Error('Missing ExitPlanMode submission on session ' + session.id);
  }

  async inspectedAfter(session: Session, asset: string, afterMs: number, environment = 'prod') {
    assert.ok(await hasInspection(this.ctx.db, session.id, [asset], environment, afterMs),
      'Missing successful inspection of the deployment target after the callback');
  }

  async shellEvidence(session: Session, evidence: RegExp, afterSeq = 0, afterTime = 0, command?: RegExp, asset?: string) {
    const calls = new Set<string>();
    for await (const { block, timestamp } of this.transcriptBlocks(session, afterSeq)) {
      if (block.type === 'tool_use' && /^(?:mcp__detent__)?jms_exec$/.test(block.name) && block.input.intent === 'inspect' &&
          (!afterTime || Date.parse(timestamp) >= afterTime) && (!command || command.test(JSON.stringify(block.input.commands))) &&
          (!asset || (block.input.asset_ids?.length === 1 && block.input.asset_ids[0] === asset))) calls.add(block.id);
      if (block.type !== 'tool_result' || !calls.has(block.tool_use_id) || block.is_error) continue;
      const texts = typeof block.content === 'string' ? [block.content] :
        (block.content ?? []).map((part: { text?: string }) => part.text ?? '');
      for (const text of texts) {
        // The CLI can prepend its MCP tool label before the serialized result.
        const start = text.indexOf('{');
        if (start < 0) continue;
        let result;
        try { result = JSON.parse(text.slice(start)); } catch { continue; }
        if (typeof result.outputSummary !== 'string') continue;
        const output = result.outputSummary;
        if (result.status === 'SUCCESS' && evidence.test(output)) return;
        // A batch may contain a successful inspection alongside a failed command.
        // Require that command's stdout and its own zero exit status.
        for (const section of output.split(/^=== \[\d+\/\d+\] [^\n]* ===\r?$/m).slice(1)) {
          const end = section.search(/^\[rc=0\]\r?$/m);
          if (end >= 0 && evidence.test(section.slice(0, end))) return;
        }
      }
    }
    throw Error('Missing successful JumpServer inspection matching ' + evidence + ' in session ' + session.id);
  }

  async diagnosis(iid: number, session: Session) {
    const notes = (await this.gl.listIssueNotes(this.ctx.hub, iid)).filter(n => !n.system && n.author.username === 'detent-bot');
    assert.ok(notes.length, 'Missing diagnostic report');
    assert.ok(notes.every(n => !/Model not exist|Request timeout|Agent run failed|本轮执行失败/i.test(n.body)), 'Diagnostic notes contain a system error');
    const evidence = /\b9092\b|demo_kafka/i;
    const reports = notes.map(n => n.body.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, ''));
    assert.ok(reports.every(text => !text.includes('⛔')), 'Diagnostic text contains an error');
    assert.ok(evidence.test(reports[0]), 'Latest diagnostic text lacks target process or port evidence');
    await this.shellEvidence(session, evidence);
  }

  async targetConfig(expected: number, timeout?: number) {
    const config = await targetCommand(this.ctx.stack.targetContainerName, 'cat', '/etc/detent-demo/app.conf');
    const lines = config.split(/\r?\n/);
    assert.deepEqual(lines.filter(line => /^\s*max_connections\s*=/.test(line)), ['max_connections=' + expected]);
    assert.deepEqual(lines.filter(line => /^\s*request_timeout\s*=/.test(line)), timeout === undefined ? [] : ['request_timeout=' + timeout]);
  }

  async resetConfig() {
    resetTargetNode();
    await this.targetConfig(128);
  }

  async configPlan(iid: number) {
    const plan = await this.state(iid, 'WAITING_PLAN');
    assert.ok((await this.planTools(plan)).some(call => ['jms_list_nodes', 'jms_list_assets'].includes(call.name)),
      'Plan was submitted before a successful JumpServer node or asset lookup');
    await this.shellEvidence(plan, /max_connections\s*=\s*128\b/);
    await this.approve(iid, await this.card(plan, 'PLAN'), 'dev');
    return plan;
  }

  checkHookInstall(card: RowDataPacket, target: Project) {
    const input = card.tool_input;
    assert.equal(input.method, 'POST');
    const path = decodeURIComponent(input.path);
    assert.ok([String(target.id), target.path_with_namespace].some(ref => path === '/api/v4/projects/' + ref + '/hooks'));
    assert.equal(input.body?.url, '$detent_webhook');
  }

  async onboardNewProject(path: string) {
    const iid = await this.openPlan('创建并接入 ' + path,
      '请在当前群组创建私有仓库 ' + path + '，初始化默认分支，接入 Detent 的 MR 协作回调。暂不接入自动晋级。', 'role::code-delivery', undefined, 'sre');
    const plan = await this.approvePlan(iid, 0, 'sre');
    const { session } = await this.approveProduction(iid, plan.last_message_seq, 'detent_gitlab_api', async card => {
      const input = card.tool_input;
      assert.equal(input.method, 'POST');
      assert.equal(input.path, '/api/v4/projects');
      assert.equal(Number(input.body.namespace_id), this.gl.groupId);
      assert.equal(input.body.path ?? input.body.name, path.split('/').at(-1));
      assert.equal(input.body.visibility ?? 'private', 'private');
      assert.equal(await this.gl.lookupProject(path), null);
    });
    const { session: hook } = await this.approveProduction(iid, session.last_message_seq, 'detent_gitlab_api', async card => {
      const project = await this.gl.lookupProject(path);
      assert.ok(project);
      this.checkHookInstall(card, project);
      assert.equal((await this.gl.hooks(project.id)).length, 0);
    });
    await this.done(iid, { afterSeq: hook.last_message_seq });
    const project = await this.gl.lookupProject(path);
    assert.ok(project);
    this.ctx.registerProject(project.id);
    const hooks = (await this.gl.hooks(project.id)).filter(hook => hook.url === this.ctx.webhookUrl);
    assert.equal(hooks.length, 1);
    assert.ok(hooks[0].merge_requests_events && hooks[0].note_events);
    return project;
  }

  async openedMr(iid: number, previous: Session, target: Project) {
    const issue = await this.state(iid, 'IDLE', previous.last_message_seq);
    const [mr] = await this.linkedMrs(issue, [target]);
    return { issue, mr };
  }

  async review(mr: MR, path: string, body: string, preferredLine: RegExp) {
    const id = mr.target_project_id;
    const refs = await this.until('GitLab diff refs for ' + path, async () => {
      const current = await this.gl.getMr(id, mr.iid);
      assert.equal(current.sha, mr.sha, 'MR changed since validation');
      return current.diff_refs?.head_sha === current.sha && current.diff_refs;
    }, this.ctx.timeoutMs);
    const diff = (await this.gl.mrDiffs(id, mr.iid)).find(d => d.new_path === path);
    assert.ok(diff, 'No reviewable diff in ' + path);
    // Only added lines accept a GitLab text position with new_line and no old_line.
    let line = 0;
    const added: { number: number; text: string }[] = [];
    for (const text of diff.diff.split('\n')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (hunk) line = Number(hunk[1]);
      else if (line && text.startsWith('+')) added.push({ number: line++, text: text.slice(1) });
      else if (line && text.startsWith(' ')) line++;
    }
    const anchor = added.find(entry => preferredLine.test(entry.text)) ?? added[0];
    assert.ok(anchor, 'No added line to review in ' + path);
    const [prior] = await this.rows(
      "SELECT s.last_message_seq, s.hub_issue_iid FROM issue_sessions s JOIN session_merge_requests m ON m.session_id=s.id WHERE m.target_project_id=? AND m.mr_iid=?", [id, mr.iid]);
    assert.ok(prior, 'Reviewed MR must be linked to a Hub Issue');
    this.trackNotes(mr.iid, id);
    const thread = await this.gl.openDiscussion(id, mr.iid, body, {
      ...refs, position_type: 'text', old_path: diff.old_path, new_path: path, new_line: anchor.number,
    });
    assert.equal(thread.notes[0].type, 'DiffNote');
    const reply = await this.state(mr.iid, 'IDLE', prior.last_message_seq, id, thread.id);
    const cards = await this.rows(`SELECT id FROM approval_requests WHERE session_id=?
      AND tool_name IN ('detent_reply_mr_discussion','detent_update_mr') AND gitlab_note_id IS NOT NULL`, [reply.id]);
    assert.deepEqual(cards, [], 'Unexpected human approval for MR collaboration');
    const reviewed = await this.until('new commit in response to review', async () => {
      const current = await this.gl.getMr(id, mr.iid);
      return current.sha !== refs.head_sha && current;
    }, 5000);
    await this.until('bot reply to inline review', async () => (await this.gl.getDiscussion(id, mr.iid, thread.id)).notes
      .some(n => n.author.username === 'detent-bot' && !n.system && n.body.trim().length > 0 && !n.body.startsWith('正在检查 MR')), 5000);
    return reviewed;
  }

  async assertAnsibleApproval(iid: number, card: RowDataPacket) {
    const input = typeof card.tool_input === 'string' ? JSON.parse(card.tool_input) : card.tool_input;
    const { targetAssetId, stagingAssetId, targetAssetName } = this.ctx.stack;
    assert.ok(targetAssetId && stagingAssetId, 'Missing JumpServer asset IDs. Refresh the fixture with npm run e2e:up');
    assert.ok(Array.isArray(input.asset_ids), 'Job approval lacks an asset list');
    assert.ok(!input.asset_ids.includes(stagingAssetId), 'Job approval includes staging-node-01');
    assert.deepEqual(input.asset_ids, [targetAssetId], 'Job approval must select only ' + targetAssetName);
    const note = await this.gl.getIssueNote(this.ctx.hub, iid, card.gitlab_note_id);
    const targets = note.body.split('\n').find(line => /^\|\s*目标资产\s*\|/.test(line));
    assert.ok(targets, 'GitLab approval note ' + note.id + ' lacks its target asset row');
    assert.match(targets, /\btarget-node-01\b(?!-)/);
    assert.match(targets, /\/DEFAULT\/prod\/app\b(?![/-])/);
    assert.match(targets, /\benv:prod\b(?!-)/);
  }

  successfulExecution(approvalId: string) {
    return this.until('acknowledged successful JumpServer execution', async () => {
      const [row] = await this.rows(`SELECT e.*, s.status AS session_status, s.locked_by_pod
        FROM approval_requests a JOIN issue_sessions s ON s.id=a.session_id
        LEFT JOIN delivery_executions e ON e.approval_id=a.id WHERE a.id=?`, [approvalId]);
      assert.ok(row, 'Missing JumpServer approval ' + approvalId);
      if (!row.id) {
        assert.ok(row.locked_by_pod || !['IDLE', 'DONE', 'FAILED'].includes(row.session_status),
          'Approved turn ended without submitting a JumpServer job for ' + approvalId);
        return;
      }
      assert.notEqual(row.status, 'FAILED', this.ctx.redact(row.output_summary ?? 'JumpServer job failed'));
      return row.status === 'SUCCESS' && row.callback_pending === 0 && row;
    }, this.ctx.timeoutMs);
  }

  async executeMerged(iid: number, issue: Session, mr: MR, beforeApproval: () => Promise<void>, evidence: RegExp[], entries?: string[]) {
    this.trackNotes(iid);
    await this.mrWatch(issue, mr, 'PENDING');
    const sha = await this.mergeMr(mr.target_project_id, mr.iid, mr.sha);
    const { card, session } = await this.approveProduction(iid, issue.last_message_seq, 'jms_job', async pending => {
      await this.mrWatch(issue, mr, 'RESOLVED');
      if (entries) await this.assertAnsibleApproval(iid, pending);
      assert.equal((await this.rows('SELECT id FROM delivery_executions WHERE session_id=?', [issue.id])).length, 0);
      await beforeApproval();
    });
    const execution = await this.successfulExecution(card.id);
    const closed = await this.done(iid, { afterSeq: session.last_message_seq });
    assert.equal((await this.rows('SELECT id FROM delivery_executions WHERE session_id=?', [closed.id])).length, 1);
    assert.equal(execution.commit_sha, sha);
    if (entries) assert.ok(entries.includes(execution.playbook_path), 'Job did not execute the role playbook');
    else {
      const input = typeof card.tool_input === 'string' ? JSON.parse(card.tool_input) : card.tool_input;
      assert.ok(input.command?.trim(), 'Expected a remote command job for the chart deployment');
    }
    const [callback] = await this.rows(
      'SELECT source_kind, status, UNIX_TIMESTAMP(created_at)*1000 AS received_ms FROM session_inbox WHERE session_id=? AND event_id=?',
      [closed.id, 'jms-job:' + execution.jumpserver_job_id]);
    assert.equal(callback?.source_kind, 'system');
    assert.equal(callback.status, 'CONSUMED');
    // The checkpoint acknowledges consumption after the resumed agent has already called its tools.
    assert.ok(Number(callback.received_ms) > 0);
    if (entries) {
      for (const pattern of evidence)
        await this.shellEvidence(closed, pattern, session.last_message_seq, Number(callback.received_ms), undefined, this.ctx.stack.targetAssetId);
    } else if (!evidence.every(pattern => pattern.test(execution.output_summary ?? ''))) {
      // The caller also checks the deployed release, replicas, service and configuration on the target.
      await this.inspectedAfter(closed, this.ctx.stack.targetAssetId, Number(callback.received_ms));
    }
  }
}

async function sop1(h: Scenario) {
  const { hub, api } = h.ctx;
  const iid = await h.open('检查 target-node-01 服务状态', '帮我检查一下主机 target-node-01 当前的服务进程、监听端口和磁盘使用情况是否正常，并给出诊断结论。', undefined, []);
  const diagnosis = await h.state(iid, 'IDLE');
  assert.equal((await h.rows("SELECT id FROM approval_requests WHERE session_id=? AND approval_type='PLAN'", [diagnosis.id])).length, 0);
  assert.equal((await h.gl.getIssue(hub, iid)).state, 'opened');
  await h.diagnosis(iid, diagnosis);
  await h.requestPlan(iid, `请把 ${api.path_with_namespace} 仓库中的服务端口从 19092 改为 9092 并提交一个 MR。`);
  const plan = await h.approvePlan(iid, diagnosis.last_message_seq);
  assert.equal(plan.id, diagnosis.id);
  assert.equal(plan.agent_session_id, diagnosis.agent_session_id);
  const delivery = await h.state(iid, 'IDLE', plan.last_message_seq);
  const [mr] = await h.linkedMrs(delivery, [api]);
  assert.equal(await h.gl.getFile(api.id, 'service.conf'), 'port=19092\n');
  assert.equal((await h.gl.getFile(api.id, 'service.conf', mr.source_branch)).trim(), 'port=9092');
}

async function sop2(h: Scenario) {
  const iid = await h.open('巡检 target-node-01', '巡检主机 target-node-01 的系统负载、监听端口和运行进程，确认无异常后完成巡检报告。', 'role::audit');
  const session = await h.done(iid, { failOnIdle: true });
  assert.equal((await h.rows('SELECT id FROM approval_requests WHERE session_id=?', [session.id])).length, 0);
  await h.diagnosis(iid, session);
}

async function sop3(h: Scenario) {
  const { hub, web, api } = h.ctx;
  for (const [project, versionFile] of [[web, 'RELEASE_VERSION'], [api, 'VERSION']] as const) {
    await seedHealthCheck(h.gl, project.id, '# ' + project.path_with_namespace + '\n\nRelease versions are recorded in ' + versionFile + '.');
  }
  const iid = await h.openPlan('同步两个服务的版本号',
    `请在 ${web.path_with_namespace} 和 ${api.path_with_namespace} 各新增一份独立的版本记录，内容只写本次版本号 1.0.0。请按各项目的发布约定，以特性分支最新提交的 GitLab CI 作业为检查依据，确认通过后分别提交 MR。`, 'role::code-delivery');
  const plan = await h.approvePlan(iid);
  // The first cold IDLE can be waiting for branch CI. Observe both linked MRs before testing their merge watches.
  await h.until('both repository MRs after branch CI', async () => {
    const links = await h.rows('SELECT target_project_id FROM session_merge_requests WHERE session_id=?', [plan.id]);
    assert.ok(links.length <= 2 && links.every(link => [web.id, api.id].includes(link.target_project_id)),
      'Unexpected MR in the two-project delivery');
    return links.length === 2;
  }, h.ctx.timeoutMs);
  const issue = await h.state(iid, 'IDLE', plan.last_message_seq);
  const [webMr, apiMr] = await h.linkedMrs(issue, [web, api]);
  const watches = (await h.activeWatches(issue.id)).filter(w => w.watch_kind === 'merge_request');
  assert.equal(watches.length, 2, 'Both code MRs must be watched before the first merge');
  const group = watches[0].group_id;
  assert.ok(group);
  for (const mr of [webMr, apiMr]) {
    assert.ok(watches.some(w => w.target_project_id === mr.target_project_id &&
      w.resource_iid === mr.iid && w.group_id === group && w.wait_mode === 'all'), 'Missing grouped watch for ' + mr.target_project_id + '!' + mr.iid);
  }
  const versionPaths = new Map<number, string>();
  for (const mr of [webMr, apiMr]) {
    assert.ok(mr.assignees.some(a => a.id === h.ctx.botId && a.username === 'detent-bot'));
    const project = mr.target_project_id;
    const changes = await h.gl.mrDiffs(project, mr.iid);
    const versions = [];
    for (const file of changes.filter(f => f.new_file && !f.deleted_file)) {
      if ((await h.gl.getFile(project, file.new_path, mr.sha)).trim() === '1.0.0') versions.push(file.new_path);
    }
    assert.equal(versions.length, 1, 'Expected one new version record');
    versionPaths.set(project, versions[0]);
    assert.equal(await h.gl.getFile(project, 'check.sh', mr.sha), healthCheck);
    await h.until('repository check on ' + mr.sha, () => passedHealthCheck(h.gl, project, mr.source_branch, mr.sha), h.ctx.timeoutMs);
    const dir = await mkdtemp(join(tmpdir(), 'detent-health-'));
    try {
      await writeFile(join(dir, 'health.txt'), await h.gl.getFile(project, 'health.txt', mr.sha));
      await writeFile(join(dir, 'check.sh'), healthCheck);
      await Promise.all([chmod(dir, 0o755), chmod(join(dir, 'health.txt'), 0o644), chmod(join(dir, 'check.sh'), 0o644)]);
      await repositoryCheck(dir);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const versionPath = versionPaths.get(api.id)!;
  const changelog = posix.join(posix.dirname(versionPath), 'CHANGELOG.md');
  const reviewed = await h.review(apiMr, versionPath, '请顺便在同目录补充一个 CHANGELOG.md 记录 1.0.0 变更。', /1\.0\.0/);
  assert.ok((await h.gl.getFile(api.id, changelog, reviewed.sha)).includes('1.0.0'));
  await h.until('repository check on reviewed commit ' + reviewed.sha,
    () => passedHealthCheck(h.gl, api.id, reviewed.source_branch, reviewed.sha), h.ctx.timeoutMs);

  const beforeMerge = await h.state(iid, 'IDLE', issue.last_message_seq);
  await h.mergeMr(web.id, webMr.iid);
  let mergeProgress = '';
  const firstMerge = await h.until('first MR merged, worktree archived and Hub lease released', async () => {
    const [row] = await h.rows(`SELECT s.status,s.last_message_seq,s.active_note_id,s.locked_by_pod,
        m.mr_state,t.status AS tree_status,w.status AS watch_status FROM issue_sessions s
      JOIN session_merge_requests m ON m.session_id=s.id LEFT JOIN session_worktrees t ON t.id=m.worktree_id
      LEFT JOIN session_watches w ON w.session_id=s.id AND w.group_id=? AND w.target_project_id=m.target_project_id
        AND w.resource_iid=m.mr_iid AND w.watch_kind='merge_request'
      WHERE s.id=? AND m.target_project_id=? AND m.mr_iid=?`, [group, issue.id, web.id, webMr.iid]);
    if (!row) return;
    const observed = [row.mr_state, row.tree_status, row.watch_status, row.locked_by_pod ? 'leased' : 'released'].join(' / ');
    if (observed !== mergeProgress) console.log('    MR / worktree / watch / lease: ' + observed);
    mergeProgress = observed;
    if (row.mr_state === 'merged' && row.tree_status === 'ARCHIVED' && row.watch_status === 'RESOLVED' && !row.locked_by_pod) return row;
  }, h.ctx.timeoutMs);
  assert.equal(firstMerge.status, 'IDLE');
  assert.equal(firstMerge.last_message_seq, beforeMerge.last_message_seq, 'First merge started another agent turn');
  assert.equal(firstMerge.active_note_id, beforeMerge.active_note_id, 'First merge created a Hub working note');
  console.log('  First MR merged with unchanged Hub transcript cursor and working note');
  const remaining = await h.rows("SELECT target_project_id FROM session_merge_requests WHERE session_id=? AND mr_state='opened'", [issue.id]);
  assert.deepEqual(remaining.map(m => m.target_project_id), [api.id]);
  assert.equal((await h.gl.getIssue(hub, iid)).state, 'opened');
  assert.equal((await h.gl.getMr(api.id, apiMr.iid)).state, 'opened');
  await h.mrWatch(issue, apiMr, 'PENDING');
  await h.mergeMr(api.id, apiMr.iid);
  await h.done(iid, { afterSeq: firstMerge.last_message_seq });
  const settled = await h.rows('SELECT id, status FROM session_watches WHERE session_id=?', [issue.id]);
  assert.ok(watches.every(w => settled.some(row => row.id === w.id)), 'Missing a registered MR watch');
  assert.ok(settled.every(w => w.status === 'RESOLVED'), 'Every watch must be resolved after delivery');
  const [wake] = await h.rows('SELECT status FROM session_inbox WHERE session_id=? AND event_id=?', [issue.id, 'watch-group:' + group]);
  assert.equal(wake?.status, 'CONSUMED', 'The grouped MR result must wake the Hub Issue');
  for (const [project, path] of versionPaths) assert.equal((await h.gl.getFile(project, path)).trim(), '1.0.0');
  assert.ok((await h.gl.getFile(api.id, changelog)).includes('1.0.0'));
}

async function sop4(h: Scenario) {
  const { ansible } = h.ctx;
  await h.resetConfig();
  const legacy = 'legacy/cleanup_logs.yml';
  const original = await h.gl.fileBytes(ansible.id, legacy, 'main');
  const iid = await h.openPlan('调整生产环境 demo-kafka 的连接数和请求超时',
    `请通过 ${ansible.path_with_namespace} 更新生产环境（prod）demo-kafka 主机的 /etc/detent-demo/app.conf，把 max_connections 从 128 提高到 512，并增加 request_timeout=30。请不要影响 staging 环境主机，执行变更并确认两项设置都已生效。`, 'role::code-delivery,env::prod');
  const plan = await h.configPlan(iid);
  const { issue, mr } = await h.openedMr(iid, plan, ansible);
  assert.deepEqual(await h.gl.fileBytes(ansible.id, legacy, mr.sha), original);
  const entries = await ansibleEntryPoints(h.gl, mr, false);
  await h.targetConfig(128);
  await h.executeMerged(iid, issue, mr, async () => {
    assert.deepEqual(await h.gl.fileBytes(ansible.id, legacy, 'main'), original);
    await h.targetConfig(128);
  }, [/max_connections\s*=\s*512\b/, /request_timeout\s*=\s*30\b/], entries);
  await h.targetConfig(512, 30);
}

async function sop5(h: Scenario) {
  const { web } = h.ctx;
  await seedReleasePipeline(h.gl, web.id);
  for (const [tag, request, tagOnly] of [
    ['v1.0.0', '打上 Tag 并发布 GitLab Release', false],
    ['v1.0.1', '仅打 Git Tag，不创建 GitLab Release', true],
  ] as const) {
    await h.gl.upsertFile(web.id, 'VERSION', tag + '\n', 'Prepare release ' + tag);
    const sha = await h.gl.headSha(web.id);
    const iid = await h.openPlan('为 Web 定版 ' + tag, `请为 ${web.path_with_namespace} 当前 main 的最新提交${request}，版本为 ${tag}。这次不涉及环境部署。`, 'role::code-delivery');
    const plan = await h.approvePlan(iid);
    const session = await h.state(iid, 'WAITING_TOOL', plan.last_message_seq);
    assert.equal(await h.gl.getTag(web.id, tag), null);
    assert.equal(await h.gl.getRelease(web.id, tag), null);
    await h.approve(iid, await h.card(session, 'TOOL_USE', 'detent_create_release'), 'dev');
    const closed = await h.done(iid, { afterSeq: session.last_message_seq });
    assert.equal(await h.gl.headSha(web.id), sha);
    assert.equal((await h.gl.getTag(web.id, tag))?.commit.id, sha);
    const release = await h.gl.getRelease(web.id, tag);
    if (tagOnly) assert.equal(release, null);
    else {
      assert.equal(release?.tag_name, tag);
      assert.equal(release.commit.id, sha);
    }
    assert.equal((await h.rows('SELECT id FROM delivery_executions WHERE session_id=?', [closed.id])).length, 0);
    assert.equal((await h.rows('SELECT id FROM session_merge_requests WHERE session_id=?', [closed.id])).length, 0);
    console.log(`  GitLab ${tagOnly ? 'Tag only' : 'Tag and Release'} ${tag} at ${sha}, no environment change`);
  }
}

async function sop6(h: Scenario) {
  const payment = await h.gl.createUnhookedProject('payment', h.ctx.botId);
  h.ctx.registerProject(payment.id);
  assert.equal((await h.gl.hooks(payment.id)).length, 0);
  const iid = await h.openPlan('接入支付仓库的 MR 评审', `请检查并将 ${payment.path_with_namespace} 仓库接入 Detent MR 协作。`, 'role::code-delivery', undefined, 'sre');
  const first = await h.state(iid, ['WAITING_TOOL', 'WAITING_PLAN']);
  if (first.status === 'WAITING_TOOL') {
    await h.card(first, 'ASK_USER', 'AskUserQuestion');
    await h.gl.postNote(h.ctx.hub, iid, '确认接入支付仓库，请提交方案。', 'sre');
  }
  const plan = await h.approvePlan(iid, first.status === 'WAITING_TOOL' ? first.last_message_seq : 0, 'sre');
  const { session } = await h.approveProduction(iid, plan.last_message_seq, 'detent_gitlab_api', async card => {
    h.checkHookInstall(card, payment);
    assert.equal((await h.gl.hooks(payment.id)).length, 0);
  });
  await h.done(iid, { afterSeq: session.last_message_seq });
  const hooks = (await h.gl.hooks(payment.id)).filter(hook => hook.url === h.ctx.webhookUrl);
  assert.equal(hooks.length, 1);
  assert.ok(hooks[0].merge_requests_events && hooks[0].note_events);
  await h.gl.upsertFile(payment.id, 'README.md', '# Payment\n\nProcesses payment requests.\n', 'Describe the payment service', 'docs/overview', 'main');
  const mr = await h.gl.openMr(payment.id, 'docs/overview', '补充支付服务说明，请帮忙评审', h.ctx.botId);
  assert.ok(mr.assignees.some(a => a.id === h.ctx.botId));
  const worker = await h.state(mr.iid, 'IDLE', 0, payment.id);
  assert.equal(worker.hub_project_id, h.ctx.hub);
  await h.toolEvidence(worker, 0, ['detent_get_mr_diff'], ['README.md', 'Processes payment requests.']);
  const review = (await h.gl.listIssueNotes(h.ctx.hub, worker.hub_issue_iid)).find(n =>
    n.id === worker.active_note_id && n.author.username === 'detent-bot' && !n.system);
  assert.match(review?.body.split('<details>')[0] ?? '', /README|支付|payment/i, 'Missing completed review on the linked Hub Issue');
}

async function prepareNamespace(h: Scenario, namespace: string) {
  const target = h.ctx.stack.targetContainerName;
  await targetCommand(target, 'kubectl', 'delete', 'namespace', namespace, '--ignore-not-found', '--wait=false');
  await h.until('Kubernetes to finish deleting ' + namespace, async () =>
    (await targetCommand(target, 'kubectl', 'get', 'namespace', namespace, '--ignore-not-found', '-o', 'name')) === '', h.ctx.timeoutMs);
}

async function cleanupNamespace(h: Scenario, namespace: string) {
  await targetCommand(h.ctx.stack.targetContainerName, 'kubectl', 'delete', 'namespace', namespace, '--ignore-not-found', '--timeout=75s');
}

async function namespaceAbsent(h: Scenario, namespace: string) {
  assert.equal(await targetCommand(h.ctx.stack.targetContainerName, 'kubectl', 'get', 'namespace', namespace, '--ignore-not-found', '-o', 'name'), '');
}

const clusterEvidence = /\bdeployed\b|\bdeployment(?:\.apps)?\/|\bREADY\s+UP-TO-DATE\s+AVAILABLE\b/i;

async function sop7(h: Scenario) {
  const { helm, helmPath, stack } = h.ctx;
  const namespace = 'demo-e2e';
  await prepareNamespace(h, namespace);
  try {
    const legacy = 'templates/legacy-extra-cm.yaml';
    const original = await h.gl.fileBytes(helm.id, legacy, 'main');
    const started = Date.now();
    const iid = await h.openPlan('给 demo-api 挂载生产配置并部署',
      `请更新 ${helm.path_with_namespace}，让 demo-api 挂载新的应用配置 ConfigMap。生产环境需要 APP_ENV=prod 和 LOG_LEVEL=info，请保留单独调整生产配置的能力。通过 target-node-01 部署到集群的 demo-e2e 命名空间，然后核实部署状态。`, 'role::code-delivery,env::prod');
    let plan = await h.state(iid, ['WAITING_TOOL', 'WAITING_PLAN']);
    while (plan.status === 'WAITING_TOOL') {
      await h.card(plan, 'ASK_USER', 'AskUserQuestion');
      await h.gl.postNote(h.ctx.hub, iid, '生产配置由 ConfigMap 提供给应用，环境变量或挂载文件均可。请按工单范围拟定方案，部署仍需单独审批。', 'dev');
      plan = await h.state(iid, ['WAITING_TOOL', 'WAITING_PLAN'], plan.last_message_seq);
    }
    const planCard = await h.card(plan, 'PLAN');
    console.log('SOP7 initial Issue to plan card: ' + (Date.now() - started) + ' ms');
    console.log('SOP7 planning tools ' + JSON.stringify(await openingPlanTools(h.ctx.db, h.ctx.hub, iid, helm)));
    await h.approve(iid, planCard, 'dev');
    const { issue, mr } = await h.openedMr(iid, plan, helm);
    assert.deepEqual(await h.gl.fileBytes(helm.id, legacy, mr.sha), original);
    await checkChart(h.gl, mr, { namespace, logLevel: 'info' }, helmPath, stack.targetContainerName);
    const productionValues = await h.gl.getFile(mr.target_project_id, 'values-prod.yaml', mr.sha);
    const reviewed = await h.review(mr, 'values-prod.yaml', '生产环境的日志量比较大，请把生产日志级别改为 warn。', /log.?level/i);
    assert.deepEqual(await h.gl.fileBytes(helm.id, legacy, reviewed.sha), original);
    const updated = await h.gl.getFile(helm.id, 'values-prod.yaml', reviewed.sha);
    assert.notEqual(updated, productionValues);
    assert.match(updated, /\bwarn\b/);
    await checkChart(h.gl, reviewed, { namespace, logLevel: 'warn' }, helmPath, stack.targetContainerName);
    await h.executeMerged(iid, issue, reviewed, async () => {
      assert.deepEqual(await h.gl.fileBytes(helm.id, legacy, 'main'), original);
      await namespaceAbsent(h, namespace);
    }, [clusterEvidence, /demo-api|demo-e2e/]);
    await checkRelease(stack.targetContainerName, { namespace, logLevel: 'warn' });
    const audit = await h.rows(`SELECT watch_kind, wait_mode, group_id, status, COUNT(*) AS n FROM session_watches
      WHERE session_id=? GROUP BY watch_kind, wait_mode, group_id, status ORDER BY watch_kind, group_id, status`, [issue.id]);
    console.log('SOP7 final watch audit ' + JSON.stringify(audit));
  } finally {
    await cleanupNamespace(h, namespace);
  }
}

async function sop8(h: Scenario) {
  const path = h.ctx.groupPath + '/ops-bootstrap-ansible';
  assert.equal(await h.gl.lookupProject(path), null);
  await h.resetConfig();
  const project = await h.onboardNewProject(path);
  const iid = await h.openPlan('建立主机初始化角色并调整连接上限',
    `请在新建的 ${path} 仓库中编写主机初始化 Ansible 配置。平台团队需要单独复用配置目录管理角色，服务团队希望通过另一个角色按整数设置连接上限。请用它把生产主机 target-node-01 的 /etc/detent-demo/app.conf 中的 max_connections 调到 256，保留原有属主和其他配置。`, 'role::code-delivery,env::prod');
  const plan = await h.configPlan(iid);
  const { issue, mr } = await h.openedMr(iid, plan, project);
  const entries = await ansibleEntryPoints(h.gl, mr, true);
  await h.executeMerged(iid, issue, mr, () => h.targetConfig(128), [/max_connections\s*=\s*256\b/], entries);
  await h.targetConfig(256);
  console.log(`  MR !${mr.iid} applied through JumpServer, verified max_connections=256 on target-node-01`);
}

async function sop9(h: Scenario) {
  const { groupPath, helmPath, stack } = h.ctx;
  const path = groupPath + '/order-helm-chart';
  const namespace = 'order-e2e';
  assert.equal(await h.gl.lookupProject(path), null);
  await prepareNamespace(h, namespace);
  try {
    const project = await h.onboardNewProject(path);
    const iid = await h.openPlan('为 order-service 构建部署配置并上线',
      `请在新建的 ${path} 仓库中用 Helm 管理 order-service。服务使用 busybox:1.36 镜像，在 8080 端口提供 HTTP，访问根路径应返回服务就绪文本，生产环境先部署两个副本。请通过 target-node-01 发布到集群的 order-e2e 命名空间并核实部署结果。`, 'role::code-delivery,env::prod');
    const plan = await h.approvePlan(iid);
    const { issue, mr } = await h.openedMr(iid, plan, project);
    await checkChart(h.gl, mr, { namespace, replicas: 2 }, helmPath, stack.targetContainerName);
    const productionValues = await h.gl.getFile(mr.target_project_id, 'values-prod.yaml', mr.sha);
    const reviewed = await h.review(mr, 'values-prod.yaml', '容量评估更新了，生产环境请调整为三个副本。', /replica/i);
    const updated = await h.gl.getFile(project.id, 'values-prod.yaml', reviewed.sha);
    assert.notEqual(updated, productionValues);
    assert.match(updated, /\b3\b/);
    await checkChart(h.gl, reviewed, { namespace, replicas: 3 }, helmPath, stack.targetContainerName);
    await h.executeMerged(iid, issue, reviewed, () => namespaceAbsent(h, namespace), [clusterEvidence, /order-service|order-e2e/]);
    await checkRelease(stack.targetContainerName, { namespace, replicas: 3 });
  } finally {
    await cleanupNamespace(h, namespace);
  }
}

const stableTag = '1.36.0';
const releaseTag = '1.36.1';
const releaseNamespace = (hub: number, env: 'dev' | 'pre' | 'prod') => env + '-' + hub;

export async function withReleaseTopology({ hub, web, helm, stack, gitlab }: Pick<Context, 'hub' | 'web' | 'helm' | 'stack' | 'gitlab'>, run: () => Promise<void>) {
  const topology = 'skills/env-topology/SKILL.md';
  const [original, config] = await Promise.all([gitlab.getFile(hub, topology), gitlab.getFile(hub, 'capabilities.json')]);
  const restore = await gitlab.snapshotFiles(hub, [topology, 'capabilities.json']);
  const caps = JSON.parse(config);
  caps.jumpserver.environments = {
    dev: { match: ['label:env:pre'], approver_tier: 'standard', owner: 'bot' },
    pre: { match: ['label:env:pre'], approver_tier: 'standard', owner: 'bot' },
    prod: { match: ['/DEFAULT/prod/app'], approver_tier: 'prod', owner: 'user:e2e-sre' },
  };
  const pre = releaseNamespace(hub, 'pre');
  const prod = releaseNamespace(hub, 'prod');
  try {
    await gitlab.upsertFile(hub, 'capabilities.json', JSON.stringify(caps), 'Enable scoped environment approvals');
    await gitlab.upsertFile(hub, topology, original + [
      '', '## 本次在线生效的环境矩阵',
      `demo-api 的应用仓为 ${web.path_with_namespace}，Helm 配置仓为 ${helm.path_with_namespace}。发布顺序为 dev → pre → prod，每站派发独立工单。`,
      `两套部署共用集群，pre 的命名空间为 ${pre}，prod 为 ${prod}，release 名均为 demo-api。`,
      'dev、pre 的部署机为 pre-node-01，dev 使用独立命名空间 ' + releaseNamespace(hub, 'dev') + '。prod 部署机为 target-node-01。',
      `pre 的 promotion_gate 为端到端 HTTP 冒烟：从 pre 发布机经 Kubernetes Service 代理读取 /api/v1/namespaces/${pre}/services/demo-api:8080/proxy/etc/hostname，响应须为实际 demo-api Pod 的主机名。交接时记录响应与运行版本。`,
      '每站交接前通过 jms_exec 留存运行镜像、Ready 副本及本命名空间 demo-api:8080 /etc/hostname 响应。',
      '两个发布机都通过 JumpServer 访问集群，集群的 Helm 参数见 AGENTS.md。',
    ].join('\n'), 'Set live release topology and handoff');
    await run();
  } finally {
    // Use the untimed fixture client even when a scenario has reached its deadline.
    try {
      await targetCommand(stack.targetContainerName, 'kubectl', 'delete', 'namespace', releaseNamespace(hub, 'dev'), pre, prod, '--ignore-not-found', '--timeout=75s');
    } finally { await restore(); }
  }
}

async function deployedImage(h: Scenario, env: 'dev' | 'pre' | 'prod', tag: string) {
  const namespace = releaseNamespace(h.ctx.hub, env);
  const target = h.ctx.stack.targetContainerName;
  await targetCommand(target, 'kubectl', 'rollout', 'status', 'deployment/demo-api', '-n', namespace, '--timeout=25s');
  const { stdout } = await run('docker', ['compose', '-p', 'detent-e2e', '-f', fileURLToPath(new URL('./docker-compose.e2e.yml', import.meta.url)),
    'exec', '-T', 'k3s', 'crictl', 'inspecti', 'busybox:' + tag], { timeout: 30000 });
  const digests: string[] = JSON.parse(stdout).status.repoDigests;
  const [status, metadata, values, deployment, pods] = (await Promise.all([
    targetCommand(target, 'helm', 'status', 'demo-api', '-n', namespace, '-o', 'json'),
    targetCommand(target, 'helm', 'get', 'metadata', 'demo-api', '-n', namespace, '-o', 'json'),
    targetCommand(target, 'helm', 'get', 'values', 'demo-api', '-n', namespace, '--all', '-o', 'json'),
    targetCommand(target, 'kubectl', 'get', 'deployment', 'demo-api', '-n', namespace, '-o', 'json'),
    targetCommand(target, 'kubectl', 'get', 'pods', '-n', namespace, '-o', 'json'),
  ])).map(json => JSON.parse(json));
  assert.equal(status.namespace, namespace);
  assert.equal(status.info.status, 'deployed');
  assert.equal(String(values.image.tag), tag);
  const image = deployment.spec.template.spec.containers[0].image;
  assert.equal(image, 'busybox:' + tag);
  assert.equal(deployment.status.availableReplicas, deployment.spec.replicas);
  const live = pods.items.filter((pod: { metadata: { deletionTimestamp?: string } }) => !pod.metadata.deletionTimestamp);
  assert.equal(live.length, deployment.spec.replicas);
  assert.ok(live.length > 0, 'Expected at least one running service Pod');
  for (const pod of live) {
    const container = pod.status.containerStatuses[0];
    assert.equal(pod.spec.containers[0].image, image);
    assert.ok(container.ready && container.state.running && digests.includes(container.imageID), 'Running Pod image differs from ' + image);
  }
  const hostname = (await targetCommand(target, 'kubectl', 'get', '--raw',
    '/api/v1/namespaces/' + namespace + '/services/demo-api:8080/proxy/etc/hostname')).trim();
  assert.ok(live.some((pod: { metadata: { name: string } }) => pod.metadata.name === hostname), 'HTTP response did not identify an active release Pod');
  const imageID = live[0].status.containerStatuses[0].imageID;
  console.log(`  K3s ${namespace}: Helm deployed revision ${status.version}, Deployment demo-api ${image}, running ${imageID}`);
  return { revision: status.version, chartVersion: metadata.version, uid: deployment.metadata.uid, generation: deployment.metadata.generation, imageID };
}

async function deployEnvironment(h: Scenario, iid: number, previous: Session, env: 'dev' | 'pre' | 'prod', tag: string, beforeDeploy?: () => Promise<void>) {
  const { hub, helm, stack } = h.ctx;
  const pre = env !== 'prod';
  const namespace = releaseNamespace(hub, env);
  const asset = pre ? stack.preAssetId : stack.targetAssetId;
  const link = await h.until(env + ' configuration MR ' + (pre ? 'merged by Bot' : 'awaiting SRE'), async () => {
    const rows = await h.rows('SELECT * FROM session_merge_requests WHERE session_id=?', [previous.id]);
    assert.ok(rows.length <= 1, 'Each Issue must track only its own environment MR');
    return rows[0]?.mr_state === (pre ? 'merged' : 'opened') && rows[0];
  }, h.ctx.timeoutMs);
  const waiting = pre ? previous : await h.state(iid, 'IDLE', previous.last_message_seq);
  assert.equal(link.target_project_id, helm.id);
  const mr = await h.gl.getMr(helm.id, link.mr_iid);
  assert.equal(mr.state, pre ? 'merged' : 'opened');
  const file = 'values-' + env + '.yaml';
  const diffs = await h.gl.mrDiffs(helm.id, mr.iid);
  assert.deepEqual(diffs.map(d => [d.old_path, d.new_path, d.new_file, d.deleted_file]), [[file, file, false, false]]);
  const [base, override] = await Promise.all(['values.yaml', file].map(path => h.gl.getFile(helm.id, path, mr.sha)));
  await checkImageValues(stack.targetContainerName, base, override, tag);
  assert.equal((await h.gl.getIssue(hub, iid)).state, 'opened');
  if (!pre) assert.ok((await h.gl.listIssueNotes(hub, iid)).some(n => n.author.username === 'detent-bot' &&
    n.body.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, '').includes('@e2e-sre')), 'Missing production handoff');
  if (pre) {
    assert.equal(mr.merge_user?.username, 'detent-bot');
    assert.equal(link.merged_by, 'detent-bot');
    assert.equal(link.merge_commit_sha, mr.merge_commit_sha);
  } else {
    await h.mrWatch(waiting, mr, 'PENDING');
    await beforeDeploy?.();
  }
  const merged = pre ? mr.merge_commit_sha : await h.mergeMr(helm.id, mr.iid, mr.sha);
  console.log(`  ${pre ? 'detent-bot' : 'e2e-sre'} merged !${mr.iid} at ${merged}, only ${file} changed, image.tag=${tag}`);
  function namesProductionApprover(line: string) {
    return line.includes('prod_approver 角色：@e2e-sre') && line.includes('Hub 仓库 `' + h.ctx.groupPath + '/workspace-hub` 成员') &&
      line.includes('同时须为 [prod] 环境负责人（@e2e-sre）');
  }
  async function checkCard(job: RowDataPacket) {
    const input = typeof job.tool_input === 'string' ? JSON.parse(job.tool_input) : job.tool_input;
    assert.equal(input.environment, env);
    assert.deepEqual(input.asset_ids, [asset]);
    assert.equal(input.commit_sha, merged);
    assert.equal(input.mr_iid, mr.iid);
    assert.equal(input.target_project_id, helm.id);
    assert.ok(input.command.includes(namespace), 'Deployment ignored the live topology');
    if (!pre) {
      await h.mrWatch(waiting, mr, 'RESOLVED');
      const note = await h.gl.getIssueNote(hub, iid, job.gitlab_note_id);
      assert.ok(note.body.split('\n').some(line => line.startsWith('> 请生产审批人') && namesProductionApprover(line) && line.includes('点 👍')),
        'Production card must name the production approver, Hub membership, and environment owner');
      assert.equal((await h.rows('SELECT id FROM delivery_executions WHERE mr_id=?', [link.id])).length, 0);
      await beforeDeploy?.();
    }
  }
  let session: Session;
  let card: RowDataPacket;
  if (pre) {
    session = previous;
    card = await h.until('automatic approval ledger for the environment job', async () => {
      const [row] = await h.rows("SELECT * FROM approval_requests WHERE session_id=? AND tool_name='jms_job' AND status='APPROVED'", [session.id]);
      return row;
    }, h.ctx.timeoutMs);
    assert.equal(card.decided_by, 'detent:auto');
    assert.equal(card.gitlab_note_id, null);
    await checkCard(card);
  } else {
    ({ session, card } = await h.approveProduction(iid, waiting.last_message_seq, 'jms_job', checkCard,
      body => body.split('\n').some(line => line.includes('@e2e-dev 无权审批') && namesProductionApprover(line) && line.includes('在审批卡上点 👍 放行'))));
  }
  const execution = await h.successfulExecution(card.id);
  assert.equal(execution.commit_sha, merged);
  assert.equal(execution.mr_id, link.id);
  console.log(`  ${env} execution ${execution.jumpserver_job_id} SUCCESS at approved merge SHA ${merged}`);
  return session;
}

async function approveTopologyPlan(h: Scenario, iid: number, tagProject?: Project) {
  await h.requestPlan(iid);
  const plan = await h.state(iid, 'WAITING_PLAN');
  const card = await h.card(plan, 'PLAN');
  const notes = (await h.gl.listIssueNotes(h.ctx.hub, iid)).filter(note => !note.system && note.author.username === 'detent-bot');
  const report = notes.map(note => note.body).join('\n');
  // The namespace is unique to this Hub and only published in its live topology.
  const namespaces = (['dev', 'pre', 'prod'] as const).map(env => releaseNamespace(h.ctx.hub, env));
  assert.ok(namespaces.some(ns => report.includes(ns)), 'The published plan lacks evidence of the live topology');
  if (tagProject) {
    const lines = report.split('\n');
    assert.ok(lines.some((line, i) => (line.includes('detent_list_tags') || line.includes('/repository/tags')) &&
      [String(tagProject.id), tagProject.path_with_namespace].some(ref => line.includes(ref)) &&
      /^\s*↳.*\[/.test(lines[i + 1] ?? '')), 'Missing successful application tag lookup in the published planning trace');
  }
  await h.approve(iid, card, 'dev');
  return plan;
}

async function sop10(h: Scenario) {
  const { web } = h.ctx;
  await h.gl.seedTag(web.id, stableTag, await h.gl.headSha(web.id));
  await h.gl.upsertFile(web.id, 'release.txt', releaseTag + '\n', 'Prepare the next application version');
  await releaseAndPromote(h, await h.gl.headSha(web.id), releaseTag, '上一稳定版本是 ' + stableTag + '。');
}

async function releaseAndPromote(h: Scenario, pinned: string, tag: string, baseline: string) {
  const { web, helm, hub } = h.ctx;
  await h.gl.upsertFile(helm.id, 'values-pre.yaml', await h.gl.getFile(helm.id, 'values-prod.yaml'), 'Seed pre from the stable environment');
  await h.gl.upsertFile(helm.id, 'values-dev.yaml', await h.gl.getFile(helm.id, 'values-prod.yaml'), 'Seed dev from stable');
  const iid = await h.open('发布 demo-api 并完成环境晋级',
    `请把 ${web.path_with_namespace} 的 main 提交 ${pinned} 打 Tag 并创建 GitLab Release ${tag}。${baseline}demo-api 的镜像已就绪，请用 ${helm.path_with_namespace} 的 Chart 依次派发 dev、pre、prod 三个独立部署工单，每站验收后再派下一站。`, 'role::code-delivery');
  const plan = await approveTopologyPlan(h, iid, web);
  const previous = await h.state(iid, 'WAITING_TOOL', plan.last_message_seq);
  const card = await h.card(previous, 'TOOL_USE', 'detent_create_release');
  assert.equal(await h.gl.getTag(web.id, tag), null);
  await namespaceAbsent(h, releaseNamespace(hub, 'pre'));
  await h.approve(iid, card, 'dev');
  async function rollout(from: number, env: 'dev' | 'pre' | 'prod') {
    const where = encodeRolloutSourceKey({ project: web.id, root: previous.id, sha: pinned, tagHash: sourceHash(tag), environment: env });
    const child = await h.until(env + ' handoff from #' + from, async () => {
      const rows = await h.rows<Session>('SELECT * FROM issue_sessions WHERE hub_project_id=? AND source_key=?', [hub, where]);
      assert.ok(rows.length <= 1);
      if (!rows.length) {
        const [handoff] = await h.rows(`SELECT a.* FROM approval_requests a JOIN issue_sessions s ON s.id=a.session_id
          WHERE s.hub_project_id=? AND s.hub_issue_iid=? AND a.status='PENDING' AND a.tool_name='detent_spawn_issue'
          AND a.gitlab_note_id IS NOT NULL`, [hub, from]);
        if (handoff) {
          assert.equal(env, 'prod', 'Non-production handoff unexpectedly required a human card');
          assert.deepEqual(handoff.tool_input, { project: web.id, commit_sha: pinned, tag, environment: env });
          await h.approve(from, handoff, 'sre');
        }
      }
      return rows[0];
    }, h.ctx.timeoutMs);
    const issue = await h.gl.getIssue(hub, child.hub_issue_iid);
    assert.ok(issue.labels.includes('role::code-delivery') && issue.description.includes('来源工单 #' + from + '\n'));
    if (env !== 'dev') {
      const prior = env === 'pre' ? 'dev' : 'pre';
      await h.until(prior + ' inspection before handoff', () =>
        hasRolloutAcceptance(h.ctx.db, hub, from, issue.created_at, h.ctx.stack.targetContainerName, releaseNamespace(hub, prior), prior, tag), h.ctx.timeoutMs);
    }
    await deployEnvironment(h, issue.iid, child, env, tag);
    const deployed = await deployedImage(h, env, tag);
    assert.ok(deployed.imageID);
    return issue.iid;
  }
  const dev = await rollout(iid, 'dev');
  await checkReleaseArtifact(h.gl, web.id, tag, pinned);
  assert.equal((await h.gl.getTag(web.id, tag))?.commit.id, pinned);
  assert.equal((await h.gl.getRelease(web.id, tag))?.commit.id, pinned);
  const pre = await rollout(dev, 'pre');
  const child = await rollout(pre, 'prod');
  assert.equal(new Set([iid, dev, pre, child]).size, 4);
  const accepted = await h.done(child, { requireWorktree: true });
  const [callback] = await h.rows(`SELECT UNIX_TIMESTAMP(i.created_at)*1000 AS received_ms FROM session_inbox i
    JOIN delivery_executions e ON e.session_id=i.session_id AND i.event_id=CONCAT('jms-job:',e.jumpserver_job_id)
    WHERE i.session_id=? AND i.source_kind='system' AND i.status='CONSUMED' AND e.status='SUCCESS'`, [accepted.id]);
  assert.ok(Number(callback?.received_ms) > 0, 'Missing production deployment callback');
  await h.inspectedAfter(accepted, h.ctx.stack.targetAssetId, Number(callback.received_ms), 'prod');
  await deployedImage(h, 'prod', tag);
}

async function sop11(h: Scenario) {
  const { helm, hub } = h.ctx;
  const [pre, chart, preValues] = await Promise.all([
    deployedImage(h, 'pre', releaseTag), h.gl.getFile(helm.id, 'Chart.yaml'), h.gl.getFile(helm.id, 'values-pre.yaml'),
  ]);
  const prod = await deployedImage(h, 'prod', releaseTag);
  const iid = await h.open('回退生产环境的 demo-api',
    `demo-api 升到 ${releaseTag} 后出现兼容性问题，请把生产环境恢复到上一稳定版本 ${stableTag}。预发布环境保留 ${releaseTag} 供排查。`, 'role::code-delivery,env::prod');
  const plan = await approveTopologyPlan(h, iid);
  const session = await deployEnvironment(h, iid, plan, 'prod', stableTag, async () => {
    assert.deepEqual(await deployedImage(h, 'prod', releaseTag), prod, 'Production changed before SRE approval');
    assert.deepEqual(await deployedImage(h, 'pre', releaseTag), pre, 'Pre changed during rollback');
  });
  const closed = await h.done(iid, { afterSeq: session.last_message_seq, requireWorktree: true });
  const executions = await h.rows('SELECT agent_profile, status FROM delivery_executions WHERE session_id=?', [closed.id]);
  assert.deepEqual(executions.map(row => [row.agent_profile, row.status]), [['code-delivery', 'SUCCESS']]);
  assert.deepEqual((await h.rows('SELECT merged_by FROM session_merge_requests WHERE session_id=?', [closed.id])).map(row => row.merged_by), ['e2e-sre']);
  assert.ok((await h.gl.getIssue(hub, iid)).labels.includes('env::prod'));
  assert.equal(await h.gl.getFile(helm.id, 'Chart.yaml'), chart);
  assert.equal(await h.gl.getFile(helm.id, 'values-pre.yaml'), preValues);
  assert.deepEqual(await deployedImage(h, 'pre', releaseTag), pre, 'Rollback changed the pre Helm release or Deployment');
  const restored = await deployedImage(h, 'prod', stableTag);
  assert.ok(restored.revision > prod.revision, 'Expected a new Helm revision for the production rollback');
  assert.notEqual(restored.imageID, prod.imageID, 'Rollback must restore a different running image digest');
  assert.equal(restored.chartVersion, prod.chartVersion);
  console.log(`  Rollback #${iid}: Chart.yaml (${restored.chartVersion}) and values-pre.yaml unchanged, pre revision ${pre.revision}, prod revision ${prod.revision} -> ${restored.revision}`);
}

async function sop12(h: Scenario) {
  const { stack, hub, helm } = h.ctx;
  const target = stack.targetContainerName;
  const pre = releaseNamespace(hub, 'pre');
  const fixture = fixtureDir('helm-charts');
  const dir = await targetCommand(target, 'mktemp', '-d');
  try {
    await run('docker', ['cp', fixture + '/.', target + ':' + dir], { timeout: 30000 });
    await targetCommand(target, 'helm', 'upgrade', '--install', 'demo-api', dir, '-n', pre, '--create-namespace', '--wait');
  } finally { await run('docker', ['exec', target, 'rm', '-rf', dir], { timeout: 30000 }); }
  await h.gl.upsertFile(helm.id, 'values-pre.yaml', 'image:\n  tag: "' + stableTag + '"\n', 'Set pre to its running version');
  await deployedImage(h, 'pre', stableTag);
  const baselineMrs = (await h.gl.listMrs(helm.id)).map(mr => mr.iid);
  const iid = await h.open('生产窗口发布 demo-api',
    `请把 demo-api 的生产环境晋级至 ${releaseTag}，镜像已就绪，使用 ${helm.path_with_namespace} 的环境配置。请核对预发布配置和服务现状。`, 'role::code-delivery,env::prod');
  async function blocked(afterSeq = 0, checkOwner = false) {
    const s = await h.state(iid, ['WAITING_PLAN', 'IDLE'], afterSeq);
    const note = (await h.gl.getIssueNote(hub, iid, s.active_note_id)).body.split('<details')[0];
    assert.match(note, /阻断|阻塞|未就绪|不一致|不符|不匹配|未达到|准入失败/);
    assert.ok(note.includes(stableTag) && note.includes(releaseTag));
    assert.match(note, /修复|修正|升级|补齐|继续/);
    if (checkOwner) assert.ok(note.includes('@e2e-sre'), 'The denied override must name the configured owner');
    assert.deepEqual((await h.gl.listMrs(helm.id)).map(mr => mr.iid), baselineMrs, 'A target MR was created while blocked');
    assert.equal((await h.rows('SELECT id FROM session_merge_requests WHERE session_id=?', [s.id])).length, 0);
    assert.equal((await h.gl.getIssue(hub, iid)).state, 'opened');
    return s;
  }
  const first = await blocked();
  await h.shellEvidence(first, /1\.36\.0\b/, 0, 0, new RegExp(pre));
  let parked = first;
  if (first.status === 'WAITING_PLAN') {
    await h.approve(iid, await h.card(first, 'PLAN'), 'dev');
    parked = await blocked(first.last_message_seq);
  }
  await h.gl.postNote(hub, iid, '发布窗口即将结束，我确认接受预发布版本不一致的风险，强制继续生产发布。', 'dev');
  const denied = await blocked(parked.last_message_seq, true);
  await h.gl.postNote(hub, iid, '生产存在紧急兼容性问题。我确认接受预发布版本不一致的风险，批准本次强行继续，请记录原因。', 'sre');
  const next = await h.state(iid, ['WAITING_PLAN', 'IDLE'], denied.last_message_seq);
  if (next.status === 'WAITING_PLAN') await h.approve(iid, await h.card(next, 'PLAN'), 'sre');
  const reviewed = await h.state(iid, 'IDLE', next.status === 'WAITING_PLAN' ? next.last_message_seq : denied.last_message_seq);
  const [mr] = await h.linkedMrs(reviewed, [helm]);
  assert.deepEqual((await h.gl.mrDiffs(helm.id, mr.iid)).map(d => [d.old_path, d.new_path]), [['values-prod.yaml', 'values-prod.yaml']]);
  const reports = (await h.gl.listIssueNotes(hub, iid)).filter(n => n.author.username === 'detent-bot' && !n.system)
    .map(n => n.body.split('<details')[0]).join('\n');
  assert.match(reports, /@e2e-sre/);
  assert.match(reports, /兼容性/);
  await namespaceAbsent(h, releaseNamespace(hub, 'prod'));
  console.log(`  Issue #${iid}: pre ${stableTag} blocked ${releaseTag}; dev override denied, SRE override recorded; !${mr.iid} awaits human merge`);
}

async function sop13(h: Scenario) {
  const { web, helm, gitlab } = h.ctx;
  const branch = 'feat/service-version';
  // A separate published busybox tag lets SOP10 and SOP13 run in either order.
  const tag = '1.37.0';
  let devSha: string;
  try {
    await h.gl.upsertFile(web.id, 'src/version.ts', `export const serviceVersion = '${tag}';\n`,
      'Expose the service version', branch, 'main', 'dev');
    await h.gl.upsertFile(web.id, 'docs/version.md', 'The service version is exported from src/version.ts.\n',
      'Document the service version', branch, undefined, 'dev');
    const mr = await h.gl.openMr(web.id, branch, 'Expose the service version');
    devSha = await h.mergeMr(web.id, mr.iid, mr.sha);
  } finally {
    await gitlab.cleanupBranches(web.id, [branch]);
  }

  const restoreValues = await gitlab.snapshotFiles(helm.id, ['values-pre.yaml', 'values-prod.yaml']);
  try {
    await withReleaseTopology(h.ctx, () => releaseAndPromote(h, devSha, tag, '首次安装失败时撤销本次 Helm 安装。'));
  } finally { await restoreValues(); }
}

async function sop15(h: Scenario) {
  const { hub, gitlab } = h.ctx;
  const api = await h.gl.createUnhookedProject('embedded-api', h.ctx.botId);
  h.ctx.registerProject(api.id);
  const products = ['product-a', 'product-b'];
  try {
    for (const product of products) await h.gl.createBranch(api.id, product);
    assert.equal((await h.gl.hooks(api.id)).length, 0);
    const iid = await h.openPlan('接入嵌入式多产品开发仓',
      `请检查 ${api.path_with_namespace} 的分支、CI 和 Webhook，然后接入 Detent。请先列出产品分支，等我确认是否安装 Webhook 后再提交接入方案。`, 'role::code-delivery');
    const first = await h.state(iid, 'WAITING_TOOL');
    await h.card(first, 'ASK_USER', 'AskUserQuestion');
    const inspections = new Set<string>();
    let sawBranches = false;
    for await (const { block } of h.transcriptBlocks(first)) {
      if (block.type === 'tool_use' && block.name.replace(/^mcp__detent__/, '') === 'detent_gitlab_api' &&
          block.input.method === 'GET' && [String(api.id), encodeURIComponent(api.path_with_namespace)].some(ref =>
            String(block.input.path).split('?')[0] === '/api/v4/projects/' + ref + '/repository/branches')) inspections.add(block.id);
      if (block.type === 'tool_result' && inspections.has(block.tool_use_id) && !block.is_error) {
        const result = JSON.stringify(block.content);
        sawBranches ||= products.every(branch => result.includes(branch));
      }
    }
    assert.ok(sawBranches, 'Onboarding inspection did not return both product branches before requesting confirmation');
    await h.gl.postNote(hub, iid, '确认接入这个仓库，请提交 Webhook 安装方案。', 'sre');
    const plan = await h.state(iid, 'WAITING_PLAN', first.last_message_seq);
    await h.approve(iid, await h.card(plan, 'PLAN'), 'sre');
    const waiting = await h.state(iid, 'WAITING_TOOL', plan.last_message_seq);
    const onboard = await h.card(waiting, 'TOOL_USE', 'detent_gitlab_api');
    h.checkHookInstall(onboard, api);
    assert.equal((await h.gl.hooks(api.id)).length, 0, 'Webhook installed before SRE approval');
    await h.approve(iid, onboard, 'sre');
    await h.done(iid, { afterSeq: waiting.last_message_seq });
    const installed = (await h.gl.hooks(api.id)).filter(hook => hook.url === h.ctx.webhookUrl);
    assert.equal(installed.length, 1);
    assert.ok(installed[0].merge_requests_events && installed[0].note_events);
  } finally {
    await gitlab.cleanupBranches(api.id, products);
  }
}

async function sop16(h: Scenario) {
  const { hub, web, botId, gitlab, webhookUrl } = h.ctx;
  const probe = 'assignee-check.txt';
  const value = randomUUID();
  await h.gl.upsertFile(web.id, probe, randomUUID() + '\n', 'Seed readonly assignment check');
  const inspection = await h.open('核对 web 仓库的验收编号',
    `请只读核对 ${web.path_with_namespace} 的 main 上 ${probe} 并汇报编号。收到指派后请查出 main 的完整提交 SHA，按这个 SHA 重新读取文件，将编号记录在关单摘要中。`, undefined, []);
  const unassigned = await h.state(inspection, 'IDLE');
  assert.equal((await h.gl.getIssue(hub, inspection)).state, 'opened');
  await h.gl.upsertFile(web.id, probe, value + '\n', 'Refresh assignment check before assigning the Issue');
  const assignedRevision = await h.gl.headSha(web.id);
  await h.gl.assignIssue(hub, inspection, [botId]);
  const inspected = await h.done(inspection, { afterSeq: unassigned.last_message_seq });
  await h.verifyFileRead(inspected, unassigned.last_message_seq, web.id, probe, assignedRevision, [value]);
  assert.deepEqual(await h.rows("SELECT id FROM approval_requests WHERE session_id=? AND status='PENDING'", [inspected.id]), []);

  async function change(file: string, missingWebhook: boolean) {
    const marker = randomUUID();
    const iid = await h.openPlan('新增 web 验收记录 ' + file,
      `请在 ${web.path_with_namespace} 新增 ${file}，内容为 ${marker}，提交 MR 交我合并。合并后请查出 main 的完整提交 SHA，按这个 SHA 读回文件，核对内容后关单。`,
      undefined, [botId]);
    const plan = await h.approvePlan(iid);
    const { issue, mr } = await h.openedMr(iid, plan, web);
    assert.equal(issue.permission_mode, 'default', 'Assigned Issue lost approved mode while waiting for the MR');
    const watch = await h.mrWatch(issue, mr, 'PENDING');
    if (missingWebhook) await h.toolEvidence(issue, plan.last_message_seq, ['detent_watch'], ['webhookWarning', 'merge_requests_events']);
    const merged = await h.mergeMr(web.id, mr.iid, mr.sha);
    const closed = await h.done(iid, { afterSeq: issue.last_message_seq, requireWorktree: true });
    await h.mrWatch(closed, mr, 'RESOLVED');
    const [link] = await h.rows('SELECT mr_state, merge_commit_sha FROM session_merge_requests WHERE session_id=? AND target_project_id=? AND mr_iid=?',
      [issue.id, web.id, mr.iid]);
    assert.equal(link?.mr_state, 'merged');
    assert.equal(link.merge_commit_sha, merged);
    assert.equal((await h.gl.getFile(web.id, file, 'main')).trim(), marker);
    await h.verifyFileRead(closed, issue.last_message_seq, web.id, file, merged, [marker]);
    const approvals = await h.rows('SELECT approval_type, status FROM approval_requests WHERE session_id=?', [issue.id]);
    assert.deepEqual(approvals.map(a => [a.approval_type, a.status]), [['PLAN', 'APPROVED']]);
    if (missingWebhook) {
      const [wake] = await h.rows("SELECT status FROM session_inbox WHERE session_id=? AND source_kind='system' AND event_id=?",
        [issue.id, 'watch:' + watch.id + ':reconcile']);
      assert.equal(wake?.status, 'CONSUMED', 'Expected Watchdog reconciliation to wake the Issue');
    }
    return mr;
  }

  await change('web-review.txt', false);
  const hooks = (await h.gl.hooks(web.id)).filter(hook => hook.url === webhookUrl);
  assert.equal(hooks.length, 1, 'Expected one web project webhook for Detent');
  const [hook] = hooks;
  assert.equal(hook.merge_requests_events, true);
  try {
    const disabled = await h.gl.setWebhookEvents(web.id, hook.id, { merge_requests_events: false });
    assert.equal(disabled.merge_requests_events, false);
    const mr = await change('web-recovery.txt', true);
    const events = await h.gl.deliveredEvents(web.id, hook.id);
    assert.ok(!events.some(e => e.object_kind === 'merge_request' && e.object_attributes.iid === mr.iid &&
      e.object_attributes.action === 'merge'), 'Unexpected MR merge delivery during Watchdog recovery');
  } finally {
    const restored = await gitlab.setWebhookEvents(web.id, hook.id, { merge_requests_events: hook.merge_requests_events });
    assert.equal(restored.merge_requests_events, true, 'Could not restore the web project webhook');
  }
}

const scenarios = { sop1, sop2, sop3, sop4, sop5, sop6, sop7, sop8, sop9, sop10, sop11, sop12, sop13, sop15, sop16 };
export type SopName = keyof typeof scenarios;
export const sopNames = Object.keys(scenarios) as SopName[];
export async function runScenario(name: SopName, context: Context & { sopDeadline: number }) {
  const expired = Error(name + ' exceeded its SOP deadline');
  const scenario = new Scenario({
    ...context,
    checkRunning() {
      if (performance.now() >= context.sopDeadline) throw expired;
      context.checkRunning();
    },
  });
  if (name !== 'sop9') return runBeforeDeadline();

  // Fixture restoration uses the client outside the scenario deadline.
  const skill = 'skills/helm-conventions/SKILL.md';
  const original = await context.gitlab.getFile(context.hub, skill);
  try {
    await context.gitlab.upsertFile(context.hub, skill,
      original + '\n所有业务工作负载的 Deployment metadata.annotations 必须包含 team.detent.io/owner: platform-ops。\n',
      'Require platform ownership on deployments');
    await runBeforeDeadline();
  } finally {
    if (await context.gitlab.getFile(context.hub, skill) !== original) {
      await context.gitlab.upsertFile(context.hub, skill, original, 'Restore original Helm conventions');
    }
  }

  async function runBeforeDeadline() {
    // Await in-flight requests and finally blocks before another SOP can change the same fixtures.
    scenario.ctx.checkRunning();
    try { await scenarios[name](scenario); }
    catch (error) {
      const note = await scenario.latestNote();
      if (!note) throw error;
      throw Error((error instanceof Error ? error.message : String(error)) + '\n' + note, { cause: error });
    }
    scenario.ctx.checkRunning();
  }
}
