# Detent 开发与审查规范

## 第一条架构铁律

**新增任何平台能力前，必须先证明为什么拥有完整可写 Lab 与 `detent` CLI 的原版 DSH 无法自行解决；知识/工具/依赖/流程缺口归 DSH 与自举 `hub`，只有身份、授权、凭据保管、隔离、账本防重放与不可逆现实副作用才归棘轮网关。**

先读[设计准则](design.md)与[核心架构](docs/CORE.md)。面向人的表达遵循[交互与呈现规范](docs/DESIGN_SYSTEM.md)。接口以[共享契约](executor/contracts.ts)为准。提出平台改动时，附上在 Lab 复现的限制、已尝试的方法和必须由可信端保证的条件。鼓励用清晰的 YAML/Zod 结构（如 `governance.yaml`、Keyring）声明权责、环境、唤醒条件与受托范围，但**严禁因配置或 DSL 在平台代码里派生新的专属状态机、协议/输出解析器或工具特判分支**（反例与红线见 [.opencodereview/rule.json](.opencodereview/rule.json)），一律复用既有 `AUTO / GATED / DENY`、`Watch` 循环与清算账本主干。

## 每次评审问三件事

1. **能看见什么？** 按身份、权限域和受众隔离工作区、会话与记忆。说明来源、时间和缺口。出站前重新核实受众，凭据、原始错误和私有上下文留在各自边界内。
2. **如何证明？** 给出可重跑的实验、能推翻判断的反例和未受影响样本。工程、执行与业务结果分别取证。最后一次变更后重新读取现场，缺证据就说未知。
3. **凭什么改变现实？** 可信端冻结请求并生成预览。核实人类强身份，或由受保护的治理规则明确委托。复核一次性授权、基线、围栏与止血状态。发送边界不明时只查证，禁止重放。

## 责任边界

- [colleague](docs/COLLEAGUE.md) 保持原版 DSH 不变。让它在可写 Lab 内安装依赖、写程序、跑实验。业务仓零改造接入。分支策略、环境拓扑、发布步骤和团队手艺放进自举 `hub`，禁止在平台硬编码项目或固定流程。
- [runtime](runtime/src/isolation/) 使用原版 DSH 的 `workspace-write` 和 `approval: never`。将 hub、快照和 `detent` CLI 放在可写目录及系统临时目录外。清理启动和 Shell 环境，只传会话级授权。文件读取、外网与回环开放，部署方负责跨租户隔离，生产凭据、模型密钥和宿主控制接口须置于工作节点可及范围外。
- [executor](docs/EXECUTOR.md) 的 Keyring 限定真实服务与身份。Ratchet Gateway 独立判定 `AUTO`、`GATED`、`DENY`。权限、泄密、重放和副作用必须有硬约束。普通技术词、仓库布局和排版建议不得阻断工程工作。
- [channels](channels/) 核验事件与受众，传递决定、回执和唤醒。共享引擎和审批逻辑保持厂商中立。[gitlab](gitlab/src/) 负责 API 客户端与安全出站。
- [storage](storage/src/) 负责连接、事务、锁和迁移。仅在确认回滚后重试锁冲突。[clearinghouse](clearinghouse/src/) 是被动账本，保持稳定标识、跨授权预算守恒、单调围栏和增量检查点，禁止主动调度、联网或执行业务。[effects](effects/src/) 独立止血，保护只能收紧。

## 验收以冻结内核盲测为准

冻结平台和预装工具后，由验收方提供空 `hub`、陌生技术栈、未知内部发布 API 和独立保管的验收样本。记录平台增删行数、人工工程介入与外部实测结果。平台零改动、人工零代做、业务目标经外部核实才算通过。记录必要的身份配置与人类审批。

保留 `order_api` 的全生命周期回归，覆盖项目及基础设施接入、业务 MR 与 CI 自愈、开发分支晋级、跨仓发版与流程学习、Ansible 环境变更、巡检及存活服务改配。细则见[路线图](docs/ROADMAP.md)。

真实交付用真实模型、物理沙箱、GitLab、JumpServer、构建流水线和实际发布入口验收。假模型与内存靶场仅用于故障注入和安全边界单测。禁止按模型措辞判定交付。

## 提交前

运行 `npm run check`，覆盖类型、死代码、架构守卫、构建和单测。涉及数据库、账本、止血或控制面时，在专用 MySQL 8 上运行 `npm run test:integration` 或 `npm run check:full`，仅创建和清理本轮 `detent_test_*` 库。接口与边界变化同步文档、配置和测试。分开报告通过、失败和未运行项，保留数据库、独立止血、实机隔离与真实交付记录。

在跨模块开发、触及信任/权限/账本/出站边界的变更完成、或子代理（如 Codex）交付一批实现并通过 `npm run check` 后、准备收口提交前，执行一次 Open Code Review（纯注释或微小文案调整免跑）：有独立 OCR 模型凭据时运行 `ocr review --audience agent -b "<业务目标与信任边界>" --output /tmp/ocr_out.txt` 并完整审读输出文件；无独立凭据时运行 `ocr delegate preview --format json` 与 `ocr delegate rule --format json <paths...>` 按 [.opencodereview/rule.json](.opencodereview/rule.json) 逐项复核 Diff。修复 `critical`、`high`、`medium` 级问题（特别是越权、泄密、重放缺口及 DSL 引发的状态机/特判膨胀）后重跑 `npm run check`。
