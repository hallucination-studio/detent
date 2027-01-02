# Detent

Detent is a minimal `hub`-driven **GitLab + DSH (`@deepseek-ai/dsh*` `0.4.0-rc.2`)** multi-agent execution framework. The Pod runtime (`src/`, ~1,488 LOC across 20 files) mounts `@deepseek-ai/dsh-host-webserver`, `@deepseek-ai/dsh-im` (with a thin multi-project GitLab Satori `Adapter`), and 4-table MySQL 8 `storageDomain` + `sessionPersistence`, while **all Agents, wildcard webhook subscriptions, prompts, and `SKILL.md`s live inside the protected `hub` repository**. See [DESIGN.md](DESIGN.md) for the full architecture and runtime guarantees.

## Build and verify locally

Use Node `^24.22.3` or `>=26.13.1` and install pinned dependencies with `npm ci`.

```sh
npm run check
```

This typechecks (`src`, `e2e`, `test`), builds the service and CLI, and runs the test suite. Point `TEST_MYSQL_HOST` (and optional `TEST_MYSQL_PORT`, `TEST_MYSQL_USER`, `TEST_MYSQL_PASSWORD_FILE`) at a disposable **MySQL 8** server to run the full live MySQL 8 integration and SOP suites:

```sh
TEST_MYSQL_HOST=127.0.0.1 TEST_MYSQL_PORT=32771 TEST_MYSQL_USER=root npm run check
```

## Run the Pod framework

Pass credentials and webhook settings straight into the Pod (zero random token-derivation ceremony or per-project secret map files):

```sh
export DETENT_GITLAB_ORIGIN=https://git.example.invalid
export DETENT_HUB_PROJECT_ID=1
export DETENT_HUB_REF=main
export DETENT_TOKENS=/run/secrets/detent-tokens.json   # or inline JSON: '{"admin":"...","bot":"..."}'
export DETENT_WEBHOOK_URL=https://detent.example.invalid/hooks/gitlab
export DETENT_WEBHOOK_SECRET=your-fixed-webhook-secret
export DETENT_HOST=127.0.0.1   # or concrete Pod interface IP (e.g. Kubernetes status.podIP)
export DETENT_PORT=8080
export DETENT_MYSQL_HOST=127.0.0.1
export DETENT_MYSQL_PASSWORD_FILE=/run/secrets/detent-mysql-password
export DETENT_TLS_PROXY=1
```

- **`DETENT_TOKENS`**: JSON object (or absolute path to a JSON file) mapping dedicated bot service token names (such as `admin` and `bot`) to GitLab tokens. Use dedicated bot accounts (provisioned with `skip_confirmation: true` so GitLab CI pipelines are permitted) separate from human operator accounts, since startup discovers each configured bot account's numeric `userId` via `GET /api/v4/user` to suppress bot self-echoes automatically.
- **`DETENT_WEBHOOK_URL`, `DETENT_WEBHOOK_SECRET` & `DETENT_HOST`**: All Project Hooks and Group Hooks point to `POST /hooks/gitlab` using `DETENT_WEBHOOK_SECRET` (`DETENT_HOST` defaults to `127.0.0.1`; pass a concrete interface IP such as Kubernetes `status.podIP` when binding a Pod network interface directly, as `@deepseek-ai/dsh-host-webserver` forbids wildcard `0.0.0.0`/`::`). On self-hosted GitLab targeting private-network or container webhook hosts, add the Detent webhook host to GitLab's `outbound_local_requests_whitelist`. When `admin` token and `DETENT_WEBHOOK_URL` are configured, startup idempotently ensures `hub` itself has the Detent webhook attached on GitLab (and if `hub` is empty on Day 0, exposes a bootstrap `@detent-admin` agent to initialize `hub`).

Model configuration defaults to `deepseek-official` (`deepseek-v4-pro`, `https://api.deepseek.com/anthropic`, credential reference `DETENT_MODEL_API_KEY_ENV` defaulting to `DEEPSEEK_API_KEY`).

```sh
npm run build
npm start
```

## Define Agents and workflows in `hub`

Detent's kernel (`src/`) contains **zero** hardcoded business logic. Every Agent is loaded dynamically from `agents/<agentId>/agent.yaml` (with optional `PROMPT.md`, `skills/<name>/SKILL.md`, and `shared/skills/<name>/SKILL.md`) on the protected `hub` branch, using **drain-before-swap** hot-reloading so in-flight turns finish posting their replies before a changed Agent swaps to its new revision.

```yaml
# agents/admin/agent.yaml — GitLab administration & hub management (hub Maintainers+ only)
token: admin
mention: "@detent-admin"
priority: 100
projects: ["*"]
rules:
  - events: [issue, note]
    actions: [open, create]
    task: Load administer and carry out the hub maintainer's request.
---
# agents/mr-worker/agent.yaml — Wildcard multi-project coding, CI repair & MR auto-merge
token: bot
mention: "@mr-worker"
priority: 10
projects: ["services/*"]
rules:
  - events: [issue, note]
    actions: [open, create]
    task: Load deliver. Implement the request with tests and CI, then register native auto-merge.
  - events: [merge_request]
    actions: [open, reopen, update, approved]
    task: Load deliver. Check eligibility and register native auto-merge at the current SHA.
  - events: [pipeline]
    statuses: [failed, success]
    route: mr
    task: Load deliver. Repair failures or retry the merge on a successful pipeline.
```

- **Wildcard & priority routing**: `projects`, `events`, `refs`, `targets`, `actions`, and `statuses` support `*` wildcards (spanning `/`). Explicit `@mention` routes directly to that Agent; unmentioned machine events route to the highest-`priority` matching Agent. Both GitLab Project Hooks and Group Hooks work seamlessly on `/hooks/gitlab`.
- **Generic `gitlab_api` tool**: Each non-`status_only` Agent receives `gitlab_api({ method, path, query?, body? })` bound to its configured token (`admin` or `bot`) against `/api/v4`—so `admin` can freely create/block users, create/archive projects, configure branch protections & approval rules, attach project or group webhooks (omitting `url` and `token` auto-fills `DETENT_WEBHOOK_URL` and `DETENT_WEBHOOK_SECRET`), and update `hub`, while business Agents create MRs, lint/fix `.gitlab-ci.yml`, register native `auto_merge: true`, and coordinate CI actuator repositories within their GitLab account's native permissions.
- **Attested `observe` & confidential `status_only`**: Agents declaring `observations` can call `observe` to verify Protected CI JSON artifacts (`pass | fail | unknown | suppressed`); setting `output: { mode: status_only, observation, template }` withholds `gitlab_api` from that confidential agent and renders strictly from verified `observe` status.

See [`examples/hub/agents`](examples/hub/agents) and [`examples/repos`](examples/repos) for complete reference Agents:
- **`admin`**: User creation/blocking, project creation/archiving, branch/approval governance, project & group webhook wiring, and `hub` management.
- **`mr-worker`**: Wildcard multi-project issue-to-MR delivery, CI self-repair, and native GitLab MR auto-merge (`auto_merge: true` + green pipeline fallback).
- **`order-sop`**: Multi-repo delivery SOP across `order_api`, `order_helm` (with `ci/verify.py`), and `order_ansible`.
- **`quota-ledger` & `quota-fix`**: Confidential `status_only` SQL audit reporting + Go release/rollback repair workflow.
- **`detent`**: Self-hosting + `ops_jumpserver` universal SSH CI actuator workflow.

## Dev CLI

With `DETENT_MODE=dev` against a running local service:

```sh
npm run detent -- dev trigger --project 17:services/example --thread issue:4
npm run detent -- dev replay ./fixture.json
npm run detent -- dev inspect <delivery-key>
```
