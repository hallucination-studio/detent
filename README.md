# Detent v1

Detent persists normalized collaboration events in MySQL 8, routes them through a protected Hub policy, and delivers each thread's work to a fenced DSH session. GitLab owns production changes and approvals. A Hub skill or workflow is guidance, not permission. See [DESIGN.md](DESIGN.md) for the routing, delivery, and trust contracts.

## Build and verify locally

Use Node `^24.22.3` or `>=26.13.1` and install the pinned dependencies with `npm ci`.

```sh
npm run check
```

This typechecks, builds the service and CLI, and runs the tests. Unit tests use fixtures and fakes. The MySQL tests skip unless `TEST_MYSQL_HOST` is set. To run them, point `TEST_MYSQL_HOST` (and optionally `TEST_MYSQL_PORT`, `TEST_MYSQL_USER`, and `TEST_MYSQL_PASSWORD_FILE`) at a **disposable MySQL 8** server. The test account needs to create and drop test databases. Never point the suite at production.

## Run the service

Configure `DETENT_ENROLLMENTS` with a JSON array of trusted enrollments, for example:

```json
[{
  "installationId": "sandbox",
  "instance": "https://git.example.invalid",
  "project": "example",
  "projectId": "17",
  "botId": "3",
  "hubProjectId": "1",
  "protectedRef": "main",
  "retryHeader": "idempotency-key"
}]
```

Replace the example origin and IDs for an enrolled sandbox. Configure GitLab to deliver enrolled hooks to `/hooks/gitlab/<installationId>`. The listener binds to `127.0.0.1` on `DETENT_PORT` (default `8080`). Production mode requires `DETENT_TLS_PROXY=1` and a trusted TLS-terminating proxy; do not expose the loopback backend directly. Startup migrates the database and refreshes the protected Hub before accepting requests. A valid empty Hub tree has no machine wake rules.

Use mounted files for credentials; configuration variables hold **paths**, not credential values:

- `DETENT_HOOK_SECRETS_FILE`: absolute path to a JSON object keyed by installation ID, with an array of one or two webhook secrets per installation.
- `DETENT_GITLAB_TOKEN_FILE`: absolute path to a JSON object keyed by installation ID, with one scoped token per installation.
- `DETENT_MYSQL_PASSWORD_FILE`: absolute path to the DB password file (required in production). `DETENT_MYSQL_CA_FILE` is required for remote production MySQL. Set `DETENT_MYSQL_HOST`, `DETENT_MYSQL_PORT`, `DETENT_MYSQL_USER`, and `DETENT_MYSQL_DATABASE` for the deployment.

The model route defaults to `deepseek-official`, `deepseek-v4-pro`, and the official Anthropic-compatible DeepSeek endpoint. `DETENT_MODEL` may select `deepseek-flash`; `DETENT_MODEL_API_KEY_ENV` names the adapter's credential reference (default `DEEPSEEK_API_KEY`). Supply credentials through trusted deployment plumbing; do not put credential values in shell commands, fixtures, or logs. Unsupported providers and endpoints are rejected.

```sh
npm run build
npm start
```

The standalone service leaves optional IM verification, canonical human lookups, and external agent tools unavailable unless supplied by trusted composition. Webhook authentication alone does not authorize a human command or grant a tool. Keep those integrations disabled until their evidence, scoping, and isolation requirements are met.

## Dev CLI

Set `DETENT_MODE=dev` against the same disposable database as the local service:

```sh
npm run detent -- dev trigger --project example --thread issue:4
npm run detent -- dev replay ./fixture.json
npm run detent -- dev inspect 1
```

Trigger and replay only persist dev-provenance input; they do not grant permissions. The running service routes and dispatches pending admissions. Inspect returns a projected view by event ID, not raw payloads or transcripts.
