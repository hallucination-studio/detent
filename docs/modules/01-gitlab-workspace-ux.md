# 01 · 单一 GitLab Repo 所见即所得工作面与调度中心

本模块定义引擎仓的 `gitlab/` 与团队成员的交互契约。独立的 Collaborative Hub Repo 是团队唯一的 GitLab 交付协作面，也是版本、审批、并发锁、周期对账与审计锚定的原生调度中心。

---

## 一、GitLab 原生对象分工

不同对象各司其职，避免把所有过程细节塞进评论区：

| GitLab 对象 | 职责定位 |
| --- | --- |
| **Issue** | 长周期业务意图（`Intent`）与交付总入口；用户原始正文归属用户，系统不无条件覆写 |
| **单写者总览 Note** | 一单唯一全局活看板（实例支持时置顶），合并多交付单元状态、风险、待决策锚点与节流进度 |
| **Discussion Thread** | 延迟展开的单元决策与异常协作轨道，完成后原生 Resolve 折叠 |
| **Branch / Commit** | 液态实验分支、可寻址方案版本与差异复现基线 |
| **Merge Request** | 业务代码变更、凝胶方案（`solutions/`）与受保护策略（`trust/`）的人工审查载体 |
| **Pipeline / Child Pipeline** | 独立验证平面、受保护执行作业与并行实验的原生调度器 |
| **Runner / `resource_group`** | 隔离计算与受保护执行载体，以及同资源域并发互斥锁 |
| **Artifacts / Registry** | 候选差异、多维验证报告、签名回执与不可变制品 |
| **Environment / Deployment / Release** | 真实目标变更投影、部署历史与固化版本说明 |
| **OIDC** | 受保护作业向资源所有者换取短期执行身份的凭据基础 |
| **Schedule** | 周期性未结清对账、常设授权到期巡检与可执行资产退化体检 |

顶层互斥状态标签继续封顶 **5 个**（`bot::working`、`bot::waiting-approval`、`bot::deploying`、`bot::done`、`bot::blocked`），仅作为 Issue 列表与看板的粗粒度投影，**严禁将标签本身作为业务事件路由或执行控制的唯一真相源**。

部署时通过 `npm run db:migrate -- --role control --domain gitlab` 和 `npm run db:migrate -- --role control --domain runtime` 在共享控制库应用两组迁移。`npm run start:detent` 默认监听 `0.0.0.0:3000`，可用 `HOST`、`PORT` 覆盖。配置 `DETENT_KILL_SWITCH_SECRET` 时，控制面复用[目标侧 P0 服务](04-effect-clearinghouse-and-guards.md)的签名回调处理器。

`DETENT_CONTROL_PROVIDER` 指向受信模块，默认导出提供方对象或同步、异步工厂。工厂通过 [ControlPlaneProviderContext](../../gitlab/src/server.ts) 取得调度器、审批登记表和总览投影器等共享实例。`prepareTurn` 在会话租约内提供本轮 MCP 端点，默认端点取自 `BOT_MCP_URL`。运行成功后可由 `finalize` 生成 `TurnOutcome`，退出本轮时调用可选的 `close`。

`onTurn` 返回字符串或带 `summary` 的对象，状态默认 `done`。总览保留 `waiting_approval` 与 `deploying`，仅在 `done` 时关闭该单元的讨论串。

普通 Issue 与评论在入队前解析受众，用发言人和讨论串摘要生成基础 ID，追加受众级别形成 `chat-<摘要>-<受众>`。队列键为 `[projectId, issueIid, unitId]`，与投影单元一致。投递时复核受众，发生变化时从基础 ID 重新绑定会话与权限域。批准回复按提案的交付单元入队，`chat-*` 禁止登记提案。

总览按 `unitKind` 区分 `conversation` 与 `delivery`。旧快照按 `chat-` 前缀识别对话。对话轮次及迟到的进度只能改变自身状态，不能覆写交付证据、回复或关闭交付决策串。回执检查点序号单调不减。粗状态标签优先按可见交付单元计算，仅在没有可见交付时采用对话状态。`readVisibleUnits` 只返回通过实时受众和调用方密级上限校验的脱敏摘要，`listActiveProposals` 按项目与 Issue 返回有效期内的活动提案。

Webhook 事件写入 MySQL 8 的 `inbox` 后应答。单条载荷上限 64 KiB，成功后清空正文并保留摘要。不同单元并行，同一队列按数据库时间续租。过期接管先按 `claimed_through` 重放已领取前缀，再处理后续事件。完成时校验持有者和租约代次，处理器须容忍重放。

每个 Pod 在启动和入队时唤醒投递器，后台默认每 15 秒扫描未领取或租约过期的待办队列，即使没有新 Webhook 也能恢复投递。`recoveryIntervalMs` 控制扫描间隔。定时器使用 `.unref()`，同一 Pod 同时最多执行一次扫描，并跳过本地正在处理的队列。关闭服务时 `stopRecovery()` 清除定时器并等待在途扫描结束，CLI 排空投递后调用提供方可选的 `close()`，随后关闭连接池。

受保护 Runner 支持单个 RS256 公钥或按 `kid` 索引的 `publicKeys`。配置密钥集时仅接受已知 `kid`，作业退出时调用可选的 `close()`。

**引擎仓 CI**。GitLab CE/EE 直接读取[引擎 CI 配置](../../.gitlab-ci.yml)。`verify-default` 以 `npm ci --prefer-offline` 按锁文件安装。Vitest 的 4 个 worker 与类型检查、Knip、架构检查及构建并行运行，两路全部通过才算成功。仅非受保护 Runner `detent-ci` 挂载专用卷并设置 `NPM_CONFIG_CACHE=/var/cache/detent-ci-npm`，与受保护作业的缓存和构建目录隔离。Linux 单调运行时间为依赖安装、类型检查、Knip、架构检查、测试和构建分别计秒，失败步骤保留退出码。

**独立 Hub CI**。将 [`templates/hub/.gitlab-ci.yml`](../../templates/hub/.gitlab-ci.yml) 用作 Hub 根配置，生产环境将 `DETENT_PROTECTED_RUNNER_IMAGE` 指向引擎仓构建的[专用镜像](../../docker/protected-runner.Dockerfile)并固定镜像摘要。MR 和默认分支推送触发 `verify-hub`，直接运行 `node /opt/detent-runner/dist/scripts/verify-hub-repo.js`。该作业检查仓库边界、CI、CODEOWNERS、资源所有者契约、常设授权和可选演化资产，无需 OIDC、依赖安装或引擎测试。

**五类受保护作业**。两仓均按用途签发 OIDC 令牌，使用 `detent-protected` Runner 和 `artifacts.access: none`。Hub 设置 `DETENT_PROTECTED_IMMUTABLE=1` 并调用 `/opt/detent-runner/dist/scripts/run-protected-job.js`。[统一入口](../../scripts/run-protected-job.ts)从镜像的 `dist/` 启动时，调用 [`verifyImmutableRunnerImage`](../../scripts/runner-image-manifest.ts) 对照清单核验 Node 版本、模块 ABI、镜像内 `package.json`、`package-lock.json` 和完整编译目录的 SHA-256，确认 dispatcher 存在后执行。该路径只读取镜像内的引擎文件，缺失清单即返回 `IMMUTABLE_RUNNER_REQUIRED`，始终禁止回退到仓内 TS。

引擎仓从 `scripts/run-protected-job.ts` 启动，使用 `verifyRunnerImage` 核验检出源码、包清单、锁文件、Node、ABI 与编译产物。仅引擎仓缺失清单且未启用 `DETENT_PROTECTED_IMMUTABLE=1` 时可安装锁定依赖并加载 TS。两条路径遇到清单无效或摘要不符均返回 `RUNNER_IMAGE_DIGEST_MISMATCH`。

无数据库单测、worker 独占复用库和独立新库分别服务于纯逻辑、常规集成和迁移或破坏性测试。复用前在同一事务中执行逆外键清理、账本初始行恢复和总数校验，清理失败立即销毁本次测试库。故障注入用例分文件并行，随机顺序验收验证隔离。

投递异常在 `inbox.failure` 保留 `DELIVERY_FAILED`。默认诊断 `control_plane_error` 按阶段记录 UTC 时间、白名单原因码与投递耗时。仅同一进程观测到的排队时间可计入 `queueWaitMs`，跨 Pod 或样本淘汰后为 `null`。CLI 以 `turn_complete` 和 `turn_failed` 记录模式、状态和单调耗时，未知错误统一为 `INTERNAL_ERROR`。

---

## 二、多单元并行与反评论区灾难协议

一张 Issue 支持同时推进多个具备独立身份、基线、证据与授权的交付单元（例如同步推进代码 MR、数据修补、配置切换与数据库索引）：

1. **单写者全局活总览与节流进度流**
   - 由独立投影组件作为唯一写者维护总览 Note（实例具备可靠条件写入或正文明确托管时可选用 Description 受控区；跨团队超大交付可开中心仓追踪单并在原单留入口）。
   - CLI 开启 `refreshBeforeWrite`，默认以 `createMysqlIssueLock` 实现 `serializeIssue`。各 Pod 复用 `control` 连接池，按数据库、项目和 Issue 获取 MySQL 命名锁（advisory lock），默认等待上限 15 秒。锁由同一连接持有和释放，GitLab 业务表仍为 `inbox`、`approval_proposals` 和 `approval_votes`。
   - 每次投影在锁内只查找一次总览 Note，复用 ID 和正文合并发布，保留其他单元、待发布进度和最高检查点。正文相同时跳过写入；若更新返回 404，重新查找一次并更新或重建。不同 Issue 可并行更新。受信任的控制面提供方可通过 `serializeIssue` 覆盖默认互斥实现。
   - 面对分钟级深度工程任务（如 `#323` 冷启动多步调查与自主编码），投影组件按时间窗节流更新当前里程碑摘要（如“已读取快照 → 正在运行离线对账脚本 → 已进入独立验证”），**禁止为每一步探索追加新评论**。
2. **延迟展开讨论串与通知预算**
   - 顺利推进的交付单元仅在总览表中占一行，详情下沉至 Pipeline 与 Artifacts。
   - 仅当某单元出现**人工决策、真实异常、高风险或跨团队讨论**时按需创建专属 Discussion Thread；结清后 Resolve 折叠。
   - 常规交付对普通用户的主动通知严格收口为四类：**受理 / 需要决策 / 异常阻断 / 完成**。
3. **异常必收口**：模型超时、容器中断或工具故障时必须更新当前总览与对应线程为明确阻断说明，禁止遗留“处理中…”僵尸状态。

---

## 三、物理后果首屏卡片与逐项异常回执

所有卡片延续**机械实证区与 AI 研判区物理分离**与“首屏说人话、细节进折叠”原则，并按实测反馈升级为面向物理后果的呈现形态：

### 1. 三栏物理后果确认卡（独立验证平面直出机械区）
- **第一栏 · 已实现的预期变化**：目标对象数量、核心动作、短定位码（如 `D-A6B938B0`）、验证深度（V0–V5）与验证器变异自检得分（如 `5/5`）。
- **第二栏 · 已证实保持不变的负向范围**：窗口外未触碰对象数、窗口内规则排除数、越界出站次数（0）及未授权租户/字段零变化证明。
- **第三栏 · 尚未验证的未知项**：显式列出未覆盖周期、授权后可能漂移的现实状态及仍待目标回执确认的残余风险——**绝不把未观测区域涂绿**。
- **反事实极端边界样本表**：首屏直接展示 5–8 个具体边界样本（最早/最晚/极值纳入样本 + 各核心排除原因的典型排除样本），让业务责任人一眼识破逻辑缺陷而非肉眼审几百行脚本。
- **下栏 · DSH 研判区**：业务影响摘要、历史液态先例参考、潜在风险与失败处置预案（停止/撤销/补偿/恢复/接受残余后果）。
- **折叠区**：完整规范变更摘要、目标集合摘要与多维差分报告链接。

### 2. 执行与对账回执卡（聚合成功 + 异常逐项定位）
- 授权回执仅展示本授权签名事实和逐项异常。资源回执覆盖全域。冻结变更另有 [签名覆盖证明](04-effect-clearinghouse-and-guards.md)，卡片分列本次完整确认、历史现场复核、残余、未覆盖和检查点。
- 控制面验签受保护回调，核对覆盖计数守恒、签名格式、检查点与已确认单位上界。已结清且 `coverage.complete` 为真时投影 `bot::done` 并关闭讨论串。旧回执须已结清且确认数等于预期数。偏好变化、未结清、历史目标回滚、摘要不符或接受残余均投影 `bot::blocked`。重复投递沿用原检查点，重新核验的现场结果可以变化。
- 大批量成功项保持聚合摘要（总数、已确认数、签名回执摘要、Checkpoint 摘要、未结清数 `pending`）。
- **逐项异常定位红线**：任何被跳过（如批准后用户突然退订）、进入 `MAY_HAVE_APPLIED` 后经对账恢复、部分成功（`PARTIAL`）或失败的异常项，必须逐条列出**脱敏 `target_id`、状态跃迁与原因码**，确保责任人明确知晓具体是哪几条对象未发或迟后确认。

---

## 四、三权分离批准、短定位码与 CE / EE 能力基线

1. **三权分离**：严格区分三种不同授权语义，禁止混为一谈：
   - **批准代码合入（MR Approve）** ≠ **允许启动流水线作业** ≠ **批准具体生产副作用（Grant）**。
2. **消灭手工输入 64 位 SHA**：
   - 优先使用 GitLab 原生强身份动作（精确版本 MR 审批、受保护环境审批、受保护手动作业）。
   - 在保守基线或讨论串审批场景下，仅向人类展示可读短定位码（如在专属讨论串回复 `同意 D-A6B938B0`）。短定位码只做人机定位，不充当密钥；服务端强制校验评论者真实 GitLab 身份、实时权限、讨论上下文、完整 `change_digest`、`authorized_targets_digest`、有效期及是否被新提案取代或漂移。
   - `approval_proposals` 仅保存不超过 16 KiB 的提案，冻结批次由受保护来源解析。短码永久唯一，显式允许碰撞重分配时以返回的短码为准。`approval_votes` 按短码和用户 ID 去重。投票前复核当前及既有投票人的实时证据，版本或票集变化时最多共尝试三次。基线漂移先提交失效再拒绝，记票提交后才调用 `onApprovalRecorded`。
3. **CE / EE 能力探测与保守基线**：
   - 启动时探测实例可用原生能力：EE 支持原生多审批规则、CODEOWNERS 与 Protected Environment 审批时自动启用；CE 基线下由受保护默认分支（仅 Maintainer 合入、禁强推、Bot 账户低于 Maintainer）+ 受保护执行端与清算账本独立复验角色、人数与批准者独立性。
   - **能力缺失绝不降级安全底线**：若实例无法可靠证明某高风险批准，强制走受保护独立复验或降低自动化等级。

---

## 五、受众密级与出站脱敏

- **受众密级原则**：向中心 Issue 总览或讨论串写入任何跨项目事实、链接标题或摘要前，必须核验**当前 Issue 全体可见受众的密级上限**；发言人个人有权读取的高密级信息不得自动泄漏到更宽受众的 Issue 中，高密级实证留在受限来源仓或受限存储。
- **统一出站脱敏**：所有写入 GitLab 评论、总览与 MR 描述的文本在出站前经过统一脱敏器过滤，隐去令牌、密钥、内网凭据字段及宿主机绝对路径。
