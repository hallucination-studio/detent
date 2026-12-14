# Detent 开发与审查规范

本仓库是围绕 **单一 GitLab Repo** 运转、基于 **原版 DeepSeek Harness（DSH，零源码改动）** 的高自主开放式持续交付系统。最高架构准则见 [设计准则](design.md)，全景总纲见 [核心架构总纲](docs/CORE.md)，分模块契约与实测基线见：
- [01 · 单一 GitLab Repo 所见即所得工作面与调度中心](docs/modules/01-gitlab-workspace-ux.md)
- [02 · 极薄入口、双速运行时与物理隔离原版 DSH](docs/modules/02-dsh-isolated-runtime.md)
- [03 · 通用能力 MCP、多维孪生与七重去相关验证](docs/modules/03-capability-mcp-and-oracles.md)
- [04 · 七类副作用原语、被动清算账本与分级授权](docs/modules/04-effect-clearinghouse-and-guards.md)
- [05 · 液态 → 凝胶 → 晶态：可执行自进化与防熵增代谢](docs/modules/05-liquid-to-crystal-evolution.md)
- [MVP · 新架构垂直验收矩阵](docs/MVP.md)
- [实测基线 · `#323 → #324` 实验报告](docs/experiments/323-324-report.md)

## 最高架构准则

> **给原版 DSH 接近无限的隔离工程创造力，让它在任务发生时临时发明程序、实验与解决方案；把安全刀刃从“限制 AI 能写什么语言/组合什么积木”彻底转向“限制现实世界实际发生的副作用、信息流与权力增量”。**

## 核心工程红线

1. **原版 DSH 零源码改动 × 物理隔离释放完整工程能力**：模型循环、上下文压缩、原生子代理委派、Skill 热发现与会话恢复直接使用原版 `@deepseek-ai/dsh-sdk-client`。计算工程池通过**跨平台内核/容器物理隔离**（macOS 开发态 `sandbox-exec` / Linux 生产态 rootless 容器或 MicroVM）开放完整的 `tool-fs`、`tool-fs-search`、`tool-bash` 与本地实验能力；严格隔离宿主机、清算账本、隐藏验收集与生产凭据，禁止以阉割工程工具替代物理隔离。
2. **单一 GitLab Repo 所见即所得 × 零自研工作流编排引擎**：GitLab 原生对象承载全部协作、版本、并发调度（Pipeline / Runner / `resource_group` / Schedule / OIDC）与审计投影。一单支持多个并行交付单元，采用**单写者总览 Note**（不覆写用户原始正文，节流同步深度任务进度）+ **延迟展开讨论串** + **4 类通知预算**，严禁刷屏评论；批准严格区分**代码合入 ≠ 启动作业 ≠ 具体生产副作用**，支持原生强身份动作与服务端全量绑定的短定位码，遵循 CE/EE 能力探测基线。
3. **四原语、七类操作族与三条安全铁律**：底层统一抽象为 `Intent / Change / Grant / Receipt`，失败处置拆分为停止、撤销、补偿、恢复与接受残余后果五类。一切真实副作用收敛为七类基础设施级操作族（`git.propose`、`artifact.publish`、`pointer.switch`、`data.patch`、`infra.apply`、`job.run_bounded`、`external.invoke`）+ 资源所有者契约，并强制叠加**信息流与 Issue 受众密级控制**及 **$\Delta\text{Authority} > 0$ 独立权力审查**。跨权限域任务拆分为独立 DSH Session，杜绝高密级上下文跨人污染。
4. **编排与清算物理分离**：独立维护极简、纯被动、事务一致的**副作用清算账本（`clearinghouse/`）**，仅承载 `Grant`、`BudgetReservation`、`EffectAttempt`、`Receipt` 与签名检查点；强制实现 `RESERVED → PREPARED → MAY_HAVE_APPLIED → CONFIRMED / PROVEN_NO_EFFECT / PARTIAL → CLOSED_WITH_REMAINDER`、原子累计预算守恒、唯一稳定 `effect_id` 与单调 `fencing_epoch`。账本源码严禁出现定时器、DAG 边、“下一步”指针或任何业务领域词；故障严格 fail-closed，与目标侧独立**仅缩权** P0 止血通道解耦。正常批量执行输出聚合回执，所有被跳过、待对账恢复或失败的异常项必须逐项返回脱敏定位引用与原因码。
5. **去相关独立验证与分级授权（T0–T4）**：绝不信任候选者自证。验证平面实施六维差分（V0–V5 降级阶梯，降级同步收紧授权，未观测必标未知）与七重去相关预言机（多粒度守恒、两轮清房盲测、隐藏 Holdout 事故集、验证器 `5/5` 变异自检、反事实极端样本首屏、负向未受影响实证、三类目的微切片）。授权支持单次精确授权（类型 A）、受限探索授权（类型 B）与正向准入的 T3-A 常设滚动授权预算。
6. **液态 → 凝胶 → 晶态自进化代谢**：首次任务脚本默认保持液态（仅存任务分支/隔离归档，配精简结构化索引控制先例读取 Token，绝不直入主干）；满足长期价值评估与维护责任后经 MR 晋级为凝胶（`solutions/` + `evaluations/`），高频稳定任务结晶为无模型确定性 CI 自动化（如容器渐进发布作为 `solutions/release/` 晶态特化方案运行）。**成熟度 ⊥ 权限**，合并入仓绝不自动赋予生产执行权；TTL 到期或契约漂移时先撤销自动推荐资格并保留审计证据。
7. **服务端身份强绑定、反剧本与活文档**：MCP 服务端仅信任入口签发的短期 `BOT_TURN_TOKEN`，异常一律 fail-closed；MCP 仅暴露通用无业务耦合原语，禁止在 Prompt、Skill 或工具描述中编写步骤化剧本；文档仅正向描述当前架构契约与不变量，架构或接口变更在同一提交同步对应文档与本文件。

## 运行与验收契约

- 原版 DSH `0.2.3-alpha.4` 的两套配置均禁用桌面提示插件 `deliverable-file-references` 和 `file-reference-local`，保留时间上下文、待办和原生子代理。工程池 `lab-bash` 仅前台执行（`enableRunInBackground: false`），默认 30 秒，显式 `timeoutMs` 上限 600 秒。
- `hot-chat` 的令牌有效期为 120 秒，仅注册 `read_task_context`。`lab` 的令牌有效期为 1800 秒。运行期限受令牌到期时间约束，余量充足时预留关闭时间。
- `verify_effect` 仅接受 `candidate_file_path`、`batch` 二者之一。`reconcile_and_read_receipt` 对整个资源域对账，执行前返回资源视图，执行后以 `receiptScope: 'grant'` 和 `change_digest` 标定当前授权。异常仅投影审计白名单，以 `targetRef` 和 `attemptId` 关联，遵守 `referencePolicy: 'OPAQUE_AUDIT_ONLY'`。
- 临时入口脚本与复现实证须脱敏归档。`archive_liquid_artifact` 要求本次授权回执已结清，未结清返回 `SETTLED_RECEIPT_REQUIRED`。[开放交付基准](scripts/run-live-open-delivery.ts) 由 `npm run bench:live` 启动，脚本调用观测仅用于诊断，宿主补存不计入代理归档。
