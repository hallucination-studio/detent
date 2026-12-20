# Detent 开发与审查规范

先读[设计准则](design.md)与[核心架构](docs/CORE.md)。所有面向人的表达遵循[交互与呈现规范](docs/DESIGN_SYSTEM.md)。当前实现范围和验收以本文的**防走偏铁律**与**唯一验收北极星**为最高准绳，细节参考[路线图](docs/ROADMAP.md)。

## 每次评审问三件事

1. **能看见什么？** 标明来源、时效和缺口。按身份、权限域和受众分离会话与工作区，出站前重新核实。凭据、原始错误和私有上下文留在各自边界内。
2. **如何证明？** 提供可重跑的实验、反例和未受影响样本。工程、执行和业务结果分别取证。证据不足就说未知。
3. **凭什么改变现实？** 在可信端冻结变化、生成预览、核实人类强身份（或受保护 `hub` 策略显式委托的确定性门禁）和一次性授权。目标侧执行 CAS、围栏与止血检查。发送边界不明只查证，禁止重放。

## 底座与信任边界

- [storage](storage/src/) 负责 MySQL 连接、事务、锁和迁移。仅在确认回滚后重试锁冲突。
- [clearinghouse](clearinghouse/src/) 是被动账本。保持跨授权累计预算守恒、稳定标识、单调围栏和增量检查点。业务逻辑与调度留在账本外。
- [effects](effects/src/) 只保留独立止血与迁移。保护只能收紧。
- [isolation](runtime/src/isolation/) 保留两个平台驱动（`linux-rootless` 支持按项目 `labImage`、`macos-seatbelt`）；[runtime](runtime/src/runtime/main.ts) 提供 Zone 2 stdio JSON-RPC 服务与 `RuntimeBridge`/`SessionStore`；实验室通过通用 Git 克隆（`resolveRepoRemote`/`canAccessRepo`）按受众只读挂载多业务/配置仓快照，保持生产钥匙、真实模型密钥与宿主控制入口在实验室之外。[gitlab](gitlab/src/) 负责 API 客户端与受众安全出站清洗。启动器测试与物理隔离验收分别报告。

## 防走偏铁律（禁止原地打转）

1. **业务服务零改造接入**：脏活由 `executor/connectors/` 与 `channels/` 吸收。严禁要求现网服务、数据库或跳板机先自建虚构的 `detent-cas-v1` 包装网关才能接入；连接器必须直接讲真实 GitLab API、真实 JumpServer API / KoKo、真实数据库只读/事务协议与真实发布入口。
2. **平台只给正交原语，流程归 `hub` 与手艺**：引擎 TypeScript 只提供跨项目事件感知与唤醒、多仓隔离工作区、以及 GitLab（建仓、Webhook、分支、MR、Tag/Release、受控 Merge、Pipeline 日志）和 JumpServer（只读巡检、受控作业）等不可替代的薄原语。具体的分支命名、发版步骤、Helm/Ansible 目录结构与环境拓扑一律长在 `hub` 仓与 `SKILL.md` 里，**严禁在平台代码里硬编码 `order_api` 或写死固定 SOP 状态机**。
3. **物理红线焊死，工程手脚松绑**：只在越权、泄密、无授权写现实和断线盲目重发处设硬墙。禁止把排版建议或过度防卫写成自残式硬异常（如一刀切封杀 `.gitlab-ci.yml` 等点文件、过小的单文件/文件数死限、超 4 列表格炸毁全文、把零权限沙箱内的 Skill 阉割成单行四则运算）。
4. **禁止拿假模型充当能力验收**：`upstream(solve)` 假模型与内存假靶场仅允许用于故障注入和安全边界单测。工程能力、流程学习与交付闭环必须在**真实模型 + 真实沙箱 + 真实 GitLab / JumpServer / 构建流水线**上按外部客观状态验收，禁止用脆弱的自然语言造句正则冒充验收。

## 唯一验收北极星：`order_api` 全生命周期业务闭环

任何架构演进与 PR 均以推动以下完整业务流程在**真实环境、零改平台代码**下跑通为唯一衡量标准：

1. **空 `hub` 冷启动与项目/基础设施接入**：从空 `hub` 仓起步，在 `hub` 开 Issue 接入 `order_api`——核查并配置项目负责人（项目与各环境 Owners）、接入并校验 GitLab Webhook、配置 JumpServer（`jms`）资产与环境映射、**初始化新 `helm` 项目或自主读懂并接管存量 `helm` 项目**、**初始化新 `ansible` 仓库或自主读懂并接管存量 `ansible` 仓库**。
2. **业务仓日常任务与 CI 报错自愈**：直接在 `order_api` 开 Issue 修改配置或完成简单编码任务并提 MR；模拟 CI 报错后，由 Pipeline 失败事件唤醒同事自主拉取失败日志、在私人 Lab 复现并修复推送，直至流水线转绿（受最大自愈次数约束，超限坦诚停下报根因）。
3. **开发分支自动晋级（`dev → main`）**：在 `order_api` 提交 `dev` 分支后，按 `hub` 登记的分支策略，由可信执行端独立核实绿色流水线、允许范围与无冲突基线，自动完成 `dev → main` 合并（冲突或红灯即停并说明原因，绝不强推）。
4. **跨入口发版与 Release 流程自主学习**：支持从 `order_api` 或 `hub` 开 Issue 触发发版。同事能将团队发版流程**学习沉淀为可复用的 Skill 与项目记忆**，后续无需重复教学即可按实时证据跑通：从 `main` 锁定 SHA 创建 `release/xxx` 分支 → 打新 Tag 并自动生成 Release → 异步等待流水线跑完自动唤醒 → 修改 `helm` 仓对应环境的 `image tag`（本地渲染/lint 校验后提 MR 并按环境策略合入）→ 驱动环境更新并独立回读服务恢复状态。
5. **Ansible 环境变更**：围绕已初始化或已接管的 `ansible` 仓完成环境配置/Playbook 变更，在 Lab 完成语法校验后，经对应环境负责人拍板，通过 JumpServer 执行变更并核实目标主机结果。
6. **运行态巡检与已存活服务在线改配**：在 `hub` 开 Issue 询问某个服务运行好不好时，综合 `jms` / 监控 / 配置仓的带时间戳样本给出实证判断（明确区分正常、异常、过期与未配缺口）；要求直接修改**已存活服务**的配置时，自动定位配置源头（`order_api` / `helm` / `ansible`），坚持“配置仓 MR 固化 → 负责人拍板 → JumpServer/环境滚动生效 → 回读存活实例实际配置与健康探针”闭环，杜绝脱离版本控制的线上裸改漂移。

## 提交前

提交前运行 `npm run check`（零外部依赖：`typecheck`、`deadcode`、`lint:guard`、`build` 与 `test:unit`；`.githooks/pre-commit` 同此入口）。涉及数据库、账本、止血或控制面时，另在专用 MySQL 8 实例运行 `npm run test:integration`（或 `npm run check:full`），仅创建、清理本轮 `detent_test_*` 库。环境阻塞时分开报告通过、失败与未运行项。保留真实数据库、止血服务测试与真实环境北极星验收记录。接口与边界改变时同步文档、配置和测试。
