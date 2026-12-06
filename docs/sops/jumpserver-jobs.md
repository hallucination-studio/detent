# JumpServer Job Execution (`jms_job`) & Read-Only Audit (`role::audit`)

## 1. What It Provides

The `jumpserver` capability pack bridges Detent's GitLab governance with live infrastructure via **JumpServer Bastion & Job Center**—split into two strictly separated tiers:

- **Read-Only Inspection (`jms_list_nodes`, `jms_list_assets`, `jms_exec`, `role::audit`)**:
  - Discovers authorized hosts by node tree, labels, or search.
  - Runs batched read-only diagnostic commands (`commands[1..10]`) in one call using the authorized account for each asset.
  - A governed Issue can also submit temporary writes through jms_exec. Production writes require a human vote. The execution audit links the commands and assets to their approval.
  - Validates batch and command format. **Jev System-One** assesses each command when enabled. Successful read-only inspections record the session, environment, assets and timestamps in `delivery_inspections`.
- **Governed Job Execution (`jms_job`, `jms_job_status`)**:
  - Executes either an **Ansible Playbook** (`playbook_path`) or a **Repository Command** (`command`, e.g., `helm upgrade --install`) checked out at the exact merged MR commit SHA (`commit_sha`).
  - Runs after the execution guards and approval policy pass. In auto and turbo modes a non-production environment owned solely by the bot qualifies for a recorded automatic approval. Human-owned, mixed-owner and production environments require a human decision.
  - Uses **Direct-Execute (`handoff`)**: submits the JumpServer job immediately upon 👍 without launching the agent, tracks execution in MySQL `delivery_executions`, and automatically wakes the Issue once `DeliveryJobPoller` observes `SUCCESS` or `FAILED`.

---

## 2. How It Works

### 2.1 Complete `jms_job` Lifecycle (Approval -> Direct-Execute -> Async Poller -> Verify)

```mermaid
sequenceDiagram
    autonumber
    participant Agent as Agent Turn (Ephemeral Sandbox)
    participant Guard as jms_job Guard & Profile
    participant Orch as SessionOrchestrator
    participant GitLab as GitLab Hub Issue
    participant MySQL as MySQL (approvals & delivery_executions)
    participant JMS as JumpServer Job Center
    participant Poller as DeliveryJobPoller (3s interval)

    Agent->>Guard: jms_job(environment, target_project_id, mr_iid, commit_sha, asset_ids, playbook_path | command)
    Guard->>GitLab: verifyMerge(): target project and IID match, state=merged, sha==merge_commit_sha, CI!=failed
    Guard->>JMS: resolveTargetAssets(): fetch live assets, check active, not blacklisted, match env rules
    Guard-->>Orch: Report environment, asset and merge checks
    alt Eligible bot-owned non-production environment
        Orch->>MySQL: Record automatic approval in flight
    else Human approval required
        Orch->>MySQL: Persist pending approval and checkpoint
        Orch->>GitLab: Post job card with target hosts, MR, SHA and approver
        actor Owner as Named Env Owner
        Owner->>GitLab: Clicks 👍 on original card
        GitLab->>Orch: Emoji Webhook -> Acquire Lease
    end

    Orch->>Guard: Verify the approved MR and current asset scope again before dispatch
    Orch->>MySQL: Reserve execution by approval ID
    Orch->>JMS: Submit Ansible/Helm job (is_periodic: false)
    JMS-->>Orch: Return { jobId, jobUrl }
    Orch->>MySQL: Record confirmed Job ID and status
    Orch->>GitLab: Post job link & transition session -> IDLE (release lease)

    loop Every DELIVERY_JOB_POLL_INTERVAL_MS (default 3000ms)
        Poller->>MySQL: listPendingExecutions()
        Poller->>JMS: getJobResult(jobId)
    end

    JMS-->>Poller: Terminal result (SUCCESS or FAILED + sanitized outputSummary)
    Poller->>MySQL: Atomic completeExecution() (prevents duplicate wake-ups across Pods)
    Poller->>Orch: Wake Hub Issue Session with job result summary
    Orch->>Agent: New Ephemeral Turn: run jms_exec() readback & health check
    Poller->>MySQL: acknowledgeCallback()
    Agent->>GitLab: Report verified evidence -> detent_close_issue() (requires latest execution == SUCCESS)
```

### 2.2 Multi-Layer Security & Permission Decision Tree

The service checks job inputs before approval and again before submission. Human votes also require current project and environment permissions.

```mermaid
flowchart TD
    Vote(["Human vote on jms_job card"]) --> Reload["Reload Hub capabilities.json &\nAGENTS.md from default branch"]
    Reload --> ToolAuth{"Tool still enabled\nin SOP & non-readonly?"}
    ToolAuth -->|"No"| DenyStale["Block (Stale Card)"]
    ToolAuth -->|"Yes"| ProdCheck{"Is env prod or\napprover_tier == prod?"}

    ProdCheck -->|"Yes & owner includes Bot"| DenyConfig["Fail-Closed: Prod forbids Bot owner"]
    ProdCheck -->|"Valid config"| OwnerRule{"Env defines explicit\nowner list?"}

    OwnerRule -->|"Yes (Human owners)"| InList{"Voter in env.owners\nAND project member?"}
    InList -->|"No"| DenyNamed["Post Named Denial:\nRequires @owner1 / @owner2"]
    InList -->|"Yes"| AssetLive

    OwnerRule -->|"Bot-only, manual card"| MemberCheck
    Auto["Bot-only non-prod, automatic mode"] --> Budget{"Budget, speaker, tier and valid targets?"}
    Budget -->|"Yes"| AssetLive
    Budget -->|"Approval required"| Manual["Open a human approval card"]
    Budget -->|"Invalid asset"| Refuse["Refuse the job"]

    OwnerRule -->|"No owner configured"| FallbackTier{"Non-prod standard env &\nvalidJobTargets()?"}
    FallbackTier -->|"Yes"| MemberCheck["Check standard project\nmember access level"]
    FallbackTier -->|"No (prod or unknown)"| ProdApprover["Check Hub users.json prod_approver role\nor DELIVERY_PROD_MIN_ACCESS_LEVEL (40)"]
    MemberCheck --> AssetLive
    ProdApprover --> AssetLive

    AssetLive["Live JumpServer Asset Verification\n1. All assets exist & isActive == true\n2. None match blocked_assets\n3. Every asset matches env.match rules"] --> MergeCheck["MR & Commit Binding\n1. GitLab confirms target project and IID\n2. MR state == merged\n3. commit_sha == merge_commit_sha\n4. Latest MR pipeline != failed"]
    MergeCheck -->|"All Pass"| AccountPick["Account Precedence:\n1. role frontmatter account\n2. Hub default_account\n3. First active non-@ account\n(Ansible requires 1 shared account)"]
    AccountPick --> Execute["Submit JumpServer Job\n(is_periodic: false)"]
```

### 2.3 Read-Only Audit (`role::audit`) & Command Safety Pipeline

```mermaid
flowchart LR
    Issue(["Hub Issue\nRead-only inspection requested"]) --> Discover["jms_list_nodes()\njms_list_assets(node_id, labels)"]
    Discover --> Batch["Single jms_exec() Call\ncommands: [cmd1..cmd10]\n(max 50 assets, 10 cmds/batch)"]
    Batch --> Guard1["1. Target Asset Check\n(Active + Not Blacklisted)"]
    Guard1 --> Guard2{"Valid batch of single-line commands?"}
    Guard2 -->|"No"| DenyCmd["Deny command"]
    Guard2 -->|"Yes, Jev enabled"| Jev["Evaluate each command"]
    Jev -->|"Uncertain, error or risky"| DenyCmd
    Jev -->|"Confident read-only"| Run
    Guard2 -->|"Jev off in readonly mode"| DenyCmd
    Run --> Transport["Execute via KoKo or Job Center and redact output"]
    Transport --> Report["5-15 Line Diagnostic Report\n+ detent_close_issue()"]
```

---

## 3. Implementation Map (Under the Hood)

| Component | File | Responsibility |
| :--- | :--- | :--- |
| **Tools & Guards** | [`packages/delivery/src/jumpserver/tools.ts`](../../packages/delivery/src/jumpserver/tools.ts) | Defines `jms_list_nodes`, `jms_list_assets`, `jms_exec`, `jms_job` (`directExecuteOnApproval: 'handoff'`), `jms_job_status`, `verifyMerge()`, `resolveTargetAssets()`, and `renderApprovalCard()`. |
| **Command & Asset Guards** | [`packages/delivery/src/jumpserver/guards.ts`](../../packages/delivery/src/jumpserver/guards.ts) | Validates `playbook_path`, checks command format, matches `blocked_assets` & environment `match` rules, integrates optional Jev classification. |
| **HTTP Client & Pooling** | [`packages/delivery/src/jumpserver/client.ts`](../../packages/delivery/src/jumpserver/client.ts) + [`packages/delivery/src/index.ts`](../../packages/delivery/src/index.ts) | HMAC Signature / Bearer auth, LRU pool of up to 16 `HttpJumpServerClient` instances keyed by config+credential hash, parallel per-asset account lookup, always sets `is_periodic: false`. |
| **Async Job Poller** | [`packages/delivery/src/jumpserver/job-poller.ts`](../../packages/delivery/src/jumpserver/job-poller.ts) | Scans `delivery_executions` every `DELIVERY_JOB_POLL_INTERVAL_MS` (default `3000ms`, `0` disables), atomically transitions terminal rows (`completeExecution`), wakes the Hub Issue, and records `acknowledgeCallback`. |
| **Audit Persistence** | [`packages/delivery/src/db/audit.ts`](../../packages/delivery/src/db/audit.ts) | Owns the `delivery_executions` table (initialized via `onInitSchema(pool)`), exposes `/status` execution summary via `formatDeliveryExecutionsStatus`. |
| **Audit SOP** | [`examples/hub-workspace/skills/audit/SKILL.md`](../../examples/hub-workspace/skills/audit/SKILL.md) | Native skill instructions and acceptance criteria. |

---

## 4. How to Customize It

### 4.1 Configure JumpServer & Environment Guardrails *(Hub `capabilities.json`, Zero Restart)*

```json
{
  "jumpserver": {
    "type": "jumpserver",
    "base_url": "https://jumpserver.example.com",
    "org_id": "00000000-0000-0000-0000-000000000002",
    "auth": {
      "access_key_id": "$secret:JMS_AK_ID",
      "access_key_secret": "$secret:JMS_AK_SECRET"
    },
    "default_account": "ops-deploy",
    "koko_host": "koko.example.com",
    "koko_port": 2222,
    "blocked_assets": ["prod-db-primary", "10.0.0.10"],
    "block_failed_pipeline": true,
    "environments": {
      "dev":  { "match": ["/DEFAULT/dev", "label:env:dev"], "approver_tier": "standard", "owner": "bot" },
      "pre":  { "match": ["/DEFAULT/pre", "label:env:pre"], "approver_tier": "standard", "owner": "bot" },
      "prod": { "match": ["/DEFAULT/prod", "label:env:prod"], "approver_tier": "prod", "owner": "user:sre-lead" }
    }
  }
}
```

Supply secrets in the Delivery service environment (never committed to Git):
```bash
DETENT_SECRET_JMS_AK_ID=your-access-key-id
DETENT_SECRET_JMS_AK_SECRET=your-access-key-secret
```

### 4.2 Select a read-only account

Set `account: readonly-auditor` in the audit workflow’s frontmatter to select that authorized account.

### 4.3 Configure command checks

For approval-free inspection, enable Jev and grant a restricted asset account through `JUMPSERVER_READONLY_ACCOUNT`. When any command lacks a read-only verdict, governed sessions use write approval and readonly sessions refuse the batch.

### 4.4 Tune Job Polling or Pipeline Blocking *(Server Env / Hub)*
- `DELIVERY_JOB_POLL_INTERVAL_MS=3000`: Poll frequency in ms (`0` disables background polling).
- `JUMPSERVER_BLOCK_FAILED_PIPELINE=true` (or `jumpserver.block_failed_pipeline` in Hub `capabilities.json`): Prevents executing an MR whose latest GitLab pipeline failed.


### Recovering a direct execution with an unconfirmed result

A direct write reserves its approval as `UNCONFIRMED` before dispatch. If the worker exits before recording the result, use the approval card to identify the commands, assets and execution time. Check the JumpServer audit and the live state of every target. After the worker lease has ended, an operator with database access can record the verified outcome and evidence using a conditional update. Keep the row unconfirmed while evidence is inconclusive.

```sql
UPDATE delivery_executions
SET status = ?, output_summary = ?, finished_at = NOW(3)
WHERE session_id = ? AND approval_id = ?
  AND jumpserver_job_url = '' AND status = 'UNCONFIRMED'
  AND NOT EXISTS (SELECT 1 FROM issue_sessions s
    WHERE s.id = delivery_executions.session_id AND s.locked_by_pod IS NOT NULL AND s.lock_expires_at > NOW(3));
```

Bind SUCCESS or FAILED, the operator identity and evidence link in the summary, and the original session and approval IDs. Check that exactly one row changed. This reconciliation does not dispatch commands.

An approved execution reserves its approval ID before submission. A transport failure after submission leaves the execution UNCONFIRMED for reconciliation. Pollers claim due rows by next_poll_at. A terminal job result is recorded even when the log endpoint is unavailable.
