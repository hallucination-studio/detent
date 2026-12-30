import { randomUUID } from 'node:crypto';
import { GitLabClient } from '../../gitlab/src/index.ts';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import { equal, jsonBody, listen } from '../../executor/server.ts';
import { Colleague } from '../colleague.ts';
import { configuration, createGovernanceRepoAccessCheck, createRepoRemoteResolver, gitlabSettings,
  openChannelHub, remoteGateway, setting } from '../config.ts';
import { webhook } from './index.ts';
import { gitlabEventKey, hook } from './events.ts';
import { parseMinApproverAccessLevel } from './delivery.ts';

async function main() {
  const config = configuration(), gateway = remoteGateway();
  const { settings, ...connection } = gitlabSettings();
  const hub = await openChannelHub(gateway);
  const secret = setting('GITLAB_WEBHOOK_SECRET'), cardKey = setting('BOT_TURN_KEY');
  const client = new GitLabClient({ ...connection, collabToken: setting('GITLAB_COLLAB_TOKEN'),
    secrets: [secret, settings.signingKey, config.apiKey, process.env.DETENT_EXECUTOR_TOKEN ?? '', cardKey] });
  const visible = createGovernanceRepoAccessCheck(hub.currentGovernance);
  const brain = new Colleague({ ...config,
    resolveRepoRemote: createRepoRemoteResolver({ ...connection, async lookupProject(id) {
      const data = await client.getProject(id);
      return { remoteUrl: data.http_url_to_repo, pathWithNamespace: data.path_with_namespace, defaultBranch: data.default_branch ?? undefined };
    } }),
    async canAccessRepo(repo, user, audience) {
      return await visible(repo, user, audience) && client.checkSpeakerAccess(repo.projectId, Number(user), audience === 'restricted' ? 30 : 20);
    },
  }, gateway, hub.currentHub);
  const deliver = webhook({ ...settings, brain, client, cardKey,
    minApproverAccessLevel: parseMinApproverAccessLevel(process.env.GITLAB_MIN_ACCESS_LEVEL),
    allowedProjectIds: id => Object.values(hub.currentGovernance().projects).some(p => p.repos.some(r => String(r) === String(id))),
  });
  const db = createRoleMysqlClient('control');
  const inbox = new MysqlWebhookInbox(db, { channel: 'gitlab', permissionDomain: settings.permissionDomain });
  const running = new Set<Promise<void>>();
  let draining = false, closed = false;
  async function drain() {
    if (draining || closed) return;
    draining = true;
    try {
      while (!closed && running.size < 16) {
        const owner = randomUUID();
        const job = await inbox.claimNext(owner, 3600000);
        if (!job) break;
        const task = deliver(hook.parse(job.payload))
          .then(() => inbox.finish(job.eventKey, owner), () => {
            console.warn('EVENT_FAILED', job.eventKey);
            return inbox.finish(job.eventKey, owner, true);
          }).catch(() => console.warn('INBOX_FINISH_FAILED'))
          .finally(() => { running.delete(task); void drain(); });
        running.add(task);
      }
    } catch { console.warn('INBOX_UNAVAILABLE'); }
    finally { draining = false; }
  }
  const server = await listen(async (req, res) => {
    const path = req.url?.split('?')[0];
    if (req.method === 'GET' && path === '/healthz') { res.end('{"ok":true}'); return; }
    if (req.method !== 'POST' || !['/webhook', '/webhooks/gitlab'].includes(path ?? '')) { res.writeHead(404).end(); return; }
    if (!equal(secret, String(req.headers['x-gitlab-token'] ?? ''))) { res.writeHead(403).end(); return; }
    const event = hook.safeParse(await jsonBody(req).catch(() => null));
    if (!event.success) { res.writeHead(400).end(); return; }
    const result = await inbox.submit(gitlabEventKey(event.data), event.data);
    res.writeHead(result.status === 'conflict' ? 409 : 202).end();
    void drain();
  }, Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1');
  const timer = setInterval(drain, 5000);
  async function close() {
    closed = true;
    server.close();
    clearInterval(timer);
    await Promise.allSettled(running);
    await Promise.all([brain.close(), hub.close(), db.close()]);
  }
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
if (import.meta.main) main().catch(() => { console.error('GitLab 服务启动失败，请检查配置。'); process.exitCode = 1; });
