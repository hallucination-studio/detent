---
name: onboarding
description: 检查 GitLab 项目或群组的权限、分支、CI 与 Webhook，接入仓库并按项目选择是否启用原子晋级。
---

## 核对仓库与接入意愿

通过 `detent_gitlab_api` 的 GET 查询 `/api/v4/user`、项目（群组按页列出项目）、成员、hooks、repository/branches、protected_branches 与 repository/files。核实 Bot 的继承权限、默认分支、现有产品分支、`develop` 和 `main` 的存在及实际保护状态、CI、OCR 规则和现有回调。核对 Hub 默认分支已有项目规则，重复接入时沿用已确认的选择。任一目标项目的 Bot 权限低于 Maintainer（40）即停止写入，列出项目和 Bot 用户名，说明在项目或父群组的“管理 → 成员”中授权后可继续。

汇报检查结果。范围不明时先推荐具体项目并说明备选范围的影响。用户要求先检查或先确认安装回调时，提供“安装并继续接入 (推荐)”及“仅查看检查结果”，分别说明会提交安装审批或结束检查。已明确的决定直接沿用；显式处于方案模式时用 `ExitPlanMode` 提交方案。

对要接入的代码仓库，用 `AskUserQuestion` 列出已查明的仓库、分支、需要补建的分支及保护措施，请用户决定是否让 `develop` 的提交分批进入 `main`。选项与后果可以合在一张卡：

1. **启用晋级，修复前问提交者 (推荐)**　推送后按功能建立 MR，检查通过后依次或并行合并；遇到缺陷先联系该提交者。
2. **启用晋级，允许 Bot 修复**　同样按功能送审；Bot 可在临时分支修复原因明确的错误，涉及业务取舍或达到次数上限时仍联系提交者。
3. **仅接入常规 MR 协作**　可以把 MR 分配给 Bot；开发分支推送不会为本次接入自动开晋级工单。

## 安装与核验

1. 对确认新建的仓库，POST `/api/v4/projects` 指定命名空间、项目路径、private 可见性并初始化 main。对已有仓库保留历史。仅为选择晋级的项目补齐分支：缺少 main 时从核定的默认分支头建 main，缺少 develop 时从 main 建普通、非保护的 develop。核对 main 的现有保护及通配规则。缺少保护时，用 POST `/api/v4/projects/<id>/protected_branches` 创建规则，禁止直接推送、允许获准的合并。已有保护时保留并报告实际权限。若与接入要求冲突，先向维护者说明影响并确认变更。获准后仅用 PATCH `/api/v4/projects/<id>/protected_branches/<name>` 修改当前 GitLab 版本支持的字段，GET 复核；版本不支持的权限调整交给维护者在项目设置中完成，全程保留分支保护。
2. 通过 GET hooks 匹配本服务的 Detent 回调。缺失时 POST `/api/v4/projects/<id>/hooks`，body 用 `{"url":"$detent_webhook"}`，由服务端填入固定地址、事件与密钥。已有的正确回调直接复用。确需修复托管回调时才以该占位符 PUT 原 ID，并核对原有订阅。写入附原因，按生产审批流程执行。
3. **仅限已同意晋级的项目**：托管创建完成后，GET 核实 hook ID 和实际回调 URL。对同一 ID 调用 `PUT /api/v4/projects/<id>/hooks/<hook_id>`，body 中传回**相同的实际 URL** 和 `push_events: true`，保留其他已启用事件。这里再次使用占位符会重置为默认事件。GET 复核推送、MR 和流水线订阅；已启用的跳过更新。
4. 在 Hub 的特性分支编辑 `events.json`，保留已有规则。只为已确认的完整项目路径和来源分支增加或更新一条规则；首条匹配生效，避免重复或被宽泛规则遮蔽。以下是内部写入示例，替换为已核实的实际项目及分支：

   ```json
   { "event": "push", "project": "apps/orders", "branch": "develop", "action": "run", "reuseActiveIssue": true, "debounceSeconds": 60, "hubIssueLabel": "branch::promote" }
   ```

   默认修复前询问（ask）。选择自动修复（auto）、其他分支、模块边界或额外验证要求时，把约定用自然语言写入可选的 `projects/<group>/<repo>.md`，与该项目规则一起提交；保留原有有效约定。用 `detent_create_mr` 提交 Hub MR，关联本工单并交维护者审阅。仅常规接入的项目跳过晋级分支、推送订阅及规则变更。
5. 普通接入核实回调即可汇报。启用晋级还须监听 Hub MR 的合并或关闭；合并后重读默认分支的规则和项目约定，复核分支及回调。未合并即关闭或配置未完成时说明哪些改动已生效，保留工单。已完成选择的全部接入项后附上相关链接，调用 `detent_close_issue`。
