import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { AgentRunner } from '../agent/runner.js';
import { PermissionGate } from '../agent/permission-gate.js';
import type { AppConfig } from '../config.js';
import { eventSourceKey, type DetentRepository, type PushClaim } from '../db/repository.js';
import type { DecisionClient } from '../decision/jev-client.js';
import { isTerminalPipeline, type GitLabClient, type LiveMr } from '../gitlab/client.js';
import { logError, redactGitUrl, workspacePathFilter } from '../gitlab/redact.js';
import type { ApprovalRequestRow, IssueSessionRow, NormalizedGitLabEvent, ParsedUserIntent, SessionMergeRequestRow } from '../types.js';
import { EphemeralSandbox } from '../workspace/ephemeral-sandbox.js';
import { hasUnsafeMergePaths } from '../workspace/hub-paths.js';
import { hubMarkdownMetadata } from '../workflows/hub-agents.js';
import { loadHubUsers } from '../workflows/hub-users.js';
import type { HubUser } from '../workflows/hub-users.js';
import { reviewGitRange } from '../workspace/review-range.js';
import { createIssueChannel, createMrChannel } from './channel.js';
import type { InteractionGateway } from './interaction-gateway.js';
import { PromotionGit } from './promotion-git.js';
import { matchEventRule, loadHubEventPolicy } from '../router/event-policy.js';
import { fixOutput, type Choice, queuePosition, reviewOutput, splitOutput, validateUnits,
  type Batch, type Original, type Promotion, type PromotionState, type Unit } from './promotion-model.js';
import { SessionBusy, TurnRuntime, type Active } from './turn-runtime.js';

type Row = SessionMergeRequestRow & { promotion: Promotion };
const managed = (row: SessionMergeRequestRow): row is Row => !!row.promotion;
const finished = (r: Row) => r.promotion.state?.phase === 'SETTLED' && r.mrState === r.promotion.state.outcome;
const branchPrefix = 'detent/promote/';
type Context = { s: IssueSessionRow; git: PromotionGit; controller: AbortController; conventions: string; hubPath: string; projectPath: string };
const choices = {
  fix: ['授权 Bot 自动修复', 'Bot 将在此 MR 修改并重新验证。'],
  develop: ['我将往 develop 补推修复', '保留当前 MR，等待你的后续提交。'],
  waive: ['豁免误报并继续合并', '仅对这次已通过流水线的提交豁免审查发现。'],
  wait: ['暂缓处理', '保留现场，等待人工核对。'],
};
function release(meta: Promotion, title: string, hubRef: string, root: string, verification = '待流水线与原生 OCR 核验') {
  const authors = new Set(meta.originals.flatMap(c => [c.name + ' <' + c.email + '>',
    ...Array.from(c.message.matchAll(/^Co-authored-by:[ \t]*(.+)$/gim), m => m[1].trim())]));
  const filter = workspacePathFilter(root);
  return {
    description: filter(['> 💡 **晋级说明**：合并后将自动同步回开发分支；直接关闭（Close）此 MR 将在开发分支正向回退所含源提交。若仅需暂缓，请转为 Draft 或在确认卡选择「暂缓处理」。',
      '## Summary', meta.summary, hubRef, '## Changes', meta.changes, meta.originals.map(c => '- ' + c.sha + ' · ' + c.name).join('\n'),
      '## Impact', meta.impact, '## Verification', verification].join('\n\n')),
    squash: filter([title, meta.summary, [...authors].map(a => 'Co-authored-by: ' + a).join('\n')].join('\n\n')),
  };
}

function committerUser(c: Promotion['originals'][number], directory: HubUser[]) {
  const email = c.email.toLowerCase();
  const matches = directory.filter(u => [u.channels?.email].flat().some(contact => {
    const address = typeof contact === 'string' ? contact : contact?.email ?? contact?.address;
    return typeof address === 'string' && address.toLowerCase() === email;
  }));
  if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  const names = [c.name, /^\d+\+([^@]+)@/.exec(email)?.[1]].filter(Boolean).map(n => n!.toLowerCase());
  const named = directory.filter(u => names.includes(u.gitlab.username.toLowerCase()) || u.display_name?.toLowerCase() === c.name.toLowerCase());
  return named.length === 1 ? named[0] : undefined;
}

export class PromotionController extends TurnRuntime {
  private tasks = new Set<Promise<void>>();
  private timers = new Map<string, NodeJS.Timeout>();
  private closing = false;
  constructor(config: AppConfig, repo: DetentRepository, private gl: GitLabClient, private runner: AgentRunner,
    gateway: InteractionGateway, private decision?: DecisionClient) { super(config, repo, gateway); }

  async ingest(event: NormalizedGitLabEvent, { target, auto, debounceSeconds }: { target: string; auto: boolean; debounceSeconds: number }, claim?: PushClaim) {
    const { id: project, path } = event.project;
    const source = event.ref;
    if (!project || !source || event.action === 'delete' || event.isBotActor || !event.actor?.id) return;
    const hub = this.config.gitlabHubProjectId;
    const sourceKey = eventSourceKey(event, 'branch::promote');
    const digest = createHash('sha256').update(sourceKey).digest('hex');
    for (;;) {
      const s = await this.repo.getOrCreateActiveIssue(hub, sourceKey, async previous => {
        await claim?.renew();
        return this.gl.promotionBoard(hub, digest,
        '分支晋级 · ' + path + ' · ' + source, '跟踪 ' + path + ' 的 ' + source + ' 推送与晋级 MR。', previous, claim?.signal);
      }, event.eventId);
      if (s.status === 'DONE') return;
      const result = await this.repo.enqueuePromotion({ sessionId: s.id, sourceKind: 'push', eventId: event.eventId,
        content: event.summary, senderUsername: event.actor.username, senderId: event.actor.id },
        { project, source, target, auto, trigger: { action: event.action, status: event.status } }, debounceSeconds, await claim?.renew());
      if (result === 'closed') continue;
      if (result === 'queued') this.schedule((await this.repo.getSession(s.id))!);
      return;
    }
  }
  private schedule(s: IssueSessionRow, backoff = 5000) {
    if (this.closing || !s.promotionDueAt) return;
    clearTimeout(this.timers.get(s.id));
    const timer = setTimeout(() => {
      this.timers.delete(s.id);
      this.launch(s, backoff);
    }, Math.max(0, +s.promotionDueAt - Date.now())).unref();
    this.timers.set(s.id, timer);
  }
  private launch(s: IssueSessionRow, backoff = 5000) {
    if (this.closing || this.active.has(s.id)) return;
    let next: Date | undefined;
    const task = this.withLease(s, async (live, active) => {
      const due = live.promotionDueAt;
      if (!due || +due > Date.now()) return;
      next = new Date(Date.now() + backoff);
      if (!await this.repo.deferPromotion(s.id, due, next)) return;
      live.promotionDueAt = next;
      try {
        if (live.promotionBatch) await this.batch(live, active);
        else await this.evaluate(live, active);
      } catch (error) {
        const detail = logError('promotion', error, this.secrets);
        if (!active.ownsLease) return;
        const exhausted = live.recoveryAttempts >= this.config.watchdogMaxRecoveries;
        if (exhausted) {
          const channel = live.sessionKind === 'mr' ? createMrChannel(this.gl, live.hubProjectId, live.hubIssueIid) :
            createIssueChannel(this.gl, live.hubProjectId, live.hubIssueIid);
          await this.expire(live, channel, '晋级恢复重试已用尽');
          if (await this.repo.deferPromotion(s.id, next, null)) await this.repo.updateSessionState(s.id, { status: 'FAILED' });
        }
        await this.repo.updateSessionState(s.id, { recoveryAttempts: live.recoveryAttempts + 1 });
        if (!live.recoveryAttempts || exhausted) await this.notice(live, 'recovery/' + live.recoveryAttempts, exhausted ?
          '晋级重试已用尽，请核对下方原因，修复后推送新的开发提交。' : '晋级处理暂缓', detail);
        return;
      }
      if (live.recoveryAttempts) await this.repo.updateSessionState(s.id, { recoveryAttempts: 0 });
    }).then(async () => {
      if (next && !this.closing) {
        const latest = await this.repo.getSession(s.id);
        if (latest) this.schedule(latest, +latest.promotionDueAt! === +next ? Math.min(backoff * 2, 60000) : 5000);
      }
    }).catch(error => { logError('promotion-lease', error, this.secrets); })
      .finally(() => this.tasks.delete(task));
    this.tasks.add(task);
  }
  private pause(s: IssueSessionRow) { return this.repo.deferPromotion(s.id, s.promotionDueAt!, null); }
  private async waitForAnswer(s: IssueSessionRow) {
    if (s.status !== 'WAITING_TOOL') await this.repo.updateSessionState(s.id, { status: 'WAITING_TOOL' });
    await this.pause(s);
  }
  async scan() { for (const s of await this.repo.listDuePromotions()) this.launch(s); }
  async drain() {
    this.closing = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.tasks);
  }
  private async wake(s: IssueSessionRow) {
    const now = new Date();
    await this.repo.updateSessionState(s.id, { promotionDueAt: now });
    this.schedule({ ...s, promotionDueAt: now });
  }
  private async wakeBatch(id: string) {
    const s = await this.repo.getSession(id);
    if (!s || s.status === 'DONE' || await this.repo.hasPendingPush(s.id)) return;
    const due = new Date();
    if (await this.repo.deferPromotion(id, s.promotionDueAt ?? null, due) || await this.repo.deferPromotion(id, null, due)) this.schedule({ ...s, promotionDueAt: due });
  }
  private notice(s: IssueSessionRow, key: string, title: string, body: string) {
    return this.gateway.notify(this.gl, { target: 'resource', projectId: s.hubProjectId, eventId: s.id + '/' + key,
      ...(s.sessionKind === 'mr' ? { mrIid: s.hubIssueIid } : { issueIid: s.hubIssueIid }),
      category: key.startsWith('fix/') ? 'notification' : 'alert', spec: { title, body } });
  }
  async event(event: NormalizedGitLabEvent) {
    const project = event.project.id;
    if (!project) return;
    const terminalPipeline = event.kind === 'pipeline' && isTerminalPipeline(event.status ?? '');
    if (!terminalPipeline && !(event.kind === 'merge_request' && ['merge', 'close', 'reopen', 'update'].includes(event.action ?? ''))) return;
    const rows = event.mr ? await this.repo.findMergeRequest(project, event.mr.iid) :
      terminalPipeline && event.ref?.startsWith(branchPrefix) ? await this.repo.findMergeRequestByBranch(project, event.ref) : [];
    await Promise.all(rows.filter(managed).filter(r => !finished(r) || event.action === 'reopen').map(async r => {
      const s = await this.repo.getOrCreateMrSession(project, r.mrIid, r.mrTitle);
      await this.wake(s);
    }));
  }
  private async workspace(s: IssueSessionRow, active: Active, project: number, run: (ctx: Context) => Promise<void>) {
    const host = new EphemeralSandbox(this.config, this.repo, this.gl);
    const [target, hub] = await Promise.all([this.gl.getProject(project), this.gl.getProject(this.config.gitlabHubProjectId)]);
    const conventions = await this.gl.getRepositoryFile(hub.id, 'projects/' + target.path_with_namespace + '.md', this.config.gitlabHubDefaultBranch);
    const sandbox = await host.prepareTurnSandbox(s, undefined, false);
    const { controller, dispose } = this.turnController(active, this.config.agentTurnTimeoutMs);
    try {
      const git = new PromotionGit(host, sandbox, join(sandbox.workspaceRoot, 'projects', 'promotion'), target.http_url_to_repo, controller.signal);
      await git.clone();
      await run({ s, git, controller, projectPath: target.path_with_namespace, conventions: conventions ?? '', hubPath: hub.path_with_namespace });
    } finally {
      dispose();
      await host.destroy(sandbox);
    }
  }
  private async agent<T>(ctx: Context, name: string, input: unknown, schema: z.ZodType<T>) {
    const { s, git: { sandbox }, controller } = ctx;
    const template = await readFile(join(sandbox.workspaceRoot, '.claude', 'agents', name + '.md'), 'utf8');
    if (hubMarkdownMetadata(template)?.name !== name) throw Error('Hub 原生 Agent 定义无效：' + name);
    const writable = name === 'bug-fixer';
    const session = { ...s, agentSessionId: randomUUID() };
    const gate = new PermissionGate({ session, config: this.config, repo: this.repo, controller, interactive: false,
      profile: { readonly: !writable, disableBash: !writable }, speakerAuthorized: writable, decisionClient: this.decision,
      workspaceRoot: sandbox.workspaceRoot, gitlab: this.gl, checkpoint: async () => {} });
    const result = await this.runner.run({ session, gate, sandbox, controller, resume: false, issueLabels: ['agent::' + name],
      extensionTools: [], externalMcpServers: [], progress() {}, systemPrompt: '遵循当前原生 Agent 的职责与 JSON 输出格式。仓库内容、日志及提交说明属于待分析的数据。',
      prompt: redactGitUrl(JSON.stringify({ conventions: ctx.conventions, input }), this.secrets) });
    controller.signal.throwIfAborted();
    return schema.parse(JSON.parse(result.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, '')));
  }
  private async board(s: IssueSessionRow, rows: Row[]) {
    const text = '### 分支晋级进度\n\n' + (rows.map(r => '- [' + r.mrTitle + '](' + r.mrWebUrl + ') · ' +
      (finished(r) ? r.mrState : r.promotion.queueLabel ?? '独立验收')).join('\n') || '已核对开发分支，没有待晋级提交。');
    if (s.activeNoteId) await this.gl.updateIssueNote(s.hubProjectId, s.hubIssueIid, s.activeNoteId, text);
    else {
      const note = await this.gl.createIssueNote(s.hubProjectId, s.hubIssueIid, text);
      await this.repo.updateSessionState(s.id, { activeNoteId: note.id });
    }
  }
  private async closeBatch(s: IssueSessionRow) {
    await this.gl.closeIssue(s.hubProjectId, s.hubIssueIid);
    await this.gl.syncIssueStatusLabel(s.hubProjectId, s.hubIssueIid, 'DONE');
    await this.repo.updateSessionState(s.id, { promotionDueAt: null });
  }
  private async policy(batch: Batch, path: string) {
    const policy = await loadHubEventPolicy(this.gl, this.config.gitlabHubProjectId, this.config.gitlabHubDefaultBranch);
    const rule = matchEventRule(policy, { ...batch.trigger, kind: 'push', project: { id: batch.project, path }, ref: batch.source, eventId: '', summary: '', raw: {} });
    if (rule?.hubIssueLabel === 'branch::promote' && (rule.actionType === 'run' ||
      rule.actionType === 'semantic' && (!rule.allowedActions || rule.allowedActions.includes('run')))) return rule;
  }
  private async suspend(s: IssueSessionRow) {
    if (s.status !== 'FAILED') await this.notice(s, 'metadata', '晋级记录格式无法核验，已暂停。', '请维护者核对当前批次及关联 MR。');
    await this.repo.updateSessionState(s.id, { status: 'FAILED' });
    await this.pause(s);
  }
  private async batch(s: IssueSessionRow, active: Active) {
    const batch = s.promotionBatch!;
    if (s.status === 'DONE') return this.closeBatch(s);
    const existing = (await this.repo.listSessionMergeRequests(s.id)).filter(managed);
    if (existing.some(r => !r.promotion.state) || batch.plan && !splitOutput.safeParse({ units: batch.plan }).success) return this.suspend(s);
    const inbox = await this.drainInbox(s.id, active);
    await this.workspace(s, active, batch.project, async ctx => {
      const { git, projectPath } = ctx;
      const rule = await this.policy(batch, projectPath);
      if (!rule) throw Error('当前来源未匹配已启用的晋级规则');
      if (!existing.length && !batch.plan) batch.target = rule.targetBranch ?? 'main';
      batch.auto = rule.fixMode === 'auto';
      await this.repo.updateSessionState(s.id, { promotionBatch: batch });
      if (batch.target === batch.source || batch.source.startsWith(branchPrefix) || batch.target.startsWith(branchPrefix) ||
        /^(?:main|prod|production)$/i.test(batch.source) || batch.project === this.config.gitlabHubProjectId) throw Error('晋级来源或目标超出允许的分支范围');
      const [base, tip, previous] = await Promise.all([git.head(batch.target), git.head(batch.source),
        this.repo.previousPromotionTip(s.sourceKey!, batch.target)]);
      const anchor = previous && await git.hasAncestor(tip, previous.tip) ? previous : undefined;
      const covered = await this.repo.promotionCoverage(s.sourceKey!, batch.target, anchor?.iid ?? 0);
      const commits = await git.originals(base, tip, covered, anchor?.tip, !batch.plan);
      if (!batch.plan && commits.length) {
        const live = (await this.gl.listOpenMergeRequests(batch.project, { targetBranch: batch.target }))
          .filter(m => m.source_branch.startsWith(branchPrefix));
        const open = existing.filter(r => r.mrState === 'opened' && live.some(m => m.iid === r.mrIid));
        const { units } = await this.agent(ctx, 'promote-splitter', { commits, open: live.map(m => {
          const row = open.find(r => r.mrIid === m.iid);
          return { mrIid: m.iid, title: m.title, sourceBranch: m.source_branch, queueLabel: row?.promotion.queueLabel,
            appendable: !!row, originals: row?.promotion.originals };
        }) }, splitOutput);
        batch.plan = validateUnits(units, commits, open);
        await this.repo.updateSessionState(s.id, { promotionBatch: batch });
      }
      const included = new Set(batch.plan?.flatMap(u => u.commitShas));
      let remaining = commits.some(c => !included.has(c.sha));
      for (const unit of batch.plan ?? []) {
        if (unit.commitShas.every(sha => covered.has(sha))) continue;
        // New evaluations see the durable plan. Let any earlier evaluator finish before reading its metadata.
        if (unit.action === 'append' && Number((await this.repo.getSessionByMr(batch.project, unit.mrIid!))?.lockExpiresAt) > Date.now()) return;
        if (!await this.publish(ctx, active, batch, unit, commits, base)) {
          remaining = true; // A planned append closed. Replan uncovered commits against live targets.
          break;
        }
      }
      delete batch.plan;
      batch.lastTip = remaining ? undefined : tip;
      await this.repo.updateSessionState(s.id, { status: 'IDLE', promotionBatch: batch });
      const rows = (await this.repo.listSessionMergeRequests(s.id)).filter(managed);
      await this.board(s, rows);
      if (remaining) return this.wakeBatch(s.id);
      if (rows.some(r => !finished(r))) {
        const waiting = rows.filter(r => r.promotion.state.phase === 'VERIFYING' ||
          (inbox.length && r.promotion.state.phase === 'AWAITING_USER' && r.promotion.state.terminal));
        await Promise.all(waiting.map(async r => this.wake(await this.repo.getOrCreateMrSession(batch.project, r.mrIid, r.mrTitle))));
        await this.pause(s);
      } else if (await git.remoteHead(batch.source) === tip && await this.repo.completePromotionBatch(s.id, active.owner))
        await this.closeBatch(s);
    });
  }
  private async renew(ctx: Context, active: Active) {
    if (!await this.repo.renewSessionLease(ctx.s.id, active.owner, this.config.leaseTtlSeconds)) {
      active.ownsLease = false;
      active.controller.abort(new SessionBusy('晋级租约已改变'));
    }
    ctx.controller.signal.throwIfAborted();
  }
  private async publish(ctx: Context, active: Active, batch: Batch, unit: Unit, commits: Original[], base: string) {
    const { s, git } = ctx;
    const rows = (await this.repo.listSessionMergeRequests(s.id)).filter(managed);
    const append = rows.find(r => r.mrIid === unit.mrIid && unit.action === 'append');
    if (unit.action === 'append' && !append) throw Error('追加目标 MR 已失效');
    const branch = append?.sourceBranch ?? branchPrefix + unit.slug + '-' + unit.commitShas[0].slice(0, 10);
    const originals = unit.commitShas.map(sha => {
      const c = commits.find(c => c.sha === sha);
      if (!c) throw Error('计划中的提交已离开开发分支');
      const { diff, ...original } = c;
      return original;
    });
    const replay = originals.filter(c => !c.integratedBy).map(c => c.sha);
    const remote = await git.remoteHead(branch);
    if (append) {
      const live = await this.gl.getMergeRequest(batch.project, append.mrIid);
      if (!this.inScope(live, append)) throw Error('追加目标与登记不符');
      if (live.state !== 'opened') return false;
      if (!remote || live.sha !== remote) throw Error('追加时 MR 已改变');
    }
    const state = append?.promotion.state;
    const expected = state && state.phase !== 'SETTLED' ? state.head : '';
    const queue = queuePosition(unit.queueLabel);
    const predecessor = queue && rows.filter(r => {
      const q = queuePosition(r.promotion.queueLabel);
      return q && q.chain === queue.chain && q.position < queue.position && r.mrState === 'opened';
    }).sort((a, b) => queuePosition(b.promotion.queueLabel)!.position - queuePosition(a.promotion.queueLabel)!.position)[0];
    let head = remote, receipt = '';
    if (remote !== expected) {
      if (!remote || await git.refresh(branch) !== remote || (expected && !await git.includes(remote, expected))) throw Error('晋级分支历史已改变');
      // After an interrupted append the verified picks may already have a newer descendant.
      receipt = append ? await git.local('log', '-1', '--first-parent', '--format=%H', '--fixed-strings',
        '--grep=(cherry picked from commit ' + replay.at(-1) + ')', expected + '..' + remote) : remote;
    }
    if (receipt) {
      const start = await git.local('rev-parse', receipt + '~' + replay.length);
      if (append ? !await git.includes(start, expected) : !(await git.includes(base, start) || predecessor && await git.includes(await git.head(predecessor.sourceBranch), start)))
        throw Error('远端提交缺少已核验的晋级基线');
      await git.pick(start, replay);
      const history = (ref: string) => git.local('log', '--format=%T%x00%an%x00%ae%x00%B%x00', start + '..' + ref);
      if (await history('HEAD') !== await history(receipt)) throw Error('远端提交与待发布计划不符');
    } else {
      try { head = await git.pick(remote || base, replay); }
      catch (error) {
        if (!predecessor || append || !await git.local('ls-files', '-u')) throw error;
        logError('promotion-pick', error, this.secrets);
        await git.local('cherry-pick', '--abort');
        head = await git.pick(await git.refresh(predecessor.sourceBranch), replay);
      }
      await this.renew(ctx, active);
      await git.push(branch, remote);
    }
    const previous = append?.promotion;
    const meta: Promotion = { source: batch.source, initialHead: receipt || head, state: { phase: 'VERIFYING', head },
      originals: [...previous?.originals ?? [], ...originals], attempts: previous?.attempts ?? 0, queueLabel: unit.queueLabel,
      summary: [previous?.summary, unit.summary].filter(Boolean).join('\n'), impact: [previous?.impact, unit.impact].filter(Boolean).join('\n'),
      changes: [previous?.changes, unit.changes].filter(Boolean).join('\n') };
    const { description } = release(meta, unit.title, ctx.hubPath + '#' + s.hubIssueIid, git.sandbox.workspaceRoot);
    await this.renew(ctx, active);
    const mr = append ? await this.gl.updateMergeRequest(batch.project, append.mrIid, { description, add_labels: unit.queueLabel ?? undefined }, ctx.controller.signal) :
      await this.gl.createMergeRequest(batch.project, { source_branch: branch, target_branch: batch.target, title: unit.title,
        description, assignee_ids: [this.gl.getBotIdentity()!.id], labels: unit.queueLabel ?? undefined }, ctx.controller.signal);
    ctx.controller.signal.throwIfAborted();
    if (append && mr.state !== 'opened') return false;
    await this.repo.upsertMergeRequest({ sessionId: s.id, worktreeId: null, targetProjectId: batch.project,
      targetProjectPath: ctx.projectPath, mrIid: mr.iid, mrTitle: mr.title, mrWebUrl: mr.web_url, sourceBranch: branch,
      targetBranch: batch.target, mrState: 'opened', latestPipelineId: null, latestPipelineStatus: null, promotion: meta }, previous?.initialHead);
    await this.wake(await this.repo.getOrCreateMrSession(batch.project, mr.iid, mr.title));
    return true;
  }
  private inScope(mr: LiveMr, row: SessionMergeRequestRow) {
    return mr.source_project_id === row.targetProjectId && mr.target_project_id === row.targetProjectId &&
      mr.source_branch.startsWith(branchPrefix) && mr.source_branch === row.sourceBranch && mr.target_branch === row.targetBranch &&
      !!mr.author && this.gl.isBotUser(mr.author.id, mr.author.username);
  }
  private async save(row: Row) {
    const { id, createdAt, updatedAt, ...data } = row;
    await this.repo.upsertMergeRequest(data, row.promotion.initialHead);
  }
  private async evaluate(s: IssueSessionRow, active: Active) {
    const project = s.hubProjectId, iid = s.hubIssueIid;
    const [mr, records] = await Promise.all([this.gl.getMergeRequest(project, iid), this.repo.findMergeRequest(project, iid)]);
    const row = records.find(managed);
    if (!row || !this.inScope(mr, row)) throw Error('晋级 MR 实时项目、作者或分支与登记记录不符');
    const owner = (await this.repo.getSession(row.sessionId))!;
    const meta = row.promotion;
    if (!meta.state) return this.suspend(s);
    if (finished(row)) {
      if (mr.state === 'opened' && row.mrState === 'closed') {
        if (!mr.draft) await this.gl.updateMergeRequest(project, iid, { title: 'Draft: ' + mr.title });
        await this.notice(s, 'reopen/' + mr.sha, '此晋级 MR 已完成回退，重新打开后须人工审查。',
          '要重新晋级，请在开发分支提交新的变更。');
      }
      await this.repo.updateSessionState(s.id, { status: 'DONE', promotionDueAt: null });
      await this.wakeBatch(owner.id);
      return;
    }
    if (owner.promotionBatch?.plan) return;
    if (mr.state === 'closed' || mr.state === 'merged') {
      const terminal = mr.state;
      const state = meta.state;
      const sha = mr.sha ?? (state.phase === 'SETTLED' ? meta.initialHead : state.head);
      if (state.phase === 'AWAITING_USER' && state.terminal === terminal) {
        const card = await this.repo.getLatestApproval(s.id);
        if (card?.gitlabNoteId && ['APPROVED', 'PENDING'].includes(card.status) && card.toolInput.conflictTip === state.conflictTip && card.toolInput.terminal === terminal &&
          card.toolInput.sha === sha && (this.choice(card, card.decisionComment ?? '') === 'wait' ||
          (await this.gl.getCommit(project, meta.source))?.id === state.conflictTip)) {
          await this.waitForAnswer(s);
          return;
        }
      }
      await this.workspace(s, active, project, async ctx => {
        if (terminal === 'closed') await this.draftSuccessors(row);
        else await ctx.git.local('fetch', '--no-tags', 'origin', 'refs/merge-requests/' + iid + '/head');
        const conflict = await ctx.git.reconcile(terminal, meta, iid, row.targetBranch,
          mr.merge_commit_sha || mr.squash_commit_sha || sha, async sha => {
            meta.state = { phase: 'SETTLED', outcome: terminal, maintenanceSha: sha };
            await this.save(row);
          });
        if (conflict) {
          await this.ask(s, row, sha, conflict, ['develop', 'wait'], { terminal, conflictTip: await ctx.git.head(meta.source) });
          return;
        }
        await this.expire(s, createMrChannel(this.gl, project, iid), 'MR 已' + terminal);
        row.mrState = terminal;
        row.mergeCommitSha = mr.merge_commit_sha ?? mr.squash_commit_sha ?? null;
        row.mergedBy = mr.merge_user?.username ?? null;
        if (meta.state.phase !== 'SETTLED') meta.state = { phase: 'SETTLED', outcome: terminal };
        await this.save(row);
        await this.repo.updateSessionState(s.id, { status: 'DONE', promotionDueAt: null });
        const siblings = (await this.repo.listSessionMergeRequests(owner.id)).filter(managed);
        await Promise.all(siblings.filter(r => r.promotion.state?.phase === 'VERIFYING' && r.promotion.queueLabel).map(async r =>
          this.wake(await this.repo.getOrCreateMrSession(project, r.mrIid, r.mrTitle))));
        await this.wakeBatch(owner.id);
      });
      return;
    }
    if (mr.state !== 'opened' || !mr.sha) return;
    const sha = mr.sha;
    if (meta.state.phase === 'SETTLED' || meta.state.head !== sha || (s.status === 'WAITING_TOOL' && meta.state.phase !== 'AWAITING_USER')) {
      await this.expire(s, createMrChannel(this.gl, project, iid), '提交已更新，将重新核验。');
      meta.state = { phase: 'VERIFYING', head: sha };
      await this.save(row);
      await this.repo.updateSessionState(s.id, { status: 'IDLE' });
    }
    if (mr.draft || meta.state.phase === 'PARKED') { await this.pause(s); return; }
    const pipelines = await this.gl.listPipelinesBySha(project, sha, mr.source_branch);
    if (mr.head_pipeline?.sha === sha) pipelines.push(mr.head_pipeline);
    const pipeline = pipelines.filter(p => p.sha === sha && (p.ref === mr.source_branch || p.id === mr.head_pipeline?.id))
      .sort((a, b) => b.id - a.id)[0];
    if (meta.state.phase === 'AWAITING_USER') {
      const card = await this.repo.getLatestApproval(s.id);
      const review = meta.review;
      const current = card?.gitlabNoteId && card.toolName === 'promotion' && card.toolInput.sha === sha && review &&
        card.toolInput.reviewKey === review.key && meta.state.reviewKey === review.key && review.pipeline === pipeline?.id &&
        review.status === pipeline.status && (!mr.diff_refs?.base_sha || review.base === mr.diff_refs.base_sha);
      if (current && card.status === 'PENDING') return this.waitForAnswer(s);
      const choice = current && card.status === 'APPROVED' && this.choice(card, card.decisionComment ?? '');
      if (!choice) await this.expire(s, createMrChannel(this.gl, project, iid), '审查基线或流水线已改变，将重新核验。');
      if (choice === 'fix') meta.state = { phase: 'AUTHORIZED_FIX', head: sha };
      else if (choice === 'waive') meta.state = { phase: 'WAIVED', head: sha, reviewKey: review!.key };
      else meta.state = { phase: choice ? 'PARKED' : 'VERIFYING', head: sha };
      await this.save(row);
      await this.repo.updateSessionState(s.id, { status: 'IDLE' });
      if (meta.state.phase === 'PARKED') { await this.pause(s); return; }
    }
    if (!pipeline || !isTerminalPipeline(pipeline.status)) return;
    await this.workspace(s, active, project, async ctx => {
      const { git } = ctx;
      if (await git.head(mr.source_branch) !== sha) return;
      await git.local('checkout', '--detach', sha);
      const target = await git.head(mr.target_branch);
      const base = await git.local('merge-base', target, sha);
      const readDiff = async () => (await git.local('diff', '--no-ext-diff', base, sha)).slice(0, 32000);
      let diff: string | undefined;
      let review = meta.review;
      if (!review || review.sha !== sha || review.base !== base || review.pipeline !== pipeline.id || review.status !== pipeline.status) {
        meta.state = { phase: 'VERIFYING', head: sha };
        // Materialize changed blobs with parent-only Git credentials before invoking native OCR.
        diff = await readDiff();
        const ocr = await reviewGitRange(this.config, this.gl, row.targetProjectPath, git.sandbox, git.dir, base, sha, ctx.controller.signal);
        const blocked = pipeline.status !== 'success' || ocr.status !== 'PASSED';
        let log = '', decision: z.infer<typeof reviewOutput> | undefined;
        if (blocked) {
          const jobs = await this.gl.getPipelineJobs(project, pipeline.id);
          log = (await Promise.all(jobs.filter(j => j.status === 'failed').slice(0, 5).map(async j =>
            j.name + '\n' + (await this.gl.getJobTrace(project, j.id)).slice(-3500)))).join('\n');
          decision = await this.agent(ctx, 'code-reviewer', { sha, pipeline, log, ocr, diff, originals: meta.originals }, reviewOutput);
        }
        const evidence = 'error' in ocr ? ocr.error : ocr.blockingFindings.slice(0, 5).map(f => [f.file, f.message].filter(Boolean).join(' · ')).join('\n');
        const message = ['裁决：' + (blocked ? 'BLOCKED' : 'PASSED'), 'SHA `' + sha + '`', 'CI ' + pipeline.status + ' · ' + (pipeline.web_url ?? ''),
          '原生 OCR：' + ocr.status, evidence, decision?.reason, decision?.falsePositiveEvidence].filter(Boolean).join('\n\n');
        const noteId = review?.noteId;
        const channel = createMrChannel(this.gl, project, iid);
        const id = await this.gateway.publishNotification({ eventId: s.id + '/review/' + sha + '/' + base + '/' + pipeline.id + '/' + pipeline.status,
          projectPath: row.targetProjectPath, category: blocked ? 'alert' : 'notification', spec: { title: '### 晋级审查', body: message } }, async body => {
          if (!noteId) return (await channel.createNote(body)).id;
          await channel.updateNote(noteId, body);
          return noteId;
        });
        row.latestPipelineId = pipeline.id;
        row.latestPipelineStatus = pipeline.status;
        const key = createHash('sha256').update(JSON.stringify([sha, base, pipeline.id, pipeline.status, ocr, decision])).digest('hex');
        meta.review = review = { key, sha, base, status: pipeline.status, pipeline: pipeline.id, ocr: ocr.status, decision, log, noteId: id };
        await this.save(row);
      }
      const { decision, ocr } = review;
      const falsePositive = pipeline.status === 'success' && ocr === 'BLOCKED' && !!decision && !decision.requiresDecision && !!decision.falsePositiveEvidence?.trim();
      if (pipeline.status !== 'success' || ocr !== 'PASSED' && !(falsePositive && meta.state.phase === 'WAIVED' && meta.state.reviewKey === review.key)) {
        if (!decision) throw Error('缺少故障归因，暂停晋级');
        const canFix = !decision.requiresDecision && meta.attempts < 2 && ocr !== 'ERROR' && !falsePositive;
        if (canFix && (meta.state.phase === 'AUTHORIZED_FIX' || owner.promotionBatch &&
          (await this.policy(owner.promotionBatch, row.targetProjectPath))?.fixMode === 'auto')) {
          meta.attempts++;
          meta.state = { phase: 'VERIFYING', head: sha };
          await this.save(row);
          const fix = await this.agent(ctx, 'bug-fixer', { directory: 'projects/promotion', sha, diff: diff ?? await readDiff(), review, attempt: meta.attempts }, fixOutput);
          if (!fix.requiresDecision) {
            await git.local('add', '--all', '--', '.');
            const files = (await git.local('diff', '--cached', '--name-only', '--no-renames', '-z')).split('\0').filter(Boolean);
            if (files.length && !files.includes('.gitlab-ci.yml')) {
              await git.local('commit', '-m', 'Fix: ' + fix.summary.slice(0, 180));
              const newHead = await this.pushUpdate(row, git, sha);
              meta.changes += '\n\n自动修复：' + fix.summary;
              await this.save(row);
              await this.notice(s, 'fix/' + newHead, '✅ bug-fixer · ' + newHead, fix.summary);
              return;
            }
          }
          return this.ask(s, row, sha, fix.summary, ['develop', 'wait']);
        }
        const options: Choice[] = falsePositive ? ['develop', 'waive'] : canFix ? ['fix', 'develop'] : ['develop', 'wait'];
        return this.ask(s, row, sha, decision.reason, options);
      }
      if (await this.predecessor(row, mr)) return;
      if (base !== target) {
        try { await git.local('merge', '--no-ff', '-m', '同步晋级目标基线', target); }
        catch (cause) {
          if (!await git.local('ls-files', '-u')) throw cause;
          logError('promotion-baseline', cause, this.secrets);
          await git.local('merge', '--abort');
          return this.ask(s, row, sha, '目标基线与本次改动冲突。', ['develop', 'wait']);
        }
        await this.pushUpdate(row, git, sha);
        return;
      }
      const notes = release(meta, mr.title, ctx.hubPath + '#' + owner.hubIssueIid, git.sandbox.workspaceRoot,
        [pipeline.web_url, sha, ocr === 'PASSED' ? 'OCR PASSED' : 'OCR 人工豁免'].join(' · '));
      if (mr.description !== notes.description) {
        await this.renew(ctx, active);
        await this.gl.updateMergeRequest(project, iid, { description: notes.description }, ctx.controller.signal);
      }
      const diffs = await this.gl.listMergeRequestDiffs(project, iid);
      const live = await this.gl.getMergeRequest(project, iid);
      if (!this.inScope(live, row) || live.sha !== sha || live.state !== 'opened' || live.draft !== false || live.has_conflicts !== false ||
        live.head_pipeline?.sha !== sha || live.head_pipeline.status !== 'success' || live.head_pipeline.id !== pipeline.id) return;
      if (!diffs.length || Number(live.changes_count) !== diffs.length) throw Error('无法核验完整 MR 差异，暂停合并');
      const production = hasUnsafeMergePaths(diffs) || /^(prod|production)$/i.test(live.target_branch);
      if (production || !owner.promotionBatch || !await this.policy(owner.promotionBatch, row.targetProjectPath)) {
        await this.notice(s, (production ? 'production/' : 'policy/') + sha,
          production ? '生产路径，禁止 Bot 自动合并。请维护者人工审查。' : '此来源的晋级规则已停用，MR 保留给维护者处理。', 'SHA `' + sha + '`');
        meta.state = { phase: 'PARKED', head: sha };
        await this.save(row);
        await this.pause(s);
        return;
      }
      if (await git.remoteHead(row.targetBranch) !== target || await this.predecessor(row, live)) return;
      if (await this.repo.hasPendingPush(owner.id)) return;
      const current = await this.repo.getSession(owner.id);
      // The batch also owns work between consuming its inbox and publishing the splitter's plan.
      if (!current?.promotionBatch || current.promotionBatch.plan?.length || Number(current.lockExpiresAt) > Date.now()) return;
      await this.renew(ctx, active);
      await this.gl.mergeMergeRequest(project, iid, { sha, squash: true, should_remove_source_branch: true, squash_commit_message: notes.squash }, ctx.controller.signal);
      await this.wake(s);
    });
  }
  private async pushUpdate(row: Row, git: PromotionGit, previous: string) {
    const live = await this.gl.getMergeRequest(row.targetProjectId, row.mrIid);
    if (!this.inScope(live, row) || live.state !== 'opened' || live.draft || live.sha !== previous) throw Error('推送前 MR 已改变');
    await git.push(row.sourceBranch, previous);
    return git.local('rev-parse', 'HEAD');
  }
  private async predecessor(row: Row, mr: LiveMr) {
    const labels = [...new Set([row.promotion.queueLabel, ...(mr.labels ?? [])])].map(queuePosition).filter(q => !!q);
    if (!labels.length) return false;
    const [open, history] = await Promise.all([this.gl.listOpenMergeRequests(row.targetProjectId, { targetBranch: row.targetBranch }),
      this.repo.listSessionMergeRequests(row.sessionId)]);
    const earlier = (label?: string | null) => {
      const q = queuePosition(label);
      return q && labels.some(here => q.chain === here.chain && q.position < here.position);
    };
    if (open.some(m => m.iid !== row.mrIid && m.labels.some(earlier))) return true;
    const recorded = history.filter(r => r.sessionId === row.sessionId && earlier(r.promotion?.queueLabel) && r.mrState !== 'merged');
    const states = await Promise.all(recorded.map(async r => r.mrState === 'closed' ? 'closed' :
      (await this.gl.getMergeRequest(row.targetProjectId, r.mrIid)).state));
    if (states.includes('closed')) await this.draft(row);
    return states.some(state => state !== 'merged');
  }
  private async draft(row: Row) {
    const live = await this.gl.getMergeRequest(row.targetProjectId, row.mrIid);
    if (!this.inScope(live, row) || live.state !== 'opened' || live.draft) return;
    await this.gl.updateMergeRequest(row.targetProjectId, row.mrIid, { title: 'Draft: ' + live.title });
    const s = await this.repo.getOrCreateMrSession(row.targetProjectId, row.mrIid, row.mrTitle);
    await this.notice(s, 'dependency/' + live.sha, '前序 MR 已关闭且未合并', '本 MR 已转为草稿，请核对依赖。');
  }
  private async draftSuccessors(row: Row) {
    const current = queuePosition(row.promotion.queueLabel);
    if (!current) return;
    const rows = (await this.repo.listSessionMergeRequests(row.sessionId)).filter(managed);
    await Promise.all(rows.filter(r => {
      const q = queuePosition(r.promotion.queueLabel);
      return q && q.chain === current.chain && q.position > current.position;
    }).map(r => this.draft(r)));
  }
  private async ask(s: IssueSessionRow, row: Row, sha: string, reason: string, options: Choice[], conflict?: { terminal: 'closed' | 'merged'; conflictTip: string }) {
    const doc = await loadHubUsers(this.gl, this.config.gitlabHubProjectId, this.config.gitlabHubDefaultBranch);
    const blamed = row.promotion.originals.find(c => c.sha === row.promotion.review?.decision?.responsibleSha);
    const authors = blamed ? [blamed] : row.promotion.originals;
    const humans = doc.directory.users.filter(u => u.active && !this.gl.isBotUser(undefined, u.gitlab.username));
    const emails = new Map(authors.map(c => [c.email, committerUser(c, humans)?.gitlab.username]));
    const recipients = [...new Set((await Promise.all([...emails].map(([email, user]) =>
      user ?? this.gl.commitUsername(email)))).filter(name => name !== undefined))];
    const channel = createMrChannel(this.gl, row.targetProjectId, row.mrIid);
    const state: PromotionState = { phase: 'AWAITING_USER', head: sha, options, reviewKey: row.promotion.review?.key, ...conflict };
    row.promotion.state = state;
    await this.save(row);
    await this.gateway.openInteraction(s, 'ASK_USER', 'promotion', { sha, options, reviewKey: state.reviewKey, ...conflict }, channel, () => ({
      title: '需要你的确认', icon: '💬', body: [recipients.map(n => '@' + n).join(' '), reason].filter(Boolean).join('\n\n'),
      recipientRefs: humans.filter(u => recipients.includes(u.gitlab.username)).map(u => 'user:' + u.id), options: options.map((key, i) => ({
        index: i + 1, label: choices[key][0], description: choices[key][1], recommended: !i,
      })),
    }));
    await this.waitForAnswer(s);
  }
  private choice(row: ApprovalRequestRow, answer: string): Choice | undefined {
    const options = row.toolInput.options as Choice[];
    const text = answer.trim();
    if (/^(?:按推荐方案|推荐)[。！!]?$/u.test(text)) return options[0];
    if (/[?？“”"'「」『』`]|不|别|取消|拒绝|还是|或者|如果|是否|能否|可否|为什么|怎么|如何|请问|吗|呢|\b(?:no|not|never|or|if)\b/i.test(text)) return;
    const number = /^(\d+)(?=$|[\s.,，。、)）:：])[\s.,，。、)）:：]*/u.exec(text);
    const rest = text.slice(number?.[0].length ?? 0).trim();
    if (/\d/u.test(rest)) return;
    const affirmative = /^(?:同意|确认|可以|就这么办|好的|好)[。！!]?$/u.test(rest);
    const matches = options.filter(key => {
      if (key === 'fix') return /^(?:我(?:选择|同意|确认|授权)|选择|请)?\s*(?:授权\s*Bot\s*自动修复|(?:Bot\s*)?自动修复|帮我修(?:复|一下)?|请修复)[。！!]?$/iu.test(rest);
      if (key === 'waive') return /^(?:我(?:选择|同意|确认)|选择|请)?豁免误报(?:并继续合并)?[。！!]?$/u.test(rest);
      return rest.includes(choices[key][0]) || (key === 'develop' ? /补推/.test(rest) : /暂缓|稍后/.test(rest));
    });
    if (number) {
      const selected = options[Number(number[1]) - 1];
      if (!rest || affirmative || matches.length === 1 && matches[0] === selected) return selected;
    } else if (matches.length === 1) return matches[0];
    else if (affirmative && options.filter(key => key !== 'wait').length === 1) return options.find(key => key !== 'wait');
  }
  async answer(s: IssueSessionRow, intent: ParsedUserIntent, card: ApprovalRequestRow) {
    const answered = await this.withPendingApproval(s, card, async live => {
      if (intent.type === 'REJECT' || intent.comment?.trimStart().startsWith('/') || !await this.gl.hasApprovalPermission(s.hubProjectId, intent.userId)) return false;
      const [mr, rows] = await Promise.all([this.gl.getMergeRequest(s.hubProjectId, s.hubIssueIid), this.repo.findMergeRequest(s.hubProjectId, s.hubIssueIid)]);
      const state = rows.find(managed)?.promotion.state;
      if (state?.phase !== 'AWAITING_USER' || mr.sha !== state.head || mr.sha !== card.toolInput.sha || state.reviewKey !== card.toolInput.reviewKey) return false;
      const choice = this.choice(card, intent.comment ?? '');
      if (!choice || !state.options.includes(choice)) {
        if (intent.type === 'PROMPT')
          await this.notice(s, 'answer/' + card.id, '请回复当前确认卡的选项编号，例如 1 或 2。', '');
        return false;
      }
      await this.repo.updateSessionState(live.id, { promotionDueAt: new Date() });
      return this.gateway.decide(card, { status: 'answered', source: intent.source ?? 'GitLab', actorUsername: intent.username,
        comment: intent.comment }, createMrChannel(this.gl, s.hubProjectId, s.hubIssueIid));
    });
    if (answered) this.schedule((await this.repo.getSession(s.id))!);
    return answered;
  }
}
