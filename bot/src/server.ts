import { createServer, type IncomingMessage } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { allowedProjectIds, loadPolicy, requireServiceBinding, type Manifest } from '../../policy/release.js';
import {
  binding,
  equalSecret,
  signTurn,
  verifyCallback,
  verifyTurn,
  type Job,
  type Binding,
} from './auth.js';
import { GitLab, issuePath, type Note } from './gitlab.js';
import { capabilityGapCard, capabilityGapId, capabilityGapReply, clarification, plain } from './issue-ux.js';
import { Inbox } from './queue.js';
import { issueRunner, type Runner } from './runner.js';
import { DeliveryTools, type ToolAudit } from './tools/index.js';

const positive = z.int().positive();
const published = z.strictObject({
  type: z.literal('rules_published'),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  sources: z.array(z.strictObject({
    projectId: positive, issueIid: positive, gapId: z.string().regex(/^[a-f0-9]{24}$/),
  })).min(1).max(50),
});
const callbackSchema = z.union([published, z.object({
  type: z.enum(['verification_result', 'rollback_alert']),
  projectId: positive,
  issueIid: positive,
  executionId: z.string().min(1).max(120),
  evidence_urls: z.array(z.url()).min(1).max(15),
  status: z.string().min(1).max(80),
})]);
type Config = {
  dataRoot: string;
  root: string;
  projectIds: number[];
  repo: number;
  turnKey: string;
  callbackKey: string;
  webhookKey: string;
  audit?: (entry: ToolAudit) => void;
};
async function readBody(req: IncomingMessage) {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const bytes of req) {
    length += bytes.length;
    if (length > 2_000_000) throw Error('payload too large');
    chunks.push(Buffer.from(bytes));
  }
  return Buffer.concat(chunks);
}

export function createBot(cfg: Config, gl: GitLab, run: Runner) {
  const audit =
    cfg.audit ?? ((entry: ToolAudit) => console.info(JSON.stringify({ event: 'mcp_call', ...entry })));
  mkdirSync(cfg.dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(cfg.dataRoot, 'bot'), { recursive: true, mode: 0o700 });
  const progress = (job: Job) => 'turn:' + job.actor.triggerEventId;
  const queue = new Inbox(join(cfg.dataRoot, 'bot', 'inbox.sqlite'), consume, async (job, reason) => {
    await gl.putNote(job.actor, progress(job), '本轮已阻断。' + plain(reason));
    await gl.state(job.actor, 'bot::blocked', { preserveDoneOnly: job.actor.eventKind === 'rules_published' });
  });
  const tools = new DeliveryTools(queue.db, gl, cfg.root, cfg.repo);
  async function consume(job: Job) {
    const a = job.actor;
    if (!(await gl.actorPermitted(a))) throw Error('access_denied');
    if (a.eventKind === 'pipeline_event' && job.event.status === 'manual') {
      const existing = await gl.issue(a);
      if (existing.labels.includes('bot::blocked') || existing.labels.includes('bot::done')) return;
      if (job.event.origin === 'delivery_child') {
        await tools.serial(a, () => tools.refresh(a));
        const card = tools.active(a);
        const release = job.event.release as { manifest_sha256: string } | undefined;
        if (!card || (release && release.manifest_sha256 !== card.hash)) return;
        const latest = await gl.issue(a);
        if (latest.labels.includes('bot::blocked') || latest.labels.includes('bot::done')) return;
        const manifest: Manifest = JSON.parse(card.manifest);
        requireServiceBinding(loadPolicy(cfg.root), {
          projectId: a.projectId, pathWithNamespace: (await gl.project(a.projectId)).path_with_namespace,
        }, manifest.service);
        const jobs = (job.event.manual_jobs ?? []) as { name: string; web_url: string }[];
        const links = jobs.map((j) => `[${plain(j.name)}](${j.web_url})`).join(' · ');
        const roles = manifest.required_roles.join('、') || '受保护环境授权';
        await gl.putNote(a, 'approval:' + card.hash, [
          `[受保护发布流水线](${job.event.pipeline_url}) 正等待手动操作。`,
          links || (job.event.jobs_query_status === 'query_failed' ? '作业暂时无法查询，请查看流水线。' : ''),
          `审批要求 · ${roles} · ${manifest.min_approvals} 人独立审批。最终授权和基线复验由受保护作业执行。`,
        ].filter(Boolean).join('\n\n'));
        await gl.state(a, 'bot::deploying', { preserveSettled: true });
        return;
      }
    }
    await gl.putNote(a, progress(job), '已受理，正在处理本次工单。');
    const resuming = a.eventKind === 'rules_published';
    if (!resuming) await gl.state(a, 'bot::working', {
      preserveSettled: a.eventKind === 'pipeline_event', preserveDoneOnly: a.eventKind === 'issue_comment',
    });
    await tools.serial(a, async () => {
      if (a.eventKind === 'verification_result')
        await tools.settle(a, String(job.event.executionId), String(job.event.status));
      else await tools.refresh(a);
    });
    // A stale proposal is invalidated before the read-only review starts.
    if (resuming) await gl.state(a, 'bot::working', { preserveDoneOnly: true });
    if (a.eventKind === 'approval_event') {
      await tools.approve(a, String(job.event.hash));
      await gl.putNote(a, progress(job), '已受理确认，后续进度请查看本单受保护流水线。');
      return;
    }
    if (a.eventKind === 'pipeline_event') await gl.state(a, 'bot::deploying', { preserveSettled: true });
    const response = await run(job, signTurn(a, cfg.turnKey));
    let body = plain(response);
    let needsClarification = false;
    let gap: z.infer<typeof capabilityGapReply>['capability_gap'] | undefined;
    try {
      const reply = response.trim();
      const fenced = /^```json[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/i.exec(reply);
      const parsed = JSON.parse(fenced?.[1] ?? reply);
      const result = capabilityGapReply.safeParse(parsed);
      if (result.success) gap = result.data.capability_gap;
      else {
        const decision = z.strictObject({
          question: z.string().min(1), options: z.array(z.string().min(1)).min(2).max(3),
        }).parse(parsed);
        body = clarification(decision.question, decision.options);
        needsClarification = true;
      }
    } catch {
      /* DSH ordinarily returns plain conversation text. */
    }
    if (gap) {
      const gapId = capabilityGapId(a.projectId, a.issueIid, gap);
      const card = capabilityGapCard(gap, gapId, a.projectId, a.issueIid);
      await gl.putNote(a, 'gap:' + gapId, card, { rawTag: '<!-- detent-capability-gap:v1:' + gapId + ' -->' });
      body = '已记录平台能力缺口 `' + gapId + '`（' + plain(gap.kind) + ' · ' +
        plain(gap.capability_id) + '），等待平台侧补齐规则后自动复验。';
    }
    await gl.putNote(a, progress(job), body || '本轮处理完成。');
    const current = await gl.issue(a);
    if (gap) {
      if (!current.labels.includes('bot::done')) await gl.state(a, 'bot::blocked', { preserveDoneOnly: true });
      return;
    }
    const externallySettled = current.labels.includes('bot::blocked') || current.labels.includes('bot::done');
    if (externallySettled) return;
    if (needsClarification) await gl.state(a, 'bot::waiting-approval', { preserveSettled: true });
    else if (current.labels.includes('bot::working') || current.labels.includes('bot::deploying')) {
      const blocked =
        a.eventKind === 'rollback_alert' ||
        ['failed', 'canceled', 'rolled_back', 'FAILED', 'CANCELED', 'ROLLED_BACK'].includes(
          String(job.event.status),
        );
      await gl.state(
        a,
        blocked
          ? 'bot::blocked'
          : a.eventKind === 'pipeline_event'
            ? 'bot::deploying'
            : a.eventKind === 'verification_result' && !tools.active(a)
              ? 'bot::done'
              : 'bot::waiting-approval',
        { preserveSettled: true },
      );
    }
  }

  async function human(payload: Record<string, any>, eventId: string) {
    const issueEvent = payload.object_kind === 'issue';
    const obj = payload.object_attributes;
    if (
      !obj ||
      obj.system ||
      (issueEvent
        ? !['open', 'reopen'].includes(obj.action)
        : obj.noteable_type !== 'Issue' || (obj.action && obj.action !== 'create'))
    )
      return;
    const id = positive.parse(payload.user?.id);
    if (id === gl.botId) return;
    const key = {
      projectId: positive.parse(payload.project.id),
      issueIid: positive.parse(issueEvent ? obj.iid : payload.issue?.iid),
    };
    if (!(await gl.permits(id, key.projectId))) throw Error('access_denied');
    const author = await gl.user(id);
    const issue = await gl.issue(key);
    let message = issue.description ?? '',
      noteId;
    if (issueEvent) {
      if (issue.author.id !== id && obj.action === 'open') throw Error('access_denied');
      if (!message.trim()) return;
    } else {
      noteId = positive.parse(obj.id);
      const note = await gl.api<Note>(issuePath(key) + '/notes/' + noteId);
      if (note.author.id !== id || note.system || note.body !== obj.note) throw Error('access_denied');
      if (
        (note.body.startsWith('### 发布验收 · ') && /\n<!-- detent-verification:[\w:-]+ -->\s*$/.test(note.body)) ||
        (note.body.startsWith('### SOP 变更审查\n') && /\n<!-- detent-sop-review:[\w:-]+ -->\s*$/.test(note.body)) ||
        (note.body.startsWith('### 知识契约变更审查\n') && /\n<!-- detent-skill-review:[\w:-]+ -->\s*$/.test(note.body))
      )
        return;
      message = note.body;
    }
    const approval = /^approve\s+([a-f0-9]{64})$/.exec(message.trim());
    const actor = binding.parse({
      ...key,
      speakerId: id,
      speakerUsername: author.username,
      triggerEventId: eventId,
      eventKind: approval ? 'approval_event' : 'issue_comment',
    });
    if (
      queue.put({
        actor,
        ...(noteId ? { noteId } : {}),
        event: { message, issue_url: issue.web_url, ...(approval ? { hash: approval[1] } : {}) },
      })
    ) {
      try {
        await gl.eyes(key, noteId);
      } finally {
        queue.start();
      }
    }
  }

  async function mergeRequest(payload: Record<string, any>) {
    const mr = payload.object_attributes;
    if (!mr || !['open', 'update', 'reopen'].includes(mr.action)) return;
    const track = /^detent\/(sop|skills)-/.exec(mr.source_branch)?.[1];
    if (track !== 'sop' && track !== 'skills') return;
    const project = await gl.project(cfg.repo);
    if (mr.target_branch !== project.default_branch) return;
    const iid = positive.parse(mr.iid);
    const sha = z.string().regex(/^[a-f0-9]{40}$/).parse(mr.last_commit?.id);
    const current = await gl.api<{ state: string; sha: string; source_branch: string; target_branch: string }>(
      `/projects/${cfg.repo}/merge_requests/${iid}`,
    );
    if (
      current.state !== 'opened' ||
      current.sha !== sha ||
      current.source_branch !== mr.source_branch ||
      current.target_branch !== project.default_branch
    )
      return;
    await gl.ensureCandidateGate(cfg.repo, project.default_branch, {
      purpose: track,
      mr_iid: iid,
      head_sha: sha,
    }, { force: mr.action !== 'open' });
  }

  async function system(payload: Record<string, any>, eventId: string) {
    const project = positive.parse(payload.project?.id ?? payload.project_id);
    if (['deployment', 'environment'].includes(String(payload.object_kind))) await tools.refreshAll(project);
    const status = String(payload.object_attributes?.status ?? payload.build_status ?? payload.status ?? '');
    if (!['failed', 'canceled', 'manual'].includes(status)) return;
    let pipelineId =
      payload.object_kind === 'pipeline'
        ? payload.object_attributes?.id
        : (payload.pipeline_id ?? payload.deployable?.pipeline?.id);
    if (!pipelineId) {
      let jobId = payload.deployable_id ?? payload.build_id;
      if (
        !jobId &&
        payload.object_kind === 'environment' &&
        Number.isSafeInteger(payload.object_attributes?.id)
      ) {
        const env = await gl.api<{ last_deployment?: { deployable?: { id: number } } }>(
          '/projects/' + project + '/environments/' + payload.object_attributes.id,
        );
        jobId = env.last_deployment?.deployable?.id;
      }
      if (Number.isSafeInteger(jobId))
        pipelineId = (await gl.api<{ pipeline: { id: number } }>('/projects/' + project + '/jobs/' + jobId))
          .pipeline.id;
    }
    if (!Number.isSafeInteger(pipelineId)) return;
    const keys = project === cfg.repo ? queue.db
      .prepare("SELECT project,issue,hash FROM proposals WHERE pipeline=? AND state='active'")
      .all(pipelineId) : [];
    const parentMatched = keys.length > 0;
    type Bridge = { downstream_pipeline?: { id: number; project_id: number } };
    if (parentMatched) {
      // Once the child exists, the parent mirrors its status without the child's job traces.
      const bridges = await gl.list<Bridge>('/projects/' + project + '/pipelines/' + pipelineId + '/bridges');
      if (
        bridges.some(
          (b) => b.downstream_pipeline?.project_id === project && Number.isSafeInteger(b.downstream_pipeline.id),
        )
      )
        return;
    } else if (project === cfg.repo) {
      const parents = queue.db
        .prepare("SELECT project,issue,hash,pipeline FROM proposals WHERE state='active' AND pipeline>0")
        .all();
      for (const parent of parents) {
        const bridges = await gl.list<Bridge>(
          '/projects/' + project + '/pipelines/' + parent.pipeline + '/bridges',
        );
        if (
          bridges.some(
            (b) => b.downstream_pipeline?.project_id === project && b.downstream_pipeline.id === pipelineId,
          )
        )
          keys.push(parent);
      }
    }
    const proposalMatched = keys.length > 0;
    const origin = parentMatched ? 'delivery_parent' : proposalMatched ? 'delivery_child' : 'mr_pipeline';
    if (proposalMatched && payload.object_kind !== 'pipeline') return;
    if (!proposalMatched && cfg.projectIds.includes(project)) {
      const pipeline = await gl.api<{ sha: string }>(`/projects/${project}/pipelines/${pipelineId}`);
      const commit = z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .parse(pipeline.sha);
      const mrs = await gl.list<{ iid: number; project_id: number }>(
        `/projects/${project}/repository/commits/${commit}/merge_requests`,
      );
      for (const mr of mrs.filter((m) => m.project_id === project)) {
        const issues = await gl.list<{ iid: number; project_id: number }>(
          `/projects/${project}/merge_requests/${mr.iid}/closes_issues`,
        );
        for (const linked of issues) {
          if (linked.project_id !== project) continue;
          const issue = await gl.issue({ projectId: project, issueIid: linked.iid });
          if (
            issue.state === 'opened' &&
            issue.labels.some((label) => label === 'bot::working' || label === 'bot::deploying')
          )
            keys.push({ project, issue: linked.iid });
        }
      }
    }
    const targets = keys.filter((k) => Number(k.project) === project || project === cfg.repo);
    if (!targets.length) return;
    const pipelineUrl = (await gl.project(project)).web_url + '/-/pipelines/' + pipelineId;
    const jobs = await gl.inspectPipelineJobs(project, pipelineId);
    for (const k of targets) {
      const actor = binding.parse({
        projectId: k.project,
        issueIid: k.issue,
        speakerId: 0,
        speakerUsername: 'system:pipeline_event',
        triggerEventId: eventId,
        eventKind: 'pipeline_event',
      });
      const active = proposalMatched ? tools.active(actor) : undefined;
      let release;
      if (active && active.hash === k.hash) {
        const { service, target_env, risk_tier, escalation_flags, required_roles, min_approvals }: Manifest =
          JSON.parse(active.manifest);
        release = {
          manifest_sha256: active.hash, service, target_env, risk_tier, escalation_flags,
          required_roles, min_approvals, proposal_note_id: active.note,
        };
      }
      if (proposalMatched && status === 'manual' && !release) continue;
      queue.put({
        actor,
        event: {
          kind: payload.object_kind,
          status,
          pipeline_id: pipelineId,
          origin,
          pipeline_url: pipelineUrl,
          ...jobs,
          ...(release ? { release } : {}),
        },
      });
    }
    queue.start();
  }

  async function resumeGaps(cb: z.infer<typeof published>) {
    if (cb.sources.some((source) => !cfg.projectIds.includes(source.projectId))) throw Error('access_denied');
    const notes = new Map<string, Note[]>();
    for (const { projectId, issueIid, gapId } of cb.sources) {
      const key = projectId + ':' + issueIid;
      if (!notes.has(key)) {
        try {
          notes.set(key, await gl.notes({ projectId, issueIid }));
        } catch (error) {
          if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error;
          notes.set(key, []);
          continue;
        }
      }
      const marker = '<!-- detent-capability-gap:v1:' + gapId + ' -->';
      if (!notes.get(key)!.some((n) => !n.system && n.author.id === gl.botId &&
          n.body.startsWith('### 平台能力缺口 · ') && n.body.endsWith(marker))) continue;
      queue.put({
        actor: {
          projectId, issueIid, speakerId: 0, speakerUsername: 'system:rules_published',
          triggerEventId: 'rules:' + cb.revision + ':' + gapId, eventKind: cb.type,
        },
        event: { type: cb.type, revision: cb.revision, gap_id: gapId },
      });
    }
  }

  const http = createServer(async (req, res) => {
    try {
      const path = req.url?.split('?')[0];
      if (req.method === 'GET' && path === '/healthz') {
        res.writeHead(200).end('ok');
        return;
      }
      if (path === '/mcp') {
        const actor = verifyTurn(req.headers.authorization, cfg.turnKey);
        if (!cfg.projectIds.includes(actor.projectId) || !(await gl.actorPermitted(actor)))
          throw Error('access_denied');
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' }).end();
          return;
        }
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        const server = tools.mcp(actor, audit, { readVerified: true });
        res.once('close', () => {
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, JSON.parse((await readBody(req)).toString()));
        return;
      }
      if (req.method !== 'POST' || !['/webhooks/gitlab', '/callbacks/verification'].includes(path ?? '')) {
        res.writeHead(404).end();
        return;
      }
      if (
        path === '/webhooks/gitlab' &&
        !equalSecret(req.headers['x-gitlab-token'] as string, cfg.webhookKey)
      )
        throw Error('access_denied');
      const body = await readBody(req);
      if (path === '/callbacks/verification') {
        if (!verifyCallback(body, req.headers['x-detent-signature'] as string, cfg.callbackKey))
          throw Error('access_denied');
        const cb = callbackSchema.parse(JSON.parse(body.toString()));
        if (cb.type === 'rules_published') await resumeGaps(cb);
        else {
          if (!cfg.projectIds.includes(cb.projectId)) throw Error('access_denied');
          const actor: Binding = {
            projectId: cb.projectId,
            issueIid: cb.issueIid,
            speakerId: 0,
            speakerUsername: 'system:verify_callback',
            triggerEventId: (cb.type === 'rollback_alert' ? 'rollback:' : 'execution:') + cb.executionId,
            eventKind: cb.type,
          };
          const alreadyVerified =
            cb.type === 'rollback_alert' &&
            queue.db
              .prepare('SELECT 1 FROM inbox WHERE issue_key=? AND execution_id=?')
              .get(cb.projectId + ':' + cb.issueIid, cb.executionId);
          if (!alreadyVerified)
            queue.put({ actor, event: cb }, cb.type === 'verification_result' ? cb.executionId : undefined);
        }
        queue.start();
      } else {
        const payload = JSON.parse(body.toString());
        const project = positive.parse(payload.project?.id ?? payload.project_id);
        if (!cfg.projectIds.includes(project) && project !== cfg.repo) throw Error('access_denied');
        const eventId = z
          .string()
          .min(1)
          .max(200)
          .parse(req.headers['x-gitlab-event-uuid'] ?? req.headers['idempotency-key']);
        if (['issue', 'note'].includes(payload.object_kind)) await human(payload, eventId);
        else if (payload.object_kind === 'merge_request' && project === cfg.repo) await mergeRequest(payload);
        else if (['pipeline', 'build', 'deployment', 'environment'].includes(payload.object_kind))
          await system(payload, eventId);
      }
      res.writeHead(202).end();
    } catch (e) {
      if (!res.headersSent)
        res.writeHead(
          e instanceof Error && e.message === 'access_denied'
            ? 403
            : e instanceof z.ZodError || e instanceof SyntaxError
              ? 400
              : 503,
        );
      res.end();
    }
  });
  const timer = setInterval(() => {
    void tools.refreshAll().catch(() => {});
  }, 10_000).unref();
  queue.start();
  return {
    http,
    queue,
    tools,
    async close() {
      clearInterval(timer);
      if (http.listening) await new Promise<void>((ok, fail) => http.close((e) => (e ? fail(e) : ok())));
      await queue.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.NODE_EXTRA_CA_CERTS && !getCACertificates('extra').length) {
    // Node initializes TLS before loading --env-file on some versions.
    setDefaultCACertificates([
      ...getCACertificates('default'),
      readFileSync(process.env.NODE_EXTRA_CA_CERTS),
    ]);
  }
  const must = (name: string) => z.string().min(1).parse(process.env[name]);
  const root = resolve(process.env.DETENT_RULES_ROOT ?? '.');
  const dataRoot = resolve(must('BOT_DATA_ROOT'));
  const port = Number(process.env.PORT ?? 8080);
  const gitlab = new GitLab(
    new URL(must('GITLAB_URL')),
    must('GITLAB_TOKEN'),
    positive.parse(Number(must('GITLAB_BOT_ID'))),
    must('GITLAB_MR_TOKEN'),
    fetch,
    must('GITLAB_READ_TOKEN'),
    must('DETENT_PIPELINE_TOKEN'),
  );
  if (
    ['JMS_TOKEN', 'DETENT_PROBE_TOKEN', 'DETENT_GITLAB_TOKEN', 'DETENT_ATTESTATION_KEY'].some(
      (k) => process.env[k],
    )
  )
    throw Error('protected CI credential in Bot environment');
  const bot = createBot(
    {
      dataRoot,
      root,
      projectIds: allowedProjectIds(),
      repo: positive.parse(Number(must('DETENT_PROJECT_ID'))),
      turnKey: must('BOT_TURN_KEY'),
      callbackKey: must('DETENT_CALLBACK_SECRET'),
      webhookKey: must('GITLAB_WEBHOOK_TOKEN'),
    },
    gitlab,
    issueRunner({
      dataRoot,
      rulesRoot: root,
      patch: join(root, 'dsh/ops.patch.yml'),
      mcpUrl: must('BOT_MCP_URL'),
      timeoutMs: Math.min(850_000, positive.parse(Number(process.env.BOT_TIMEOUT_MS ?? 600_000))),
      env: process.env,
    }),
  );
  bot.http.listen(port);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void bot.close());
}
