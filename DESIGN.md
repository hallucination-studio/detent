# Detent Architecture — `hub`-Driven Multi-Agent DSH `0.4.0-rc.2` Framework

Detent separates the **Pod execution framework** (`src/`, 20 files / ~1,488 LOC) from **all Agent definitions and engineering workflows** (`hub` repository `agents/<id>/...`). HTTP hosting, durable message intake, concurrent multi-session execution, crash recovery, and skill management are delegated directly to published `@deepseek-ai/dsh*` (`0.4.0-rc.2`) services backed by a 4-table MySQL 8 storage adapter (`db/migrations/001_core.sql`).

---

## 1. End-to-End Composition (`src/main.ts`, `src/dsh/compose.ts`)

1. **Direct Pod Configuration & Day-0 Bootstrap (`src/config.ts`, `src/main.ts`)**:
   - The Pod takes `DETENT_GITLAB_ORIGIN`, `DETENT_HUB_PROJECT_ID`, `DETENT_HUB_REF`, `DETENT_TOKENS` (named GitLab credentials such as `admin` and `bot`), `DETENT_WEBHOOK_SECRET`, and optional `DETENT_WEBHOOK_URL`.
   - At startup, Detent resolves each configured token's numeric GitLab `userId` (`GET /api/v4/user`) into a unified `bots` echo-suppression set, and—when `admin` token and `DETENT_WEBHOOK_URL` are present—idempotently ensures `hub` itself has its GitLab Project Webhook pointed at `DETENT_WEBHOOK_URL`. If `hub` is completely empty (`empty_repo: true`), `hubCatalog` synthesizes a bootstrap `admin` Agent (`@detent-admin`) so operators can initialize `hub` directly from a `hub` Issue on Day 0.
2. **Unified `/hooks/gitlab` Ingress & Wildcard Routing (`src/ingress/server.ts`, `src/ingress/gitlab.ts`, `src/hub/policy.ts`)**:
   - `WebServer` (`@deepseek-ai/dsh-host-webserver`) exposes a single `POST /hooks/gitlab` endpoint (plus `/dev` when `DETENT_MODE=dev`), verifies `X-Gitlab-Token` in constant time against `DETENT_WEBHOOK_SECRET`, normalizes both Project Hook and Group Hook project events (ignoring non-project group events), persists accepted events into `dsh-im`, and returns `202` immediately before LLM inference.
   - Non-pipeline self-echoes authored by any configured Detent bot `userId` (`admin`, `bot`, etc.) are suppressed globally so multiple bots never wake each other in loops (while `hub` pushes still trigger `refresh()`, and subscribed CI `pipeline` callbacks flow normally).
   - `select()` in `src/hub/policy.ts` evaluates Agents sorted by descending `priority`:
     - Notes or events containing a registered `@mention` route exclusively to the addressed Agent.
     - Agents bound to `token: admin` only accept `hub` events explicitly mentioning them from verified active `hub` Maintainers (`access_level >= 40`).
     - Unmentioned events match wildcards (`*` spanning `/`) across `projects` (`path_with_namespace`), `events`, `refs`, `targets`, `actions`, and `statuses`, routing to the single highest-`priority` matching Agent.
3. **Per-Agent Cordis Host, Multi-Project Session Isolation & Drain-Before-Swap (`src/dsh/compose.ts`, `src/ingress/im.ts`)**:
   - Each enabled `agents/<id>/agent.yaml` runs in an isolated Cordis `Context` with `tenant = identity(instance, hubProjectId, agentId)`, an isolated `0o700` `Workspace`, and `DisabledShell` (`read-only`, `approval: 'never'`).
   - **Multi-project session & reply isolation**: Because a single wildcard Agent (e.g. `projects: ["services/*"]`) serves many repositories concurrently, `dsh-im` chat and session keys include `projectId` (`<projectId>:<kind>:<iid>` or `<projectId>:task:<key>`), and each turn binds its explicit `ReplyTarget` (`{ projectId, kind, iid, discussionId }`). Concurrent issues across different repositories (even with identical `#1` IIDs) run in parallel DSH sessions and always post notes back to their originating repository and discussion thread.
   - **Drain-before-swap hot-reload**: Whenever the protected `hub` HEAD SHA advances, unchanged Agents keep running untouched while changed/removed Agents stop taking new deliveries, drain all in-flight IM intakes, agent turns (`whenIdle()`), and outbound `sendPayload` replies (`drain()`), and only then dispose the old `Context` and activate the new spec—ensuring an `admin` turn updating `hub` never aborts its own final reply.

---

## 2. Lean 4-Table MySQL 8 Persistence (`db/migrations/001_core.sql`)

MySQL 8 directly backs DSH's two native persistence seams, partitioned by `tenant`:

| Table | DSH Seam | Purpose |
|---|---|---|
| `dsh_unit` | `@deepseek-ai/dsh-storage` (`src/db/storage.ts`) | Domain schema version tracking per `(tenant, unit_name)` |
| `dsh_kv` | `@deepseek-ai/dsh-storage-domain` (`src/db/storage.ts`) | Durable KV tables for `dsh-im` (`im_messages`, `im_sessions`, `im_deliveries`, outbound receipts) |
| `dsh_session` | `@deepseek-ai/dsh-session-persistence` (`src/dsh/mysql-persistence.ts`) | Session header and monotonic `next_seq` optimistic sequence check per `(tenant, session_id)` |
| `dsh_event` | `@deepseek-ai/dsh-session-persistence` (`src/dsh/mysql-persistence.ts`) | Contiguous durable session event log (`seq`, sanitized `payload`) |

---

## 3. Unrestricted Token-Bound `gitlab_api` & Confidential `observe` (`src/tools/*`)

- **`gitlab_api({ method, path, query?, body? })`** (`src/tools/index.ts`, `src/tools/gitlab.ts`):
  - Generic REST `/api/v4` passthrough bound to the Agent's configured GitLab token (`admin` or `bot`). Preserves `%2F`-encoded project and file path segments, rejects cross-origin URLs and redirects, returns `{ status, body }` (preserving `403`/`409`/`422` diagnostics for the model), and scrubs configured secrets and token patterns from all outputs and outbound notes.
  - When calling `POST` or `PUT` on `/api/v4/(projects|groups)/:id/hooks`, omitting `url` and `token` (or passing `DETENT_WEBHOOK_URL` / `DETENT_WEBHOOK_SECRET` placeholders) automatically injects the Pod's configured webhook callback URL and secret in-process so the model never echoes webhook secrets in thread replies.
  - Permission boundaries rely directly on GitLab's native RBAC for each token (`admin` for instance/group/project administration; low-privilege `bot` for normal repo coding, CI authoring, MR auto-merge where permitted, and CI actuator MRs).
- **`observe` & `output: status_only`**:
  - Named `observations` in `agent.yaml` bind a Protected CI job's JSON evidence artifact (`{ projectId, ref, sha, pipelineId, jobId, observedAt, status }`) to the protected branch HEAD SHA, pipeline source, job status, and `maxAgeSeconds` freshness window, returning only `{ name, status }`.
  - When an Agent configures `output: { mode: 'status_only', observation, template }` (such as `quota-ledger`), `gitlab_api` is withheld completely so the model cannot fetch raw artifacts or post free-form notes, and the `dsh-im` renderer publishes strictly from `template.replace('{status}', value)`.
