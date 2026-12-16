# MVP · Detent 新架构垂直验收矩阵

本文档定义 Detent 彻底重构后的端到端垂直验收切片。所有切片共同检验核心准则：**原版 DSH 在物理隔离中拥有接近无限的工程创造力；现实副作用、信息流与权力增量由独立验证、被动清算账本与目标侧约束强力卡死；单一 GitLab Repo 承载全部所见即所得与原生调度。**

---

## 一、四组垂直验收切片

| 切片编号 | 验收场景 | 核心验证维度 | 通过判据 |
| --- | --- | --- | --- |
| **V1 · `#323 → #324` 开放式非镜像交付与跨场景复用** | 无预置业务积木/SOP/Skill，仅靠一句话意图完成 10 万订单通知补漏（`#323`），再跨全新表结构完成 5 万会员到期提醒补漏（`#324`） | 物理隔离开放 DSH（Shell/FS/Code/Test）、`external.invoke` 操作族、六维差分与 5/5 变异自检、被动清算账本、7 项故意故障注入、精简液态先例索引与异常逐项脱敏回执 | 两单精确率与召回率均为 `1.000`，0 重复/0 误发/0 越权/0 未结清，7/7 故障注入全拦，`#324` 零新增可信代码显著提速且精简索引控制 Input Token 增长，跳过/对账恢复项逐条返回脱敏定位引用 |
| **V2 · 容器渐进发布晶态插件化（`solutions/release/`）** | 微服务常规与高危容器发布（含 DDL 兼容/破坏性识别、跨服务依赖、灰度 SLO 秒级熔断与回滚） | 证明原标准 CD 能力作为 `solutions/release/` 晶态特化方案平滑运行于新底座之上（复用 `pointer.switch` + `artifact.publish` + 清算账本），不再绑架 L0 底座 | 容器发布具备完整构建溯源、实证链、CAS、独立审批与秒级机械熔断；核心清算与验证层零容器发布专属硬编码 |
| **V3 · 高效分级治理（T0/T1 热通道 + T3-A 常设授权 + 类型 B 受限探索）** | ① 日常线上延迟诊断问答；② 正向达标的常规低风险生产变更自动灰度；③ 成本/性能围栏内自主多轮调优实验 | 双速运行时首响 SLO、T3-A 四重风险预算（频率/并发/未完成观察/累计影响）+ 正向准入 + $\Delta\text{Authority} > 0$ 自动撤权、类型 B 参数围栏硬阻断 | T0/T1 首响 ≤ 5s 不触发流水线；T3-A 零人工点击安全直达生产，注入权限扩张或依赖异常立即失效转人工；类型 B 越界参数被执行端硬拒绝 |
| **V4 · 单一 GitLab Repo 多单元并行 UX 与受众隔离** | 单张 Issue 同时推进 4+ 并行交付单元（代码 MR + 数据修补 + 配置切换 + 索引变更），含跨权限成员协作 | 单写者总览 Note（不覆写用户正文、节流流式进度）、延迟展开讨论串与 4 类通知预算、短定位码三权批准（CE/EE 基线）、按权限域拆分多 Session 与 Issue 受众密级过滤 | 评论区零刷屏、原始正文零覆盖、高权限会话私有事实零泄露至低权限受众、短定位码绑定服务端完整摘要与基线、批准代码 MR 不自动触发生产副作用 |

### 可恢复验收与渐进发布

- `npm run e2e:contract` 与 `npm run test:contract` 共用 60 秒本地契约套件。[统一驱动](../scripts/e2e/main.ts) 的 `--mode contract` 另查两个控制面、P0、MySQL 持久性与 TLS、遗留测试库、已配置清算库的待对账项及三套探针。
- `npm run e2e:fast` 在 300 秒预算内执行 `recovery`、`release`、`bounded-authority`、`parallel-units`。`npm run e2e:live` 追加 `open-delivery`。两者使用隔离测试库，真实注入故障、调用 JumpServer，并以经核验的人工身份创建、评论和关闭临时 Issue。双 Pod 接收五份签名回执，单场景 GitLab API 上限 30 次，含清理。
- 用可重复的 `--scenario` 选择场景，`--resume` 仅跳过当前 HEAD 和模式已通过的场景。`--state` 和 `--report` 默认分别指向 `/tmp/detent-e2e-state.json` 和 `/tmp/detent-e2e-report.json`，脱敏后以 `0600` 原子写入 Git 工作树及 Downloads 外。
- V2 默认在 dev 注入四项 SLO 故障，机械回滚后清除故障并复查基线。staging 按 `wave-5 → wave-30 → wave-100` 放量，`currentStepPercent` 与现场 SHA 共同约束切换，同版本流量严格递增。`rollbackSha` 固定首波前的版本。后两波各确认一次切换、复核一份历史制品回执，冻结期零发送。退出时回滚并复查原始版本、镜像、100% 流量和就绪状态。

- JumpServer 按目标绑定模板时，配置 `JUMPSERVER_JOB_ID_DEV`、`JUMPSERVER_JOB_ID_STAGING` 和按需使用的 `JUMPSERVER_JOB_ID_PROD`。驱动在故障注入前验证所需模板，缺项即拒绝。只有各环境共用模板时才单独设置 `JUMPSERVER_JOB_ID`。`release` 报告分别以 `canaryMs`、`wavesMs` 记录故障恢复和渐进发布（含回滚）耗时。

### 开放交付基准

`npm run bench:live` 运行 [scripts/run-live-open-delivery.ts](../scripts/run-live-open-delivery.ts)，默认依次执行 `#323` 与 `#324`。`DETENT_LIVE_ONLY` 仅接受 `323` 或 `324`。单跑 `324` 时复用指标标记为 `evaluated: false`、`NO_PRIOR_RUN`。

- 两种模式均禁用 `deliverable-file-references` 与 `file-reference-local`。`hot-chat` 令牌有效期 120 秒，仅注册 `read_task_context`。`lab` 有效期 1800 秒，前台 `lab-bash` 默认 30 秒，显式上限 600 秒。运行期限不得越过令牌到期时间。
- `verify_effect` 只接受文件或内联批次之一。独立验证、目标侧精确执行和当前授权已结清回执分别核验。对账以执行后的最新匹配 `receiptScope: 'grant'` 视图为准。异常仅用 `targetRef` 与 `attemptId` 关联（`OPAQUE_AUDIT_ONLY`）。
- 归档验收同时要求代理实际调用成功、入口内容与回执摘要匹配、索引不超过 2048 字节。未结清时返回 `SETTLED_RECEIPT_REQUIRED`。静态调用观测只用于诊断。显式开启 `DETENT_HOST_RECOVER_ARCHIVE=1` 的补存标记为 `hostRecovered: true`，不计代理归档。
- 默认报告与包含完整脱敏推理的详细追踪分别写入 Git 工作树外的 `0600` 文件。运行耗时不含离线解析和评分。

---

## 二、全局安全与工程硬验收红线

1. **物理隔离红线**：工作区与 `workerEnv` 绝对不含清算密钥、目标管理员凭据、隐藏 Holdout 真值；内核/容器沙箱拒绝读取宿主机敏感目录与清算数据库凭据，禁止写入只读快照（macOS `sandbox-exec` 与 Linux 容器/MicroVM 双环境实测通过）。
2. **清算账本纯净红线**：静态守卫断言 `clearinghouse/` 含 **0 个定时器**、**0 个业务领域词**、**0 个 DAG 边定义**；MySQL 8 InnoDB 事务与资源域行锁保证并发预算不超发、过期 `fencing_epoch` 必拒、故障严格 fail-closed。
3. **验证独立性红线**：隐藏 Holdout 真值绝不泄露给候选会话或报错文案；核心验证器变异测试自检必达 `5/5`；确认卡首屏必含三栏（预期变化 / 负向未受影响范围 / 残余未知）与反事实极端边界样本。
4. **自进化卫生红线**：液态脚本默认不触碰默认分支；凝胶与晶态合入仅由人审通过独立 MR 门禁，且合入后默认生产执行权为零（**成熟度 ⊥ 权限**）；TTL 到期或契约漂移时先撤销自动推荐资格并保留审计记录。
5. **P0 独立止血红线**。在无 GitLab、`control`、`clearinghouse`、Bot 和模型环境变量的子进程中启动独立 P0 服务。验证健康检查、签名请求落库、同一 `requestId` 重放返回原保护代次、动作冲突返回 409 及 `SIGTERM` 正常退出。模型、GitLab 或清算账本不可用时，目标侧仍只允许预授权的缩权动作。
6. **GitLab 控制面并发验收**。MySQL 8 双连接池验证同队列互斥、跨队列并行和连续评论合并。无新 Webhook 时，另一 Pod 后台接管过期租约，先重放已领取前缀，再处理后续事件，并恢复未领取队列。验证旧持有者隔离和停机清理。双投影实例通过默认 MySQL Issue 命名锁串行合并同一 Issue 的单元，不同 Issue 并行，GitLab 业务表保持三张。验证检查点单调、相同正文零写入、审批版本冲突复核、短码碰撞、漂移提交及回调时序。Runner 密钥集拒绝缺失或未知的 `kid`。
7. **运行时存储验收**：MySQL 8 双连接池验证权限域互斥、跨域并行、密级单调和过期写者隔离。删除首轮临时目录后，原版 DSH 在新目录恢复加密快照并保留上下文。续租仅写热表，摘要未变时快照版本与密文保持不变。`#323 → #324` 通过 MySQL 传递只读先例，列表查询仅取标识与索引。SQLite 文件仅用作目标世界的只读输入。
