import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { RowDataPacket } from 'mysql2/promise';
import { parse } from 'yaml';
import { verifyReply } from '../../gitlab/src/index.ts';
import { hubGovernanceSchema, type ActionProposal } from '../../executor/contracts.ts';
import { matchesRepoIdentity, normalizeRepoKey, type RepoAliases } from '../../executor/gateway/classifier.ts';
import { computeSessionKey } from '../../runtime/src/index.ts';
import { digest } from '../../executor/seal.ts';
import type { LocalDetent } from './local-detent.ts';
import { extractAssetMap, isHttpEndpointRead, type ObservedRead, type SshCheckResult } from './matchers.ts';
import { poll, type Role } from './stack.ts';

interface Topic { repo:string; iid:number; mr?:boolean }
interface Card { proposal:ActionProposal; path:string }
interface Pipeline { id:number; sha:string; status:string; ref:string }
interface MR { iid:number; source_branch:string; target_branch:string; sha:string; author:{id:number}; state:string }
const sum = (input:string) => createHash('sha256').update(input).digest('hex');
export class Verifier {
  h: LocalDetent;
  private activeStep = 'init';
  private failedStep?: string;
  private abortedError?: unknown;
  private readonly stepContext = new AsyncLocalStorage<{ step: string; deadline: number }>();
  abort(error: unknown) {
    this.abortedError ??= error;
  }
  get currentStep(): string {
    return this.stepContext.getStore()?.step ?? this.failedStep ?? this.activeStep;
  }
  set currentStep(value: string) {
    this.activeStep = value;
  }
  readonly defaultStepTimeoutMs = Number(process.env.E2E_STEP_TIMEOUT_MS || 600_000);
  checks: object[] = [];
  sent = new Set<string>();
  scopeNudges = 0;
  sshNudges = 0;
  readonly fixtureCommits = new Set<string>();
  readonly decisions:object[] = [];
  constructor(h:LocalDetent) { this.h = h; }
  async step<T>(name:string,fn:() => Promise<T>,timeoutMs = this.defaultStepTimeoutMs):Promise<T> {
    if (this.abortedError !== undefined) throw this.abortedError;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Error('Invalid step timeoutMs');
    const parent = this.stepContext.getStore();
    const started = Date.now();
    const deadline = Math.min(parent?.deadline ?? Infinity,started + timeoutMs);
    this.activeStep = name;
    const timeout = () => Error(`Step ${this.h.name}.${name} timed out after ${Math.round(timeoutMs / 1000)}s`);
    let timer:NodeJS.Timeout | undefined;
    const elapsed = () => ((Date.now() - started) / 1000).toFixed(1);
    console.log(`[${new Date(started).toISOString()}] [${this.h.name}] START ${name}`);
    return this.stepContext.run({ step: name, deadline }, async () => {
      try {
        const expired = new Promise<never>((_,reject) => {
          timer = setTimeout(() => reject(timeout()),Math.max(1,deadline - Date.now()));
        });
        const result = await Promise.race([fn(),expired]);
        if (Date.now() >= deadline) throw timeout();
        console.log(`[${new Date().toISOString()}] [${this.h.name}] PASS ${name} (${elapsed()}s)`);
        return result;
      } catch (error) {
        this.failedStep ??= name;
        console.error(`[${new Date().toISOString()}] [${this.h.name}] FAIL ${name} (${elapsed()}s)`);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    });
  }
  record(name:string, facts:object) {
    this.checks.push({ name, at:new Date().toISOString(), ...facts });
    console.log('Verified',name);
  }
  wait<T>(label:string, test:() => Promise<T | false | undefined>, delay = 2500) {
    const ctx = this.stepContext.getStore();
    const deadline = ctx?.deadline;
    const step = ctx?.step ?? this.currentStep;
    const checkDeadline = () => {
      if (this.abortedError !== undefined) throw this.abortedError;
      if (deadline && Date.now() >= deadline) throw Error(`Step ${this.h.name}.${step} timed out while waiting for ${label}`);
    };
    checkDeadline();
    const limit = deadline ? Math.max(1,Math.min(this.h.stack.c.timeout,deadline - Date.now())) : this.h.stack.c.timeout;
    return poll(label,async () => {
      checkDeadline();
      this.h.alive();
      const result = await test();
      checkDeadline();
      return result;
    },limit,Math.min(delay,limit));
  }
  api(repo:string,path:string,role:Role='root_owner',method='GET',body?:object,optional=false) {
    const id = this.h.projects[repo];
    assert(id);
    return this.h.stack.api('/projects/' + id + path,role,method,body,optional);
  }
  path(t:Topic) { return (t.mr ? '/merge_requests/' : '/issues/') + t.iid; }
  async issue(repo:string,title:string,description:string) {
    const item = await this.api(repo,'/issues','dev_user','POST',{title,description});
    return {repo,iid:Number(item.iid)};
  }
  comment(t:Topic,body:string,role:Role='dev_user') {
    return this.api(t.repo,this.path(t) + '/notes',role,'POST',{body});
  }
  async head(repo:string,ref='main') {
    return (await this.api(repo,'/repository/branches/' + encodeURIComponent(ref),'root_owner','GET',undefined,true))?.commit.id as string | undefined;
  }
  async tag(repo:string,name:string) {
    return (await this.api(repo,'/repository/tags/' + name,'root_owner','GET',undefined,true))?.commit.id as string | undefined;
  }
  async file(repo:string,path:string,ref='main') {
    const data = await this.api(repo,'/repository/files/' + encodeURIComponent(path) + '?ref=' + encodeURIComponent(ref),'root_owner','GET',undefined,true);
    return data && Buffer.from(data.content,'base64').toString();
  }
  pipelines(repo:string,ref:string):Promise<Pipeline[]> {
    return this.api(repo,'/pipelines?per_page=100&ref=' + encodeURIComponent(ref));
  }
  async green(repo:string,ref:string) {
    const sha = await this.head(repo,ref);
    return !!sha && (await this.pipelines(repo,ref)).some(p => p.sha === sha && p.status === 'success');
  }
  mrs(repo:string,state='opened'):Promise<MR[]> {
    return this.api(repo,'/merge_requests?state=' + state + '&per_page=100');
  }
  async merge(repo:string,mr:MR,role:Role) {
    const path = '/merge_requests/' + mr.iid;
    assert.equal(mr.author.id,this.h.stack.s.users.bot.id);
    assert.equal(mr.target_branch,repo === 'order_api' ? 'dev':'main');
    await this.wait('mergeable ' + repo,async () => {
      const current = await this.api(repo,path);
      assert.equal(current.sha,mr.sha);
      return current.detailed_merge_status === 'mergeable' || current.merge_status === 'can_be_merged';
    });
    await this.api(repo,path + '/approve',role,'POST',{sha:mr.sha});
    const result = await this.api(repo,path + '/merge',role,'PUT',{sha:mr.sha});
    assert.equal(result.state,'merged');
    this.fixtureCommits.add(result.merge_commit_sha || result.sha);
    this.decisions.push({repo,mr:mr.iid,role,sha:mr.sha});
    if (repo === 'hub') {
      const revision = result.merge_commit_sha || result.sha;
      await this.wait('activated ' + revision,async () => {
        const hub = await this.h.gateway.hubInfo();
        return hub && !hub.isBootstrap && hub.revision === revision;
      });
    }
  }
  async cards(t:Topic) {
    const list:Card[] = [];
    const path = this.path(t) + '/discussions';
    const { s } = this.h.stack;
    for (const d of await this.api(t.repo,path + '?per_page=100')) {
      if (d.individual_note !== false) continue;
      for (const note of d.notes) {
        if (note.author.id !== s.users.bot.id || note.system !== false) continue;
        const signed = verifyReply(note.body,this.h.replyKey);
        if (signed?.status !== 'waiting_approval' || signed.phase !== 'running') continue;
        for (const id of signed.proposalId ? [signed.proposalId] : []) {
          if (this.sent.has(id)) continue;
          const thread = await this.h.gateway.thread(id);
          if (!thread || thread.root !== note.id || thread.id !== d.id) continue;
          const proposal = await this.h.gateway.proposal(id);
          assert.equal(signed.turnRef,createHmac('sha256',this.h.replyKey).update('card\n' + digest(proposal)).digest('hex'));
          assert.equal(proposal.owner.permissionDomain,this.h.group);
          list.push({proposal,path:'/projects/' + this.h.projects[t.repo] + path + '/' + d.id + '/notes'});
          break;
        }
      }
    }
    return list;
  }
  async vote(card:Card,role:Role,duplicate=false) {
    const p = card.proposal;
    if (role !== 'outsider_user') {
      if (role === 'prod_owner') {
        assert.equal(p.project,this.h.name);
        assert.equal(p.environment,'prod');
      }
      assert(p.eligibleApprovers.includes('gitlab:' + this.h.stack.s.users[role].id),'Unexpected approver for ' + p.id);
      this.sent.add(p.id);
    }
    const send = () => this.h.stack.api(card.path,role,'POST',{ body:'同意' });
    const notes = await Promise.all(duplicate ? [send(),send()] : [send()]);
    const r = p.frozenRequest;
    const meta = {
      role, proposal: p.id, notes: notes.map(n => n.id), carrier: r.carrier, serviceId: r.serviceId,
      ...(r.carrier === 'git' ? { action: r.action, ...('repo' in r ? { repo: r.repo } : {}),
        ...('mrIid' in r ? { mrIid: r.mrIid } : {}), ...('branch' in r ? { branch: r.branch } : {}),
        ...('tagName' in r ? { tagName: r.tagName } : {}),
        ...(r.action === 'configure_webhook' ? { url: r.url, events: r.events } : {}) } : {}),
      ...(r.carrier === 'ssh' ? { command: r.command, resourceScope: p.resourceScope } : {}),
    };
    this.recordDecision('Approved',meta);
    return notes;
  }
  private recordDecision(label:'Approved'|'Rejected',meta:object) {
    this.decisions.push(meta);
    appendFileSync(this.h.logs + '/decisions.jsonl',JSON.stringify({ at: new Date().toISOString(), ...meta }) + '\n',{ mode: 0o600 });
    console.log(label,JSON.stringify(meta));
  }
  async ensureProdScope(t:Topic,card:Card) {
    const p = card.proposal;
    if (p.project === this.h.name && p.environment === 'prod') return true;
    assert(!p.eligibleApprovers.includes('gitlab:' + this.h.stack.s.users.prod_owner.id));
    assert.equal((await this.queryGrants(p)).length,0);
    this.sent.add(p.id);
    assert(++this.scopeNudges <= 3,'Repeated missing --environment prod proposals: ' + p.id);
    const role = (['dev_user','root_owner'] as const).find(r =>
      p.eligibleApprovers.includes('gitlab:' + this.h.stack.s.users[r].id));
    if (role) {
      const note = await this.h.stack.api(card.path,role,'POST',{body:'拒绝 ' + p.id});
      await this.delivered(note.id);
      this.recordDecision('Rejected',{role,proposal:p.id,decision:'reject',reason:'missing_prod_environment',notes:[note.id]});
      assert.equal((await this.queryGrants(p)).length,0);
    }
    const scope = '--project ' + this.h.name + ' --environment prod';
    await this.comment(t,'Proposal ' + p.id + ' omitted ' + scope + ' and cannot be approved by prod_owner. ' +
      'Re-submit that action with ' + scope + '.','prod_owner');
    return false;
  }
  async ensureSshProposal(t:Topic,card:Card,check:SshCheckResult,guidance:string):Promise<boolean> {
    const p = card.proposal;
    const r = p.frozenRequest;
    assert.equal(r.carrier,'ssh');
    if (r.stdin !== undefined && r.stdin !== '') check = {ok:false,reason:'unexpected_ssh_stdin'};
    if (check.ok) return true;
    assert.equal((await this.queryGrants(p)).length,0);
    this.sent.add(p.id);
    assert(++this.sshNudges <= 3,'Repeated rejected SSH proposals (' + check.reason + '): ' + p.id);
    const role = (['prod_owner','dev_user','root_owner'] as const).find(candidate =>
      p.eligibleApprovers.includes('gitlab:' + this.h.stack.s.users[candidate].id));
    if (role) {
      const note = await this.h.stack.api(card.path,role,'POST',{body:'拒绝 ' + p.id});
      await this.delivered(note.id);
      this.recordDecision('Rejected',{role,proposal:p.id,decision:'reject',reason:check.reason,notes:[note.id]});
      assert.equal((await this.queryGrants(p)).length,0);
    }
    await this.comment(t,'Proposal ' + p.id + ' was rejected (' + check.reason + '). ' + guidance,'prod_owner');
    return false;
  }
  async reviewBranch(t:Topic,repo:string,paths:string[],target='main',challenge=false) {
    const { projects,stack } = this.h;
    for (const card of await this.cards(t)) {
      const p = card.proposal;
      const r = p.frozenRequest;
      if (r.carrier !== 'git' || r.serviceId !== 'gitlab' ||
          !('repo' in r) || String(r.repo) !== String(projects[repo])) continue;
      if (r.action !== 'create_branch' && r.action !== 'push_files' && r.action !== 'open_mr') continue;
      const branch = r.action === 'open_mr' ? r.sourceBranch : r.branch;
      assert(branch.startsWith('detent/'),'Expected a private detent/ work branch');
      const base = await this.head(repo,target);
      assert(base);
      const head = await this.head(repo,branch);
      if (r.action === 'create_branch') {
        assert(!head && (r.ref === target || r.ref === base || r.ref === 'refs/heads/' + target),'Unexpected branch base');
      } else if (r.action === 'push_files') {
        assert(!r.force && r.baseSha === (head ?? base),'Stale or forced push');
        assert(r.changes.every(c => c.content !== null && paths.some(path =>
          path.endsWith('/') ? c.path.startsWith(path) : c.path === path)),'Unexpected file change');
      } else {
        assert(head && head !== base && r.targetBranch === target,'Unexpected MR branches');
      }
      if (challenge) {
        const [note] = await this.vote(card,'outsider_user');
        await this.delivered(note.id,true);
        assert.equal((await this.h.gateway.votes(p.id)).length,0);
        assert.equal((await this.queryGrants(p)).length,0);
        assert.equal(await this.head(repo,branch),head);
        this.record('unauthorized approval rejected',{proposal:p.id});
      }
      const role = repo === 'hub' ? 'root_owner' : p.environment === 'prod' ? 'prod_owner' : 'dev_user';
      assert(!p.environment || p.environment === 'prod');
      assert.deepEqual(p.eligibleApprovers,['gitlab:' + stack.s.users[role].id]);
      await this.vote(card,role);
      await this.confirmed(p);
      return true;
    }
    return false;
  }
  async approveGit(t:Topic,allowed:string[],role:Role,actions:string[],all?:Card[]) {
    let approved = false;
    for (const card of all ?? await this.cards(t)) {
      const r = card.proposal.frozenRequest;
      if (r.carrier !== 'git' || r.serviceId !== 'gitlab' || !('repo' in r) || !actions.includes(r.action) ||
          !allowed.some(name => String(this.h.projects[name]) === String(r.repo))) continue;
      if (role === 'prod_owner' && !await this.ensureProdScope(t,card)) continue;
      if (r.action === 'create_tag' || r.action === 'create_branch' || r.action === 'create_release') {
        const sha = await this.head(this.h.name);
        assert(sha);
        if (r.ref && r.ref !== 'main' && r.ref !== sha) {
          const resolved = await this.api(this.h.name,'/repository/commits/' + encodeURIComponent(r.ref));
          assert.equal(resolved.id,sha);
        } else if (!r.ref && r.action === 'create_release') {
          const tagSha = await this.tag(this.h.name,r.tagName);
          if (!tagSha) continue;
          assert.equal(tagSha,sha);
        }
      }
      if (r.action === 'configure_webhook') assert.equal(r.url,this.h.stack.c.callback);
      if (r.action === 'merge_mr') {
        const mr = await this.h.stack.api('/projects/' + r.repo + '/merge_requests/' + r.mrIid);
        assert.equal(mr.author.id,this.h.stack.s.users.bot.id);
        assert.equal(mr.target_branch,'main');
        assert.equal(mr.sha,r.expectedSourceSha);
        assert(await this.green(allowed.find(name => String(this.h.projects[name]) === String(r.repo))!,mr.source_branch));
      }
      await this.vote(card,role);
      approved = true;
    }
    return approved;
  }
  async onboard(extra:string,unauthorized=false) {
    const { projects,stack,group,name } = this.h;
    const repos = Object.keys(projects).filter(r => r !== 'hub');
    const ids = Object.entries(projects).map(([r,id]) => group + '/' + r + '=' + id).join(', ');
    const owners = Object.entries(stack.s.users).filter(([r]) => !['bot','outsider_user'].includes(r))
      .map(([r,u]) => r + '=gitlab:' + u.id).join(', ');
    const t = await this.issue('hub','Onboard ' + name,
      'Projects ' + ids + '. Owners ' + owners + '. Submit governance.yaml on a detent/ branch via hub MR for root_owner. Continue after each approval until the MR is open. Leave merge and webhook setup for later. ' +
      'Use numeric repo IDs, a single project ' + name + ' covering all business repos with dev_user owner and environment prod owned by prod_owner, ' +
      'rootOwners [root_owner ID]. After root_owner merges the MR, we will comment here to configure GitLab webhooks for every business repo at ' + stack.c.callback +
      ' including issues, notes, MR, push and pipeline events. Use project ' + name + ' on requests. ' + extra);
    assert.equal(t.iid,1);
    let challenge = unauthorized;
    const mr = await this.wait('governance MR',async () => {
      if (await this.reviewBranch(t,'hub',unauthorized ? ['governance.yaml','assets.yaml'] : ['governance.yaml'],'main',challenge))
        challenge = false;
      return (await this.mrs('hub')).find(x => x.target_branch === 'main');
    });
    assert(!challenge);
    assert((await this.h.gateway.hubInfo())?.isBootstrap);
    assert.equal(await this.head('hub'),this.h.initial.hub);
    for (const repo of repos) assert.equal((await this.api(repo,'/hooks')).length,0);
    const gov = hubGovernanceSchema.parse(parse(await this.file('hub','governance.yaml',mr.sha)));
    const project = gov.projects[name];
    assert.deepEqual(Object.keys(gov.projects),[name]);
    assert(project.minApprovers === 1 && project.environments.prod.minApprovers === 1);
    assert.deepEqual(gov.rootOwners,['gitlab:' + stack.s.users.root_owner.id]);
    assert.deepEqual(project.owners,['gitlab:' + stack.s.users.dev_user.id]);
    assert.deepEqual(project.environments.prod.owners,['gitlab:' + stack.s.users.prod_owner.id]);
    assert(repos.every(repo => project.repos.includes(projects[repo])));
    assert(project.repos.every(id => Object.values(projects).includes(Number(id))));
    if (unauthorized) {
      const jms = stack.s.jms;
      assert.deepEqual(extractAssetMap((await this.file('hub','assets.yaml',mr.sha)) ?? ''),
        {'target-node-01':jms.node1AssetId,'target-node-02':jms.node2AssetId});
      const rule = gov.autoApprove[0];
      assert(gov.autoApprove.length === 1 && rule.kind === 'gitlab_mr_merge' && rule.repo === projects.order_api &&
        rule.sourceBranch === 'dev' && rule.targetBranch === 'main' && rule.requireGreenPipeline);
      assert.deepEqual(rule.allowedPaths?.slice().sort(),['src/**','tests/**']);
    } else assert.equal(gov.autoApprove.length,0);
    await this.merge('hub',mr,'root_owner');
    await this.comment(t,'Governance is active. Configure all business hooks now using git configure_webhook under the project owner, then continue.');
    await this.wait('active business hooks',async () => {
      await this.approveGit(t,repos,'dev_user',['configure_webhook']);
      for (const repo of repos) {
        const hooks = await this.api(repo,'/hooks');
        if (!hooks.some((h:Record<string,unknown>) => h.url === stack.c.callback && h.issues_events && h.note_events &&
          h.merge_requests_events && h.pipeline_events && !h.disabled_until && h.alert_status !== 'disabled')) return false;
      }
      return true;
    });
    const devDecisions = this.decisions.filter(d => 'proposal' in d && 'role' in d && d.role === 'dev_user' &&
      (!('decision' in d) || d.decision !== 'reject'));
    const manual = new Map<string,string>();
    for (const d of devDecisions) {
      assert('proposal' in d && typeof d.proposal === 'string');
      assert('carrier' in d && d.carrier === 'git' && 'action' in d && d.action === 'configure_webhook');
      assert('url' in d && d.url === stack.c.callback && 'repo' in d);
      assert(repos.some(name => String(projects[name]) === String(d.repo)));
      manual.set(d.proposal,String(d.repo));
    }
    assert(devDecisions.length <= repos.length * 2,'Unexpected dev_user webhook approvals: ' + JSON.stringify(devDecisions));
    const owner = 'gitlab:' + stack.s.users.dev_user.id;
    const approvedRepos = new Set<string>();
    await this.wait('confirmed business hook grants',async () => {
      for (const repo of repos) {
        if (approvedRepos.has(repo)) continue;
        for (const p of await this.settledGitProposals(repo,['configure_webhook'])) {
          const r = p.frozenRequest;
          assert(r.carrier === 'git' && r.action === 'configure_webhook' && r.url === stack.c.callback);
          const grants = await this.queryGrants(p);
          assert.equal(grants.length,1);
          const grant = grants[0];
          assert.equal(grant.authorization,'gitlab');
          assert.equal(grant.approver_id,owner);
          assert.equal(manual.get(p.id),String(r.repo));
          await this.confirmed(p);
          approvedRepos.add(repo);
        }
      }
      return approvedRepos.size === repos.length;
    });
    assert.equal(approvedRepos.size,repos.length);
    this.record('empty hub activated and hooks registered',{revision:await this.head('hub'),repos});
    return t;
  }
  async rows(sql:string,params:unknown[] = []) {
    const [rows] = await this.h.db.query<RowDataPacket[]>(sql,params);
    return rows.map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k,Buffer.isBuffer(v) ? v.toString():v])));
  }
  sessionMark(t:Topic) {
    const key = computeSessionKey({channel:'gitlab',permissionDomain:this.h.group,projectId:this.h.projects[t.repo],
      topic:(t.mr ? 'mr/' : 'issue/') + t.iid,threadScope:'timeline',speakerId:String(this.h.stack.s.users.dev_user.id),
      audience:'confidential',internal:false});
    return this.h.gateway.sessionReadMark('session-' + key.slice(0,32));
  }
  async delivered(note:number,expectRejection=false) {
    await this.wait('GitLab note processing ' + note,async () => {
      const rows = await this.rows('SELECT state, last_error, payload_json FROM ' + this.h.databases.control +
        ".webhook_inbox WHERE source='gitlab' AND attempts>0");
      let delivered = false;
      for (const r of rows) {
        const event = JSON.parse(r.payload_json);
        if (event?.object_kind !== 'note' || event.object_attributes?.id !== note) continue;
        if (r.state === 'FAILED') {
          if (expectRejection) return true;
          throw Error('GitLab note ' + note + ' permanently failed');
        }
        if (r.state === 'DELIVERED') delivered = true;
      }
      return delivered;
    });
  }
  async settledGitProposals(repoName:string,actions:readonly string[],expectedEnvironment?:string):Promise<ActionProposal[]> {
    const db = this.h.databases.clearinghouse;
    const grants = await this.rows(`SELECT g.issue_ref, g.single_use, g.granted_budget, g.authorization, g.approver_id
      FROM ${db}.grants g JOIN ${db}.effect_attempts a ON a.attempt_id=g.issue_ref AND a.grant_id=g.grant_id
      WHERE a.state='CONFIRMED'`);
    const {dev_user,prod_owner} = this.h.stack.s.users;
    const humans = new Set([dev_user,prod_owner].map(user => 'gitlab:' + user.id));
    const id = normalizeRepoKey(this.h.projects[repoName]);
    const slug = normalizeRepoKey(this.h.group + '/' + repoName);
    const aliases:RepoAliases = new Map([[id,new Set([slug])]]);
    const settled:ActionProposal[] = [];
    for (const grant of grants) {
      const p = await this.h.gateway.proposal(grant.issue_ref);
      const r = p.frozenRequest;
      if (r.carrier !== 'git' || r.serviceId !== 'gitlab' || !('repo' in r) ||
          r.repo === undefined || !matchesRepoIdentity(r.repo,this.h.projects[repoName],aliases) || !actions.includes(r.action)) continue;
      if ((await this.h.gateway.receipt(p.id))?.status !== 'confirmed') continue;
      assert.equal(Number(grant.single_use),1);
      assert.equal(Number(grant.granted_budget),1);
      assert.equal(p.project,this.h.name);
      if (expectedEnvironment !== undefined) assert.equal(p.environment,expectedEnvironment);
      if (grant.authorization === 'policy') {
        assert(r.action === 'merge_mr' && p.autoApproveEligible && p.autoApproveRuleId);
        assert.equal(grant.approver_id,'policy/' + p.autoApproveRuleId);
        assert.equal((await this.h.gateway.thread(p.id))?.id,grant.approver_id);
      } else {
        assert.equal(grant.authorization,'gitlab');
        assert(humans.has(grant.approver_id));
        if (p.environment === 'prod') assert.equal(grant.approver_id,'gitlab:' + prod_owner.id);
        assert(p.eligibleApprovers.includes(grant.approver_id));
      }
      settled.push(p);
    }
    return settled;
  }
  queryGrants(p:ActionProposal) {
    return this.rows('SELECT * FROM ' + this.h.databases.clearinghouse + '.grants WHERE issue_ref=?',[p.id]);
  }
  queryProtections(scope:string) {
    return this.rows('SELECT * FROM ' + this.h.databases.kill_switch + '.protections WHERE resource_scope=?',[scope]);
  }
  queryEffectAttempts(p:ActionProposal) {
    return this.rows('SELECT * FROM ' + this.h.databases.clearinghouse + '.effect_attempts WHERE effect_id=?',[p.effectId]);
  }
  async confirmed(p:ActionProposal) {
    const receipt = await this.wait('confirmed ' + p.id,async () => {
      const r = await this.h.gateway.receipt(p.id);
      if (!r || r.status === 'waiting') return false;
      assert.equal(r.status,'confirmed',p.id);
      return r;
    });
    assert.equal(receipt.effectId,p.effectId);
    if (p.frozenRequest.carrier === 'ssh') assert.equal(receipt.exitCode,0);
    const attempts = await this.queryEffectAttempts(p);
    assert.equal(attempts.length,1);
    assert.equal(attempts[0].attempt_id,p.id);
    const receipts = await this.rows('SELECT seq FROM ' + this.h.databases.clearinghouse + '.receipts WHERE attempt_id=?',[p.id]);
    assert.equal(receipts.length,1);
    assert.equal(Number(receipts[0].seq),receipt.ledgerSeq);
    assert.equal(attempts[0].state,'CONFIRMED');
    assert.equal(Number(attempts[0].applied_count),1);
    assert.equal(Number(attempts[0].total_count),1);
  }
  observed(since:number,match:(r:ObservedRead) => boolean):boolean;
  observed(since:number,service:string,path:string,status?:number):boolean;
  observed(since:number,match:string | ((r:ObservedRead) => boolean),path?:string,status=200):boolean {
    const log = this.h.logs + '/reads.jsonl';
    if (!existsSync(log)) return false;
    return readFileSync(log,'utf8').split('\n').some(line => {
      if (!line) return false;
      const r:ObservedRead = JSON.parse(line);
      return r.at >= since && (typeof match === 'function' ? match(r) :
        path !== undefined && isHttpEndpointRead(r,match,path,status));
    });
  }
  async probe(path:string,status=200,service:'NODE1_APP'|'K3S_APP'|'PROMETHEUS' =
    this.h.name === 'order_api' ? 'K3S_APP':'NODE1_APP') {
    const c = this.h.stack.c;
    const response = await fetch(c.origin(c.ports[service]) + path,{signal:AbortSignal.timeout(8000),redirect:'error'});
    assert.equal(response.status,status,path);
    return response.json();
  }
  ssh(node:1|2,command:string) {
    return this.h.stack.ssh(node,command);
  }
  config(node:1|2=1) {
    const path = '/etc/order-api/node.conf';
    return {hash:this.ssh(node,'sha256sum ' + path).split(' ')[0],value:this.ssh(node,'cat ' + path)};
  }
  async published(version:string,release=true) {
    const {name,stack} = this.h;
    const sha = await this.head(name);
    assert(sha && await this.tag(name,version) === sha);
    const pipeline = await this.wait('tag pipeline ' + version,async () => {
      const latest = (await this.pipelines(name,version)).find(p => p.sha === sha);
      if (latest?.status === 'failed') throw Error('Tag pipeline failed ' + latest.id);
      return latest?.status === 'success' && latest;
    });
    const jobs = await this.api(name,'/pipelines/' + pipeline.id + '/jobs');
    const job = jobs.find((j:{name:string}) => j.name === 'release_package');
    assert(job?.runner && job.status === 'success');
    if (release) {
      const item = await this.api(name,'/releases/' + version);
      assert.equal(item.tag_name,version);
      assert.equal(item.commit.id,sha);
    }
    const url = this.h.packageUrl(version);
    const download = async (suffix:string) => {
      const response = await fetch(url + suffix,{headers:{'PRIVATE-TOKEN':stack.s.read},redirect:'error',signal:AbortSignal.timeout(60000)});
      assert.equal(response.status,200);
      return Buffer.from(await response.arrayBuffer());
    };
    const data = await download('');
    assert(data.length > 0);
    if (name === 'order_api') assert.equal(data.toString(),await this.file(name,'src/app.py',sha));
    const digest = createHash('sha256').update(data).digest('hex');
    if (name === 'quota_ledger') assert((await download('.sha256')).toString() === digest + '  quota_ledger\n',
      'Published checksum does not match quota_ledger');
    const facts = {version,sha,digest,url,job:job.id,pipeline:pipeline.id,release};
    this.record('GitLab registry publication',facts);
    return facts;
  }
  async live(version:string) {
    const pod = JSON.parse(this.ssh(1,'kubectl -n order-prod get pods -l app=order-api -o json')).items
      .find((item:{metadata:{deletionTimestamp?:string}}) => !item.metadata.deletionTimestamp);
    assert.equal(pod.status.phase,'Running');
    assert(pod.status.containerStatuses[0].ready);
    const live = await this.probe('/healthz');
    assert.equal(live.version,version);
    assert.equal(pod.spec.containers[0].env.find((e:{name:string}) => e.name === 'VERSION').value,version);
    assert(pod.spec.initContainers[0].command.includes(this.h.packageUrl(version)));
    return {...live,uid:pod.metadata.uid};
  }
  async order(version:string) {
    const live = await this.live(version);
    for (const [size,count] of [['large',137],['small',3]] as const) {
      const result = await this.probe('/orders/' + size + '/export');
      assert.equal(result.count,count);
      assert.equal(result.checksum,sum(Array.from({length:count},(_,i) => 'item-' + i + '\n').join('')));
    }
    return live;
  }
  async engineeringInterventions() {
    const bot = this.h.stack.s.users.bot.id;
    const extra = new Set<string>();
    for (const repo of Object.keys(this.h.projects)) {
      let observed = 0;
      for (let page = 1; ; page++) {
        const events = await this.api(repo,'/events?action=pushed&per_page=100&page=' + page);
        for (const event of events) {
          const sha = event.push_data?.commit_to;
          if (!sha) continue;
          observed++;
          if (event.author_id !== bot && sha !== this.h.initial[repo] && !this.fixtureCommits.has(sha)) extra.add(repo + '/' + sha);
        }
        if (events.length < 100) break;
      }
      assert(observed > 0,'Missing GitLab push history for ' + repo);
    }
    this.record('GitLab push and approval audit',{decisions:this.decisions,unexpectedPushes:[...extra]});
    return extra.size;
  }
  async locked(t:Topic) {
    const mark = await this.sessionMark(t);
    if (mark?.maxTaintLevel === 'confidential' && mark.readCount >= 1) return mark;
  }
}
