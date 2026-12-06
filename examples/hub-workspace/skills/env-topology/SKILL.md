---
name: env-topology
description: 单环境变更、晋级与回退的共同步骤，环境落点、交接人及晋级条件
---

## 单环境变更

发布方案从当前环境矩阵读取顺序、落点和晋级条件。负责人直接取系统提示中的实时索引，它来自 Hub `capabilities.json` 的 `jumpserver.environments.<env>.owner`。未配置 owner 时沿用原审批等级与人工交接。正向晋级、日常变更和回退都按以下清单逐环境实施。

1. 先用当前工单及其环境矩阵确定资产、命名空间和 release。多个项目共用集群时，按完整命名空间查询；同名工作负载不能证明项目或环境归属。核对当前配置、运行版本和授权资产，记录验收条件、上一稳定 Tag 及其证据。按已批准方案只改目标环境的配置。使用同一 Chart 调整镜像时，在该环境的 values 文件中设置镜像 Tag，沿用 Chart 版本。独立回退工单只处理所请求的环境。
2. 按 Helm 或 Ansible 规范离线校验，提交独立环境 MR，链接工单、目标版本和验证结果。仅由 Bot 负责的非生产环境在本轮调用 `detent_merge_mr`，传入目标环境并使用返回的完整合并 SHA 继续部署。生产环境或含人类负责人的环境在工单 @对应负责人，调用 `detent_watch` 按项目及 IID 监听 MR 的合并或关闭。多个 MR 共同阻塞部署时，将它们放在同一组 targets 中并设 `wait_mode: "all"`。登记后结束本轮，若有 MR 未合并即关闭，保留工单并向负责人交接。
3. 取得合并事件的完整 SHA。使用 JumpServer 时，通过 `jms_job` 提交环境、资产和作业参数。在自动模式下，仅由 Bot 负责的非生产环境通过系统硬守卫后自动记账执行，无需人工审批卡。人类负责、混合负责或生产环境由有权的人类在审批卡上确认；Bot 无权投票。系统按批准的原参数直接提交作业并发布任务链接，终态回调后继续核验。使用 CI 部署时，调用 `detent_watch` 监听 `kind: "pipeline"`，传入项目、流水线 API 返回的 id 或约定的 ref 及验收原因，登记成功后结束本轮。
4. 回调后用只读巡检核验目标版本、作业状态及服务健康，记录链接和证据。按本次验收范围选取服务原生状态查询；将独立的检查分开提交，风险未能判定的一项记录为待核验。需要晋级时再执行本环境的 `promotion_gate`。发布中途失败时停止晋级，保持发布工单打开，用本节动作提交故障环境的回退 MR、执行恢复并核验。以回退为目标的独立工单在恢复验收通过后按其关单策略收尾。

## 前置环境严格准入与强批（Break-Glass）

正向晋级到非首个环境前，按当前矩阵找到直接前置环境（默认 pre 查 dev、prod 查 pre）。在提目标环境 MR 前，逐个比对目标 Tag、前置环境配置和实时运行镜像，核实可用副本、服务健康与已约定的晋级检查。整环境发布先对比两侧配置列出全部差异服务，再逐服务全量核查。

任一待发服务未就绪、版本不同、被回退、异常或缺少核验证据，整单阻断。确认一项足以阻断的事实后，即可在本轮报告实际证据，等待负责人处理。保持工单打开，列出服务、期望值、实测值和失败检查，提示修复前置环境后回复“继续”重验；严禁提交实施方案、顺带修改前置环境或创建任何 MR。仅当目标环境配置的人类负责人亲自在工单明确回复强行继续并给出原因，才可记录其 GitLab 用户名、原因与接受的风险，继续提交方案或实施已批方案。核对评论发送者；普通“继续”、方案获批、转述他人意见均不构成强批。仅由 Bot 负责的环境必须等前置环境恢复。独立回滚和紧急止血直接走目标环境的 MR 与执行审批。

## 默认环境矩阵

巡检使用目标环境的资产与只读账号。通过 Kubernetes 资源 API 读取 Deployment 的容器镜像、期望副本和就绪副本，通过已配置的 Service 健康端点读取响应。容器内执行命令属于另一项权限，不能作为只读探测的替代。

按 `dev → pre → prod` 推进工单指定的环境。配置仓以实际使用的 Helm 或 Ansible 落点为准。

| 环境 | Helm 值文件 / Ansible 清单 | JumpServer 节点 / 标签 | promotion_gate |
| --- | --- | --- | --- |
| dev | `values-dev.yaml` / `inventories/dev/` | `/DEFAULT/dev` / `env:dev` | 无附加检查 |
| pre | `values-pre.yaml` / `inventories/pre/` | `/DEFAULT/pre` / `env:pre` | 无附加检查 |
| prod | `values-prod.yaml` / `inventories/prod/` | `/DEFAULT/prod` / `env:prod` | 无附加检查 |

进入 prod 前在工单用 GitLab 原生 `@用户名` 交接目标环境负责人，附 Tag、上一环境与晋级检查证据、prod MR 链接。配置仓可用 `.gitlab/CODEOWNERS` 指定生产配置审查人。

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
