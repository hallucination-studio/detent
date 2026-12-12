# Detent

Detent uses a GitLab Issue as the work surface for releases, approvals, verification and retrospectives. Each Issue has a persistent DeepSeek Harness session. A protected GitLab child pipeline owns deployment, canary monitoring and rollback.

## Run locally

Use Node `^24.22.3 || >=26.13.1`. The Bot uses Node’s built-in SQLite. Install the locked dependencies and run the repository checks from the root.

```sh
npm ci
npm run check
npm run build
npm run sop:verify -- sop/services/orders.sop.yml
npm run sop:compile -- sop/services/orders.sop.yml
```

The tests start loopback services, including a model endpoint that captures the tools advertised by the real DSH SDK. The vertical fixture follows Issues #320, #321 and #322 through MCP, signed callbacks, permission-filtered lesson browsing and SOP review.

## Bot service

Configure the root `.env` using [.env.example](.env.example), then run `npm run start:bot`. Node loads the file at startup. The lowercase `provider` and `model` fields go directly to DSH. Use `deepseek-official` for DeepSeek Messages or `openai-compatible` for the SDK’s native `openai-completions` adapter. For the latter, set `DEEPSEEK_BASE_URL` to the gateway base (including its API prefix, such as `/compatible-mode/v1`), `model` to the gateway’s model ID, and `DEEPSEEK_API_KEY` to its token. The adapter appends `/chat/completions`. Restart the Bot after changing the model. Optional `BOT_REASONING_EFFORT` and `BOT_MAX_TOKENS` set native harness reasoning effort and output token limit. `BOT_THINKING_FORMAT` selects the thinking format for an OpenAI-compatible gateway.

Send GitLab Issue, Note, Merge Request, Pipeline, Job and Deployment webhooks to `POST /webhooks/gitlab`. An Issue open or reopen wakes the worker when its description contains text. Consecutive queued comments from the same speaker share a turn under the latest event identity. Approval and callback events retain their own turns. The worker uses `POST /mcp`. Protected verification jobs send signed JSON to `POST /callbacks/verification`. Only failed, canceled and manual pipeline or job states wake the worker. Each wakeup includes up to five failed, canceled or manual jobs. Failed and canceled jobs carry up to 4,000 characters of redacted trace each. Deployment and environment events also refresh the baseline. Plain replies await user input. A successful verification retrospective marks the Issue `bot::done`. Liveness is available at `GET /healthz`.

The Reporter collaboration account handles Issues, notes and emoji. A separate read-only API credential reads identity, membership, release artifacts and native freeze periods. The Developer MR account writes candidate branches in the experience repository. The Bot uses `DETENT_PIPELINE_TOKEN`, a dedicated Maintainer project access token with `api` scope, exclusively for `POST /projects/:id/pipeline` in that repository. The request body contains only the protected default branch `ref` and typed `inputs`, including a numeric `mr_iid` for candidate gates. GitLab records the pipeline source as `api`. Protected deployment, monitoring and JumpServer credentials stay in CI.

Run the Bot and workers under one unprivileged UID on Linux or macOS. At startup the runner verifies that both the configured and resolved `BOT_DATA_ROOT` paths are outside Git repositories. Each Issue has a fixed worktree and session home with mode `0700`. DSH `agent-instructions` loads workspace instructions only from `cwd/AGENTS.md`, linked to the published `dsh/AGENTS.md`. Disabling `tool-fs` and `tool-fs-search` keeps shared SQLite data and other Issue sessions out of model access. DSH supplies read-only team skills, native subagents, planning and five delivery MCP tools.

`read_issue_context` always lists `available_services` and `available_rule_paths` under `service_context`. The server binds the sole configured service automatically. Multiple services require an explicit `service` to resolve targets, checks and approvers. `rule_paths` selects allowlisted YAML files and `include_rules: true` returns all of them in `rules`. The blueprint and block catalog document their constraints inline.

`find_lessons` pages through active lessons with published retrospectives, current project first. It accepts an exact `service` filter and returns `next_cursor` for the next page. Each call checks the speaker’s live GitLab read access once per source project. Authorized cross-project lessons enter the Issue session with sensitive data redacted. System turns see only the current project.

## Release and review

- The source project supplies successful default-branch jobs named `build_and_attest` and `staging_verify`. Their artifacts are `detent/build.json` and `detent/staging.json`, containing `service`, `git_sha` and `image_digest`. Staging also supplies `environment: staging` and `green: true`. The CAS anchor comes from the latest successful default-branch deployment to the service’s production environment. Before its first production deployment, dev and staging use their own environment’s successful default-branch SHA, or the requested SHA on a cold start.
- For dev, staging and prod, `propose_release` freezes a confirmation card. GitLab supplies the digest and evidence, and target policy supplies the checks. Explicitly supplied values must be verified. A permitted user's `approve <manifest_sha256>` comment starts the protected pipeline. Dev and staging require zero role-based approvals. Production requires matching green staging evidence, independent approvals covering the required roles, and CAS baseline verification. The CI job independently checks the card, GitLab evidence, actual approver identities and current baseline. On EE, protect `orders/prod`; on CE, lock the protected default branch to Maintainers or higher, disable force pushes, and run the manual job on a protected runner with independent actor verification against `policy/approvers.yml`. The same resource-group job holds the deployment lock during rollout, observation and rollback.
- Configure real owners and assets in [the protected policy](policy/environments.yml), [approver roles](policy/approvers.yml) and [CODEOWNERS](.gitlab/CODEOWNERS). Require successful pipelines. Candidate MRs trigger a gate on the same project’s protected default branch. A per-MR `resource_group` serializes gate jobs. The gate reports `detent/protected-mr-gate` on the candidate SHA. SOP merges on CE require Maintainer access, disabled force pushes and a proposal account below Maintainer. EE uses the required CODEOWNERS rule when enabled. Pin the MR pipeline configuration to the protected baseline in the project's CI settings or an enforced pipeline policy. Disable caller overrides of pipeline variables and use the declared inputs.
- Use protected `detent-protected` runners. Configure a durable, provisioned SQLite file at `DETENT_RECONCILE_DB`, shared by jobs for the same target with reliable SQLite locking. Provision an environment-scoped JumpServer playbook, static inventory, live probe and callback endpoint. The playbook accepts the external key, action, service, environment, commit, digest and rollback anchor. The probe reports the actual SHA, digest, readiness, restart count, error rate, P99, environment, service and observation time.
- Protected jobs use `DETENT_GITLAB_TOKEN`, `DETENT_ORDERS_PROJECT_IDS`, `DETENT_BOT_ID`, `DETENT_ATTESTATION_KEY`, `DETENT_CALLBACK_URL` and `DETENT_CALLBACK_SECRET`. Scope `JMS_URL`, `JMS_JOB_ID`, `JMS_TOKEN`, `DETENT_PROBE_URL` and `DETENT_PROBE_TOKEN` to the appropriate deployment environment. The independent MR gate uses `DETENT_REVIEW_TOKEN`. Match the callback secret across CI and the receiving Bot.
- Protected default-branch publication uses a `detent-rules-publisher` runner with a shared publish mount. It installs immutable rule bundles under `/srv/.detent-rules` and switches the `/srv/ops-release` symlink atomically. Mount the result read-only on worker hosts.

The [architecture](docs/CORE.md) and [MVP acceptance criteria](docs/MVP.md) describe the contracts for `constitution/`, `policy/`, `sop/`, `skills/`, `dsh/` and `bot/`.
