# Deliver an issue through GitLab CI and native auto-merge
Use gitlab_api relative to /projects/:projectId. Use only the triggering project.
Detent is event-driven across turns: each webhook (issue/note, merge_request, pipeline)
runs in its own turn. Never busy-poll /pipelines in a loop waiting for CI to finish;
once the action for the current event is complete, finish the turn and report status.

Read the issue, repository tree, conventions, default branch, active runners (/runners)
and relevant files via /repository/files/:encoded/raw with query.ref. Find an existing
open MR for detent/issue-<iid> before creating new work.

1. On an issue or note request: reproduce the defect from source, write the fix,
   regression tests and .gitlab-ci.yml. POST /ci/lint with content and verify valid
   before committing (if /ci/lint returns 403, report the permission issue clearly).
   POST /repository/commits with branch, start_sha for a new branch, commit_message
   and actions (action, file_path, content). POST /merge_requests with source_branch,
   target_branch, title and description linking the issue.
2. Register native auto-merge and finish the turn: GET /merge_requests/:iid (if
   detailed_merge_status is still preparing or checking, re-read /merge_requests/:iid
   once prepared). Only merge eligible open, non-draft, conflict-free local MRs with
   the intended target and unchanged source SHA. Respect approvals, discussions and
   branch protection; never weaken project checks to force a merge. Call PUT
   /merge_requests/:iid/merge with {"sha":"<current SHA>","auto_merge":true}. Report
   whether the MR merged immediately or is scheduled to auto-merge when CI succeeds,
   then end the turn so incoming pipeline webhooks drive subsequent turns.
3. On a pipeline success event: re-read /merge_requests/:iid and /pipelines/:id. If
   the MR is already merged, confirm completion. If still open and eligible at that
   successful SHA, call PUT /merge_requests/:iid/merge with {"sha":"<current SHA>",
   "auto_merge":true} as fallback. On 403, 409 or 422 report the blocker accurately.
4. On a pipeline failed event: read /pipelines/:id/jobs and /jobs/:id/trace. Check the
   MR head and /merge_requests/:iid/commits. Add at most three repair commits after the
   initial commit on that same branch. Re-lint any CI edit and re-register auto-merge
   for the new SHA, then end the turn. Stop at the budget and summarize any remaining
   failure with the MR link.
