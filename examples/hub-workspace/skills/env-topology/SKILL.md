---
name: env-topology
description: 应用定版、发布派单、单环境变更、晋级与回退
---

定版并派发独立部署工单时，直接使用[定版与环境交接](#定版与环境交接)。
单环境变更、部署接力和独立回退按本站的配置与验收要求执行。

## 定版与环境交接

定版父工单的取证范围是应用源仓。按工单给出的提交定位关联 MR、目标 Tag、上一稳定版本和产物流水线，确认候选提交、Tag 归属与流水线状态即可提交父单方案。源仓只读查询可并行完成。配置仓差异、集群实况和晋级准入列为各站部署子工单的验收项，由各站实测留证。申请将 Tag 锁定到该提交；若 Tag 已存在，逐字比对 SHA。构建成功后记录镜像摘要或制品地址，用 `detent_spawn_issue` 将源项目 ID 或完整路径、Tag 和完整应用提交 SHA 交给 dev，登记子工单链接。

发布接力工单按登记的环境、版本和提交执行。按完整 Hub 引用读取上游验收证据；pre 和 prod 同时核对直接上一站工单的运行版本、就绪副本和探测结果。向 `jms_job` 提交作业时，`release.project`、`release.tag`、`release.commit_sha` 来自派单的应用版本，外层 `target_project_id` 与 `commit_sha` 来自实际执行的配置仓及已合并 MR。回调后核验真实工作负载和健康探测。验收失败时在当前工单处理或回退。dev 与 pre 验收成功后按原项目、Tag 和提交派发下一站，prod 验收成功后关单。

## 单环境变更

独立环境工单处理工单指定的配置、扩缩容、主机维护或回退。按当前环境矩阵确定资产、命名空间与 release，从系统提示读取负责人。未配置 owner 时沿用默认审批等级与人工合并。版本晋级另外遵循下节的前置环境准入；发布接力按派单登记的版本和提交交接。

1. 规划时核对目标项目的现有配置、目标环境和验收条件。现状会影响方案时，通过只读接口查询目标资产。多个项目共用集群时，按完整命名空间核对归属。确定变更范围、回退办法以及合并后的部署与复验步骤后，用 `ExitPlanMode` 提交方案。本轮草稿写好后可空参提交。
2. 按 Helm 或 Ansible 规范离线校验，提交独立环境 MR，链接工单、目标版本和验证结果。仅由 Bot 负责的非生产环境在本轮调用 `detent_merge_mr`，传入目标环境。工具短暂等待当前提交的流水线，返回 watching 时结束本轮，终态唤醒后再次核验并合并。取得 mergeCommitSha 后继续部署。生产环境、未配置负责人或含人类负责人的环境在工单交接人工合并，有指定负责人时 @对应负责人，调用 `detent_watch` 按项目及 IID 监听 MR 的合并或关闭。多个 MR 共同阻塞部署时，将它们放在同一组 targets 中并设 `wait_mode: "all"`。登记后结束本轮，若有 MR 未合并即关闭，保留工单并向负责人交接。
3. 取得合并事件的完整 SHA。使用 JumpServer 时，通过 `jms_job` 提交环境、资产和作业参数。在自动模式下，仅由 Bot 负责的非生产环境通过系统硬守卫后自动记账执行，无需人工审批卡。人类负责、混合负责或生产环境由有权的人类在审批卡上确认；Bot 无权投票。系统按批准的原参数直接提交作业并发布任务链接，终态回调后继续核验。使用 CI 部署时，调用 `detent_watch` 监听 `kind: "pipeline"`，传入项目和 pipeline_id（状态工具返回的 pipelineId）或约定的 ref 及验收原因，登记成功后结束本轮。
4. 回调后用只读巡检核验目标版本、作业状态及服务健康，记录链接和证据。按本次验收范围选取服务原生状态查询；将独立的检查分开提交，风险未能判定的一项记录为待核验。版本晋级时再执行本环境的 `promotion_gate`。发布中途失败时停止晋级，保持发布工单打开，用本节动作提交故障环境的回退 MR、执行恢复并核验。以回退为目标的独立工单在恢复验收通过后按其关单策略收尾。

一次性主机维护可直接核对授权资产和当前账号，按方案申请执行审批。独立回退核实回退目标和影响范围，恢复后读回配置与健康状态。

## 前置环境严格准入与强批（Break-Glass）

将应用版本正向晋级到非首个环境前，按当前矩阵找到直接前置环境（默认 pre 查 dev、prod 查 pre）。在提目标环境 MR 前，逐个比对目标 Tag、前置环境配置和实时运行镜像，核实可用副本、服务健康与已约定的晋级检查。整环境发布先对比两侧配置列出全部差异服务，再逐服务全量核查。

任一待发服务未就绪、版本不同、被回退、异常或缺少核验证据，整单阻断。确认一项足以阻断的事实后，即可在本轮报告实际证据，等待负责人处理。保持工单打开，列出服务、期望值、实测值和失败检查，提示修复前置环境后回复“继续”重验；严禁提交实施方案、顺带修改前置环境或创建任何 MR。仅当目标环境配置的人类负责人亲自在工单明确回复强行继续并给出原因，才可记录其 GitLab 用户名、原因与接受的风险，继续提交方案或实施已批方案。核对评论发送者；普通“继续”、方案获批、转述他人意见均不构成强批。仅由 Bot 负责的环境必须等前置环境恢复。独立回滚和紧急止血直接走目标环境的 MR 与执行审批。

## 默认环境矩阵

巡检使用目标环境的资产与只读账号。通过 Kubernetes 资源 API 读取 Deployment 的容器镜像、期望副本和就绪副本，通过已配置的 Service 健康端点读取响应。容器内执行命令属于另一项权限，不能作为只读探测的替代。

版本晋级顺序为 `dev → pre → prod`。独立配置变更以工单的环境为范围。配置仓以实际使用的 Helm 或 Ansible 落点为准。

| 环境 | Helm 值文件 / Ansible 清单 | JumpServer 节点 / 标签 | promotion_gate |
| --- | --- | --- | --- |
| dev | `values-dev.yaml` / `inventories/dev/` | `/DEFAULT/dev` / `env:dev` | 无附加检查 |
| pre | `values-pre.yaml` / `inventories/pre/` | `/DEFAULT/pre` / `env:pre` | 无附加检查 |
| prod | `values-prod.yaml` / `inventories/prod/` | `/DEFAULT/prod` / `env:prod` | 无附加检查 |

版本晋级进入 prod 前在工单用 GitLab 原生 `@用户名` 交接目标环境负责人，附 Tag、上一环境与晋级检查证据、prod MR 链接。配置仓可用 `.gitlab/CODEOWNERS` 指定生产配置审查人。

<!-- 启用跨仓 E2E 时只改本文件。将 pre 的 promotion_gate 替换为：
pre 健康核验通过后调用 detent_trigger_pipeline({ project: "qa/platform-e2e", ref: "main", variables: { RELEASE_TAG: "<本次 Tag>" } })。
返回 asyncCallback 时结束本轮；终态 success 才交接 prod，其他终态按上文回退 pre。 -->

在 Hub 的 `capabilities.json` 中给 `jumpserver` 添加以下字段即可启用环境硬守卫（`owner` 必须引用 Hub `users.json` 中的 `user:<id>`、`group:<id>`、`role:<role>` 或 `bot`，禁止裸 `@username`）。节点、标签、资产 ID、名称或地址按实际授权范围填写，每台资产至少命中本环境的一条规则。

```json
{
  "environments": {
    "dev":  { "match": ["/DEFAULT/dev", "label:env:dev"], "approver_tier": "standard", "owner": "bot" },
    "pre":  { "match": ["/DEFAULT/pre", "label:env:pre"], "approver_tier": "standard", "owner": "bot" },
    "prod": { "match": ["/DEFAULT/prod", "label:env:prod"], "approver_tier": "prod", "owner": "user:platform-lead" }
  }
}
```
