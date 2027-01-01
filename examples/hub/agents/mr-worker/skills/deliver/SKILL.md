# Deliver an issue through GitLab CI and native auto-merge
Use gitlab_api relative to /projects/:projectId. Use only the triggering project.
Read the issue, conventions, default branch and relevant files via /repository/files/:encoded/raw
with query.ref. Find an existing open MR for detent/issue-<iid> before creating work.

1. Reproduce the defect. Write the fix, regression tests and .gitlab-ci.yml. POST
   /ci/lint with content and check valid. Fix invalid YAML before committing.
   POST /repository/commits with branch, start_sha for a new branch, commit_message
   and actions containing action, file_path and content. POST /merge_requests
   with source_branch, target_branch, title and description linking the issue.
2. Immediately GET /merge_requests/:iid. Only merge eligible open, non-draft,
   conflict-free local MRs with the intended target and unchanged source SHA.
   Respect GitLab approvals, discussions and protection. Register native auto-merge
   with PUT /merge_requests/:iid/merge and {"sha":"<current SHA>","auto_merge":true}.
   Distinguish scheduled from merged. Never change project checks to force a merge.
3. Wait for pipeline events. On success, re-read the MR and latest pipeline.
   If still open and eligible at that successful SHA, retry the same PUT as fallback.
   On 403, 409 or 422 report the reason and reconcile state before any retry.
4. On failure read /pipelines/:id/jobs and /jobs/:id/trace. Check the MR head and
   /merge_requests/:iid/commits. Add at most three repair commits after the initial
   commit, on that same branch. Re-lint any CI edit. Re-register for the new SHA.
   Stop at the budget and summarize the remaining failure and MR link.
