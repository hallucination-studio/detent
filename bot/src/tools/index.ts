import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isMap, parseDocument } from 'yaml';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { requireSop, verifySop } from '../../../constitution/verify-sop-dag.js';
import { renderSopMermaidDiff, runShadowReplay } from '../../../policy/compile-sop.js';
import {
  createReleaseManifest,
  loadPolicy,
  manifestSha256,
  prodTargetForService,
  requireServiceBinding,
  resolveEffectiveSop,
  servicesForProject,
  sopTargetService,
  releaseRequest,
  type Manifest,
} from '../../../policy/release.js';
import { readBaselines, readReleaseFacts } from '../../../policy/gitlab-facts.js';
import type { Binding } from '../auth.js';
import { ContextReader, contextInput, type FactsReader } from '../context.js';
import { GitLab, sha256 } from '../gitlab.js';
import { Lessons, lessonInput, searchInput } from '../lessons.js';
import { plain, redact, releaseCard, sopCard } from '../issue-ux.js';

const release = releaseRequest
  .omit({ projectId: true, issueIid: true, speakerId: true })
  .strip()
  .extend({
    analysis_summary: z.string().min(1).max(5000),
    image_digest: releaseRequest.shape.image_digest.optional(),
    checks: z.array(z.string()).max(20).optional()
      .describe('Optional fixed check names declared by target policy; omitted values are auto-filled by the server.'),
    rollback_plan: z.string().min(1).max(2000),
    pre_env_evidence: z.array(z.url()).max(10).optional(),
    cited_lesson_ids: z.array(z.string()).max(10).default([]),
  });
const sopChange = z.object({
  target_sop_path: z.string().regex(/^sop\/(?:[\w-]+\/)*[\w-]+\.sop\.yml$/),
  yaml_content: z.string().min(1).max(64000),
  rationale: z.string().min(1).max(4000),
  rollout_mode: z.enum(['scoped', 'shadow', 'default']),
  dry_run: z.boolean().default(false)
    .describe('Optional pure validation mode. Verifies L0 constitution and shadow replay without creating an MR or posting to the Issue.'),
  cited_evidence_urls: z.array(z.url()).max(10).default([])
    .describe('Optional GitLab evidence from this project (pipeline, completed job, commit, current-issue bot or verification comment) or a completed Detent job.'),
});
type ActiveCard = {
  project: number;
  issue: number;
  hash: string;
  manifest: string;
  body: string;
  note: number;
  state: string;
  pipeline: number | null;
};
type Key = { projectId: number; issueIid: number };
const names = [
  'read_issue_context',
  'find_lessons',
  'propose_release',
  'record_lesson',
  'propose_sop_change',
] as const;
type Name = (typeof names)[number];
export type ToolAudit = Pick<Binding, 'projectId' | 'issueIid' | 'speakerId' | 'eventKind'> & { tool: Name };

export class DeliveryTools {
  private locks = new Map<string, Promise<unknown>>();
  readonly lessons: Lessons;
  readonly context: ContextReader;
  constructor(
    private db: DatabaseSync,
    readonly gl: GitLab,
    private root: string,
    private repo: number,
    private facts: FactsReader = (r) => readReleaseFacts(gl, r, false, { policy: loadPolicy(root), ciProjectId: repo }),
  ) {
    this.lessons = new Lessons(db, gl, repo);
    this.context = new ContextReader(gl, root, (key) => this.active(key), repo);
    db.exec(`CREATE TABLE IF NOT EXISTS proposals(project INTEGER,issue INTEGER,hash TEXT,manifest TEXT NOT NULL,body TEXT NOT NULL,
      note INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,pipeline INTEGER, PRIMARY KEY(project,issue,hash));
      CREATE UNIQUE INDEX IF NOT EXISTS one_active ON proposals(project,issue) WHERE state='active';`);
  }
  async serial<T>(key: Key, action: () => Promise<T>) {
    const k = key.projectId + ':' + key.issueIid;
    const task = (this.locks.get(k) ?? Promise.resolve()).catch(() => {}).then(action);
    this.locks.set(k, task);
    try {
      return await task;
    } finally {
      if (this.locks.get(k) === task) this.locks.delete(k);
    }
  }
  active(k: Key) {
    return this.db
      .prepare("SELECT * FROM proposals WHERE project=? AND issue=? AND state='active'")
      .get(k.projectId, k.issueIid) as ActiveCard | undefined;
  }
  private async invalidate(key: Key, card: ActiveCard, state: string) {
    await this.gl.putNote(key, 'release:' + card.hash, `**已作废 · ${state}**\n\n${card.body}`);
    this.db
      .prepare('UPDATE proposals SET state=? WHERE project=? AND issue=? AND hash=?')
      .run(state, key.projectId, key.issueIid, card.hash);
    if (state !== 'superseded') await this.gl.state(key, 'bot::blocked');
  }
  async settle(key: Key, execution: string, status: string) {
    const card = this.active(key);
    if (
      !card ||
      !card.pipeline ||
      execution !== `detent-${key.projectId}-${key.issueIid}-${card.hash.slice(0, 24)}`
    )
      return;
    await this.gl.putNote(
      key,
      'release:' + card.hash,
      '**验收回执 · ' + plain(status) + '**\n\n' + card.body,
    );
    this.db
      .prepare("UPDATE proposals SET state='superseded' WHERE project=? AND issue=? AND hash=?")
      .run(key.projectId, key.issueIid, card.hash);
  }
  async refresh(key: Key, checkBase = true) {
    const card = this.active(key);
    if (!card) return;
    const m = JSON.parse(card.manifest) as Manifest;
    if (Date.parse(m.evidence_expires_at) <= Date.now()) return this.invalidate(key, card, 'expired');
    if (checkBase) {
      const project = await this.gl.project(key.projectId);
      const policy = loadPolicy(this.root);
      let baseline;
      try {
        const { contract } = requireServiceBinding(policy, {
          projectId: key.projectId, pathWithNamespace: project.path_with_namespace,
        }, m.service);
        const target = contract.targets[m.target_env];
        if (!target?.tier || (m.target_tier && m.target_tier !== target.tier))
          return this.invalidate(key, card, 'drifted');
        baseline = await readBaselines(
          this.gl, key.projectId, project.default_branch, m.service, m.target_env, m.git_sha,
          { targetTier: target.tier, prodTargetEnv: prodTargetForService(contract) },
        );
      } catch (error) {
        if (error instanceof Error &&
          ['service_project_denied', 'unknown_service', 'unverified_baseline'].includes(error.message))
          return this.invalidate(key, card, 'drifted');
        throw error;
      }
      if (baseline.expected_prod_base_sha !== m.expected_prod_base_sha ||
        baseline.target_baseline_sha !== (m.target_baseline_sha ?? m.expected_prod_base_sha))
        return this.invalidate(key, card, 'drifted');
    }
  }
  async refreshAll(project?: number) {
    const cards = this.db.prepare("SELECT project,issue FROM proposals WHERE state='active'").all();
    for (const row of cards) {
      if (project && row.project !== project) continue;
      const k = { projectId: Number(row.project), issueIid: Number(row.issue) };
      await this.serial(k, () => this.refresh(k, !!project));
    }
  }
  async propose(actor: Binding, input: z.input<typeof release>) {
    const p = release.parse(input);
    const policy = loadPolicy(this.root);
    const project = await this.gl.project(actor.projectId);
    requireServiceBinding(policy, {
      projectId: actor.projectId, pathWithNamespace: project.path_with_namespace,
    }, p.service);
    const issue = await this.gl.issue(actor);
    const linkedMrs = new Set<string>();
    const prefix = p.linked_issues.length ? project.web_url + '/-/issues/' : '';
    for (const ref of p.linked_issues) {
      const short = /^#([1-9]\d*)$/.exec(ref);
      const iid = short ? Number(short[1]) : ref.startsWith(prefix) ? Number(ref.slice(prefix.length)) : 0;
      if (!Number.isSafeInteger(iid) || iid <= 0) throw Error('unknown linked issue');
      await this.gl.issue({ projectId: actor.projectId, issueIid: iid });
      const projectPath = '/projects/' + actor.projectId;
      const refs = await this.gl.list<{ project_id: number; iid: number }>(
        projectPath + '/issues/' + iid + '/related_merge_requests',
      );
      for (const ref of refs) {
        if (ref.project_id !== actor.projectId) throw Error('linked MR project mismatch');
        const mr = await this.gl.api<{
          state: string;
          merge_commit_sha: string | null;
          squash_commit_sha: string | null;
          web_url: string;
        }>(projectPath + '/merge_requests/' + ref.iid);
        const merged = mr.merge_commit_sha ?? mr.squash_commit_sha;
        if (mr.state !== 'merged' || !merged || !/^[a-f0-9]{40}$/.test(merged))
          throw Error('missing merged SHA');
        const query = new URLSearchParams([
          ['refs[]', merged],
          ['refs[]', p.git_sha],
        ]);
        if (
          (await this.gl.api<{ id: string }>(projectPath + '/repository/merge_base?' + query)).id !== merged
        )
          throw Error('linked MR outside release');
        linkedMrs.add(mr.web_url);
      }
    }
    const request = {
      projectId: actor.projectId,
      issueIid: actor.issueIid,
      speakerId: actor.speakerId,
      service: p.service,
      target_env: p.target_env,
      git_sha: p.git_sha,
      linked_issues: p.linked_issues,
    };
    const facts = await this.facts(request);
    const req = releaseRequest.parse({ ...request, image_digest: p.image_digest ?? facts.build.digest });
    const manifest = createReleaseManifest(
      resolveEffectiveSop(this.root, p.service, policy).sop,
      policy,
      req,
      facts,
    );
    if (p.checks?.some((check) => !manifest.checks.includes(check))) throw Error('unverified release check');
    const evidenceUrls = new Set([
      facts.build.url, facts.staging?.url, ...Object.values(facts.pre_env_evidence ?? {}).map((e) => e.url),
    ].filter(Boolean));
    const badUrl = p.pre_env_evidence?.find((url) => !evidenceUrls.has(url));
    if (badUrl) {
      const accepted = [...evidenceUrls].join(', ');
      throw Error(`unverified staging evidence: ${badUrl} does not match candidate ${p.git_sha} evidence (${accepted})`);
    }
    const hash = manifestSha256(manifest);
    const citations = await Promise.all(p.cited_lesson_ids.map((id) => this.lessons.citation(actor, id)));
    const hint = `在本单评论 \`approve ${hash}\` 确认此版本。生产作业还需受保护环境授权。`;
    const body = releaseCard(
      manifest,
      hash,
      [p.analysis_summary, '回退计划 · ' + p.rollback_plan].join('\n'),
      hint,
      issue.web_url,
      citations,
      [...linkedMrs],
    );
    const old = this.active(actor);
    if (old && old.hash !== hash) await this.invalidate(actor, old, 'superseded');
    const stored = this.db
      .prepare('SELECT * FROM proposals WHERE project=? AND issue=? AND hash=?')
      .get(actor.projectId, actor.issueIid, hash) as ActiveCard | undefined;
    if (stored && stored.state !== 'active') throw Error('proposal ' + stored.state);
    if (!stored)
      this.db
        .prepare("INSERT INTO proposals(project,issue,hash,manifest,body,state) VALUES(?,?,?,?,?,'active')")
        .run(actor.projectId, actor.issueIid, hash, JSON.stringify(manifest), body);
    const note = await this.gl.putNote(actor, 'release:' + hash, stored?.body ?? body);
    this.db
      .prepare('UPDATE proposals SET note=? WHERE project=? AND issue=? AND hash=?')
      .run(note, actor.projectId, actor.issueIid, hash);
    await this.gl.state(actor, 'bot::waiting-approval');
    return {
      manifest_sha256: hash,
      expected_prod_base_sha: manifest.expected_prod_base_sha,
      evidence_expires_at: manifest.evidence_expires_at,
      risk_tier: manifest.risk_tier,
      escalation_flags: manifest.escalation_flags,
      proposal_comment_url: issue.web_url + '#note_' + note,
      required_approvers_summary: manifest.required_roles,
      approval_action_hint: hint,
      status: stored ? 'already_exists' : 'created',
    };
  }
  async approve(actor: Binding, hash: string) {
    return this.serial(actor, async () => {
      if (!(await this.gl.actorPermitted(actor, true))) throw Error('access_denied');
      const card = this.active(actor);
      if (!card || card.hash !== hash || !card.note) throw Error('inactive proposal');
      const manifest: Manifest = JSON.parse(card.manifest);
      const policy = loadPolicy(this.root);
      const source = await this.gl.project(actor.projectId);
      requireServiceBinding(policy, {
        projectId: actor.projectId, pathWithNamespace: source.path_with_namespace,
      }, manifest.service);
      // Refresh may write to the Issue, so authorize the service first.
      await this.refresh(actor);
      if (this.active(actor)?.hash !== hash) throw Error('inactive proposal');
      if (
        (manifest.target_tier ? manifest.target_tier === 'prod' : manifest.target_env === 'prod') &&
        (manifest.speakerId === actor.speakerId ||
          !manifest.required_roles.some((r) =>
            policy.approvers.roles[r]?.includes(actor.speakerUsername),
          ))
      )
        throw Error('ineligible approver');
      if (card.pipeline === -1) {
        const name = 'detent-delivery-' + actor.projectId + '-' + actor.issueIid + '-' + hash;
        const candidates = await this.gl.list<{ id: number; ref: string }>(
          '/projects/' + this.repo + '/pipelines?source=api&name=' + encodeURIComponent(name),
        );
        if (
          candidates.length !== 1 ||
          candidates[0].ref !== (await this.gl.project(this.repo)).default_branch
        )
          throw Error('pipeline receipt pending');
        card.pipeline = candidates[0].id;
        this.db
          .prepare('UPDATE proposals SET pipeline=? WHERE project=? AND issue=? AND hash=?')
          .run(card.pipeline, actor.projectId, actor.issueIid, hash);
      }
      if (card.pipeline) return card.pipeline;
      const project = await this.gl.project(this.repo);
      const inputs = {
        purpose: 'delivery',
        project_id: actor.projectId,
        issue_iid: actor.issueIid,
        proposal_note_id: card.note,
        manifest_sha256: hash,
        service: manifest.service,
        target_env: manifest.target_env,
      };
      // A lost response leaves a reservation for operator reconciliation.
      const reserved = this.db
        .prepare(
          'UPDATE proposals SET pipeline=-1 WHERE project=? AND issue=? AND hash=? AND pipeline IS NULL',
        )
        .run(actor.projectId, actor.issueIid, hash);
      if (!reserved.changes) throw Error('pipeline receipt pending');
      const pipeline = await this.gl.launchPipeline(this.repo, project.default_branch, inputs);
      this.db
        .prepare('UPDATE proposals SET pipeline=? WHERE project=? AND issue=? AND hash=?')
        .run(pipeline.id, actor.projectId, actor.issueIid, hash);
      await this.gl.putNote(actor, 'approval:' + hash, '[受保护发布流水线](' + pipeline.web_url + ')');
      await this.gl.state(actor, 'bot::deploying');
      return pipeline.id;
    });
  }
  private async change(actor: Binding, input: z.infer<typeof sopChange>) {
    if (actor.speakerId <= 0 || actor.eventKind !== 'issue_comment') throw Error('human turn required');
    const doc = parseDocument(input.yaml_content);
    let content = input.yaml_content;
    if (!doc.errors.length && !doc.warnings.length && isMap(doc.contents)) {
      if (doc.has('mode') && doc.get('mode') !== input.rollout_mode) throw Error('rollout mode mismatch');
      if (input.rollout_mode !== 'default') doc.set('mode', input.rollout_mode);
      if (input.rollout_mode === 'scoped' && !doc.has('scope')) {
        const service = doc.get('service') ??
          /^sop\/services\/([a-z][a-z0-9_-]*)\.sop\.yml$/.exec(input.target_sop_path)?.[1];
        if (typeof service !== 'string' || !service) throw Error('scoped rollout requires a named service');
        doc.set('scope', [service]);
      }
      // Preserve unresolved aliases for verifySop to reject with a structured violation.
      content = doc.toString({ verifyAliasOrder: false });
    }
    const key = 'sop:' + sha256(input.target_sop_path + '\n' + content);
    const after = verifySop(input.target_sop_path, { root: this.root, content });
    if (!after.ok) return { status: 'rejected' as const, ...after };
    const proposed = requireSop(input.target_sop_path, { root: this.root, content });
    const policy = loadPolicy(this.root);
    const project = await this.gl.project(actor.projectId);
    const projectRef = { projectId: actor.projectId, pathWithNamespace: project.path_with_namespace };
    if (!servicesForProject(policy, projectRef).length) throw Error('service_project_denied');
    const service = sopTargetService(input.target_sop_path, proposed);
    const targets = new Set([service, ...(proposed.scope ?? [])].filter((s): s is string => !!s));
    for (const target of targets) requireServiceBinding(policy, projectRef, target);
    const replay = runShadowReplay(proposed, undefined, this.root, { service });
    const effective_rollout = {
      mode: proposed.mode ?? 'default',
      scope: proposed.scope ?? (proposed.service ? [proposed.service] : []),
    };
    const preflight = {
      l0_ok: true,
      shadow_replay: {
        passed: replay.results.filter((r) => r.pass).length,
        total: replay.results.length,
        all_passed: replay.passed,
        boundary_checks: replay.boundary_checks,
      },
    };
    if (!replay.passed) {
      if (input.dry_run)
        return { status: 'rejected' as const, reason: 'shadow_replay_failed' as const, effective_rollout, preflight };
      throw Error('shadow replay failed');
    }
    for (const url of input.cited_evidence_urls) await this.gl.evidence(actor, url, undefined, this.repo);
    if (input.dry_run) return { status: 'validated' as const, effective_rollout, preflight };

    const issue = await this.gl.issue(actor);
    let before;
    try {
      before = requireSop(input.target_sop_path, { root: this.root });
    } catch (error) {
      if (existsSync(resolve(this.root, input.target_sop_path))) throw error;
      before = { ...proposed, stages: [] };
    }
    const mr = await this.gl.candidate(
      this.repo,
      issue.web_url,
      input.target_sop_path,
      content,
      input.rationale,
      'sop',
    );
    let pipelineUrl: string | undefined;
    if (mr.state === 'opened') {
      const project = await this.gl.project(this.repo);
      try {
        const pipeline = await this.gl.ensureCandidateGate(this.repo, project.default_branch, {
          purpose: 'sop',
          mr_iid: mr.iid,
          head_sha: mr.sha,
        });
        pipelineUrl = pipeline.web_url;
      } catch (error) {
        const reason = redact(error instanceof Error ? error.message : 'unknown');
        throw Error(`candidate MR ${mr.url} created, but launching protected gate pipeline failed: ${reason}`);
      }
    }
    const note = await this.gl.putNote(
      actor,
      key,
      sopCard(
        input.rationale + ' · ' + input.target_sop_path,
        renderSopMermaidDiff(before, proposed),
        replay,
        effective_rollout.mode,
        mr.url,
      ),
    );
    await this.gl.state(actor, 'bot::waiting-approval');
    return {
      status: mr.existed ? 'already_exists' : 'mr_created',
      sop_mr_url: mr.url,
      pipeline_url: pipelineUrl,
      issue_comment_url: issue.web_url + '#note_' + note,
      effective_rollout,
      preflight,
    };
  }
  async call(actor: Binding, name: Name, args: unknown, options?: { readVerified?: boolean }) {
    const write = name === 'propose_release' || name === 'propose_sop_change';
    if ((write || !options?.readVerified) && !(await this.gl.actorPermitted(actor, write)))
      throw Error('access_denied');
    return this.serial(actor, async () => {
      if (name === 'read_issue_context') return this.context.read(actor, contextInput.parse(args));
      if (name === 'find_lessons') return this.lessons.find(actor, searchInput.parse(args));
      if (name === 'propose_release') return this.propose(actor, release.parse(args));
      if (name === 'propose_sop_change') return this.change(actor, sopChange.parse(args));
      const job = this.db
        .prepare("SELECT payload FROM inbox WHERE issue_key=? AND event_id=? AND phase='running'")
        .get(actor.projectId + ':' + actor.issueIid, actor.triggerEventId);
      if (!job) throw Error('verification callback required');
      const event = JSON.parse(String(job.payload)).event;
      return this.lessons.record(actor, lessonInput.parse(args), z.array(z.url()).parse(event.evidence_urls));
    });
  }
  mcp(actor: Binding, audit: (entry: ToolAudit) => void, options?: { readVerified?: boolean }) {
    const server = new McpServer({ name: 'delivery', version: '1.0.0' });
    const schemas = [contextInput, searchInput, release, lessonInput, sopChange] as const;
    const descriptions = [
      'Current issue, linked work, protected release evidence and declarative policy/SOP rules.',
      'Browse active verified lessons visible to this speaker.',
      'Freeze a release proposal backed by protected GitLab evidence.',
      'Settle a verification_result turn into an evidence-backed Issue retrospective card and indexed lesson.',
      'Propose a constitutional declarative SOP change for owner review.',
    ];
    names.forEach((name, i) =>
      server.registerTool(
        name,
        { description: descriptions[i], inputSchema: schemas[i] },
        async (args: unknown) => {
          try {
            audit({
              projectId: actor.projectId,
              issueIid: actor.issueIid,
              speakerId: actor.speakerId,
              eventKind: actor.eventKind,
              tool: name,
            });
            return {
              content: [
                { type: 'text' as const, text: redact(JSON.stringify(await this.call(actor, name, args, options))) },
              ],
            };
          } catch (e) {
            return {
              isError: true,
              content: [{ type: 'text' as const, text: redact(e instanceof Error ? e.message : 'unknown') }],
            };
          }
        },
      ),
    );
    return server;
  }
}
