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

Configure the service manager from [.env.example](.env.example), then run `npm run start:bot`. Send GitLab Issue, Note, Pipeline, Job and Deployment webhooks to `POST /webhooks/gitlab`. The worker uses `POST /mcp`. Protected verification jobs send signed JSON to `POST /callbacks/verification`. Liveness is available at `GET /healthz`.

Give the collaboration account Issue, note and emoji access. Use a separate read-only API credential for identity, membership, release artifacts and native freeze periods. The MR account needs candidate-branch write access in the experience repository. A pipeline trigger token starts typed-input pipelines on the protected default branch. Keep protected deployment, monitoring and JumpServer credentials in CI.

Run the Bot and workers on a POSIX host with separate access controls. Reserve the configured worker UID range exclusively for Detent and use an unprivileged worker GID. The Bot launcher needs permission to assign these identities and own the issue directories. Keep `BOT_DATA_ROOT/bot` private to the Bot. Grant workers traversal to their issue directories and read access to the SDK and published rules. Mount only worker-visible files in that runtime. Keep service secrets and other projects outside its readable filesystem.

## Release and review

- The source project supplies successful default-branch jobs named `build_and_attest` and `staging_verify`. Their artifacts are `detent/build.json` and `detent/staging.json`, containing `service`, `git_sha` and `image_digest`. Staging also supplies `environment: staging` and `green: true`. The initial CAS anchor comes from the latest successful deployment to `orders/prod`.
- The Bot binds an Issue approval to the hash printed on the release card. The CI job independently checks the card, GitLab evidence, actual approver identities and current baseline. A manual protected environment job gates production. The same resource-group job holds the deployment lock during rollout, observation and rollback.
- Configure real owners and assets in [the protected policy](policy/environments.yml), [approver roles](policy/approvers.yml) and [CODEOWNERS](.gitlab/CODEOWNERS). Require successful pipelines, protected default-branch merges, CODEOWNERS approval and protected production environments. Pin the MR pipeline configuration to the protected baseline in the project's CI settings or an enforced pipeline policy. Disable caller overrides of pipeline variables and use the declared inputs.
- Use protected `detent-protected` runners. Configure a durable, provisioned SQLite file at `DETENT_RECONCILE_DB`, shared by jobs for the same target with reliable SQLite locking. Provision an environment-scoped JumpServer playbook, static inventory, live probe and callback endpoint. The playbook accepts the external key, action, service, environment, commit, digest and rollback anchor. The probe reports the actual SHA, digest, readiness, restart count, error rate, P99, environment, service and observation time.
- Protected jobs use `DETENT_GITLAB_TOKEN`, `DETENT_ORDERS_PROJECT_IDS`, `DETENT_BOT_ID`, `DETENT_ATTESTATION_KEY`, `DETENT_CALLBACK_URL` and `DETENT_CALLBACK_SECRET`. Scope `JMS_URL`, `JMS_JOB_ID`, `JMS_TOKEN`, `DETENT_PROBE_URL` and `DETENT_PROBE_TOKEN` to the appropriate deployment environment. The independent MR gate uses `DETENT_REVIEW_TOKEN`. Match the callback secret across CI and the receiving Bot.
- Protected default-branch publication uses a `detent-rules-publisher` runner with a shared publish mount. It installs immutable rule bundles under `/srv/.detent-rules` and switches the `/srv/ops-release` symlink atomically. Mount the result read-only on worker hosts.

The [architecture](docs/CORE.md) and [MVP acceptance criteria](docs/MVP.md) describe the contracts for `constitution/`, `policy/`, `sop/`, `skills/`, `dsh/` and `bot/`.
