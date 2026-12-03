# Detent MR 开发自动化（Auto-Merge + OCR）与 Hub 用户目录重构实施方案

> 历史方案。特性分支自动合并状态机已在分支晋级重构第一阶段移除。当前实现见 [系统架构第九章](DESIGN.md#九-mr-会话hub-用户目录与原生-ocr)。

> **状态**：已对齐设计共识，作为编码实现与架构师验收的单一事实源。
> **架构约束**：严格遵循 [`.opencodereview/rule.json`](../.opencodereview/rule.json) 与 [`docs/DESIGN.md`](./DESIGN.md) 分层红线——`@detent/core` 保持零交付业务污染（严禁出现 JumpServer/Ansible 概念），拒绝过度设计与冗余兼容分支。

---

## 一、 场景定位与总体目标

1. **开发自动化 vs 发版交付（形成开发闭环）**：
   - **MR 开发自动化（本期核心）**：负责将个人开发分支（feature/fix 等）自动验收并合入目标集成分支（全局默认 `main`，默认排除 `release/*` 作为源分支；项目可在 Onboarding 阶段自定义目标分支，如嵌入式项目按产品线维护 `["product-a", "product-b"]`）。
   - **发版交付（现有能力）**：`delivery::release` / `delivery::env-change` 负责从主干/目标分支拉 release、打 Tag 与多环境交付。两者职责分离，互不干扰。
2. **三大能力支柱**：
   - **Pillar 1 · Hub 仓库用户目录重构（`users.json`，Breaking Refactor）**：用户统一收口到 Hub 仓库，以稳定 `id` 为主键、留 `gitlab.username` 作展示与匹配（不存 GitLab 数字 ID）、预留可扩展 `channels` 通知口子；彻底移除 `DELIVERY_PROD_APPROVERS` 与 `capabilities.json` 裸 `@username`。
   - **Pillar 2 · MR Workflow 与 Auto-Merge（Hub `workflows/`）**：双模式触发（Hub 全局/项目配置 + 单 MR Label/指令），与 GitLab CI **并行**运行工作流并按 `(target_project_id, mr_iid, head_sha)` 持久化；CI/工程失败由 Bot 自动修复源分支，OCR/业务逻辑问题阻塞并通知人工修复；全部门禁通过后统一重写 MR 描述（折叠保留原文与 Issue 链接）并作为 `squash_commit_message` 执行 Squash 合并与删除源分支。
   - **Pillar 3 · `@alibaba-group/open-code-review` (OCR) 原生集成**：服务端内置 `ocr` CLI 与集中模型凭证，不侵入目标仓 `.gitlab-ci.yml`；三层规则（目标仓 `.opencodereview/rule.json` + Hub 项目规则 + Hub 全局规则）追加叠加，`exclude` 取并集；默认阻断 `Critical`/`High`（fail-closed），汇总评论 + 阻断项行内 Diff 讨论串，支持人工解决讨论串或评论豁免误报。

---

## 二、 详细技术设计契约

### 2.1 Hub 仓库用户目录（`@detent/core`：`packages/core/src/workflows/hub-users.ts`）

- **文件位置**：Hub 默认分支根目录 `users.json`，并将 `users.json`、`workflows` 加入 `packages/core/src/workspace/hub-paths.ts` 的 `isHubScopePath()` 写保护列表。
- **Schema 契约**：
  ```json
  {
    "version": 1,
    "users": [
      {
        "id": "alice",
        "display_name": "张三",
        "active": true,
        "roles": ["prod_approver", "mr_approver"],
        "gitlab": { "username": "alice_gl" },
        "channels": {
          "email": "alice@example.com",
          "feishu": { "open_id": "ou_xxx" }
        }
      }
    ],
    "groups": {
      "sre": ["alice"]
    }
  }
  ```
- **校验不变量**：
  - `id` 遵循 `^[a-z0-9][a-z0-9._-]{0,63}$`（统一小写规范化），禁止重复 `id`；
  - `gitlab.username` 非空（不带前导 `@`），大小写不敏感去重，**不建模 GitLab numeric `id`**；
  - `active` 缺省为 `true`；`roles` 为小写字符串数组；`channels` 为开放对象 `Record<string, unknown>`（允许 string 或非空对象，为未来钉钉/飞书/企微/Slack/Email 留口子；本期**不改造** Core `notifier.ts` / `onNotify`）；
  - `groups` 每个成员必须存在于 `users` 中，否则视为配置无效并返回清晰错误信息。
- **统一引用语法**：
  - `user:<id>` | `group:<id>` | `role:<role>` | `bot`
  - 导出函数：`parseHubUsersJson`、`loadHubUsers`、`resolveUserRefs`（自动过滤 `active: false` 用户，返回 `{ users, includesBot, invalidRefs }`）、`findHubUserByGitLabUsername`、`hasHubUserRole`、`formatUserMentions`、`isValidUserRef`。

### 2.2 Hub MR 工作流配置（`@detent/core`：`packages/core/src/workflows/mr-workflows.ts`）

- **目录布局（项目级扁平配置，不过度抽象）**：
  - 全局默认：`workflows/mr/global.json`（用户可直接修改全局默认策略）
  - 项目覆写：`workflows/mr/projects/<group>/<repo>.json`（与 GitLab `path_with_namespace` 对齐，例如 `workflows/mr/projects/embedded/board-fw.json`）
- **配置结构**：
  ```json
  {
    "version": 1,
    "enabled": true,
    "target_branches": ["main"],
    "exclude_source_branches": ["release/*"],
    "gitlab_ci": "required",
    "approval_mode": "auto",
    "approvers": [],
    "notify_users": [],
    "ocr": {
      "enabled": true,
      "blocking_severities": ["critical", "high"],
      "effort": "medium",
      "timeout_minutes": 10,
      "rules": [],
      "excludes": []
    },
    "merge": {
      "squash": true,
      "remove_source_branch": true,
      "rewrite_description": true
    },
    "steps": []
  }
  ```
  - `gitlab_ci`: `'required' | 'if_present' | 'skip'`（默认 `'required'`）
  - `approval_mode`: `'auto' | 'manual_approval'`（默认 `'auto'`）
  - `approvers` / `notify_users`: 使用统一引用语法（`user:<id>` / `group:<id>` / `role:<role>`，禁止 `bot` 作为人工审批人）
  - `steps`: 可选轻量扩展步骤数组（最多 10 项）：
    - `{ name, type: "command", command, timeout_ms? }`（在目标仓临时沙箱目录中执行，受超时与脱敏保护）
    - `{ name, type: "agent", prompt }`（由当前 `AgentRunner` 以只读模式复核并返回结构化通过/阻断结论）
  - 项目级配置文件允许全部字段可选，扁平覆写全局默认（`target_branches`、`exclude_source_branches`、`steps` 整数组覆盖；`ocr.rules` / `ocr.excludes` 作为项目层参与三层叠加）。
- **分支与触发匹配规则**：
  - `draft === true` 一律不自动合并；
  - `sourceBranch` 命中 `exclude_source_branches`（默认 `release/*`）时不自动接管；
  - 默认接管条件：`enabled === true` 且 `targetBranch` 命中 `target_branches`（支持 `*` 通配符）；
  - 单 MR 覆写：Label `detent::auto-merge` 或评论 `/auto-merge` 可显式开启；Label `detent::no-auto-merge` 或评论 `/auto-merge cancel` 可显式关闭。

### 2.3 OCR 三层规则合成与原生执行器（`@detent/core`：`packages/core/src/workflows/ocr-runner.ts`）

- **三层规则来源**：
  1. Hub 全局规则：`workflows/ocr/global-rule.json`（可选）
  2. Hub 项目自定义规则：项目工作流中的 `ocr.rules` / `ocr.excludes`（或 `workflows/ocr/projects/<group>/<repo>.json`）
  3. 目标仓库自身规则：沙箱目标仓根目录 `.opencodereview/rule.json`（可选）
- **追加叠加合并算法**（适配 `ocr` 首条命中语义）：
  - `excludes`：取三层 `excludes`（以及 `rule.json` 中可能存在的 exclude 字段）的去重并集；
  - 针对当前 MR 变更文件清单 `changedFiles` 中的每个路径，收集三层所有匹配该路径的规则文本，按顺序追加拼接为一条面向该精准路径的组合规则，并设置 `merge_system_rule: true`（除非三层中显式全部关闭）；
  - 将合成后的临时规则 JSON 写入**沙箱工作树外部**（如 `${sandbox.rootDir}/ocr-rule.json`），绝不污染目标仓 git worktree。
- **服务端配置与凭证隔离**：
  - `AppConfig` 新增可选配置：`ocrProvider`、`ocrModel`、`ocrApiKey`、`ocrBaseUrl`、`ocrCommand`（默认 `'ocr'`）、`ocrTimeoutMs`（默认 `600000`）；未单独配置时复用 `agentApiKey` / `agentBaseUrl` / `agentModel`；
  - `ocrApiKey` 纳入 `configuredSecrets()` 全局脱敏；
  - 执行前在 `${sandbox.rootDir}/ocr-home/.opencodereview/config.json` 以 `0o600` 写入隔离配置，子进程 `HOME` 指向该目录，且在 `finally` 中随临时目录彻底销毁；
  - 运行 `ocr review --from <baseSha> --to <headSha> --format json --audience agent --rule <tmpRuleFile> --repo <repoDir>`（如配置 `effort`/`timeout_minutes`/`excludes` 透传对应参数）。
- **Fail-Closed 与结果解析**：
  - 非零退出码、超时、或无法解析 JSON → 返回 `{ status: 'ERROR', error, findings: [], blockingFindings: [] }`，**一律阻断 Auto-Merge**；
  - 正常解析后按 `blocking_severities`（默认 `['critical', 'high']`）筛出阻断项，返回完整 `findings` 与 `blockingFindings`。

### 2.4 MySQL 状态表与并行门禁编排（`@detent/core`）

- **新增 Core 表 `mr_workflow_runs`**（`packages/core/src/db/mysql.ts`）：
  ```sql
  CREATE TABLE IF NOT EXISTS mr_workflow_runs (
    id CHAR(36) PRIMARY KEY,
    target_project_id BIGINT NOT NULL,
    mr_iid BIGINT NOT NULL,
    head_sha VARCHAR(64) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    auto_merge_override VARCHAR(16) NULL,
    ocr_status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    ocr_summary MEDIUMTEXT NULL,
    ocr_blocking_count INT NOT NULL DEFAULT 0,
    ocr_waived_by VARCHAR(128) NULL,
    steps_status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    steps_summary MEDIUMTEXT NULL,
    summary_note_id BIGINT NULL,
    blocking_discussion_ids JSON NOT NULL,
    approved_by VARCHAR(128) NULL,
    merged_sha VARCHAR(64) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY mr_run_sha(target_project_id, mr_iid, head_sha),
    INDEX mr_run_lookup(target_project_id, mr_iid, updated_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
  ```
  - 新 `head_sha` 到来时自动将同一 `(target_project_id, mr_iid)` 旧未完成记录标记为 `SUPERSEDED`。
- **并行状态机（`packages/core/src/orchestrator/mr-auto-merge.ts`）**：
  1. **MR `open` / `update`（新 commit 或标签变动）/ `reopen` / `/auto-merge`**：
     - 校验是否匹配工作流（或显式开启）；
     - 立即与 GitLab CI **并行**启动本 `head_sha` 的工作流（租约保护下准备临时沙箱，浅克隆/拉取 target & source，执行 OCR + 自定义 `steps`，结果落盘 `mr_workflow_runs`）；
     - OCR 发现阻断项时：发布/更新结构化汇总评论，并对每条阻断项创建可解决的 Diff 行内讨论串（记录 `blocking_discussion_ids`），在 MR 通知作者及 `notify_users`（从 `users.json` 解析 `@gitlab.username`），**绝不修改业务代码**；
     - 工作流跑完后尝试评估合并门禁。
  2. **CI 失败与成功联动（`MergeRequestOrchestrator.handlePipelineEvent`）**：
     - `pipeline=failed`：若是工程/CI/环境类失败，Bot 自动在源分支拉起修复（沿用 `claimPipelineFailure` + `maxAutoFixAttempts`）；系统提示明确告知 MR Agent：**仅修复 CI/构建/环境/配置问题，绝不擅自改写业务逻辑代码；若判定为业务逻辑错误则只汇报并通知人工修复**。
     - `pipeline=success`：重置 `autoFixAttempts`，并触发当前 `head_sha` 的合并门禁复核。
  3. **人工批准 / 误报豁免 / 讨论串解决**：
     - 收到 MR `approved` 事件、审批评论 `/approve`、或误报豁免 `/waive-ocr`（均校验操作人权限；若配置了 `approvers` 则按 `users.json` 校验）时更新 `mr_workflow_runs` 并复核门禁；
     - 复核门禁时实时拉取 MR discussions：若所有 `blocking_discussion_ids` 均已 `resolved`（且无其他未解决讨论串），视为阻断项已人工消解。
  4. **门禁汇合 → 统一重写描述 → Squash 合并**：
     - 复核全部条件：MR `opened` 且 `!draft` 且 `!has_conflicts` 且 `live.sha === run.headSha`；CI 满足 `gitlab_ci` 策略；OCR 为 `PASSED` 或已豁免/全部阻断讨论已解决；自定义 `steps` 为 `PASSED`；无未解决讨论串；满足 `approval_mode`（`auto` 或已获授权人工批准）；以及扩展钩子 `canAutoMergeMr` 放行（Delivery 借此强制拦截生产路径！）。
     - **统一重写描述**：基于完整 diff + commits + 原描述生成标准 Markdown 描述（变更摘要、改动清单、验证/门禁结果、原描述中提取的 Issue 链接保留在显眼处，并在底部 `<details><summary>原始 MR 描述</summary>` 折叠保留原文），调用 `gitlab.updateMergeRequest` 更新 MR description；
     - **Squash 合并**：以标准化标题 + 摘要作为 `squash_commit_message`，调用 `gitlab.mergeMergeRequest(project, iid, { sha: live.sha, squash: merge.squash, should_remove_source_branch: merge.remove_source_branch, squash_commit_message })`，记录 `merged_sha` 与 `DONE`。

### 2.5 Delivery 层 Breaking Refactor（`@detent/delivery`）

- **彻底移除旧配置**：
  - 删除 `packages/delivery/src/config.ts` 中的 `prodApprovers` 与 `DELIVERY_PROD_APPROVERS` 环境变量解析；
  - `packages/delivery/src/hub-config.ts` 中 `jumpserver.environments.<env>.owner` **严禁裸 `@username`**，强制校验为 `user:<id>`、`group:<id>`、`role:<role>` 或 `bot`（单值或非空数组）；
  - `packages/delivery/src/agents/profiles.ts` 与 `packages/delivery/src/index.ts`：
    - 从 Hub 默认分支加载 `users.json`；
    - 生产审批人从 `users.json` 中 `active !== false && roles.includes('prod_approver')` 的用户解析（同时仍须满足 GitLab 项目成员门槛；若 `users.json` 未定义任何活跃 `prod_approver`，回退至 `DELIVERY_PROD_MIN_ACCESS_LEVEL` 校验 Maintainer+）；
    - 环境负责人通过 `resolveUserRefs(directory, env.ownerRefs, { botUsername })` 实时解析，校验无效引用与生产环境禁止 `bot`；
    - 在 `createDeliveryApp` 中注册 `canAutoMergeMr` 扩展守卫：任何涉及生产路径（匹配 `/(^|[/._-])prod(uction)?([/._-]|$)/i`）的 MR 严禁由 Bot 自动合并，保持 Delivery 安全红线。

### 2.6 Onboarding 引导与 Hub 模板

- **工具增强**（`packages/core/src/gitlab/client.ts`）：
  - 接入 SOP 的 GitLab API 查询 在返回权限与 Webhook 状态的同时，增加返回目标仓库的 `defaultBranch`、现有分支预览 `branches`（最多 20 条）、`hasGitLabCi`（是否存在 `.gitlab-ci.yml`）与 `hasOcrRules`（是否存在 `.opencodereview/rule.json`），让 Onboarding Agent 能主动识别多分支项目（如嵌入式多 product 分支）并引导用户确认配置。
- **Hub 模板与 SOP**（`examples/hub-workspace/`）：
  - 新增 `users.json` 示例、`workflows/mr/global.json`、`workflows/ocr/global-rule.json`、`skills/mr-auto-merge/SKILL.md`；
  - 更新 `agents/onboarding/AGENT.md`（开启 `allow_bash: false`，补充分支/CI/OCR 巡检 + 询问用户是沿用全局默认还是定制项目配置 + 通过检出 Hub 新分支写入 `workflows/mr/projects/<group>/<repo>.json` 并提 **Hub MR** 落盘）和 `.gitlab/issue_templates/onboarding.md`；
  - 更新 `skills/env-topology/SKILL.md` 与 `capabilities.json` 示例为新引用语法（`bot` / `user:<id>` / `group:<id>`）。
- **容器与环境变量**：
  - `Dockerfile` runtime 阶段安装 `@alibaba-group/open-code-review`（确保 `ocr` CLI 可直接运行）；
  - `.env.example` 移除 `DELIVERY_PROD_APPROVERS`，补充可选 `OCR_PROVIDER` / `OCR_MODEL` / `OCR_API_KEY` / `OCR_BASE_URL` 说明。

---

## 三、 分阶段并行执行计划与文件归属

为防止并行改冲突，严格按阶段与文件边界调度 Codex（`gpt-6.2-astra`，`service_tier="fast"`）：

| 阶段 | Track | 文件归属（严格独占） | 验收标准 |
| :--- | :--- | :--- | :--- |
| **Stage 1**（并行） | **Track 1A** Hub 用户目录 | `packages/core/src/workflows/hub-users.ts`、`packages/core/src/workspace/hub-paths.ts`、`packages/core/tests/hub-users.test.ts` | `users.json` 解析/校验/去重/停用/引用解析全覆盖，零业务污染 |
| **Stage 1**（并行） | **Track 1B** MR 工作流配置与 OCR 引擎 | `packages/core/src/workflows/mr-workflows.ts`、`packages/core/src/workflows/ocr-runner.ts`、`packages/core/tests/mr-workflows.test.ts`、`packages/core/tests/ocr-runner.test.ts` | 全局+项目扁平合并、分支通配符/排除规则、三层 OCR 规则追加叠加、`exclude` 并集、隔离 HOME、fail-closed 与脱敏全覆盖 |
| **Stage 1.5**（架构师） | 公共契约导出 | `packages/core/src/index.ts`、`packages/core/src/extensions.ts` | 导出 Stage 1 公共 API 并声明 `canAutoMergeMr` 钩子 |
| **Stage 2**（并行） | **Track 2A** Core MR Auto-Merge 编排与 Onboarding 增强 | `packages/core/src/{config,types}.ts`、`packages/core/src/db/*`、`packages/core/src/gitlab/*`、`packages/core/src/orchestrator/{mr-auto-merge,mr-orchestrator}.ts`、`packages/core/src/app.ts`、`packages/core/src/gitlab/client.ts` 及对应 Core 单测 | 并行执行、新 SHA 作废旧 run、CI 工程修复 vs OCR 业务阻塞、误报豁免/讨论解决、重写 desc（折叠原描述+保 Issue 链接）+ Squash 合并、Onboarding 分支/CI/OCR 探测 |
| **Stage 2**（并行） | **Track 2B** Delivery 用户目录 Breaking Refactor 与生产守卫 | `packages/delivery/src/*`、`packages/delivery/tests/*` | 彻底移除 `DELIVERY_PROD_APPROVERS` 与裸 `@username`，统一基于 `users.json` 解析 prod 审批人与环境 owner，接入 `canAutoMergeMr` 生产路径硬拦截 |
| **Stage 3**（并行） | **Track 3A** Hub 模板与镜像配置 | `examples/hub-workspace/**`、`Dockerfile`、`.env.example`、`scripts/bootstrap.ts` | 模板齐全、Onboarding SOP 完整、Dockerfile 内置 OCR |
| **Stage 3**（架构师） | **Track 3B** 架构活文档与审查规则 | `docs/DESIGN.md`、`docs/IMPLEMENTATION_PLAN.md`、`docs/sops/*`、`.opencodereview/rule.json` | 与最新实现 100% 同步 |
| **Stage 4**（架构师） | 验收、全量门禁与原生 OCR Review | 全仓库 | `npm run check && npm run build` 100% 绿灯；运行 `ocr review` 逐条研判，仅修复确认的真实问题并复验 |
