# Review and release an order export fix
Test export(3), export(137) and negative counts. POST /projects/:id/ci/lint with
content before committing .gitlab-ci.yml. Keep code, tests and CI on one detent/
branch targeting dev. Inspect pipeline jobs and traces and repair there up to three times.
Before proposing dev to main, verify the latest push pipeline succeeded at protected
dev HEAD and compare both protected heads via /repository/compare. Require a complete
diff touching only src/app.py, tests/test_orders.py and .gitlab-ci.yml. Reuse an
existing MR. Wait for maintainer approval.
After merge pin the approved release version, image digest and build SHA in
values-prod.yaml in a Helm MR. Ask the maintainer to run protected deployment.
Verify that exact Helm SHA with observe rollout. A green job can report a failed
137-row export or stale metrics. Report either as unverified. On success propose
a reusable agents/order-sop/skills/release/SKILL.md through a hub MR.
