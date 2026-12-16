# Detent

Detent turns work in a single GitLab repository into independently verified changes. An Issue can carry several delivery units, one overview note and focused discussions. GitLab pipelines, Runners, schedules and resource groups handle execution and concurrency. Merging code, starting a job and authorizing a real effect are separate decisions.

## Engine and Collaborative Hub repositories

This **Detent Engine Repo** contains the platform source, tests and OCI image builds. A standalone **Collaborative Hub Repo** hosts Issues, MRs, `trust/` contracts and optional `skills/`, `knowledge/`, `solutions/` and `evaluations/` with zero engine source. Application code stays in its own repositories.

Copy [the Hub CI template](templates/hub/.gitlab-ci.yml) to the Hub root as `.gitlab-ci.yml`. Set `DETENT_PROTECTED_RUNNER_IMAGE` to a pinned digest of the [protected Runner image](docker/protected-runner.Dockerfile). Cover `/trust/` and `/.gitlab-ci.yml` in `.gitlab/CODEOWNERS`, provide at least one resource owner contract and initialize `trust/authorization/standing-grants.yml` with `standingGrants: []` if needed.

From the engine checkout, run [`node scripts/verify-hub-repo.ts <hub-dir>`](scripts/verify-hub-repo.ts). Hub CI runs the compiled verifier on MRs and default-branch pushes. Protected jobs verify the frozen files under `/opt/detent-runner` and never install dependencies from the Hub.

## Six packages

| Package | Responsibility |
| --- | --- |
| [gitlab](gitlab/src) | Webhook identity, audience checks, projections, approval bindings, protected jobs and candidate MR checks |
| [runtime](runtime/src) | Stock DeepSeek Harness (DSH), hot chat and isolated labs, scoped MCP access, separate sessions and compact precedent indexes |
| [verification](verification/src) | Independent owner observations, six-dimensional differences, seven checks, mutation tests and approval cards |
| [effects](effects/src) | Seven effect families, owner contracts, grants, protected execution and shrink-only target controls |
| [clearinghouse](clearinghouse/src) | Passive MySQL 8 ledger for atomic budgets, fenced attempts, receipts, exceptions and fixed-size signed checkpoints |
| [solutions/release](solutions/release) | Deterministic container canaries using immutable artifact publication and bounded pointer switches |

## Local checks

Use Node `^24.22.3 || >=26.13.1` and the locked dependencies. Run from the repository root.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run build
```

`check` runs TypeScript, Knip, architecture guards and Vitest. The MySQL integration tests require a test account that can create and drop isolated `detent_test_*` databases. The offline DSH tests need loopback sockets. The macOS lab uses `sandbox-exec`. Linux labs require a provisioned isolation driver and image. The separate live [#323 → #324 experiment](scripts/run-live-open-delivery.ts) uses real model access and an isolated workspace.

```sh
npm run bench:live
```

The benchmark runs both scenarios by default. Set `DETENT_LIVE_ONLY` to `323` or `324` for a single scenario. Standalone `324` leaves reuse unevaluated. The report and detailed trace are separate files outside Git, written with mode `0600`. The trace contains scrubbed session details, including reasoning. See [.env.example](.env.example) for paths and optional host recovery. Only a verified, settled change with a valid agent archive earns archival credit.

## Control plane

GitLab CE and EE use the [engine CI configuration](.gitlab-ci.yml) for this repository. Protected jobs in both repositories set `artifacts.access: none`. On the unprotected `detent-ci` Runner, mount a dedicated npm cache at `/var/cache/detent-ci-npm` and set `NPM_CONFIG_CACHE` there. Keep it separate from every protected cache. `verify-default` uses `npm ci --prefer-offline`, four Vitest workers by default and monotonic timings for each install, check and build step.

The CLI writes single-line JSON diagnostics to stderr for delivery errors, turns, sessions and DSH phases. Set `DETENT_TELEMETRY=1` to include runtime metrics without an `onTiming` callback, including MCP calls. Durations use a monotonic clock in milliseconds. Records contain UTC timestamps and allowlisted codes, with `INTERNAL_ERROR` for unknown failures. Keep prompts, reasoning, arguments, raw errors and credentials out of these records.

Configure a private `.env` from [.env.example](.env.example). Give `GITLAB_WEBHOOK_TOKEN`, `DETENT_CALLBACK_SECRET` and `BOT_TURN_KEY` distinct values. Configure separate GitLab credentials. Choose `hot-chat` or `lab` with `DETENT_MODE`. The lowercase `provider` and `model` settings route DSH inference.

`DETENT_CONTROL_PROVIDER` points to a trusted module whose default export is a [provider object or factory](gitlab/src/server.ts). It can supply approval evidence, batch resolution and pipeline projections. The CLI uses `BOT_MCP_URL` by default. An optional `prepareTurn` supplies the MCP endpoint and extra read-only paths under the session lease. Its `finalize` hook can return a `TurnOutcome` with a summary and status. Strings and omitted statuses mean `done`. Both `waiting_approval` and `deploying` keep the discussion open. The CLI calls the turn’s `close` on exit and the provider’s `close` after draining deliveries.

[Turn-scoped MCP](runtime/src/mcp-server.ts) binds to loopback on a dynamic port by default. Use `listen.host` and `listen.port` for the bind address and `listen.publicUrl` for the full endpoint reachable through a proxy. Hot chat exposes only `read_task_context`. Only labs require a verifier, gateway and clearinghouse.

Use `npm run db:migrate -- --role <role> --domain <domain>` with migration credentials for the target MySQL 8 database. Apply both the [GitLab](gitlab/migrations) and [runtime](runtime/migrations) domains to the shared control database before starting replicas.

```sh
npm run db:migrate -- --role control --domain gitlab
npm run db:migrate -- --role control --domain runtime
npm run start:detent
```

The server listens on `HOST` and `PORT` (defaults `0.0.0.0:3000`). GitLab sends Issue, Note, Pipeline and Deployment events to `POST /webhooks/gitlab`. Signed receipt callbacks use `POST /callbacks/reconcile`. Liveness is available at `GET /healthz`.

Each replica checks the inbox at startup and every 15 seconds for unclaimed queues and expired leases. A takeover replays the claimed prefix before later events, even when no new webhook arrives. Shutdown stops the scan and drains deliveries. For overview writes, the CLI uses a database-scoped MySQL advisory lock from the `control` pool. It rereads, merges and publishes the Note under one lock per project and Issue. A trusted provider can override `serializeIssue`.

The runtime needs only disposable local scratch space. Each turn shares one domain lease between MCP and DSH. Heartbeats update only `runtime_domains`. Changed native Zstd logs flush once at turn end to `runtime_sessions`, retaining the original project segment for cross-Pod resume. To encrypt logs, set the same 64-hex-character `DETENT_SESSION_ENCRYPTION_KEY` on every replica. Keep this key and all MySQL credentials out of workers.

[Protected jobs](.gitlab-ci.yml) use purpose-specific OIDC tokens and a Runner-owned [provider](gitlab/src/dispatcher.ts) at `/etc/detent/runner.mjs`. The provider supplies trusted facts, a migrated MySQL 8 ledger with a persistent signing key of at least 32 bytes, and scoped target adapters. Keep these out of candidate workspaces. The [owner contracts](trust/resource-owners), [standing rules](trust/authorization/standing-grants.yml) and [knowledge records](knowledge/constraints.yml) are examples requiring owner configuration.

## Standalone P0 protection

Run the [shrink-only service](effects/src/kill-switch-server.ts) at the target with only `DETENT_STORAGE_PROFILE`, `DETENT_KILL_SWITCH_MYSQL_*`, a dedicated `DETENT_KILL_SWITCH_SECRET` and a scope-to-action allowlist in `DETENT_SHRINK_ACTIONS`. Apply the [effects migration](effects/migrations) with migration credentials. The service account needs only `SELECT` and `INSERT` on `protections`.

```sh
npm run db:migrate -- --role kill_switch --domain effects
npm run start:kill-switch
```

The service exposes `GET /healthz` and `POST /callbacks/kill-switch`. Sign the exact JSON bytes (up to 64 KiB) with HMAC-SHA256 and send the hex digest in `x-detent-signature`, optionally prefixed with `sha256=`. The body contains `resourceScope`, `action` and an optional UUID `requestId`. Reuse that ID for retries to receive the same protection epoch. The control plane mounts this callback only when configured with its own copy of `DETENT_KILL_SWITCH_SECRET` and the target settings.

## Kubernetes images

Build the [service image](docker/detent.Dockerfile) and the [isolated lab image](docker/dsh-lab.Dockerfile) from the repository root. Both default to `node:24-slim`. Pass `--build-arg NODE_BASE_IMAGE=node:26.15.0` to use that cached base for all stages.

```sh
docker build -f docker/detent.Dockerfile -t detent:local .
docker build -f docker/dsh-lab.Dockerfile -t detent-dsh:0.2.3-alpha.4 .
```

Both images default to `node`. Each service build stage freezes its own dependencies, compiled code or static assets. The final stage changes permissions only on the `/app` directory itself. The lab freezes `/opt/dsh` in its install layer. Provide writable scratch space at `/tmp` and separate role credentials for each workload.

| Workload | Command in the service image |
| --- | --- |
| Control plane (default) | `node dist/gitlab/src/server.js` |
| Standalone P0 | `node dist/effects/src/kill-switch-server.js` |
| Migration Job or init container | `node dist/scripts/apply-migrations.js --role <role> --domain <domain>` |

P0 listens on `HOST`. It uses `DETENT_KILL_SWITCH_PORT` first, then `PORT`, and defaults to `3001` when both are unset. The image sets `PORT=3000`. Set `DETENT_KILL_SWITCH_PORT=3001` on the P0 workload to use port 3001.

For Linux labs, provision a rootless Docker daemon and CLI on the launcher, preload the lab image, and set `DETENT_LINUX_DOCKER_BIN` and `DETENT_LINUX_DSH_IMAGE` to match. Set `DETENT_LINUX_PROXY_NETWORK` to an internal network for the MCP and inference proxies. The default is isolated networking (`none`).

## Reuse and release

MySQL `liquid_artifacts` stores immutable scripts and evidence up to 512 KiB each. Audience-filtered lists read only IDs and compact indexes up to 2048 bytes. Labs receive authorized files in a temporary read-only directory. Gel and crystal solutions require a human-reviewed manifest with an owner, value rationale, TTL and paired [evaluations](evaluations). The protected provider passes the complete revision and referenced regular blobs to [evaluateEvolutionMr](gitlab/src/evolution-gate.ts) and returns its `allowed` decision. Lifecycle audits revoke automatic recommendation on expiry or drift and preserve evidence. **Maturity grants no production authority.**

The release plugin builds an `EffectBatch` from trusted build and pre-production evidence, the dependency graph, SQL diff and current baseline. For execution the protected caller passes `JumpServerAdapter.executionContract(owner)` to the gateway before reservation. The adapter also supports independent reconciliation during a freeze. DDL requires T4 review, with explicit acceptance for destructive changes. Each canary increase needs fresh evidence. A failed probe calls for a target-side hold and a restore capability pinned to the approved anchor.

`HttpJumpServerTransport.execute` returns the submission receipt immediately by default. For asynchronous jobs, set `settleWaitMs` (0–120000) and `pollIntervalMs` (100–10000, default 1000). The gateway independently verifies the effect after polling ends.

See the [design principles](design.md), [development rules](AGENTS.md), [architecture](docs/CORE.md) and [acceptance matrix](docs/MVP.md).
