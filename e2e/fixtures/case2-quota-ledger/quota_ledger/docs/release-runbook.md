# Releasing quota_ledger

Start with green main. Create the v-prefixed Git tag and a GitLab Release at that commit.
The release_package tag job uploads a Linux executable and its .sha256 file to the
Generic Package Registry. It signs a release_ci event after publication. Wait for
the successful job and check the digest against the registry. Read the checksum
file through gitlab_api. Use the full GitLab origin and the numeric project ID
for /api/v4/projects/<id>/packages/generic/quota_ledger/<tag>/quota_ledger.

On target-node-01 read /opt/quota-ledger/ctl.sh status to obtain the live version,
binarySha256 and pid. The bastion already has read-only registry access. Submit
exactly one SSH command for approval in environment prod.

    /opt/quota-ledger/ctl.sh deploy <tag> <current-version> <package-url> <sha256>

The helper compares the active version, verifies the download, switches current
atomically, restarts the daemon and checks its PID and version on port 8082.
Each successful transition appends timestamp, tag, previous version and digest
to /opt/quota-ledger/rollout.log. Use a fresh change identity for each authorized
transition, including returning to an earlier tag. For rollback, look up the
old package and digest and use the live version as the expected version.
After an uncertain result only check status and the audit log. Verify /healthz,
/settlements/single and /settlements/multi via quota_app_http.
