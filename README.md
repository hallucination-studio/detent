# Detent

Detent turns work in a single GitLab repository into independently verified changes. An Issue can carry several delivery units, one overview note and focused discussions. GitLab pipelines, Runners, schedules and resource groups handle execution and concurrency. Merging code, starting a job and authorizing a real effect are separate decisions.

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

Configure a private `.env` from [.env.example](.env.example). Configure separate GitLab credentials, four distinct signing or webhook secrets and a turn-authenticated MCP endpoint. The optional trusted control provider supplies current approval evidence, batch resolution and pipeline projections. Choose `hot-chat` or `lab` with `DETENT_MODE`. The lowercase `provider` and `model` settings route DSH inference.

Before startup, apply the [GitLab](gitlab/migrations) and [runtime](runtime/migrations) migrations to the MySQL 8 control database through [storage](storage/src/migrations.ts). Use separate role credentials in production. The runtime needs only disposable local scratch space. Each turn shares one domain lease between MCP and DSH. Heartbeats update only `runtime_domains`. Changed native Zstd logs flush once at turn end to `runtime_sessions`, retaining the original project segment for cross-Pod resume. To encrypt logs, set the same 64-hex-character `DETENT_SESSION_ENCRYPTION_KEY` on every replica. Keep this key and all MySQL credentials out of workers.

```sh
npm run start:detent
```

GitLab sends Issue, Note, Pipeline and Deployment events to `POST /webhooks/gitlab`. Signed callbacks use `POST /callbacks/reconcile` and `POST /callbacks/kill-switch`. Liveness is available at `GET /healthz`.

[Protected jobs](.gitlab-ci.yml) use purpose-specific OIDC tokens and a Runner-owned [provider](gitlab/src/dispatcher.ts) at `/etc/detent/runner.mjs`. The provider supplies trusted facts, a migrated MySQL 8 ledger with a persistent signing key of at least 32 bytes, and scoped target adapters. Keep these out of candidate workspaces. The [owner contracts](trust/resource-owners), [standing rules](trust/authorization/standing-grants.yml) and [knowledge records](knowledge/constraints.yml) are examples requiring owner configuration.

## Reuse and release

MySQL `liquid_artifacts` stores immutable scripts and evidence up to 512 KiB each. Audience-filtered lists read only IDs and compact indexes up to 2048 bytes. Labs receive authorized files in a temporary read-only directory. Gel and crystal solutions require a human-reviewed manifest with an owner, value rationale, TTL and paired [evaluations](evaluations). The protected provider passes the complete revision and referenced regular blobs to [evaluateEvolutionMr](gitlab/src/evolution-gate.ts) and returns its `allowed` decision. Lifecycle audits revoke automatic recommendation on expiry or drift and preserve evidence. **Maturity grants no production authority.**

The release plugin builds an `EffectBatch` from trusted build and pre-production evidence, the dependency graph, SQL diff and current baseline. For execution the protected caller passes `JumpServerAdapter.executionContract(owner)` to the gateway before reservation. The adapter also supports independent reconciliation during a freeze. DDL requires T4 review, with explicit acceptance for destructive changes. Each canary increase needs fresh evidence. A failed probe calls for a target-side hold and a restore capability pinned to the approved anchor.

See the [design principles](design.md), [development rules](AGENTS.md), [architecture](docs/CORE.md) and [acceptance matrix](docs/MVP.md).
