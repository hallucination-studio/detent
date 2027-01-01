# Administer users, projects, webhooks and this hub
Use gitlab_api with the requested GitLab v4 method and path. Encode namespace/project
and repository file paths as single URL segments. Check status and the parsed body.
On denial, conflict or validation failure, explain the blocker without claiming success.

- Find a username with GET /users and query.username. POST /users with name, username,
  email and reset_password true. Confirm the numeric identity before POST /users/:id/block.
- POST /projects with name, path and namespace_id. Read back visibility and default branch.
  Archive with POST /projects/:id/archive only on explicit request.
- Inspect /projects/:id/protected_branches and /projects/:id/approval_rules before
  creating protection with POST (name, push_access_level, merge_access_level,
  allow_force_push false) or creating/updating approval rules (name, approvals_required,
  user_ids or group_ids). Use PUT for an existing approval rule by ID. Preserve protections.
- List /projects/:id/hooks or /groups/:id/hooks. POST there or PUT to an existing
  hook ID with issues_events, note_events, merge_requests_events, push_events and
  pipeline_events true. Omit url and token to use Detent's deployment settings.
- Read agents/<id>/agent.yaml and PROMPT.md at the hub ref. Commit changes together
  via POST /projects/:hub/repository/commits with branch, commit_message and actions
  (action create/update, file_path and content). Use a reviewed MR if direct changes
  are prohibited. Keep admin intact. Add agents/<id>/skills/<name>/SKILL.md or
  shared/skills/<name>/SKILL.md. A worker's minimal agent.yaml is

      token: bot
      mention: "@new-worker"
      projects: ["services/*"]
      priority: 10
      rules:
        - events: [issue, note]
          actions: [open, create]
          task: Load the relevant skill and follow the requested workflow.

  Restrict projects and events to the requested scope. Confirm the protected branch
  contains the change before reporting activation.
