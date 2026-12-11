# Detent

Detent uses a GitLab Issue as the work surface for releases, approvals, verification and retrospectives. Each Issue has a persistent DeepSeek Harness session. A protected GitLab child pipeline owns deployment, canary monitoring and rollback.

## Run locally

Use Node `^24.22.3 || >=26.13.1`. The Bot uses built-in SQLite with FTS5. Install the locked dependencies and run the repository checks from the root.

```sh
npm ci
npm run check
npm run build
npm run sop:verify -- sop/services/orders.sop.yml
npm run sop:compile -- sop/services/orders.sop.yml
```

The tests start loopback services, including a model endpoint that captures the tools advertised by the real DSH SDK. The vertical fixture follows Issues #320, #321 and #322 through MCP, signed callbacks, scoped Lesson recall and SOP review.

## Bot service

Configure the root `.env` using [.env.example](.env.example), then run `npm run start:bot`. Node loads the file at startup. The lowercase `provider` and `model` fields go directly to DSH. Use `deepseek-official` for DeepSeek Messages or `openai-compatible` for the SDK’s native `openai-completions` adapter. For the latter, set `DEEPSEEK_BASE_URL` to the gateway base (including its API prefix, such as `/compatible-mode/v1`), `model` to the gateway’s model ID, and `DEEPSEEK_API_KEY` to its token. The adapter appends `/chat/completions`. Restart the Bot after changing the model. New turns use those settings even when resuming an existing Issue.

Send GitLab Issue, Note, Merge Request, Pipeline, Job and Deployment webhooks to `POST /webhooks/gitlab`. The worker uses `POST /mcp`. Protected verification jobs send signed JSON to `POST /callbacks/verification`. Only failed, canceled and manual pipeline or job states wake the worker. Each wakeup includes up to five failed, canceled or manual jobs. Failed and canceled jobs carry up to 4,000 characters of redacted trace each. Deployment and environment events also refresh the baseline. Plain replies await user input. A successful verification retrospective marks the Issue `bot::done`. Liveness is available at `GET /healthz`.

Give the collaboration account Issue, note and emoji access. Use a separate read-only API credential for identity, membership, release artifacts and native freeze periods. The MR account needs candidate-branch write access in the experience repository. A pipeline trigger token starts typed-input pipelines on the protected default branch. Keep protected deployment, monitoring and JumpServer credentials in CI.

Each worker reads `AGENTS.md`, `constitution/`, `sop/`, `policy/` and `skills/` from the published rules through links in its Issue worktree. DSH exposes read-only file tools, skills, native subagents, session planning (`todo_write`) and the delivery MCP tools. MCP resource discovery is disabled.

A root supervisor assigns each Issue a UID from the reserved worker range and the configured worker GID. With a configured UID range, an unprivileged Linux supervisor requires `BOT_ALLOW_UNPRIVILEGED_DEV=1` to share its account for local development. An unprivileged macOS supervisor uses its own account. Each worktree and session home has mode `0700`, and workers receive an explicit environment allowlist.

## Release and review

- The source project supplies successful default-branch jobs named `build_and_attest` and `staging_verify`. Their artifacts are `detent/build.json` and `detent/staging.json`, containing `service`, `git_sha` and `image_digest`. Staging also supplies `environment: staging` and `green: true`. The CAS anchor comes from the latest successful default-branch deployment to the service’s production environment. Before its first production deployment, dev and staging use their own environment’s successful default-branch SHA, or the requested SHA on a cold start.
- The Bot binds an Issue approval to the hash printed on the release card. The CI job independently checks the card, GitLab evidence, actual approver identities and current baseline. On EE, protect `orders/prod`; on CE, lock the protected default branch to Maintainers or higher, disable force pushes, and run the manual job on a protected runner with independent actor verification against `policy/approvers.yml`. The same resource-group job holds the deployment lock during rollout, observation and rollback.
- Configure real owners and assets in [the protected policy](policy/environments.yml), [approver roles](policy/approvers.yml) and [CODEOWNERS](.gitlab/CODEOWNERS). Require successful pipelines. Candidate MRs trigger a gate on the same project’s protected default branch. It reports `detent/protected-mr-gate` on the candidate SHA. SOP merges on CE require Maintainer access, disabled force pushes and a proposal account below Maintainer. EE uses the required CODEOWNERS rule when enabled. Pin the MR pipeline configuration to the protected baseline in the project's CI settings or an enforced pipeline policy. Disable caller overrides of pipeline variables and use the declared inputs.
- Use protected `detent-protected` runners. Configure a durable, provisioned SQLite file at `DETENT_RECONCILE_DB`, shared by jobs for the same target with reliable SQLite locking. Provision an environment-scoped JumpServer playbook, static inventory, live probe and callback endpoint. The playbook accepts the external key, action, service, environment, commit, digest and rollback anchor. The probe reports the actual SHA, digest, readiness, restart count, error rate, P99, environment, service and observation time.
- Protected jobs use `DETENT_GITLAB_TOKEN`, `DETENT_ORDERS_PROJECT_IDS`, `DETENT_BOT_ID`, `DETENT_ATTESTATION_KEY`, `DETENT_CALLBACK_URL` and `DETENT_CALLBACK_SECRET`. Scope `JMS_URL`, `JMS_JOB_ID`, `JMS_TOKEN`, `DETENT_PROBE_URL` and `DETENT_PROBE_TOKEN` to the appropriate deployment environment. The independent MR gate uses `DETENT_REVIEW_TOKEN`. Match the callback secret across CI and the receiving Bot.
- Protected default-branch publication uses a `detent-rules-publisher` runner with a shared publish mount. It installs immutable rule bundles under `/srv/.detent-rules` and switches the `/srv/ops-release` symlink atomically. Mount the result read-only on worker hosts.

The [architecture](docs/CORE.md) and [MVP acceptance criteria](docs/MVP.md) describe the contracts for `constitution/`, `policy/`, `sop/`, `skills/`, `dsh/` and `bot/`.
