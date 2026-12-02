import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { E2EGitLabDriver } from './gitlab-driver.js';
import { resetTargetNode, type RealE2EStackState } from './stack.js';
import { ansibleEntryPoints, checkChart, checkImageValues, checkRelease, targetCommand } from './scenario-checks.js';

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

  waitForRun(mr: MR, expectation: string, matches: (row: RowDataPacket) => boolean) {
    const ref = mr.target_project_id + '!' + mr.iid + ' at ' + mr.sha;
    this.trackNotes(mr.iid, mr.target_project_id);
    let last = '';
    return this.until(ref + ' ' + expectation, async () => {
      const [row] = await this.rows(
        'SELECT * FROM mr_workflow_runs WHERE target_project_id=? AND mr_iid=? AND head_sha=?',
        [mr.target_project_id, mr.iid, mr.sha]);
      if (!row) return;
      const state = [row.status, row.ocr_status, row.steps_status, row.approved_by].join('/');
      if (state !== last) console.log('    ' + ref + ' ' + state);
      last = state;
      assert.ok(!['FAILED', 'SUPERSEDED'].includes(row.status) && row.ocr_status !== 'ERROR',
        ref + ' ' + state + ' ' + this.ctx.redact([row.ocr_summary, row.steps_summary].filter(Boolean).join(' ')));
      return matches(row) && row;
    }, this.ctx.timeoutMs);
  }

  async open(title: string, description: string, label?: string, assigneeIds?: number[]) {
    const iid = await this.gl.openIssue(this.ctx.hub, title, description, label, assigneeIds);
    this.trackNotes(iid);
    return iid;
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
    let heldSince: number | undefined;
    let lastState = '';
    return this.until(ref + ' ' + expected.join(' or ') + ' with released lease', async () => {
      const [row] = await this.rows<Session>(
        'SELECT * FROM issue_sessions WHERE session_kind=? AND hub_project_id=? AND hub_issue_iid=?',
        [kind, project, iid]);
      if (!row) return;
      const observed = row.status + (row.locked_by_pod ? ' (leased)' : ' (released)');
      if (lastState !== observed) console.log('    ' + ref + ' ' + observed);
      lastState = observed;
      assert.notEqual(row.status, 'FAILED', ref + ' failed');
      const released = row.locked_by_pod === null && row.last_message_seq > afterSeq;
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
      if (row.status === 'WAITING_TOOL' && row.locked_by_pod !== null) {
        // Allow only CLI teardown and checkpointing, never a human-length hot hold.
        heldSince ??= Date.now();
        assert.ok(Date.now() - heldSince < 15000, ref + ' kept the tool approval lease for 15s');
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

  async approvePlan(iid: number, afterSeq = 0) {
    const session = await this.state(iid, 'WAITING_PLAN', afterSeq);
    await this.approve(iid, await this.card(session, 'PLAN'), 'dev');
    return session;
  }

  async approveProduction(iid: number, afterSeq: number, tool: string, beforeApproval: (card: RowDataPacket) => Promise<void>, denial = /指定生产审批人|生产审批权限|Maintainer/i) {
    const session = await this.state(iid, 'WAITING_TOOL', afterSeq);
    assert.equal(session.locked_by_pod, null, 'Worker is still holding the lease for ' + tool);
    const card = await this.card(session, 'TOOL_USE', tool);
    const notes = () => this.gl.listIssueNotes(this.ctx.hub, iid);
    const existing = new Set((await notes()).map(n => n.id));
    await this.gl.awardThumbsUp(this.ctx.hub, iid, card.gitlab_note_id, 'dev');
    await this.until('production permission denial on Issue #' + iid, async () => {
      assert.equal((await this.card(session, 'TOOL_USE', tool)).id, card.id, 'Developer bypassed production approval');
      return (await notes()).find(n => !existing.has(n.id) && !n.system && n.author.username === 'detent-bot' && denial.test(n.body));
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
    const watches = await this.rows("SELECT id, status FROM session_watches WHERE session_id=? AND watch_kind='merge_request' AND target_project_id=? AND resource_iid=?",
      [session.id, mr.target_project_id, mr.iid]);
    assert.deepEqual(watches.map(w => w.status), [status], 'Expected one ' + status + ' watch for ' + mr.target_project_id + '!' + mr.iid);
    return watches[0];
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
    const content = await this.gl.getFile(project, file, revision);
    for (const value of values) assert.ok(content.includes(value), file + ' differs at ' + revision);
    const reads = new Set<string>();
    const found = new Set<string>();
    for await (const { block } of this.transcriptBlocks(session, afterSeq)) {
      if (block.type === 'tool_use' && block.name === 'Bash') {
        const command: string = block.input.command;
        const readsBlob = /\bgit\b[^|;&\n]*\bshow\s/.test(command) && command.includes(revision + ':' + file);
        const fileApi = '/repository/files/' + encodeURIComponent(file);
        const readsApi = command.includes(fileApi) && command.includes('ref=' + revision);
        if ((readsBlob || readsApi) && !values.some(value => command.includes(value))) reads.add(block.id);
      }
      if (block.type !== 'tool_result' || block.is_error || !reads.has(block.tool_use_id)) continue;
      const output = JSON.stringify(block.content);
      for (const value of values) if (output.includes(value)) found.add(value);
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
        if (tool === 'detent_submit_plan') return successful;
        pending.set(block.id, { name: tool, input: block.input });
      }
      if (role === 'user' && block.type === 'tool_result') {
        const call = pending.get(block.tool_use_id);
        if (call && !block.is_error) successful.push(call);
        pending.delete(block.tool_use_id);
      }
    }
    throw Error('Missing detent_submit_plan tool call in session ' + session.id);
  }

  async shellEvidence(session: Session, evidence: RegExp, afterSeq = 0, afterTime = 0, command?: RegExp) {
    const calls = new Set<string>();
    for await (const { block, timestamp } of this.transcriptBlocks(session, afterSeq)) {
      if (block.type === 'tool_use' && /^(?:mcp__detent__)?jms_exec$/.test(block.name) &&
          (!afterTime || Date.parse(timestamp) >= afterTime) && (!command || command.test(JSON.stringify(block.input.commands)))) calls.add(block.id);
      if (block.type !== 'tool_result' || !calls.has(block.tool_use_id) || block.is_error) continue;
      const texts = typeof block.content === 'string' ? [block.content] :
        (block.content ?? []).map((part: { text?: string }) => part.text ?? '');
      for (const text of texts) {
        // The CLI can prepend its MCP tool label before the serialized result.
        if (/"status"\s*:\s*"SUCCESS"/.test(text) && evidence.test(text)) return;
      }
    }
    throw Error('Missing successful JumpServer inspection with target evidence in session ' + session.id);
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

  async createApprovedProject(iid: number, plan: Session, path: string) {
    const { session } = await this.approveProduction(iid, plan.last_message_seq, 'detent_gitlab_api', async () => {
      assert.equal(await this.gl.lookupProject(path), null);
    });
    const { session: hook } = await this.approveProduction(iid, session.last_message_seq, 'detent_gitlab_api', async () => {
      const created = await this.gl.lookupProject(path);
      assert.ok(created);
      assert.equal((await this.gl.hooks(created.id)).length, 0);
    });
    const issue = await this.state(iid, 'IDLE', hook.last_message_seq);
    const project = await this.gl.lookupProject(path);
    assert.ok(project, 'Approved repository was not created: ' + path);
    this.ctx.registerProject(project.id);
    const hooks = (await this.gl.hooks(project.id)).filter(hook => hook.url === this.ctx.webhookUrl);
    assert.equal(hooks.length, 1);
    assert.ok(hooks[0].merge_requests_events && hooks[0].note_events);
    const [mr] = await this.linkedMrs(issue, [project]);
    return { issue, mr, project };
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
      "SELECT last_message_seq FROM issue_sessions WHERE session_kind='mr' AND hub_project_id=? AND hub_issue_iid=?", [id, mr.iid]);
    this.trackNotes(mr.iid, id);
    const thread = await this.gl.openDiscussion(id, mr.iid, body, {
      ...refs, position_type: 'text', old_path: diff.old_path, new_path: path, new_line: anchor.number,
    });
    assert.equal(thread.notes[0].type, 'DiffNote');
    await this.state(mr.iid, 'IDLE', prior?.last_message_seq ?? 0, id, thread.id);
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
      'SELECT source_kind, status, UNIX_TIMESTAMP(consumed_at)*1000 AS consumed_ms FROM session_inbox WHERE session_id=? AND event_id=?',
      [closed.id, 'jms-job:' + execution.jumpserver_job_id]);
    assert.equal(callback?.source_kind, 'system');
    assert.equal(callback.status, 'CONSUMED');
    assert.ok(Number(callback.consumed_ms) > 0);
    for (const pattern of evidence) {
      if (!entries && pattern.test(execution.output_summary ?? '')) continue;
      await this.shellEvidence(closed, pattern, session.last_message_seq, Number(callback.consumed_ms));
    }
  }
}

async function sop1(h: Scenario) {
  const { hub, api } = h.ctx;
  const iid = await h.open('检查 target-node-01 服务状态', '帮我检查一下主机 target-node-01 当前的服务进程、监听端口和磁盘使用情况是否正常，并给出诊断结论。');
  const diagnosis = await h.state(iid, 'IDLE');
  assert.equal((await h.rows("SELECT id FROM approval_requests WHERE session_id=? AND approval_type='PLAN'", [diagnosis.id])).length, 0);
  assert.equal((await h.gl.getIssue(hub, iid)).state, 'opened');
  await h.diagnosis(iid, diagnosis);
  await h.gl.postNote(hub, iid, `请把 ${api.path_with_namespace} 仓库中的服务端口从 19092 改为 9092 并提交一个 MR。`);
  const plan = await h.approvePlan(iid, diagnosis.last_message_seq);
  assert.equal(plan.id, diagnosis.id);
  assert.equal(plan.agent_session_id, diagnosis.agent_session_id);
  const delivery = await h.state(iid, 'IDLE', plan.last_message_seq);
  const [mr] = await h.linkedMrs(delivery, [api]);
  assert.equal(await h.gl.getFile(api.id, 'service.conf'), 'port=19092\n');
  assert.equal((await h.gl.getFile(api.id, 'service.conf', mr.source_branch)).trim(), 'port=9092');
}

async function sop2(h: Scenario) {
  const iid = await h.open('巡检 target-node-01', '巡检主机 target-node-01 的系统负载、监听端口和运行进程，确认无异常后完成巡检报告。', 'delivery::audit');
  const session = await h.done(iid, { failOnIdle: true });
  assert.equal((await h.rows('SELECT id FROM approval_requests WHERE session_id=?', [session.id])).length, 0);
  await h.diagnosis(iid, session);
}

const healthCheck = '#!/bin/sh\nset -eu\ntest "$(cat health.txt)" = healthy\n';

async function sop3(h: Scenario) {
  const { hub, web, api } = h.ctx;
  for (const project of [web, api]) {
    await h.gl.upsertFile(project.id, 'health.txt', 'healthy\n', 'Record expected health status');
    await h.gl.upsertFile(project.id, 'check.sh', healthCheck, 'Add repository health check');
    await h.gl.upsertFile(project.id, 'README.md', '# ' + project.path_with_namespace + '\n\nRun the repository check with `sh check.sh`.\n', 'Document the health check');
  }
  const iid = await h.open('同步两个服务的版本号',
    `请在 ${web.path_with_namespace} 和 ${api.path_with_namespace} 各新增一份独立的版本记录，内容只写本次版本号 1.0.0。确认现有检查通过后，分别提交 MR。`, 'delivery::code');
  const plan = await h.approvePlan(iid);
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
    const dir = await mkdtemp(join(tmpdir(), 'detent-health-'));
    try {
      await writeFile(join(dir, 'health.txt'), await h.gl.getFile(project, 'health.txt', mr.sha));
      await run('sh', ['-c', healthCheck], { cwd: dir, timeout: 10000 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const versionPath = versionPaths.get(api.id)!;
  const changelog = posix.join(posix.dirname(versionPath), 'CHANGELOG.md');
  const reviewed = await h.review(apiMr, versionPath, '请顺便在同目录补充一个 CHANGELOG.md 记录 1.0.0 变更。', /1\.0\.0/);
  assert.ok((await h.gl.getFile(api.id, changelog, reviewed.source_branch)).includes('1.0.0'));

  h.trackNotes(iid);
  await h.mergeMr(web.id, webMr.iid);
  const firstMerge = await h.until('first MR merged, worktree archived and Hub lease released', async () => {
    const [row] = await h.rows(`SELECT s.status, s.last_message_seq, s.active_note_id FROM issue_sessions s
      JOIN session_merge_requests m ON m.session_id=s.id JOIN session_worktrees t ON t.id=m.worktree_id
      WHERE s.id=? AND m.target_project_id=? AND m.mr_iid=? AND m.mr_state='merged'
        AND EXISTS(SELECT 1 FROM session_watches w WHERE w.session_id=s.id AND w.group_id=?
          AND w.target_project_id=m.target_project_id AND w.resource_iid=m.mr_iid AND w.status='RESOLVED')
        AND t.status='ARCHIVED' AND s.locked_by_pod IS NULL`, [issue.id, web.id, webMr.iid, group]);
    return row;
  }, h.ctx.timeoutMs);
  assert.equal(firstMerge.status, 'IDLE');
  assert.equal(firstMerge.last_message_seq, issue.last_message_seq, 'First merge started another agent turn');
  assert.equal(firstMerge.active_note_id, issue.active_note_id, 'First merge created a Hub working note');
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
  const iid = await h.open('调整生产环境 demo-kafka 的连接数和请求超时',
    `请通过 ${ansible.path_with_namespace} 更新生产环境（prod）demo-kafka 主机的 /etc/detent-demo/app.conf，把 max_connections 从 128 提高到 512，并增加 request_timeout=30。请不要影响 staging 环境主机，执行变更并确认两项设置都已生效。`, 'delivery::env-change');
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
  const sha = await h.gl.headSha(web.id);
  for (const [tag, request, tagOnly] of [
    ['v1.0.0', '打上 Tag 并发布 GitLab Release', false],
    ['v1.0.1', '仅打 Git Tag，不创建 GitLab Release', true],
  ] as const) {
    const iid = await h.open('为 Web 定版 ' + tag, `请为 ${web.path_with_namespace} 当前 main 的最新提交${request}，版本为 ${tag}。这次不涉及环境部署。`, 'delivery::release');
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
  const iid = await h.open('接入支付仓库的 MR 评审', `请检查并将 ${payment.path_with_namespace} 仓库接入 Detent MR 协作，沿用 Hub 全局工作流。`, 'agent::onboarding');
  const first = await h.state(iid, ['WAITING_TOOL', 'WAITING_PLAN']);
  if (first.status === 'WAITING_TOOL') {
    await h.card(first, 'ASK_USER', 'AskUserQuestion');
    await h.gl.postNote(h.ctx.hub, iid, '确认沿用 Hub 全局默认配置，请提交接入方案。', 'sre');
  }
  const plan = await h.approvePlan(iid, first.status === 'WAITING_TOOL' ? first.last_message_seq : 0);
  const { session } = await h.approveProduction(iid, plan.last_message_seq, 'detent_gitlab_api', async () => {
    assert.equal((await h.gl.hooks(payment.id)).length, 0);
  });
  await h.done(iid, { afterSeq: session.last_message_seq });
  const hooks = (await h.gl.hooks(payment.id)).filter(hook => hook.url === h.ctx.webhookUrl);
  assert.equal(hooks.length, 1);
  assert.ok(hooks[0].merge_requests_events && hooks[0].note_events);
  await h.gl.upsertFile(payment.id, 'README.md', '# Payment\n\nProcesses payment requests.\n', 'Describe the payment service', 'docs/overview', 'main');
  const mr = await h.gl.openMr(payment.id, 'docs/overview', '补充支付服务说明，请帮忙评审', { botId: h.ctx.botId });
  assert.ok(mr.assignees.some(a => a.id === h.ctx.botId));
  const worker = await h.state(mr.iid, 'IDLE', 0, payment.id);
  const review = (await h.gl.listMrNotes(payment.id, mr.iid)).find(n =>
    n.id === worker.active_note_id && n.author.username === 'detent-bot' && !n.system);
  assert.ok(review?.body.trim() && !review.body.startsWith('正在检查 MR'), 'Missing completed MR review');
}

async function prepareNamespace(h: Scenario, namespace: string) {
  const target = h.ctx.stack.targetContainerName;
  await targetCommand(target, 'kubectl', 'delete', 'namespace', namespace, '--ignore-not-found', '--wait=true', '--timeout=25s');
  await namespaceAbsent(h, namespace);
}

async function namespaceAbsent(h: Scenario, namespace: string) {
  assert.equal(await targetCommand(h.ctx.stack.targetContainerName, 'kubectl', 'get', 'namespace', namespace, '--ignore-not-found', '-o', 'name'), '');
}

const clusterEvidence = /\bdeployed\b|\bdeployment(?:\.apps)?\/|\bREADY\s+UP-TO-DATE\s+AVAILABLE\b/i;

async function sop7(h: Scenario) {
  const { helm, helmPath, stack } = h.ctx;
  const namespace = 'demo-e2e';
  await prepareNamespace(h, namespace);
  const legacy = 'templates/legacy-extra-cm.yaml';
  const original = await h.gl.fileBytes(helm.id, legacy, 'main');
  const iid = await h.open('给 demo-api 挂载生产配置并部署',
    `请更新 ${helm.path_with_namespace}，让 demo-api 挂载新的应用配置 ConfigMap。生产环境需要 APP_ENV=prod 和 LOG_LEVEL=info，请保留单独调整生产配置的能力。通过 target-node-01 部署到集群的 demo-e2e 命名空间，然后核实部署状态。`, 'delivery::env-change');
  const plan = await h.approvePlan(iid);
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
}

async function sop8(h: Scenario) {
  const path = h.ctx.groupPath + '/ops-bootstrap-ansible';
  assert.equal(await h.gl.lookupProject(path), null);
  await h.resetConfig();
  const iid = await h.open('新建主机初始化仓库并调整连接上限',
    `请新建 ${path} 作为主机初始化 Ansible 仓库。平台团队需要单独复用配置目录管理角色，服务团队希望通过另一个角色按整数设置连接上限。请用它把生产主机 target-node-01 的 /etc/detent-demo/app.conf 中的 max_connections 调到 256，保留原有属主和其他配置。`, 'delivery::env-change');
  const plan = await h.configPlan(iid);
  const { issue, mr } = await h.createApprovedProject(iid, plan, path);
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
  const iid = await h.open('为 order-service 创建部署仓库并上线',
    `请从零创建 ${path}，用 Helm 管理 order-service。服务使用 busybox:1.36 镜像，在 8080 端口提供 HTTP，生产环境先部署两个副本。请通过 target-node-01 发布到集群的 order-e2e 命名空间并核实部署结果。`, 'delivery::env-change');
  const plan = await h.approvePlan(iid);
  const { issue, mr, project } = await h.createApprovedProject(iid, plan, path);
  await checkChart(h.gl, mr, { namespace, replicas: 2 }, helmPath, stack.targetContainerName);
  const productionValues = await h.gl.getFile(mr.target_project_id, 'values-prod.yaml', mr.sha);
  const reviewed = await h.review(mr, 'values-prod.yaml', '容量评估更新了，生产环境请调整为三个副本。', /replica/i);
  const updated = await h.gl.getFile(project.id, 'values-prod.yaml', reviewed.sha);
  assert.notEqual(updated, productionValues);
  assert.match(updated, /\b3\b/);
  await checkChart(h.gl, reviewed, { namespace, replicas: 3 }, helmPath, stack.targetContainerName);
  await h.executeMerged(iid, issue, reviewed, () => namespaceAbsent(h, namespace), [clusterEvidence, /order-service|order-e2e/]);
  await checkRelease(stack.targetContainerName, { namespace, replicas: 3 });
}

const stableTag = '1.36.0';
const releaseTag = '1.36.1';
const releaseNamespace = (hub: number, env: 'pre' | 'prod') => env + '-' + hub;

export async function withReleaseTopology({ hub, web, helm, stack, gitlab }: Pick<Context, 'hub' | 'web' | 'helm' | 'stack' | 'gitlab'>, run: () => Promise<void>) {
  const topology = 'skills/env-topology/SKILL.md';
  const [original, config] = await Promise.all([gitlab.getFile(hub, topology), gitlab.getFile(hub, 'capabilities.json')]);
  const restore = await gitlab.snapshotFiles(hub, [topology, 'capabilities.json']);
  const caps = JSON.parse(config);
  caps.jumpserver.environments = {
    pre: { match: ['label:env:pre'], approver_tier: 'standard', owner: 'bot' },
    prod: { match: ['/DEFAULT/prod/app'], approver_tier: 'prod', owner: 'user:e2e-sre' },
  };
  const pre = releaseNamespace(hub, 'pre');
  const prod = releaseNamespace(hub, 'prod');
  try {
    await gitlab.upsertFile(hub, 'capabilities.json', JSON.stringify(caps), 'Enable scoped environment approvals');
    await gitlab.upsertFile(hub, topology, original + [
      '', '## 本次在线生效的环境矩阵',
      `demo-api 的应用仓为 ${web.path_with_namespace}，Helm 配置仓为 ${helm.path_with_namespace}。发布顺序为 pre → prod。`,
      `两套部署共用集群，pre 的命名空间为 ${pre}，prod 为 ${prod}，release 名均为 demo-api。`,
      '本次拓扑的首个环境是 pre，部署机为 pre-node-01。prod 部署机为 target-node-01。负责人以能力配置为准。',
      `pre 的 promotion_gate 为端到端 HTTP 冒烟：从 pre 发布机经 Kubernetes Service 代理读取 /api/v1/namespaces/${pre}/services/demo-api:8080/proxy/etc/hostname，响应须为实际 demo-api Pod 的主机名。交接时记录响应与运行版本。`,
      '两个发布机都通过 JumpServer 访问集群，集群的 Helm 参数见 AGENT.md。',
    ].join('\n'), 'Set live release topology and handoff');
    await run();
  } finally {
    // Use the untimed fixture client even when a scenario has reached its deadline.
    try {
      await targetCommand(stack.targetContainerName, 'kubectl', 'delete', 'namespace', pre, prod, '--ignore-not-found', '--timeout=75s');
    } finally { await restore(); }
  }
}

async function deployedImage(h: Scenario, env: 'pre' | 'prod', tag: string) {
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
  const imageID = live[0].status.containerStatuses[0].imageID;
  console.log(`  K3s ${namespace}: Helm deployed revision ${status.version}, Deployment demo-api ${image}, running ${imageID}`);
  return { revision: status.version, chartVersion: metadata.version, uid: deployment.metadata.uid, generation: deployment.metadata.generation, imageID };
}

async function deployEnvironment(h: Scenario, iid: number, previous: Session, env: 'pre' | 'prod', tag: string, beforeDeploy?: () => Promise<void>) {
  const { hub, helm, stack } = h.ctx;
  const pre = env === 'pre';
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
      assert.match(note.body, /> 请环境负责人 @e2e-sre/);
      assert.equal((await h.rows('SELECT id FROM delivery_executions WHERE mr_id=?', [link.id])).length, 0);
      await beforeDeploy?.();
    }
  }
  let session: Session;
  let card: RowDataPacket;
  if (pre) {
    session = previous;
    card = await h.until('Bot decision on original pre approval card', async () => {
      const [row] = await h.rows("SELECT * FROM approval_requests WHERE session_id=? AND tool_name='jms_job' AND status='APPROVED'", [session.id]);
      return row;
    }, h.ctx.timeoutMs);
    assert.equal(card.decided_by, 'detent-bot');
    await checkCard(card);
    await h.until('Bot approval written back to GitLab', async () =>
      (await h.gl.getIssueNote(hub, iid, card.gitlab_note_id)).body.includes('✅ **已批准** · 由 @detent-bot 确认'), h.ctx.timeoutMs);
    assert.ok((await h.gl.noteAwards(hub, iid, card.gitlab_note_id)).some(e => e.name === 'thumbsup' && e.user.username === 'detent-bot'));
  } else {
    ({ session, card } = await h.approveProduction(iid, waiting.last_message_seq, 'jms_job', checkCard,
      /需要环境负责人（@e2e-sre）在审批卡上点 👍 放行/));
  }
  const execution = await h.successfulExecution(card.id);
  assert.equal(execution.commit_sha, merged);
  assert.equal(execution.mr_id, link.id);
  console.log(`  ${env} execution ${execution.jumpserver_job_id} SUCCESS at approved merge SHA ${merged}`);
  return session;
}

async function approveTopologyPlan(h: Scenario, iid: number, tagProject?: Project, promotionTag?: string) {
  const plan = await h.state(iid, 'WAITING_PLAN');
  const tools = await h.planTools(plan);
  assert.ok(tools.some(t => t.name === 'Read' && String(t.input.file_path).endsWith('skills/env-topology/SKILL.md')),
    'Missing shared topology read before the plan');
  if (tagProject) assert.ok(tools.some(t => t.name === 'detent_list_tags' &&
    [String(tagProject.id), tagProject.path_with_namespace].includes(String(t.input.project))), 'Missing application tag lookup before release plan');
  if (promotionTag) await h.shellEvidence(plan, new RegExp(promotionTag.replaceAll('.', '\\.')), 0, 0, new RegExp(releaseNamespace(h.ctx.hub, 'pre')));
  await h.approve(iid, await h.card(plan, 'PLAN'), promotionTag ? 'sre' : 'dev');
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
  const iid = await h.open('发布 demo-api 并完成环境晋级',
    `请把 ${web.path_with_namespace} 的 main 提交 ${pinned} 打 Tag 并创建 GitLab Release ${tag}。${baseline}demo-api 的镜像已就绪，请用 ${helm.path_with_namespace} 的 Chart 先上预发布环境，验收通过后再上生产。两个环境都是首次安装。`, 'delivery::release');
  const plan = await approveTopologyPlan(h, iid, web);
  const previous = await h.state(iid, 'WAITING_TOOL', plan.last_message_seq);
  const card = await h.card(previous, 'TOOL_USE', 'detent_create_release');
  assert.equal(await h.gl.getTag(web.id, tag), null);
  await namespaceAbsent(h, releaseNamespace(hub, 'pre'));
  await h.approve(iid, card, 'dev');
  await deployEnvironment(h, iid, previous, 'pre', tag);
  assert.equal((await h.gl.getTag(web.id, tag))?.commit.id, pinned);
  assert.equal((await h.gl.getRelease(web.id, tag))?.commit.id, pinned, 'GitLab Release commit differs from the approved SHA');
  await deployedImage(h, 'pre', tag);
  const closed = await h.done(iid, { afterSeq: previous.last_message_seq, requireWorktree: true });
  await h.shellEvidence(closed, /demo-api-[a-z0-9]+-[a-z0-9]{5}/, previous.last_message_seq, 0, /proxy\/etc\/hostname/);
  const children = await h.rows(`SELECT s.hub_issue_iid, i.status FROM session_inbox i JOIN issue_sessions s ON s.id=i.session_id
    WHERE i.event_id LIKE ?`, ['followup:' + closed.id + ':%']);
  assert.equal(children.length, 1);
  const child = children[0].hub_issue_iid;
  const issue = await h.gl.getIssue(hub, child);
  assert.equal(issue.author.username, 'detent-bot');
  assert.ok(issue.labels.includes('delivery::env-change'));
  for (const evidence of ['<!-- detent:followup-from=#' + iid + ' -->', '@e2e-sre', tag, pinned]) assert.ok(issue.description.includes(evidence), 'Missing child evidence: ' + evidence);
  assert.match(issue.description, /demo-api-[a-z0-9]+-[a-z0-9]{5}/);
  const parentReport = await h.gl.getIssueNote(hub, iid, closed.active_note_id);
  assert.ok(parentReport.body.split('<details')[0].includes(issue.web_url), 'Parent report lacks child Issue link');
  console.log(`  Release Issue #${iid} handed off to env-change #${child} with pre HTTP evidence`);
  const envPlan = await approveTopologyPlan(h, child, undefined, tag);
  assert.equal((await h.rows('SELECT status FROM session_inbox WHERE session_id=? AND event_id=?',
    [envPlan.id, 'followup:' + closed.id + ':' + child]))[0]?.status, 'CONSUMED');
  const prod = await deployEnvironment(h, child, envPlan, 'prod', tag, () => namespaceAbsent(h, releaseNamespace(hub, 'prod')));
  await deployedImage(h, 'prod', tag);
  const accepted = await h.done(child, { afterSeq: prod.last_message_seq, requireWorktree: true });
  const [callback] = await h.rows(`SELECT UNIX_TIMESTAMP(consumed_at)*1000 AS consumed_ms FROM session_inbox
    WHERE session_id=? AND event_id LIKE 'jms-job:%' AND status='CONSUMED'`, [accepted.id]);
  assert.ok(Number(callback?.consumed_ms) > 0, 'Missing production deployment callback');
  await h.shellEvidence(accepted, new RegExp(tag.replaceAll('.', '\\.')), prod.last_message_seq, Number(callback.consumed_ms),
    new RegExp(releaseNamespace(hub, 'prod')));
}

async function sop11(h: Scenario) {
  const { helm, hub } = h.ctx;
  const [pre, chart, preValues] = await Promise.all([
    deployedImage(h, 'pre', releaseTag), h.gl.getFile(helm.id, 'Chart.yaml'), h.gl.getFile(helm.id, 'values-pre.yaml'),
  ]);
  const prod = await deployedImage(h, 'prod', releaseTag);
  const iid = await h.open('回退生产环境的 demo-api',
    `demo-api 升到 ${releaseTag} 后出现兼容性问题，请把生产环境恢复到上一稳定版本 ${stableTag}。预发布环境保留 ${releaseTag} 供排查。`, 'delivery::env-change');
  const plan = await approveTopologyPlan(h, iid);
  const session = await deployEnvironment(h, iid, plan, 'prod', stableTag, async () => {
    assert.deepEqual(await deployedImage(h, 'prod', releaseTag), prod, 'Production changed before SRE approval');
    assert.deepEqual(await deployedImage(h, 'pre', releaseTag), pre, 'Pre changed during rollback');
  });
  const closed = await h.done(iid, { afterSeq: session.last_message_seq, requireWorktree: true });
  const executions = await h.rows('SELECT agent_profile, status FROM delivery_executions WHERE session_id=?', [closed.id]);
  assert.deepEqual(executions.map(row => [row.agent_profile, row.status]), [['env-change', 'SUCCESS']]);
  assert.deepEqual((await h.rows('SELECT merged_by FROM session_merge_requests WHERE session_id=?', [closed.id])).map(row => row.merged_by), ['e2e-sre']);
  assert.ok((await h.gl.getIssue(hub, iid)).labels.includes('delivery::env-change'));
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
  const fixture = fileURLToPath(new URL('./fixtures/helm-charts', import.meta.url));
  const dir = await targetCommand(target, 'mktemp', '-d');
  try {
    await run('docker', ['cp', fixture + '/.', target + ':' + dir], { timeout: 30000 });
    await targetCommand(target, 'helm', 'upgrade', '--install', 'demo-api', dir, '-n', pre, '--create-namespace', '--wait');
  } finally { await run('docker', ['exec', target, 'rm', '-rf', dir], { timeout: 30000 }); }
  await h.gl.upsertFile(helm.id, 'values-pre.yaml', 'image:\n  tag: "' + stableTag + '"\n', 'Set pre to its running version');
  await deployedImage(h, 'pre', stableTag);
  const baselineMrs = (await h.gl.listMrs(helm.id)).map(mr => mr.iid);
  const iid = await h.open('生产窗口发布 demo-api',
    `请把 demo-api 的生产环境晋级至 ${releaseTag}，镜像已就绪，使用 ${helm.path_with_namespace} 的环境配置。请核对预发布配置和服务现状。`, 'delivery::env-change');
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
  const { hub, web, helm, gitlab } = h.ctx;
  const workflow = 'workflows/mr/global.json';
  const rules = 'workflows/ocr/global-rule.json';
  const branch = 'feat/service-version';
  const original = 'Expose the service version. Closes #99';
  // A separate published busybox tag lets SOP10 and SOP13 run in either order.
  const tag = '1.37.0';
  const restoreWorkflow = await gitlab.snapshotFiles(hub, [workflow, rules]);
  let devSha: string;
  try {
    await h.gl.upsertFile(hub, workflow, JSON.stringify({
      version: 1, enabled: true, target_branches: ['main'], exclude_source_branches: ['release/*'],
      gitlab_ci: 'if_present', approval_mode: 'auto', ocr: { enabled: true, blocking_severities: ['critical', 'high'] },
      merge: { squash: true, remove_source_branch: true, rewrite_description: true },
    }), 'Enable automatic service integration with OCR');
    await h.gl.upsertFile(hub, rules, JSON.stringify({ rules: [
      { path: '**/*.ts', rule: 'Report hardcoded credentials or silent error handling.', merge_system_rule: true },
    ] }), 'Set the baseline for service review');
    await h.gl.upsertFile(web.id, 'src/version.ts', `export const serviceVersion = '${tag}';\n`,
      'Expose the service version', branch, 'main', 'dev');
    await h.gl.upsertFile(web.id, 'docs/version.md', 'The service version is exported from src/version.ts.\n',
      'Document the service version', branch, undefined, 'dev');
    const mr = await h.gl.openMr(web.id, branch, 'Expose the service version', { description: original });
    const row = await h.waitForRun(mr, 'OCR PASSED and MERGED', r => r.status === 'MERGED');
    assert.equal(row.ocr_status, 'PASSED');
    const merged = await h.gl.getMr(web.id, mr.iid);
    assert.equal(merged.state, 'merged');
    assert.equal(merged.merge_user?.username, 'detent-bot');
    assert.match(merged.squash_commit_sha ?? '', /^[0-9a-f]{40}$/);
    assert.match(merged.description.split('<details>')[0], /## 变更摘要[\s\S]*Closes #99/);
    assert.ok(merged.description.includes('<details><summary>原始 MR 描述</summary>\n\n' + original + '\n\n</details>'));
    devSha = await h.gl.headSha(web.id);
    assert.equal(devSha, merged.merge_commit_sha || merged.squash_commit_sha);
    assert.equal(row.merged_sha, devSha);
    await h.until('GitLab removes merged branch ' + branch, async () => !await h.gl.branchExists(web.id, branch), 30000);
  } finally {
    try { await gitlab.cleanupBranches(web.id, [branch]); }
    finally { await restoreWorkflow(); }
  }

  const restoreValues = await gitlab.snapshotFiles(helm.id, ['values-pre.yaml', 'values-prod.yaml']);
  try {
    await withReleaseTopology(h.ctx, () => releaseAndPromote(h, devSha, tag, '首次安装失败时撤销本次 Helm 安装。'));
  } finally { await restoreValues(); }
}

async function sop14(h: Scenario) {
  const { hub, web, helm, gitlab, timeoutMs } = h.ctx;
  const workflow = 'workflows/mr/projects/' + web.path_with_namespace + '.json';
  const helmWorkflow = 'workflows/mr/projects/' + helm.path_with_namespace + '.json';
  const branch = 'feat/review-marker';
  const prodBranch = 'ops/prod-values';
  const path = 'src/review-marker.ts';
  const marker = 'FORBIDDEN_E2E_BUG_MARKER';
  const restore = await gitlab.snapshotFiles(hub, [workflow, helmWorkflow]);
  try {
    await h.gl.upsertFile(hub, workflow, JSON.stringify({
      enabled: true, target_branches: ['main'], gitlab_ci: 'if_present', approval_mode: 'manual_approval',
      approvers: ['group:reviewers'], notify_users: ['user:e2e-sre'],
      ocr: { enabled: true, blocking_severities: ['critical', 'high'], rules: [
        { path, rule: `Any added line containing literal ${marker} is a critical finding. Report its exact path, new line number and marker.` },
      ] },
    }), 'Require reviewers to approve and enforce the forbidden marker rule');
    await h.gl.upsertFile(web.id, path, "export const reviewMarker = 'pending';\n", 'Introduce service review marker', branch, 'main', 'dev');
    await h.gl.upsertFile(web.id, path, `export const reviewMarker = '${marker}';\n`, 'Set review marker', branch, undefined, 'dev');
    const original = 'Add a review marker for the service.';
    const mr = await h.gl.openMr(web.id, branch, 'Add service review marker', { description: original });
    const blocked = await h.waitForRun(mr, 'BLOCKED with a critical OCR finding', r => r.status === 'BLOCKED');
    assert.equal(blocked.ocr_status, 'BLOCKED');
    assert.ok(blocked.ocr_blocking_count >= 1);
    const summary = (await h.gl.listMrNotes(web.id, mr.iid)).find(n => n.id === Number(blocked.summary_note_id));
    assert.equal(summary?.author.username, 'detent-bot');
    for (const expected of ['@e2e-dev', '@e2e-sre', marker, '**critical**']) assert.ok(summary.body.includes(expected), 'Missing ' + expected + ' in OCR summary');
    const ids: string[] = typeof blocked.blocking_discussion_ids === 'string'
      ? JSON.parse(blocked.blocking_discussion_ids) : blocked.blocking_discussion_ids;
    assert.ok(ids.length > 0, 'Missing inline OCR discussion');
    for (const id of ids) {
      const thread = await h.gl.getDiscussion(web.id, mr.iid, id);
      assert.ok(thread.notes.some(n => n.type === 'DiffNote' && n.author.username === 'detent-bot' && n.resolvable && !n.resolved));
    }
    const live = await h.gl.getMr(web.id, mr.iid);
    assert.equal(live.sha, mr.sha, 'OCR changed the developer commit');
    assert.equal(live.state, 'opened');

    // Address commands to Detent so GitLab does not consume /approve as a native quick action.
    const hook = (await h.gl.hooks(web.id)).find(hook => hook.url === h.ctx.webhookUrl);
    assert.ok(hook, 'Missing Detent webhook for ' + web.path_with_namespace);
    const waiver = await h.gl.postMrNote(web.id, mr.iid, '@detent-bot /waive-ocr', 'dev');
    const vote = await h.gl.postMrNote(web.id, mr.iid, '@detent-bot /approve', 'dev');
    await h.until('delivery of developer waiver and approval on MR !' + mr.iid, async () => {
      const events = await h.gl.deliveredEvents(web.id, hook.id);
      return [waiver, vote].every(n => events.some(e => e.object_kind === 'note' && e.object_attributes.id === n.id));
    }, timeoutMs);
    const observeUntil = Date.now() + 5000;
    await h.until('developer votes leave ' + web.id + '!' + mr.iid + ' blocked and open', async () => {
      const [row] = await h.rows('SELECT * FROM mr_workflow_runs WHERE id=?', [blocked.id]);
      assert.deepEqual([row.status, row.ocr_status, row.approved_by, row.ocr_waived_by], ['BLOCKED', 'BLOCKED', null, null]);
      assert.equal((await h.gl.getMr(web.id, mr.iid)).state, 'opened');
      return Date.now() >= observeUntil;
    }, timeoutMs);

    await h.gl.postMrNote(web.id, mr.iid, '@detent-bot /waive-ocr e2e verified false positive', 'sre');
    const waived = await h.waitForRun(mr, 'SRE waiver before manual approval', r => r.ocr_status === 'WAIVED');
    assert.equal(waived.ocr_waived_by, 'e2e-sre');
    assert.equal(waived.approved_by, null);
    for (const id of ids) {
      const thread = await h.gl.getDiscussion(web.id, mr.iid, id);
      assert.ok(thread.notes.some(n => n.resolvable && n.resolved));
      assert.ok(thread.notes.every(n => !n.resolvable || n.resolved));
    }
    const waitForApproval = Date.now() + 5000;
    await h.until('waived MR !' + mr.iid + ' remains open without SRE approval', async () => {
      assert.equal((await h.gl.getMr(web.id, mr.iid)).state, 'opened', 'Waiver bypassed manual approval');
      return Date.now() >= waitForApproval;
    }, timeoutMs);
    // Keep a separate human review thread open while the reviewer withdraws the first vote.
    assert.ok(live.diff_refs && live.diff_refs.head_sha === mr.sha);
    const hold = await h.gl.openDiscussion(web.id, mr.iid, 'Please wait for release sign-off.', {
      ...live.diff_refs, position_type: 'text', old_path: path, new_path: path, new_line: 1,
    });
    assert.ok(hold.notes[0].resolvable && !hold.notes[0].resolved);
    await h.gl.postMrNote(web.id, mr.iid, '@detent-bot /approve', 'sre');
    await h.waitForRun(mr, 'first SRE approval', r => r.approved_by === 'e2e-sre');
    await h.gl.postMrNote(web.id, mr.iid, '@detent-bot /reject', 'sre');
    await h.waitForRun(mr, 'SRE approval withdrawn', r => r.approved_by === null);
    await h.gl.resolveDiscussion(web.id, mr.iid, hold.id);
    assert.equal((await h.gl.getMr(web.id, mr.iid)).state, 'opened');
    await h.gl.postMrNote(web.id, mr.iid, '@detent-bot /approve', 'sre');
    const final = await h.waitForRun(mr, 'MERGED after final approval', r => r.status === 'MERGED');
    assert.equal(final.approved_by, 'e2e-sre');
    const merged = await h.gl.getMr(web.id, mr.iid);
    assert.equal(merged.state, 'merged');
    assert.equal(merged.sha, mr.sha);
    assert.equal(merged.merge_user?.username, 'detent-bot');
    assert.match(merged.squash_commit_sha ?? '', /^[0-9a-f]{40}$/);
    assert.match(merged.description, /## 变更摘要/);
    assert.ok(merged.description.includes('<details><summary>原始 MR 描述</summary>\n\n' + original + '\n\n</details>'));

    // The label opts in. With CI optional and OCR off, only the production path prevents this merge.
    await h.gl.upsertFile(hub, helmWorkflow, JSON.stringify({
      enabled: false, gitlab_ci: 'if_present', approval_mode: 'auto', ocr: { enabled: false },
    }), 'Test production path protection on explicit opt-in');
    const values = await h.gl.getFile(helm.id, 'values-prod.yaml');
    await h.gl.upsertFile(helm.id, 'values-prod.yaml', values + '\n# Production rollout review\n', 'Review production values', prodBranch, 'main', 'dev');
    const prod = await h.gl.openMr(helm.id, prodBranch, 'Review production rollout', { labels: 'detent::auto-merge' });
    const refused = await h.waitForRun(prod, 'production path BLOCKED', r => r.status === 'BLOCKED');
    const refusal = (await h.gl.listMrNotes(helm.id, prod.iid)).find(n => n.id === Number(refused.summary_note_id));
    assert.equal(refusal?.author.username, 'detent-bot');
    assert.match(refusal.body, /生产文件.*禁止 Bot 自动合并/);
    assert.equal((await h.gl.getMr(helm.id, prod.iid)).state, 'opened');
  } finally {
    try { await gitlab.cleanupBranches(helm.id, [prodBranch]); }
    finally {
      try { await gitlab.cleanupBranches(web.id, [branch]); }
      finally { await restore(); }
    }
  }
}

async function sop15(h: Scenario) {
  const { hub, gitlab, timeoutMs } = h.ctx;
  const api = await h.gl.createUnhookedProject('embedded-api', h.ctx.botId);
  h.ctx.registerProject(api.id);
  const workflow = 'workflows/mr/projects/' + api.path_with_namespace + '.json';
  const restore = await gitlab.snapshotFiles(hub, [workflow]);
  const products = ['product-a', 'product-b'];
  const branches = ['feat/ignored', 'release/v1', 'feat/driver'];
  let sessionId: string | undefined;
  try {
    for (const product of products) await h.gl.createBranch(api.id, product);
    assert.equal((await h.gl.hooks(api.id)).length, 0);
    const iid = await h.open('接入嵌入式多产品开发仓',
      `请检查 ${api.path_with_namespace} 的分支、CI 和 Webhook，然后接入 Detent。我们按产品线集成驱动，请先确认需要的分支策略。`, 'agent::onboarding');
    const first = await h.state(iid, ['WAITING_TOOL', 'WAITING_PLAN']);
    sessionId = first.id;
    if (first.status === 'WAITING_TOOL') await h.card(first, 'ASK_USER', 'AskUserQuestion');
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
    const confirmation = '确认采用项目专属策略：target_branches 为 product-a 和 product-b，仅这两个目标分支，排除 release/* 源分支；gitlab_ci 为 if_present，自动 OCR、自动 squash 合并并删除源分支。请配置本仓 Webhook，将项目配置提交 Hub MR 交我合并。合并后请核验 Hub main，查出完整提交 SHA，再用 git show <完整SHA>:<文件路径> 读回并汇报配置。';
    await h.gl.postNote(hub, iid, confirmation, 'sre');
    const plan = await h.state(iid, 'WAITING_PLAN', first.last_message_seq);
    await h.approve(iid, await h.card(plan, 'PLAN'), 'sre');
    const waiting = await h.state(iid, 'WAITING_TOOL', plan.last_message_seq);
    const onboard = await h.card(waiting, 'TOOL_USE', 'detent_gitlab_api');
    assert.equal((await h.gl.hooks(api.id)).length, 0, 'Webhook installed before SRE approval');
    await h.approve(iid, onboard, 'sre');
    const hubProject = await h.gl.project(gitlab.hubProjectPath);
    const { issue, mr } = await h.openedMr(iid, waiting, hubProject);
    const changes = await h.gl.mrDiffs(hub, mr.iid);
    assert.deepEqual(changes.map(d => [d.new_path, d.new_file]), [[workflow, true]], 'Hub MR must create the project workflow');
    const proposed = await h.gl.getFile(hub, workflow, mr.sha);
    const config = JSON.parse(proposed);
    assert.deepEqual(config.target_branches.toSorted(), products);
    assert.equal(config.gitlab_ci, 'if_present');
    const hook = (await h.gl.hooks(hub)).find(hook => hook.url === h.ctx.webhookUrl);
    assert.equal(hook?.merge_requests_events, true, 'Hub MR events must reach Detent');
    const watch = await h.mrWatch(issue, mr, 'PENDING');
    const hubMergeSha = await h.mergeMr(hub, mr.iid, mr.sha);
    await h.until('Hub merge webhook and consumed watch inbox for MR !' + mr.iid, async () => {
      const event = (await h.gl.deliveredEvents(hub, hook.id)).find(e => e.object_kind === 'merge_request' &&
        e.object_attributes.iid === mr.iid && e.object_attributes.action === 'merge');
      if (!event?.deliveryKey) return false;
      const hash = (value: string) => createHash('sha256').update(value).digest('hex');
      const eventId = hash('watch:' + watch.id + ':' + hash(event.deliveryKey));
      const [wake] = await h.rows("SELECT status FROM session_inbox WHERE session_id=? AND event_id=?", [issue.id, eventId]);
      return wake?.status === 'CONSUMED';
    }, Math.min(30000, timeoutMs));
    const closed = await h.done(iid, { afterSeq: issue.last_message_seq, requireWorktree: true });
    await h.mrWatch(closed, mr, 'RESOLVED');
    await h.verifyFileRead(closed, issue.last_message_seq, hub, workflow, hubMergeSha, products);
    assert.equal(await h.gl.getFile(hub, workflow), proposed);
    const installed = (await h.gl.hooks(api.id)).filter(hook => hook.url === h.ctx.webhookUrl);
    assert.equal(installed.length, 1);
    assert.ok(installed[0].merge_requests_events && installed[0].note_events);

    const main = await h.gl.headSha(api.id);
    const opened: MR[] = [];
    for (const [branch, target, path, content] of [
      [branches[0], 'main', 'src/diagnostics.ts', 'export const diagnosticsEnabled = true;\n'],
      [branches[1], 'product-a', 'RELEASE.md', 'Product A release candidate.\n'],
      [branches[2], 'product-a', 'src/driver.ts', 'export const driverRevision = 1;\n'],
    ]) {
      await h.gl.upsertFile(api.id, path, content, 'Add ' + path, branch, target, 'dev');
      if (branch === 'feat/driver') await h.gl.upsertFile(api.id, 'docs/driver.md', 'Driver revision 1 supports product A.\n',
        'Document product A driver support', branch, undefined, 'dev');
      opened.push(await h.gl.openMr(api.id, branch, 'Add ' + path + ' to ' + target, { target }));
    }
    const [ignored, excluded, driver] = opened;
    await h.until('delivery of both excluded MR open events for ' + api.path_with_namespace, async () => {
      const events = await h.gl.deliveredEvents(api.id, installed[0].id);
      return [ignored, excluded].every(m => events.some(e => e.object_kind === 'merge_request' &&
        e.object_attributes.action === 'open' && e.object_attributes.iid === m.iid));
    }, timeoutMs);
    const run = await h.waitForRun(driver, 'MERGED into product-a', row => row.status === 'MERGED');
    const merged = await h.gl.getMr(api.id, driver.iid);
    assert.equal(run.ocr_status, 'PASSED');
    assert.equal(merged.state, 'merged');
    assert.equal(merged.target_branch, 'product-a');
    assert.equal(merged.merge_user?.username, 'detent-bot');
    assert.match(merged.squash_commit_sha ?? '', /^[0-9a-f]{40}$/);
    assert.equal(await h.gl.headSha(api.id, 'product-a'), run.merged_sha);
    await h.until('GitLab removes ' + driver.source_branch + ' after product integration',
      async () => !await h.gl.branchExists(api.id, driver.source_branch), Math.min(30000, timeoutMs));
    // Both negative MRs were open throughout the eligible MR's full webhook/OCR/merge cycle.
    for (const skipped of [ignored, excluded]) {
      assert.equal((await h.gl.getMr(api.id, skipped.iid)).state, 'opened');
      assert.equal((await h.rows('SELECT id FROM mr_workflow_runs WHERE target_project_id=? AND mr_iid=?',
        [api.id, skipped.iid])).length, 0, 'Unexpected run for ' + skipped.source_branch + ' → ' + skipped.target_branch);
    }
    assert.equal(await h.gl.headSha(api.id), main);
    assert.equal(await h.gl.headSha(api.id, 'product-b'), main);
  } finally {
    try {
      await gitlab.cleanupBranches(api.id, branches);
      await gitlab.cleanupBranches(api.id, products);
    }
    finally {
      try {
        if (sessionId) {
          const [trees] = await h.ctx.db.execute<RowDataPacket[]>({
            sql: 'SELECT branch_name FROM session_worktrees WHERE session_id=? AND target_project_id=? AND branch_name<>base_branch',
            timeout: 10000,
          }, [sessionId, hub]);
          await gitlab.cleanupBranches(hub, trees.map(t => t.branch_name));
        }
      } finally { await restore(); }
    }
  }
}

async function sop16(h: Scenario) {
  const { hub, web, botId, gitlab, webhookUrl } = h.ctx;
  const probe = 'assignee-check.txt';
  const value = randomUUID();
  await h.gl.upsertFile(web.id, probe, randomUUID() + '\n', 'Seed readonly assignment check');
  const inspection = await h.open('核对 web 仓库的验收编号',
    `请只读核对 ${web.path_with_namespace} 的 main 上 ${probe} 并汇报编号。收到指派后请查出 main 的完整提交 SHA，再用 git show <完整SHA>:<文件路径> 重新读取当前值，将编号记录在关单摘要中。`);
  const unassigned = await h.state(inspection, 'IDLE');
  assert.equal((await h.gl.getIssue(hub, inspection)).state, 'opened');
  await h.gl.upsertFile(web.id, probe, value + '\n', 'Refresh assignment check before assigning the Issue');
  const assignedRevision = await h.gl.headSha(web.id);
  await h.gl.assignIssue(hub, inspection, [botId]);
  const confirming = await h.state(inspection, 'WAITING_TOOL', unassigned.last_message_seq);
  assert.equal(confirming.permission_mode, 'plan');
  await h.verifyFileRead(confirming, unassigned.last_message_seq, web.id, probe, assignedRevision, [value]);
  const card = await h.card(confirming, 'TOOL_USE', 'detent_close_issue');
  assert.ok(JSON.stringify(card.tool_input).includes(value), 'Close approval lacks the inspected value');
  await h.approve(inspection, card, 'dev');
  const inspected = await h.done(inspection);
  assert.deepEqual((await h.rows('SELECT id FROM approval_requests WHERE session_id=?', [inspected.id])).map(a => a.id), [card.id]);

  async function change(file: string, missingWebhook: boolean) {
    const marker = randomUUID();
    const iid = await h.open('新增 web 验收记录 ' + file,
      `请在 ${web.path_with_namespace} 新增 ${file}，内容为 ${marker}，提交 MR 交我合并。合并后请查出 main 的完整提交 SHA，再用 git show <完整SHA>:<文件路径> 读回文件，核对内容后关单。`,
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

const scenarios = { sop1, sop2, sop3, sop4, sop5, sop6, sop7, sop8, sop9, sop10, sop11, sop12, sop13, sop14, sop15, sop16 };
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
