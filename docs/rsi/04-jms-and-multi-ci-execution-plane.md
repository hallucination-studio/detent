# 04 · JumpServer 双通道、治理型 Workflow 与多 CI 发布准入

**目标。** 同一发布可更换 CI、同一服务可更换探针。每个门禁仍能指出哪一个版本通过了哪项检查，每个外部变更仍能追到具体批准、实际作业和现场结果。
本文规定 JMS、Workflow 与多 CI 执行端口。接口及放行用例是目标设计，源码锚点标明现有改造入口。[模块边界](./00-requirements-and-invariants.md#7-下游模块导航)

## 1. 职责、装配与提交接口

| 所有者 | 输入 | 对下游的承诺 |
|---|---|---|
| 01 · 领域账本（C1/C2/C4） | 接收 CI、资产、探针、步骤事件 | 按 `scope` 写实体、关系、E1 证据、事实/条件、游标及 outbox。纳管正常事件在模型分流前批处理，普通 MR 模型调用和建单数均为零。 |
| 02 · 拓扑与 Broker（C3/C8/C9） | `CandidateArtifact` 用于影子，`PublishedAsset` 用于激活 | `BrokerRegistry` 解析服务、共享观察与额度。宿主管理注册、安装资源与提交围栏。 |
| 03 · 经验与发布（C8） | 独立 episode、影子结果与人审凭据 | `commitShadowBatch`、`sealReport` 产出报告，发布后回读 Git 并交付已核验的 `PublishedAsset`。 |
| 04 · JMS、Workflow 与多 CI 执行（C5/C6/C7） | 授权资产、冻结 Workflow、具体动作批准、受信 CI | `listAssetPage`、`probe.jmsExec` 提供读能力，`actuator.jmsTask`、Workflow runner 和 CI Actuator 消费动作许可。`verifyGate` 核验各站，执行凭据回到账本。 |
| 05 · 决策、治理与通知（C6/C9） | Hub 控制单、当前指派与影响集合 | `propose`、`vote` 按轮裁决。`PermissionGate` 核具体动作，`NotifyHub` 镜像待决项并回写原卡。 |
| 06 · 迁移与验收 | 逐对象覆盖义务、源内水位和真实端点凭据 | 封存屏障，驱动 `TopologyCoordinator.activate` 与 `drain`，从业务入口核对在途发布和远端效果。 |

现有 `createDeliveryApp` 包装 `createDetentApp`，组装静态和 Hub 动态 capability、poller 与审计库。目标是在 Core 的 `DetentExtensions` 增加宿主 Broker 安装钩子，由 Delivery 注入实现。Core 单独启动时相应服务不可用。[装配](../../packages/delivery/src/index.ts#L35) · [动态能力](../../packages/delivery/src/index.ts#L85) · [扩展接口](../../packages/core/src/extensions.ts#L215)

```ts
// 拟增 Delivery 安装钩子。两个 provider 分别在自己受管的安装上下文绑定。
// createDeliveryApp 作为扩展传给 createDetentApp。由拓扑 stage 调用，access 来自宿主。
const extensions = {
  async installBroker(registry: BrokerRegistry, access: Access, registration_id: UUID,
    service_key: "probe.jmsExec@1" | "actuator.jmsTask@1"): Promise<ResourceId> {
    const provider = await deliveryProviders.resolveAuthorized(access, service_key)
    return registry.bind(access, registration_id, provider)
  }
}
type Enforcement = "remote_conditional" | "native_required_check" | "observation_only"
type Gate = { gate_key: string, target_ref: string, enforcement: Enforcement }
type Action = { action_digest: Digest, target_ref: string, enforcement: Enforcement }
type GatePolicy = { policy_revision: U64, policy_digest: Digest }
declare function verifyGate(gate: Gate, release_root_id: UUID, subject: Subject, policy: GatePolicy,
  caller: Access): Promise<Pass | Pending | Blocked>
```

- Delivery 提供两个 HostProvider 工厂，其 contract.service_key 分别为 `probe.jmsExec@1`、`actuator.jmsTask@1`。拓扑宿主在隔离安装中保存 bind 返回的资源 ID，只有拓扑 COMMIT 后才能权威调用，排空时按原注册 release。
- 工具工厂、老会话工具、Workflow runner 共用目标校验与 Broker 内核。Delivery 构造客户端并持密钥。Core 只依赖接口，支持独立装配和缺 provider 的失败返回。[现有能力工厂](../../packages/delivery/src/jumpserver/tools.ts#L122)
- `resolveTicket` 冻结 scope、服务槽、`registration_id + epoch`、`grant_revision`。执行时核主体、角色、Mission 或即席授权、后端权限与资产可见集。提交结果及预占时重查路由、租约、撤权修订和当前 `policy_revision`，以 `policy_digest` 识别冻结内容。
- `U64` 用无前导零的无符号 64 位十进制串，按数值比较。修订、轮次、epoch 与 seq 沿用此类型。`mission_id` 在即席请求可空，`investigation_id` 跨重启不变。流位置取 `(bucket,scope,source_id,stream_shard,seq)`。
- `component_id` 标识逻辑资产，`code_digest` 绑定候选字节，`content_digest` 包括报告，`git_sha` 定位 Hub 提交。`topology_revision` 标识修订，`workflow_run_id` 标识一次运行。发布级条件和决定以 `release_root_id` 为主体。
- 下文 `H` 用 00 的 JCS/SHA-256。摘要外显 64 位小写十六进制，SQL 为 `BINARY(32)`。外部 ID 按原生大小写，SQL 唯一键各列非空。

## 2. C5 · 从凭证绑定一直封到传输层

**现有行为。** Hub schema 接收一个 `auth` 和可选 `default_account`。解析后同一 `auth` 被赋给两端。环境变量已经区分两套 API 凭证，只有只读 OS 账号配置项。[Hub schema](../../packages/delivery/src/hub-config.ts#L16) · [解析](../../packages/delivery/src/hub-config.ts#L58) · [双重赋值](../../packages/delivery/src/hub-config.ts#L63) · [环境配置](../../packages/delivery/src/config.ts#L97)

| 入口 | 目标配置与失败行为 |
|---|---|
| Hub / 环境变量 | `readonly_auth`、`job_auth` 各为独立的 token 引用或 AK ID/secret 引用。`readonly_account`、`job_account` 按实例、组织和受管资产绑定显式 OS username。补 `JUMPSERVER_JOB_ACCOUNT`。受限宿主解密，工具参数无覆盖入口。 |
| 加载/轮换 | 对实际 API 主体及账号授权作只读查验，验证不同 API 主体及各自 OS 权限，读身份仅能执行审定读操作，写身份限任务中心。不同 token 文本不能证明主体分离。缺证明、复用身份或绑定歧义时停用受影响能力，返回脱敏 setup hint。 |
| 旧配置 | 识别单 `auth` 为待迁移状态。仅装配可独立证明权限的一端。不从 `default_account`、workflow.account、第一项授权账号或另一个通道填空。Hub 禁用、配置失效及撤权同步停止新领取。 |
| 传输 | 拆只读客户端与任务客户端。`getAsset`、账号查询、作业结果读取显式传绑定身份。查账号详情兼容旧 JMS，但必须匹配已授权的活跃 username，再按当前 alias 取 KoKo token。写前绕过旧账号缓存。 |

目前 `getAsset`、`getJobResult` 允许凭证回落，`selectAccount` 在未指定时选择第一项。必须连同 `ShellRequest.write` 及其两个代码路径一起改。[资产鉴权](../../packages/delivery/src/jumpserver/client.ts#L339) · [选择账号](../../packages/delivery/src/jumpserver/client.ts#L389) · [结果鉴权](../../packages/delivery/src/jumpserver/client.ts#L607) · [传输签名](../../packages/delivery/src/jumpserver/client.ts#L23)

### 2.1 封闭旧批准与跨版本派发

1. `jms_exec` 新 schema 只受理显式 `inspect`。缺 intent 的旧输入原可进入写分支，一律按旧写处理。删除写卡、manual guard、`exec:<批准>` 写入及 `runShell({write:true})`。只读传输签名不含 write，解析器严格拒绝多余字段。[工具 guard](../../packages/delivery/src/jumpserver/tools.ts#L179) · [执行入口](../../packages/delivery/src/jumpserver/tools.ts#L207) · [写调用](../../packages/delivery/src/jumpserver/tools.ts#L222) · [底层分流](../../packages/delivery/src/jumpserver/client.ts#L436)
2. 混部升级先停旧 dispatcher 领取并隔离旧执行身份/会话。记录旧 Pod 在途发送，封住新发送后回收可证明未发出的领取。记录切换代和最低执行器版本。所有存活实例确认封闭后才开放新通道。版本检查同时覆盖 resume、handoff、旧 outbox 和回调入口。
3. 在原会话租约中锁 approval、派发表与执行行。`PENDING` 或 `APPROVED/QUEUED` 且确认从未交给发送者的旧写批准改 `EXPIRED`，取消未发意图。按原键一次回写原卡原因。新任务申请独立批准，不自动改投。[现有派发 CAS](../../packages/core/src/db/repository.ts#L818)
4. `IN_FLIGHT`、`UNCONFIRMED`、已有占位或无法证明未发，持久冻结。已知终态留存历史。旧 KoKo 直执可能没有作业 ID，须以会话/账号/主机审计和现场证据核对，无法唯一证明则留原单待核实。重启或 `/reset` 均不得释放动作占位。

### 2.2 1,000+ 服务的资产投影

- 节点树已有分页。资产响应在解析时丢 `next`，按环境筛选只取一次至少 200 条的候选页。保留交互式限量，由适配器解码原生页，目录端口统一为 `listAssetPage(query,cursor) → AssetPage{ items, next_cursor }`，`next_cursor=null` 表示已证终页。[节点续页](../../packages/delivery/src/jumpserver/client.ts#L246) · [资产页解析](../../packages/delivery/src/jumpserver/client.ts#L106) · [单页查询](../../packages/delivery/src/jumpserver/client.ts#L326) · [环境筛选](../../packages/delivery/src/jumpserver/tools.ts#L171)
- 针对同一实例/组织/授权主体遍历 `perms/users/self/nodes/` 和 `perms/users/self/[nodes/{id}/]assets/`。固定同源端点，仅使用已校验的续页参数，检测重复游标。若列表格式不能证明终页，整代标为未完成。
- 每页暂存代次、节点 UUID、资产 UUID、标签和关系。以 `(scope,kind,authority,native_key)` 裁决身份，资产自然键含实例、组织、资产 UUID。重命名更新属性，跨页重复合并边，同名服务按来源区分。
- 遍历所有分页并校验`grant_revision`、成员与删除依据后 CAS 发布完整代。分页漂移需增量补齐或重扫。中断保留旧代，缺失只标覆盖缺口。授权撤销即时收窄可见性，不等删除扫描。
- 每次操作对全目标集重查归属、活跃、黑名单、账号与环境。重叠环境取最严生产约束，归属无法证明则暂停写。没有当前权限的对象不出现在计数或日志里。[现有资产保护](../../packages/delivery/src/jumpserver/tools.ts#L79)

### 2.3 `probe.jmsExec@1` · 慢路径与采样路径

| 调用 | 受理、传输与提交 |
|---|---|
| 即席 `inspect` | 先授权，持久登记 E1 查询意图/脱敏参数。新命令批逐项经 `requiresShellApproval` 快筛及 `validateShellCommands` 的 Jev 审查。否决、超时或部分未验证均停止整批。在只读 OS 权限下执行。[风险检查](../../packages/delivery/src/jumpserver/tools.ts#L185) · [逐批核验](../../packages/delivery/src/jumpserver/guards.ts#L58) |
| 已验证操作 | `requestObservation` 返回带状态和覆盖的 Observation。Broker 用 `resolveTicket` 冻结路由和授权，经 `invokeRead` 调用类型化读并录带。`op_digest` 限定程序、参数、可返回字段、错误码及资源上限。宿主校验枚举、范围、资产权限并绑定固定 argv。成功、超时、截断和错误均在进入 guest、录带或日志前裁剪。 |
| 传输选择 | 已配置 KoKo 时，用只读身份向 `authentication/connection-token/` 申请绑定资产和 alias 的短期 token，校验配置的主机密钥，经 SSH exec 运行。无 KoKo 时只读身份按账号走任务中心 `adhoc/shell` 并等待终态。失败不升级账号。[KoKo](../../packages/delivery/src/jumpserver/koko-ssh.ts#L8) · [adhoc](../../packages/delivery/src/jumpserver/client.ts#L492) |
| 结果 | E1 为每次物理采样分配不可变 `attempt_id`，依次持久化 `INTENT → DISPATCH_STARTED → RESULT`。开始 CAS 胜者提交后发包。仅意图可原样续办，已开始无结果保留原时刻缺口，新采样用 `supersedes_attempt_id` 回链。交付前记录单位、窗口、覆盖、有界证据、发现及排除理由。 |
| 常驻/按需 | 热路径和常驻每样本零 Jev、零 LLM。`on_demand` 空闲定时器、租约、JMS 请求全为零。`standing` 须有有效读 Mission 和预算。同权限/查询/新鲜度合并观察，每次读取复验可见范围。 |

例如 Kafka lag 操作只受理授权的集群/组实体、有限窗口与枚举聚合方式。宿主把实体映射到受管端点与固定命令参数，验证输出分区集合与 offset 类型，向调用者返回覆盖和有界聚合。连续分区时序留在遥测源。

**跨 Pod 额度。** Broker 独占共享观察键的定义。使用 `auth_scope_digest` 区分信任域、后端、账号及可见资产，`visible_digest` 只作适配别名。`service_key`、规范查询和新鲜度窗随票传递。同键合并等待者，每次物理采样按实际资产计费。

- `rsi_probe_slots(quota_scope, slot_no, claim_token, hard_deadline)` 以 `(quota_scope,slot_no)` 为主键。预置全局 32、每域 8、每节点 2、每资产 1。节点与资产含实例/组织，所有 Pod 共享全局槽。
- 通过 00 §5.1 的同一事务入口，按 global → domain → node → asset 预占全部适用槽。选配租户在全局之后、选配后端在域之后，同级按完整 PK 升序。观察领取和槽预占同事务，额度不足整组回滚，按最早到期工作重排。
- DB UTC 时钟签发 `caller_wait_until`（2 s）和 `operation_hard_deadline`（自预占最长 10 s）。前者只结束调用方等待。后者写进槽的 `hard_deadline`，所有传输继承剩余预算，不能施加硬截止的传输停用。仅实际终止或到硬截止才按原 `claim_token` 释放，迟到结果核 token、授权与路由。
- 熔断按 `(实例,组织,资产,只读操作)` 持久计数，使用完成代 CAS，成功归零。连续超时 3 次进入 OPEN 60s。到期 CAS 仅给一个 HALF_OPEN 探测，成功关闭，超时/失败重开。领取后 Pod 死亡按硬截止计一次超时，积压观察保留未知。

## 3. `actuator.jmsTask@1` 与 E6 对账

`submit(approval_id, action_digest)` 只接受账本中已批准的 `Action`。输入还原自冻结快照。guest 无任意命令、playbook 路径或 URL 输入。宿主复用 `jms_job`、合并检查、参数校验和按配置合并 SHA 的归档上传。[任务入口](../../packages/delivery/src/jumpserver/tools.ts#L234) · [归档 SHA](../../packages/delivery/src/jumpserver/playbook.ts#L52)

1. 事务复核 `PermissionGate`、路由、目标及动作摘要，按 00 §5.1 锁批准、跨 run 冲突集及执行行。以 `job:<approval_id>` 预占唯一执行行，置 `dispatch_phase=PREPARING`。重复领取读原行。[现有预占](../../packages/delivery/src/jumpserver/tools.ts#L323) · [执行唯一索引](../../packages/delivery/src/db/audit.ts#L82)
2. `delivery_executions` 行另存已确认的 `playbook_upload_id`、`job_definition_id`、发送者及其围栏、`send_started_at`、`operation_hard_deadline`、provider 声明的 `remote_idempotency`（键/作用域/有效期或不支持）和 `audit_watermark`（provider 能证明完整的范围、末位/时刻、误差及证据，缺能力记未知）。准备 ID 单独提交并绑定实例、组织、内容及原批准。
3. 以任务账号上传 playbook。有变量先创建非周期、非即时定义。接管须先围栏旧准备者，提交准备 ID 和领取不可逆发送权均须核当前租约、阶段及围栏。准备中断可按原批准核对并复用已确认资源，凭幂等键或受信查询恢复缺失 ID，仅确认无执行效果的准备可续办。无变量的 `POST ops/jobs/`（`instant:true`）和有变量的 `POST ops/job-executions/` 均为不可逆提交。[上传](../../packages/delivery/src/jumpserver/client.ts#L507) · [两种提交](../../packages/delivery/src/jumpserver/client.ts#L413)
4. 发送者再次核批准有效期、资产、现场、发送上界及目标门禁。以一次 CAS 从准备阶段置 `dispatch_phase=SUBMIT_STARTED` 和 `state=UNCONFIRMED`，写入发送窗口后提交。仅该胜者可在期限内发送一次。comment 含会话、仓/MR、配置 SHA、原批准和 `action_digest`，证据另含账号、精确资产集、应用 SHA 与制品。[现有 comment 与回执](../../packages/delivery/src/jumpserver/tools.ts#L334)
5. 收到权威受理回执后同事务 CAS 到 `PENDING/RUNNING`、绑定真实 execution ID、记回执。缺回执时走 §3.1，幂等能力亦不授予第二次发送权。作业终态和独立现场后置条件分别记证。
6. `DeliveryJobPoller` 按 `next_poll_at` 每批 ≤50 用 `SKIP LOCKED` 领取，按登记实例查真实 ID。终态回调和最多三次日志补读分开，老会话及 Workflow 按原消息或步骤键续办。[领取](../../packages/delivery/src/db/audit.ts#L150) · [状态读取](../../packages/delivery/src/jumpserver/client.ts#L585) · [终态回调](../../packages/delivery/src/jumpserver/job-poller.ts#L64) · [会话入箱](../../packages/delivery/src/index.ts#L180)

`enqueueSessionInbox(tx,…)` 使用 `session_inbox.event_id = effect_key`。在同一连接上，`inserted` 或负载相同的 `existing_same` 才能提交入箱确认及 outbox 已交接。`conflicting_payload` 隔离，`target_unavailable` 保留待办，busy 只改 `next_due`。提交后唤醒。消费者按原消息 ID 将结论、后续待办与消费 ACK 另行原子提交。

日志按已知真实 ID 复用 HTTP 结果、分页 Ansible log、WS task log 的降级顺序，日志脱敏、限字节并记录截断。日志不可用单独补读，避免重驱动已结算步骤。[结果日志](../../packages/delivery/src/jumpserver/client.ts#L539) · [分页日志](../../packages/delivery/src/jumpserver/client.ts#L547) · [WS](../../packages/delivery/src/jumpserver/client.ts#L571)

### 3.1 未知派发认领器

`needs_poll` 的生成列只覆盖运行、待回调、补日志。`job:<approval_id>` 也没有可查询的远端 URL。新增按 `(state,reconcile_at)` 领取的对账队列，由 Delivery onReady 启停，与状态轮询并行。[现有筛选](../../packages/delivery/src/db/audit.ts#L75) · [现有客户端解析](../../packages/delivery/src/index.ts#L148)

| 对账步骤 | 证据与事务结果 |
|---|---|
| 定位 | 按 `scope`、冻结实例/组织和审计读权限分页列举该 JMS 版本可查的执行历史，按定义取真实 execution 和详情。适配器启动验证此查询能力。兼容有变量作业，从 execution 追到含 comment 的定义。禁止把定义创建当作作业受理。 |
| 匹配 | 完整解析 comment 的 `approval_id`，比对受信提交者、配置仓/MR/SHA、规范化资产全集、作业版本/参数或已绑定定义摘要、远端执行时间落入含误差的派发时段。保留原始凭据摘要。可见范围、分页或版本证明不全按无法核实处理。须封死旧 sender（含在途提交），核 provider 对该范围的可证审计水位已覆盖最迟可能受理时刻及误差。记录水位值和证明，缺能力或仅有本地墙钟均无法裁定唯一性。 |
| 唯一命中 | 满足上行完整性条件后，依全局锁序锁原批准、冲突集和执行行，验证对账租约、`approval_id`、占位符仍匹配，唯一约束 `(scope,实例,组织,远端执行ID)` 仅作用于已认领的真实 ID。扩展现有 `confirmSubmission`，在同一事务提交认领、步骤及动作更新。另一 Pod 命中同一回执只读结果，随后由 poller 跟完。 |
| 0 / 多命中、旧 sender 未封死或水位不足 | 留 `UNCONFIRMED`，写候选摘要、缺口、下次核对时间，退避复查。歧义或超过核对期限在原执行单请求有权限者补权威证据。释放查询租约仍冻结后续步骤、补偿、重试与关单。暂时查无、断网、超时、重启都不是未发证明。 |
| 历史未知 | 沿原批准、原实例处理。可认领的任务进入同一流程。来源实例或旧直执审计缺失则维持冻结。当前协调器可用受限回查身份复核原动作的审计凭证，退役回调只留审计。 |

新增非分区回执表 `rsi_jms_claims`，主键为 `(scope,jms_instance,org_id,execution_id)`、唯一键为 `approval_id`，所有键列非空。普通提交回执与未知认领共用这一条插入路径。事务内写回执、更新执行及动作状态，任一冲突整个回滚。重读胜方，若绑定不一致则记录歧义。
`SUBMIT_STARTED` 后接管者只按原 `approval_id` 与权威证据唯一认领。任何未决项维持 `UNCONFIRMED`，保留跨 run 冲突占位。只有权威终态或明确拒绝凭据可结算失败，后续新动作须重验现场、提升 `operation_generation` 并另领批准。[现有确认 CAS](../../packages/delivery/src/db/audit.ts#L104)

## 4. 服务生命周期和环境变更的 Workflow/v1

`rsi/workflows/<slug>/<version>/` 固定 `manifest.json,workflow.json,shadow.json` 等全部文件。Hub MR 的独立人审须覆盖最终内容、能力集合、服务/环境选择器、最大爆炸半径及允许的补偿。发布端回读 Git，`PermissionGate` 核验评审主体与包络，SQL 装载指定提交。评审后内容漂移需重新评审。
每个步骤声明 `{step_key,depends_on,service_key,operation_ref,input_schema,target_selector,precondition,postcondition,timeout,compensate_with,enforcement}`。安装时校验依赖与补偿图可终止、引用可解析、输出类型一致，验证所需现场读能力也已授权。

| MySQL 表 / 版本 | 唯一键与冻结数据 | 可变列与提交 |
|---|---|---|
| `rsi_workflow_runs` v1 | PK `workflow_run_id`。U `(scope,request_key)`。`workflow_digest=content_digest`。固化 `component_id,git_sha,topology_revision`、主体、服务/环境/资产快照、配置仓/MR/合并 SHA、应用仓/Tag/SHA/制品、`grant_revision,policy_revision,policy_digest`、人审引用、补偿 DAG、基线容量。 | `status,revision,lease_owner,lease_until` 及预算。按唯一键重读胜方，逐项比对冻结的 `workflow_digest` 与目标快照，完全相同返回原 run，任一差异报冲突。 |
| `rsi_workflow_steps` v1 | PK `(workflow_run_id,step_key,operation_generation)`。外键到同 scope 的 run。存前置条件/有效期、冻结参数、目标、后置谓词、期限、补偿边、依赖证据。 | `state,revision,action_digest,actual_evidence`。短事务核依赖和租约，已完成步骤只读，传输重试/接管保留原代。 |
| `rsi_actions` v1 | U `(scope,idempotency_key)`、U `(approval_id)`，指向 Core `approval_requests.id`。幂等键对 Workflow 取 H([scope,workflow_run_id,step_key,operation_generation])。动作必须声明 `enforcement`。一动作绑定一个主体、操作、资产集、冻结版本、环境、风险和补偿范围。 | `state,registration_id,epoch,execution_ref,reconcile_at`。索引 `(state,reconcile_at)`。一次自动授权也落批准行。补偿有自己独立的步骤键与批准。 |

**推进条件。** run 由 `PLANNED→PREFLIGHT→CANARY→VERIFYING→EXPANDING→FINAL_VERIFY→SUCCEEDED`。任一需要拍板的边进 `WAIT_APPROVAL`。`decision_key` 表示选择，`(decision_key,generation)` 绑定本轮卡、票及答复。A→B→A 需重裁时 A 开新代。过期许可须重新授权。ASK/PLAN/调查票仅能推进决定，自动或人工获准的具体动作才签发可消费一次的 `approval_id`。失败/未知的恢复按下表确定。

- 规划事务冻结全目标及当前健康实例数。锁定每服务/环境的活动变更与容量预算。多个 run、批次或重试不能分摊额度绕过半径。重查现场漂移后重新裁决，运行中缩权立即生效。
- 自动边限低风险、纯 Bot 负责的非生产单服务、单环境。首批 1 实例，整次累计去重影响实例 ≤ `min(5, max(1, floor(实例数×5%)))`，基数用冻结的实例数。实例为空或无基线时转人工。补偿目标限已影响集合。
- 任一步会触及最小健康副本或流量冗余、超包络、人工负责、prod、高危或跨信任边界时，在副作用前停住。治理端通过 `propose` 将影响、仍健康副本和方案写原卡。人工方案仍须满足硬性健康约束，生产核 `prod_approver` 和 owner。[人工资格](../../packages/delivery/src/agents/profiles.ts#L255)
- `READY→WAIT_APPROVAL→RESERVED→UNCONFIRMED→ACCEPTED→VERIFYING→SUCCEEDED`。有明确回执可在同事务确认受理。`vote` 锁内重读当前事项、授权、槽与代。`PermissionGate` 在动作预占和派发前核身份、目标、版本、操作与授权。读步骤无外部写批准。
- 预检查流量、Kafka backlog/组成员接手、定时任务、依赖、健康副本和冗余。上线先备容量再导流。升级/限流/配置切换先对金丝雀变更。下线先摘流再验证迁移，然后缩容。每一批现场达标才可扩量。
- 现场复验从独立读通道记录实际版本/制品、路由、窗口内流量、组消费、健康及副本。无响应留待核实。后置条件稳定满足、所有动作对账结束才可结束该站。

| 失败位置 | 唯一允许的后继 |
|---|---|
| 预检/批准失败 | 停在原步。无外部派发。重规划有变化须重新绑定批准。 |
| 摘流成功、缩容确定失败 | 在切入 `COMPENSATING` 的事务续持正向步骤同一 `(scope,service,environment)` 冲突集，所有 run 预占时均检查其持有人。只短时持 SQL 锁，持久占位跨网络及接管保留。依图恢复容量→验健康→恢复路由→验流量/副本。各补偿边独立批准、复验，整条补偿链结算、现场达标且无未知动作后才释放占位。 |
| 缩容或补偿可能已受理 | run 进 `RECONCILING`，依赖步和冲突 run 停领。唯一认领后再按终态、现场后置条件决定下一步。补偿丢回执在自己的 `approval_id` 下置 `UNCONFIRMED`，沿 §3.1 唯一认领。竞争 run 在认领、终态和现场复验完成前不能取得冲突集。 |
| 补偿明确失败/权限已失 | `BLOCKED`，保存已恢复部分与剩余风险，回原执行单。不可逆数据删除作为独立动作、独立人工审批和后置核验。默认下线保留数据。 |

## 5. `ReleaseAttestation/v1` 与三处门禁

下列为目标线协议。宿主为每个逻辑检查生成一条不可变证明，发布发生以源仓权威身份和稳定发生键登记不可变 `release_root_id`，发 Tag 前即可创建。四类 subject 分别以带来源证据、`valid_from` / `valid_to` 的关系连到该根。换 head、建 Tag 和换 CI 均保留根，同 SHA 多 Tag 不自动归并。`Repo` 取受信 Git 实例 ID 和稳定仓 ID。`Oid` 取对应仓格式的完整小写对象 ID。`Digest` 为 64 位小写 SHA-256。SQL/API 只对授权 scope 开放。

```ts
type Repo = { instance: string, id: string }
type Subject = {
  subject_kind: "mr_head" | "app_commit" | "tag_build" | "config_merge"
  source_repo: Repo, target_repo: Repo, sha: Oid, ref: string, target_ref: string | null
  tag: string | null, mr_iid: string | null, environment: string | null
}
type ReleaseAttestationV1 = {
  schema: "ReleaseAttestation/v1", scope: UUID, issuer: string, installation: string
  repository: Repo, release_root_id: UUID, subject: Subject, logical_check: string
  workflow_id: string, workflow_version: Oid, run_id: string, attempt: number
  conclusion: "success" | "failure" | "cancelled" | "pending" | "revoked"
  artifact_digest: Digest | null, observed_at: UTC, issued_at: UTC, expires_at: UTC
  policy_revision: U64, policy_digest: Digest, evidence_url: string, evidence_digest: Digest
}
```

- `issuer,installation,repository` 标识 CI 的受信实例、安装及实际执行仓。`subject` 标识业务仓。平台镜像须有治理登记的映射并回证源 Git 对象、不可变 workflow 版本与制品。run ID 为原生字符串，attempt 为正整数。时间为 UTC RFC 3339。
- `mr_head` 要求 MR IID、真实源/目标仓、源 ref、目标 ref、当前 head。`app_commit` 指向发 Tag 前已存在的应用提交。`tag_build` 必有真 Tag、Tag ref 和制品。`config_merge` 必有配置 MR、合并 SHA 和目标环境。字段全部出现，不适用者才可为 null。策略要求产物的检查一律须有 digest。
- `POST /internal/rsi/attestations/verify` 仅受信宿主调用，输入 `{scope,release_root_id,gate,subject,run_ref}` 或签名封装。从策略取端点/安装凭证，忽略自报信任信息。`GET /internal/rsi/attestations/{attestation_ref}` 在认证上下文的 scope 内授权回读。`attestation_ref=H(已核验载荷)`。落证身份含 issuer、installation、repository、run、attempt、subject、检查。追加状态观察/撤销证据。
- Webhook 验证来源和投递身份后持久入流，只触发回查。API 适配器查仓、完整 run、attempt 全集、workflow 版本、必需 job、终态及制品 provenance/digest。分页不全、服务不可达时返回 `Pending`。签名方式校验固定算法/受信 kid、公钥、受众、签名域与 JCS 载荷、签发/失效时间、撤销状态。
- 签名封装 v1 为 `{payload,protected:{alg:"Ed25519",kid,aud},signature}`。签名消息为 UTF-8 JCS(["ReleaseAttestation/v1",protected,payload])，签名用无填充 base64url。受众须与当前宿主一致，只按受信 issuer/installation 的固定公钥集找 kid。拒绝重复 JSON 键、未知字段和非规范值。
- 要求 `observed_at ≤ issued_at ≤ now < expires_at`，有效期上限取当前策略。摘要回指宿主已保存或从受信端点取回的有界证据字节。签名或摘要不符即 Blocked，越权读取拒绝并隐藏该引用。API 核验路径由宿主构造同一载荷，以宿主 verifier 密钥签收并记录取证端点和原始摘要，供方签名与宿主签收分别标明验证来源。
- 验证 API 的 run_ref 为受信 provider、安装、仓 ID、run ID 和可选 attempt，适配器独立查最新 attempt。按 scope 从根及证据时刻有效的关系还原期待的 subject，与请求和证明逐项比较。同一次证据提交的重投按其摘要返回原引用。在动作门禁内按全体必需检查求交集，记录实际采用的引用与查证时刻。
- 对同一逻辑 subject 和检查，存不可变证据行与单独的当前选择指针。以当前注册/epoch、`policy_revision` 与源内最新证据版本作 CAS。取消、撤销或更新 attempt 一次写新事实、阻断条件、失效通知。保留此前成功记录。
- 静态签名只证明该次观察。门禁用 API 或带时效的权威签名最新集合/撤销清单，确认本对象本检查的最新 run/attempt。缺最新性即等待。仅允许策略映射内的触发源、fork、workflow 和全部检查。同 SHA 陌生 fork、给链接、旧绿后新红/重跑中、取消、过期和撤销都不能通行。
- 每个 gate 和每种动作（含建 Tag、接力、部署/JMS、补偿与 CI 重试）的清单逐项必填 `enforcement = remote_conditional | native_required_check | observation_only`。严格发布对 gate 及其动作都只接受前两类。未声明、保护缺失/可旁路、实况不可查均阻断该站写入。
- `verifyGate` 返回 `Pass{gate_key,release_root_id,subject_digest,attestation_refs,check_set,authoritative_route,attempt_set_revision,grant_revision,policy_revision,policy_digest,valid_until,enforcement,target_ref}`、`Pending{missing,service_key}` 或 `Blocked{reason,evidence_refs}`。`gate_key` 与 `target_ref` 标识本站，集合固定全部必需逻辑检查及其证据。权威路由固定服务槽、注册与 epoch，`attempt_set_revision` 标识该集合最新 attempt/撤销状态的修订。
- 每次派发按真实目标、ref/环境与执行身份实时回读保护配置，留存配置证据。`remote_conditional` 要求远端在受理时原子比较冻结主体、检查集、权威路由、attempt 集修订、策略及期限。`native_required_check` 须证明该目标对同组当前前提启用不可绕过的保护，重跑立即使旧绿失效。`observation_only` 可供看护。

| 落点 | 门禁的输入、通过条件与后续动作 |
|---|---|
| 合并 | `verifyAndMergeMr` 中以 `verifyGate(merge, release_root_id, mr_head, …)` 接管流水线查询、等待、最终复核。保留已登记 MR、源/目标仓和分支、当前 head、完整 diff、draft/冲突、生产路径和合并权限。Pending 订阅稳定逻辑检查。回读目标分支对该身份的实际保护，按 Pass 的强制方式及预期 SHA 提交合并。[入口](../../packages/core/src/workspace/mr-tools.ts#L19) · [等待](../../packages/core/src/workspace/mr-tools.ts#L52) · [最终合并](../../packages/core/src/workspace/mr-tools.ts#L96) |
| 发版与接力 | `release-tools` 在建 Tag 前验应用 commit 的策略门禁和发版权限，在实际 Tag ref 的创建端验证并强制本站 Pass，建 Tag 后回读真实 Tag→应用 SHA。`relay-tools` 首站按 Tag/应用 SHA/制品重新验 `tag_build`。后站还核上一站批准、配置 MR/作业及现场复验，保留原 rollout 来源键和真实发起人。[发版 guard](../../packages/core/src/workspace/release-tools.ts#L47) · [建 Tag](../../packages/core/src/workspace/release-tools.ts#L83) · [接力](../../packages/core/src/workspace/relay-tools.ts#L123) |
| 执行与环境关单 | Delivery `verifyMerge` 读配置仓真实已合并 MR 与合并 SHA，并按 `config_merge` 策略验检查。另验 `tag_build` 锁应用制品。部署/JMS 在实际环境及作业受理端独立强制本站 Pass，无法证明则停派。关单须核本站身份、实际配置/应用 SHA、真实批准及 JMS 成功记录、现场实际制品与健康、无未知动作/待回调。将验收引用交下一站。[配置 MR](../../packages/delivery/src/jumpserver/tools.ts#L142) · [关单守卫](../../packages/delivery/src/index.ts#L109) |

**Handoff v2。** 复用 v1 的 `upstream,application,previousDeployment,target` 及来源键，`version:2` 加 `scope,release_root_id,entity_id,artifact_digest,attestation_refs[]`、上站 `deployment_evidence_ref`（首站可空）。初次交接冻结引用，重放先查现有站单。正文和 URL 仅供展示，接收端按 scope 从账本取证并实时验门禁。[现有 v1 载荷](../../packages/core/src/workspace/relay-tools.ts#L144)
v1 解码沿用原 GitLab 语义。首站回查真实成功 Tag pipeline，后站复核前站验收。外部 CI 策略要求 v2 时，v1 须补齐受信证明才能继续。无降级放行。严格外部 CI 策略须显式选择，绑定允许的检查/身份及当前 `policy_revision`。默认 GitLab adapter 保留各既有入口区别（branch-promote 必须有当前流水线、普通 MR 核已有流水线、发版按配置拦失败）。
派发证据记录实际目标、保护配置、Pass 与远端受理时间/ID。受理前失效由远端拒绝，受理后撤销保留已发生的合并、Tag 或部署与其现场凭据，并阻断下一站。迁移策略仍须通过平台保护，禁造绿色占位流水线。

### 5.1 低风险 CI 自愈

- 平台策略按受信仓、不可变 workflow 版本、具体 job、逻辑检查列白名单。仅允许已知可逆/瞬时故障且无部署、发布、签名、环境写或下游写触发的 job。仅能整条重跑且可能带出写步骤的供应商能力拒绝自动派发。
- 一次重试额度 `U(scope,source_repo_id_with_instance,sha,logical_check)`，跨 Pod、provider、run、attempt 和 epoch 共用。先回查最新确认为失败、从未重试、当前权限仍有效。成功、取消、已有重试、状态未知时停止。
- `PermissionGate` 按当前策略签发绑定精确 job 的自动批准。事务锁额度与动作，预占唯一 `approval_id` 后由 CI Actuator 事务外仅发一次。模糊回执进 E6，查该平台 attempt/操作者/操作时段。没有确证持续冻结。重试产生的新结果必须重新验签或回查。

### 5.2 单次发布的证据链

| 同一发布 R17 的检查点 | 账本必须能还原的绑定 |
|---|---|
| MR 已通过，头提交随后改变 | 无 Tag 的 R17 先在 `release_root_id` 上建轮并答复 D9。已通过事实保留在旧 head subject，新 SHA 的必需检查重新待验。将新的 head、批准输入与当前策略再次核对后才可尝试合并。 |
| 应用 Tag 已定版，配置随后合并 | 应用仓以 Tag 指向应用 SHA 与制品 digest。配置仓以 MR 的真实合并 SHA 锁定部署定义。分别存两条 subject，读取其各自仓库的证据。 |
| dev 成功，pre 在途 | dev 的验收引用关联该站批准、执行 ID 与现场证据。pre 有单独来源键、目标及批准。回放 dev 回执不在 pre 新建作业。 |
| 迁移时原决定 D9 已答复 | 执行端向迁移编排交付 `release_root_id`、各 subject 的有效关系、逻辑条件、待查 attempt、旧 run 终态责任及新源补读范围。治理端按原 `(decision_key,generation)` 回读同一答复 ID。 |

## 6. 故障测试与放行判据

| 测试层 | 故障/并发输入 | 必须观察的结果 |
|---|---|---|
| 配置、工具、传输单测 | 单凭证/同主体双 token、缺账号、旧 change 或缺 intent 输入、底层直接调用、轮换撤权与过期卡重放 | 对未授权账号的 token/任务请求均为 0。已发未知仍可对账。分别断言 KoKo 与 adhoc 使用同一只读映射。 |
| 目录与读限额，真实 MySQL 两连接 | 1,000+ 服务多节点翻页、中断/重命名/同名、重复采样、额度占满、持槽者死亡、2 s 调用方退出、10 s 后端硬截止、60 s 后竞逐 | 半代误删 0，用户只见有权实体。同观察键一次实际查询，各级峰值 ≤1/2/8/32，旧采样真正终止或硬截止前不得复用槽，仅一个半开读。 |
| 执行与补偿 | 在上传、非即时定义确认后及两种不可逆提交前后杀发送者。查明原 sender、水位和命中数，注入错误现场版本、0/多命中。另一 run 在恢复容量期间抢同服务/环境，补偿受理后丢回执再接管。 | 仅准备可续办，每批准至多一次远端受理。补偿独立批准认领，未决时竞争 run 的实际变更、下一步及关单均为 0。恢复后原 run/代复验现场。 |
| 收件箱交接 | 关闭目标后重开、busy、同键异载荷，分别在入箱后、首次执行后、消费 ACK 前杀 Pod。 | 四态结果可区分，未交接仍待办，同一消息仅一次有效结算，原意图、结论及后继均可追。 |
| 固定 SHA 的门禁竞态（W8） | 在 MR 合并、Tag 创建和部署/JMS 各自最后一次查绿后、远端受理前以闸门换同 SHA 的 attempt 为红；分别撤除保护或以可绕过身份重试。另在已受理后撤销。 | 三个严格入口各自远端受理数为 0，SHA 相同也不能通过。后置撤销保留已成效果并阻断下一站，按仓、ref 或环境独立回读。 |
| 证明与兼容 | 同 SHA 错仓、取消/撤销、旧绿新红、伪链接、错制品、配置 SHA 混用、v1/v2 同请求、平台拒绝 | 对应门禁显式阻塞。真 Tag、远端 run、合并 SHA、实部署与健康可独立查。并发自愈全程最多一个新 attempt。 |
| 黑盒 | 06 的 W6/W7/W8/W9 使用真实端点。单测以现有 JMS 契约、审计、MR/Release suites 为起点 | 对照 MySQL、Hub/IM 与 JMS/CI 原始记录。按 00 §6 三项判据核冻结输入/有效覆盖、效果归属及真实缺口。各受影响片至下一有效提交均 ≤30 s，毒键隔离另计。[JMS 契约测试](../../packages/delivery/tests/jumpserver-contract.test.ts#L161) · [MySQL 接管测试](../../packages/core/tests/mysql-invariants.test.ts#L28) |
