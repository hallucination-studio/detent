# Install Detent with your coding agent

Run this procedure from the repository root with your coding agent. Docker Engine and Compose v2 or later run the whole installation, including bootstrap. Keep shell tracing off. Read credentials from the user's local environment or secret manager. Keep their values out of chat, command arguments, logs, and Git.

## 1. Collect the installation parameters

| Input | Requirement | Values |
| --- | --- | --- |
| GitLab access | Required | `GITLAB_BASE_URL` reachable **from Detent**, plus `GITLAB_ADMIN_TOKEN` to provision a bot and PAT, or `GITLAB_TOKEN` for an existing dedicated bot. The latter needs `api`, `read_repository`, and `write_repository` scopes, permission to provision the Hub, Maintainer access to manage project hooks, and sufficient group access to manage any requested memberships. |
| Webhook callback | Required | `DETENT_PUBLIC_URL` reachable **from GitLab**, e.g. `https://detent.example.com`. Use the service base URL. Bootstrap appends `/webhooks/gitlab`. |
| Target repositories | Required | `DETENT_TARGET_GROUPS` or `DETENT_TARGET_PROJECTS`, or both. Each accepts comma-separated paths or numeric IDs. Groups must exist. Group discovery uses GitLab’s active project list, including subgroups and projects shared with the group. An explicit missing project path requests creation. |
| Model access | Required | `AGENT_API_KEY`. Optionally set `AGENT_BASE_URL` for a Messages-compatible gateway and `AGENT_MODEL` for a model available to this key. |
| Remote inspection verification | Required for read-only host commands | `JEV_PROVIDER=bailian` with `JEV_BASE_URL` and `JEV_API_KEY`, or `JEV_PROVIDER=typesafe` with `JEV_API_KEY`. Set `JEV_MODEL` if needed. Default is off. |
| JumpServer | Optional | Set `jumpserver.base_url` in the Hub and `DETENT_SECRET_JMS_AK_ID` and `DETENT_SECRET_JMS_AK_SECRET` in the service environment. |

Create a mode-0600 `.env` if absent (`umask 077 && touch .env && chmod 600 .env`). Populate it locally with the supplied **runtime** values from the table, plus `MYSQL_HOST=mysql`. For a fresh MySQL volume, generate a random hex `MYSQL_PASSWORD` and save it here before starting MySQL. On reruns reuse the existing file, database settings, bot PAT, Hub ID and webhook secret. Use Compose-compatible dotenv quoting for credentials. The example file documents supported keys and contains placeholder credentials. [Environment reference](./.env.example)

Export the **install-only** inputs in the agent's shell: `GITLAB_ADMIN_TOKEN` if supplied, the target selectors, and optionally `DETENT_HUB_PROJECT` (default `ai/workspace-hub`). Keep them available for subsequent provisioning runs. If using an existing Hub, set `GITLAB_HUB_PROJECT_ID` in `.env`. Check for stale shell overrides of `PORT` and `MYSQL_*` before running Compose.

When upgrading an existing installation, transfer the model settings to `AGENT_API_KEY`, `AGENT_BASE_URL`, `AGENT_MODEL` and `AGENT_MAX_TURNS` before running bootstrap. Use `AGENTS.md` for Hub instructions. Existing Hubs can keep `AGENT.md` until they migrate. Move custom procedures to `skills/<name>/SKILL.md` with a name and description. Status labels use the `detent::` prefix. Startup migrates the MySQL session ID column in place.

## 2. Run preflight checks

Run `docker compose version`, `docker compose config --quiet`, then `docker compose build detent`. Use quiet config validation because the expanded Compose configuration contains credentials.

Check GitLab identity from the Detent container. Before provisioning, also send a one-token Messages request from this container using the default runtime bridge’s preflight. [`@detent/claude-code-bridge` preflight](./packages/claude-code-bridge/README.md#model-access-preflight)

```sh
docker compose run --rm --no-deps -T -e GITLAB_ADMIN_TOKEN detent node --input-type=module <<'JS'
const e = process.env;
async function probe(name, url, options) {
  const r = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) });
  console.log(name, r.status);
  if (!r.ok) process.exit(1);
}
await probe('GitLab identity', e.GITLAB_BASE_URL.replace(/\/$/, '') + '/api/v4/user', {
  headers: { 'PRIVATE-TOKEN': e.GITLAB_ADMIN_TOKEN || e.GITLAB_TOKEN }
});
JS
```

Check the return route **from the GitLab host or container that delivers webhooks**. Inside a GitLab container, `127.0.0.1` points to GitLab itself. Configure DNS, proxy routing and GitLab outbound webhook permissions for the intended destination. For GitLab on the Docker host, Detent can reach a host service via `host.docker.internal`.

If Detent is already running, request `<DETENT_PUBLIC_URL>/healthz` from GitLab and require HTTP 200. On a fresh install, start this temporary responder on Detent's published port, then request the same URL from GitLab and check for the exact body `detent-preflight`. Stop the probe with `docker stop "$probe_id"` immediately after the check, including on failure. If the GitLab-side probe requires operator access, record that check as pending until the operator verifies it.

```sh
probe_id=$(docker compose run -d --rm --service-ports --no-deps detent node -e \
  "require('node:http').createServer((q,r)=>r.end('detent-preflight')).listen(process.env.PORT||3000,'0.0.0.0')")
# Run in the GitLab network context with the actual public base URL:
# curl --fail --silent --show-error --max-time 10 "${DETENT_PUBLIC_URL%/}/healthz"
```

## 3. Start MySQL and wait for health

```sh
docker compose up -d mysql
docker compose up -d --wait --wait-timeout 180 mysql
```

Continue on success. The named volume `mysql_data` retains database state. Existing volumes require their original database credentials.

For an existing database, drain workers and finish or publish pending candidate branches before the upgrade. Back up the database and apply the current schema offline, preserving inbox, lease, approval, watch and execution records. The service initializes fresh tables using their current definitions. Size MySQL `max_allowed_packet` for the largest worktree patch you intend to restore.

## 4. Bootstrap GitLab

Run once at a time. Mount the checkout directory so bootstrap can atomically replace the host's `.env`. Running as the host UID preserves ownership of the mode-0600 output. Node 22 in the image runs the TypeScript script directly.

```sh
docker compose run --rm --no-deps -T \
  --user "$(id -u):$(id -g)" -v "$PWD:/install" -w /install \
  -e GITLAB_ADMIN_TOKEN -e DETENT_TARGET_GROUPS -e DETENT_TARGET_PROJECTS -e DETENT_HUB_PROJECT \
  -e MYSQL_HOST=mysql detent node /app/scripts/bootstrap.ts --welcome-issue --env-out .env
```

With an admin token, bootstrap creates or opens the Hub and grants `@detent-bot` Owner (50) on that project. With only the bot PAT, grant the bot effective Maintainer (40) or Owner (50) access to the Hub first. Bootstrap uses the bot PAT to seed Hub files, create labels, configure the Hub webhook, and post the optional welcome Issue. It grants Developer (30) on target business projects and groups, preserving any higher existing access.

Bootstrap prints the bot username and each configured project. Repeat this step with the same file and selectors to pick up new group projects. The welcome option creates a bot-authored Issue only in an empty Hub, counting both open and closed Issues. Ordinary bootstrap runs leave Issues alone unless `--welcome-issue` or `DETENT_WELCOME_ISSUE=true` is supplied.

## 5. Start Detent and verify the handoff

For Linux workers that run coding turns, configure the [Bash sandbox](#local-bash-sandbox) when starting the service.

```sh
docker compose up -d detent
docker compose up -d --wait --wait-timeout 180 detent
```

From GitLab, request `<DETENT_PUBLIC_URL>/healthz` again. Require HTTP **200** and JSON with `ok: true`. Then run this read-only check with the runtime bot PAT. For a fresh Hub, require the exact Welcome Issue title and bot author. For a previously occupied Hub, report a skipped Welcome Issue if it was never created.

```sh
docker compose exec -T detent node --input-type=module <<'JS'
const e = process.env;
async function get(path) {
  const r = await fetch(e.GITLAB_BASE_URL + '/api/v4' + path, {
    headers: { 'PRIVATE-TOKEN': e.GITLAB_TOKEN }, redirect: 'error', signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw Error('GitLab HTTP ' + r.status);
  return r.json();
}
const bot = await get('/user');
const hub = await get('/projects/' + e.GITLAB_HUB_PROJECT_ID);
const title = '🎉 Detent 已就绪 — 1 分钟上手与接入自检';
const issues = await get('/projects/' + hub.id + '/issues?' + new URLSearchParams({
  search: title, in: 'title', author_id: String(bot.id)
}));
const welcome = issues.find(i => i.title === title && i.author.id === bot.id);
console.log('Hub', hub.web_url, 'Bot', '@' + bot.username);
console.log(welcome ? 'Welcome ' + welcome.web_url : 'Welcome Issue absent');
JS
```

Give the user the verified Hub URL, bot `@username`, Welcome Issue link or skip reason, and health result. Redact all secrets. Finish with three lines of usage guidance:

1. Open a Hub Issue, select a template, and name the target repository and task.
2. Comment `/status` to see progress. React 👍 or 👎 on the approval card to approve or reject.
3. Assign an open target MR to the bot for review and CI follow-up.

### Hub capability configuration

Bootstrap installs `capabilities.json` on the Hub default branch. Keep secret values in the service environment. For example, name an MCP credential `DETENT_SECRET_CUSTOM_MCP_TOKEN` and set the Hub header to `"Authorization": "Bearer ${secret:CUSTOM_MCP_TOKEN}"`. Bootstrap preserves named vault entries when it rewrites its private output file. Environment changes take effect when the service starts.

Commit capability changes to the Hub default branch and send `/help` on a Hub Issue to check readiness. An empty `jumpserver.base_url` disables the capability. For inspection and Job Center execution, use one AccessKey in the Hub template’s `auth` object. Set `access_key_id` to `$secret:JMS_AK_ID` and `access_key_secret` to `$secret:JMS_AK_SECRET`. The parent process enforces read-only command checks and requires a matching merged MR SHA and production approval for Ansible. Legacy environment-only deployments may still configure role credentials separately.

For jobs and Jev-assessed inspection, a workflow’s `account` takes precedence over the Hub’s `default_account`. With both unset or empty, Detent uses each asset’s first active authorized account in JumpServer order, skipping names that start with `@`. Ansible requires one account for the entire job. If the first accounts differ, specify a common `account` or submit one job per group. Set `koko_host` to run inspection commands through KoKo with up to eight concurrent assets. Each asset uses its authorized account alias to obtain a temporary connection token. `koko_port` defaults to 2222. Set `koko_host_key` to a SHA256 fingerprint or base64 public key to verify the server. Without a KoKo host, inspections use Job Center adhoc groups.

During an upgrade, remove `SAFE_BASH_PREFIXES`, `JUMPSERVER_BLOCKED_COMMANDS` and the Hub’s `blocked_commands` setting. Jev assesses each inspection command when enabled. Set `JUMPSERVER_READONLY_ACCOUNT` to a restricted account for verified inspection. An inspect request requires a verified read-only verdict. Remote changes require a human approval card. Detent verifies that account on each asset.

### Optional DingTalk notifications

Bootstrap seeds the Hub with [notify.json](examples/hub-workspace/notify.json) and [users.json](examples/hub-workspace/users.json). Import the [interactive card template](packages/notify/templates/dingtalk-card.json) into your DingTalk application. Set the application ID, secret, and card template ID in the Delivery service environment using the names in [.env.example](.env.example). For the signed alert webhook, also supply its URL and signing secret.

Replace the example group conversation IDs in the Hub with DingTalk `openConversationId` values. Send `/whoami` to the bot in a direct message and bind the returned user ID to the corresponding GitLab user in `users.json`. The example sends approvals by direct message, copies MR approvals to the project group, and sends alerts to the group and signed webhook. Hubs without `notify.json` can use the environment-only application settings in `.env.example`.

## Local Bash sandbox

Local Bash runs inside bubblewrap on Linux and the SDK Seatbelt sandbox on macOS. Linux needs permission to create user and mount namespaces and mount a private procfs. Build in a checked-out worktree or use the turn scratch directory. Each Linux turn with Bash enabled probes the installed wrapper before contacting the model. A failed probe stops the turn. Verify that /usr/bin/bwrap is installed and that the host kernel, seccomp and LSM allow unprivileged user namespaces and a private procfs.

Docker's default security profile can prevent bubblewrap from starting. For a dedicated Linux worker that supports nested user namespaces, use the optional Compose override. Set `DETENT_BWRAP_SECCOMP` to an approved host-side profile based on your Docker Engine's default seccomp policy. The profile must permit bubblewrap's namespace and mount operations (`clone`, `unshare`, `mount`, `umount2`, `pivot_root` and `sethostname`). The override runs Detent as `node`, drops all process capabilities, keeps the root filesystem read-only, and lets bubblewrap mount a fresh procfs for each shell. The host LSM must also permit these unprivileged mounts.

```sh
DETENT_BWRAP_SECCOMP=/etc/docker/detent-seccomp.json docker compose -f docker-compose.yml -f docker-compose.bwrap.yml up -d --build detent
```
