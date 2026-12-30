import { z } from 'zod';
import { EffectClearinghouse } from '../clearinghouse/src/index.ts';
import { ShrinkOnlyKillSwitch } from '../effects/src/index.ts';
import { GitLabClient } from '../gitlab/src/index.ts';
import { createRoleMysqlClient, migrateDomain } from '../storage/src/index.ts';
import { localAuthority } from '../channels/cli/index.ts';
import { createGitSignatureRevisionVerifier, signedInteractionApprovalVerifier } from '../channels/approvals.ts';
import { loadRootOwners, setting } from '../channels/config.ts';
import { resolveGitLabRevisionApproval } from '../channels/executor.ts';
import { gitlabAuthority, parseMinApproverAccessLevel } from '../channels/gitlab/delivery.ts';
import { checkImDirectory } from '../channels/im/webhook.ts';
import { EMPTY_REPO_REVISION, type Authority } from './contracts.ts';
import { ArtifactStore } from './artifact-store.ts';
import { syncRepoMirrorAsync } from './connectors/git.ts';
import { authorityFromVerifier } from './gateway/authority.ts';
import { matchesRepoIdentity } from './gateway/classifier.ts';
import { RatchetGateway } from './gateway/engine.ts';
import { MysqlSealStore } from './relay/control-plane.ts';
import { HubRevisionManager, loadHubSnapshotAsync } from './hub/index.ts';
import { loadKeyringFromEnv } from './keyring/index.ts';
import { caseIdentity } from '../channels/colleague.ts';
import { isCaseUnattendedBudgetAllowed } from '../channels/engine.ts';
import { RelayStore } from './relay/store.ts';
import { Seals } from './seal.ts';
import { createGatewayServer } from './service.ts';

function imAuthority(env: NodeJS.ProcessEnv): Authority {
  const allowed = (env.DETENT_IM_ALLOWED_APPROVERS ?? '').split(',').map(id => id.trim()).filter(Boolean);
  const url = env.DETENT_IM_ACCESS_CHECK_URL?.trim();
  const channel = env.DETENT_IM_CHANNEL?.trim() || 'im';
  if (!allowed.length && !url) throw Error('IM_APPROVAL_NOT_CONFIGURED');
  const signingKey = url ? (env.DETENT_IM_SIGNING_SECRET?.trim() || setting('DETENT_IM_SECRET')) : undefined;
  return authorityFromVerifier(signedInteractionApprovalVerifier({
    signingSecret: setting('DETENT_IM_APPROVAL_SECRET').trim(),
    botId: env.DETENT_IM_BOT_ID?.trim(),
    async verifyApprover({ proposal, approverId, workspaceId, audience }) {
      if (![channel, 'schedule', 'webhook'].includes(proposal.owner.channel) ||
          allowed.length && !allowed.includes(approverId)) return false;
      return url ? checkImDirectory(url, signingKey!, { channel, workspaceId, senderId: approverId, audience })
        : allowed.includes(approverId);
    },
  }));
}

function gitlabVerifierClient(env: NodeJS.ProcessEnv) {
  const baseUrl = env.GITLAB_BASE_URL?.trim();
  const readToken = env.GITLAB_READ_TOKEN?.trim();
  const projectId = Number(env.GITLAB_PROJECT_ID);
  const botId = Number(env.GITLAB_BOT_ID);
  if (!baseUrl || !readToken || !Number.isSafeInteger(projectId) || projectId < 1) return undefined;
  return {
    projectId,
    botId: Number.isSafeInteger(botId) && botId > 0 ? botId : undefined,
    client: new GitLabClient({
      baseUrl, readToken, collabToken: '',
      internalNotesVerified: env.GITLAB_INTERNAL_NOTES_VERIFIED === 'true',
    }),
  };
}

export function createRoutedAuthority(routes: {
  gitlab?: Authority; im?: { channel: string; authority: Authority }; cli?: Authority;
}): Authority {
  return async (proposal, thread, source, mode) => {
    const channel = proposal.owner.channel;
    let authority: Authority | undefined;
    if (channel === 'gitlab') authority = routes.gitlab;
    else if (channel === 'cli') authority = routes.cli;
    else if (channel === 'schedule' || channel === 'webhook') {
      authority = !thread.approvalLocation && thread.root === 0 && routes.im ? routes.im.authority : routes.gitlab;
    } else if (routes.im?.channel === channel) authority = routes.im.authority;
    if (!authority) throw Error('UNSUPPORTED_AUTHORITY_CHANNEL');
    return authority(proposal, thread, source, mode);
  };
}

function resolveAuthority(
  env: NodeJS.ProcessEnv,
  gitlab: ReturnType<typeof gitlabVerifierClient>,
  allowedProjectIds: (projectId: number) => boolean,
): Authority {
  const mode = env.DETENT_AUTHORITY_MODE?.trim() || 'auto';
  if (mode === 'cli') return localAuthority;
  if (mode === 'im') return imAuthority(env);
  if (mode !== 'gitlab' && mode !== 'auto') throw Error('UNSUPPORTED_AUTHORITY_CHANNEL');
  const git = gitlab?.botId && env.GITLAB_REPLY_KEY?.trim() ? gitlabAuthority({
    client: gitlab.client,
    projectId: gitlab.projectId,
    botId: gitlab.botId,
    permissionDomain: env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub',
    signingKey: setting('GITLAB_REPLY_KEY'),
    minApproverAccessLevel: parseMinApproverAccessLevel(env.GITLAB_MIN_ACCESS_LEVEL),
    allowedProjectIds,
  }) : undefined;
  if (mode === 'gitlab') {
    if (!git) throw Error('MISSING_GITLAB_AUTHORITY_CONFIG');
    return git;
  }
  const im = env.DETENT_IM_APPROVAL_SECRET?.trim() &&
    (env.DETENT_IM_ALLOWED_APPROVERS?.trim() || env.DETENT_IM_ACCESS_CHECK_URL?.trim())
    ? { channel: env.DETENT_IM_CHANNEL?.trim() || 'im', authority: imAuthority(env) } : undefined;
  const cli = env.DETENT_ENABLE_CLI_AUTHORITY === 'true' ? localAuthority : undefined;
  if (!git && !im && !cli) throw Error('MISSING_GITLAB_AUTHORITY_CONFIG');
  return createRoutedAuthority({ gitlab: git, im, cli });
}

async function main() {
  const env = process.env;
  const executorToken = setting('DETENT_EXECUTOR_TOKEN');
  const signingKey = setting('DETENT_SIGNING_KEY');
  const ledgerKey = Buffer.from(setting('DETENT_LEDGER_KEY'), 'utf8');
  if (signingKey.length < 32 || ledgerKey.byteLength < 32) throw Error('INVALID_EXECUTOR_KEY');
  const rootOwners = loadRootOwners(env);
  const gitlab = gitlabVerifierClient(env);
  const hubRepoPath = env.DETENT_GIT_REPO?.trim();
  const hubRemoteUrl = env.DETENT_GIT_REMOTE?.trim();
  const hubManager = new HubRevisionManager<true>(rootOwners);
  const allowedSignersFile = env.DETENT_HUB_ALLOWED_SIGNERS_FILE?.trim();
  const gpgHome = env.DETENT_HUB_GPG_HOME?.trim();
  const mr = env.DETENT_HUB_REVISION_VERIFIER === 'git-signature' ? undefined : gitlab;
  const gitSignatureVerifier = allowedSignersFile || gpgHome ? createGitSignatureRevisionVerifier({
    allowedSignersFile, gpgHome,
    keyOwnerMap: env.DETENT_HUB_KEY_OWNER_MAP?.trim()
      ? z.record(z.string(), z.string()).parse(JSON.parse(env.DETENT_HUB_KEY_OWNER_MAP)) : undefined,
  }) : undefined;
  const hubRepoIds: (string | number)[] = [];
  if (hubRemoteUrl && URL.canParse(hubRemoteUrl)) {
    const slug = new URL(hubRemoteUrl).pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (slug) hubRepoIds.push(slug);
  }
  if (gitlab) {
    hubRepoIds.push(gitlab.projectId);
    const hubProj = await gitlab.client.getProject(gitlab.projectId).catch(() => undefined);
    if (hubProj?.path_with_namespace) hubRepoIds.push(hubProj.path_with_namespace);
  }
  const allowedProjectIds = (projectId: number) => projectId === gitlab?.projectId ||
    Object.values(hubManager.active?.hub.governance.projects ?? {}).some(p =>
      p.repos.some(repo => matchesRepoIdentity(repo, projectId)));
  const authority = resolveAuthority(env, gitlab, allowedProjectIds);
  const killSwitchAllowed: Record<string, readonly ('throttle_rate' | 'pause_consumer' | 'disable_non_critical_feature' | 'block_new_writes' | 'degrade_readonly')[]> = {};
  const sharedPrefix = (role: string) => ['HOST', 'PORT', 'USER', 'PASSWORD', 'DATABASE', 'SSL_CA', 'SSL_REJECT_UNAUTHORIZED']
    .some(key => env[`DETENT_${role}_MYSQL_${key}`] !== undefined);
  const separateDb = sharedPrefix('CONTROL') || sharedPrefix('CLEARINGHOUSE') || sharedPrefix('KILL_SWITCH');
  const controlClient = createRoleMysqlClient('control', env);
  const clearinghouseClient = separateDb ? createRoleMysqlClient('clearinghouse', env) : controlClient;
  const killSwitchClient = separateDb ? createRoleMysqlClient('kill_switch', env) : controlClient;
  const clientsToClose = separateDb ? [clearinghouseClient, killSwitchClient, controlClient] : [controlClient];
  try {
    await migrateDomain(clearinghouseClient, 'clearinghouse');
    await migrateDomain(killSwitchClient, 'effects');
    await migrateDomain(controlClient, 'executor');
  } catch (error) {
    await Promise.allSettled(clientsToClose.map(client => client.close()));
    throw error;
  }
  const relay = new RelayStore(controlClient);
  const ledger = new EffectClearinghouse(clearinghouseClient, ledgerKey, { ownsClient: separateDb });
  const killSwitch = new ShrinkOnlyKillSwitch(killSwitchClient, killSwitchAllowed, { ownsClient: separateDb });
  const artifactStore = env.DETENT_ARTIFACT_DIR?.trim() ? new ArtifactStore(env.DETENT_ARTIFACT_DIR.trim()) : undefined;
  const seals = new Seals(undefined, signingKey, {
    backend: new MysqlSealStore(controlClient),
    artifactStore,
    artifactDomain: env.DETENT_PERMISSION_DOMAIN?.trim() || 'hub',
  });
  let keyring = loadKeyringFromEnv(env);

  async function refreshHubRevision() {
    if (!hubRepoPath) {
      if (!hubManager.active) {
        hubManager.activate(
          await loadHubSnapshotAsync('', EMPTY_REPO_REVISION, rootOwners),
          { authorId: 'system:bootstrap', approverIds: [] },
          () => true,
          { allowUnverifiedInitial: true },
        );
      }
      return;
    }
    const revision = await syncRepoMirrorAsync(hubRepoPath, {
      remoteUrl: hubRemoteUrl,
      ref: env.DETENT_GIT_REF?.trim() || undefined,
      readToken: env.DETENT_GIT_READ_TOKEN?.trim() || env.GITLAB_READ_TOKEN?.trim() || undefined,
      includeRefs: !mr && !!gitSignatureVerifier,
      allowEmpty: true,
    });
    if (hubManager.active?.revision === revision) return;
    const extraSecrets = [...keyring.values()].flatMap(s => s.allSecrets);
    const next = await loadHubSnapshotAsync(hubRepoPath, revision, rootOwners, extraSecrets);
    if (!hubManager.active && next.isBootstrap) {
      const res = hubManager.activate(next, { authorId: 'system:bootstrap', approverIds: [] }, () => true, { allowUnverifiedInitial: true });
      if (!res.ok) throw Error(res.reason);
      return;
    }
    if (!mr && !gitSignatureVerifier) throw Error('MISSING_HUB_APPROVAL_VERIFIER');
    const approval = mr
      ? await resolveGitLabRevisionApproval(mr.client, mr.projectId, revision, mr.botId?.toString())
      : await gitSignatureVerifier!.verify({ repoPath: hubRepoPath, revision,
        rootOwners: hubManager.active?.hub.rootOwners ?? rootOwners, botId: gitlab?.botId?.toString() });
    if (!approval) throw Error('UNVERIFIED_HUB_REVISION');
    const res = hubManager.activate(next, approval, () => true);
    if (!res.ok) throw Error(res.reason);
  }

  await refreshHubRevision();
  const refreshMs = Number(env.DETENT_HUB_REFRESH_MS ?? 30_000);
  let refreshing: Promise<void> | undefined;
  const refreshTimer = refreshMs > 0 && hubRepoPath && hubRemoteUrl
    ? setInterval(() => {
      refreshing ??= refreshHubRevision().catch(err =>
        console.warn('HUB_REFRESH_FAILED', err instanceof Error ? err.message : 'UNKNOWN')).finally(() => { refreshing = undefined; });
    }, refreshMs).unref()
    : undefined;

  const gateway = new RatchetGateway({
    keyring,
    seals,
    ledger,
    killSwitch,
    authority,
    signingKey,
    defaultRootOwners: rootOwners,
    hubRepoIds,
    currentHub: () => hubManager.active?.hub,
    async onAutoApproveBudget(proposal) {
      const sharedThread = env.DETENT_SHARED_THREAD_SESSIONS !== '0';
      const matched = await relay.findCaseByIdentity(caseIdentity(proposal.owner, { sharedThread })) ??
        await relay.findCaseByIdentity(caseIdentity(proposal.owner, { sharedThread: !sharedThread }));
      return isCaseUnattendedBudgetAllowed(matched);
    },
  });

  const server = await createGatewayServer(
    gateway,
    executorToken,
    Number(env.DETENT_EXECUTOR_PORT ?? 3002),
    env.HOST ?? '127.0.0.1',
  ).catch(async error => {
    clearInterval(refreshTimer);
    await refreshing;
    await Promise.allSettled([ledger.close(), killSwitch.close(), controlClient.close()]);
    throw error;
  });

  const reload = () => {
    try {
      const next = loadKeyringFromEnv(env);
      const mutable = keyring as Map<string, ReturnType<typeof loadKeyringFromEnv> extends ReadonlyMap<string, infer V> ? V : never>;
      mutable.clear();
      for (const [k, v] of next) mutable.set(k, v);
      keyring = mutable;
    } catch {
      console.warn('KEYRING_RELOAD_FAILED');
    }
  };
  if (env.DETENT_KEYRING_FILE) process.on('SIGHUP', reload);

  const shutdown = async () => {
    process.off('SIGHUP', reload);
    clearInterval(refreshTimer);
    server.close();
    await refreshing;
    await Promise.allSettled([ledger.close(), killSwitch.close(), controlClient.close()]);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (import.meta.main) main().catch(() => {
  console.error('无法启动执行端，请核对凭据、授权来源、数据库和监听地址。');
  process.exitCode = 1;
});
