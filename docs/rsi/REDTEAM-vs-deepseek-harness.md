# Detent RSI 七模块证伪与优化审计

## 一、执行裁决

**架构可实施性 54/100。建议暂停放行自动晋升、在线切源和生产副作用。** 单源入流、调查账本、只读投影可以独立实施。当前最危险的地方，是把某一步成功当成下一步也已经成立：候选字节已冻结不等于能启动影子，注册仍是 `ACTIVE` 不等于宿主还能服务，收件箱接收不等于调查已执行，CI 刚刚通过不等于远端执行时仍然通过。

| 排名 | 严重度 | 最高影响缺陷 |
|---|---|---|
| 1 | **Fatal** | **新生成组件无法沿公开接口完成第一次影子验证。** 03 要先验证再取得报告和最终 Git 坐标，02 的装载及执行接口已经要求最终 `Asset`。照两章分别实现，W5 在第一轮验证前就停住。 |
| 2 | **Fatal** | **按槽切换、按整个注册退役。** 同一注册提供两个仍在使用的槽时，只切其中一个就可能把另一个仍指向的注册置为 `DRAINING`。SQL 可以同时表示“这里仍权威”和“这里禁止接单”。 |
| 3 | **Fatal** | **同 SHA 的 CI 状态变化与远端写入之间缺少可执行的原子前置条件。** 04 已识别合并瞬间的竞态，也要求原生保护。但 `Pass` 接口不能表达哪些目标实际具备该保护，Tag、部署和 JMS 的提交也没有等价保证。 |
| 4 | **High** | **当前收件箱接口把“已入箱”和“根本没入箱”折叠成同一个 `false`。** outbox 重放若据此结单，会吞掉调查；若据此重新分配消息身份，又能重复执行。现有 Detent 代码里可以直接定位这个歧义。 |
| 5 | **High** | **`{ver,seq,val}`、JCS 和响应完成编号仍不足以证明重播等价。** 同一窗口的状态跨 JSON 边界能改变下一窗分支。两个 Promise 按相同次序完成，也可能因中间是否执行过微任务而走出不同调用轨迹。 |

评分按五项各 20 分计：业务身份与入流 15，经验恢复 12，拓扑生命周期 10，执行与授权 9，可验证性与容量 8。`Fatal` 表示按现有契约能导出错误权威结果、错误外部效果，或核心场景无合法执行路径。`High` 表示可丢进度、重复计数、长期停摆或无法证明关键保证。

**核查范围。** 已逐行读取 [00](./00-requirements-and-invariants.md)、[01](./01-kernel-entity-and-data-plane.md)、[02](./02-topology-broker-and-wasm-sandbox.md)、[03](./03-rsi-experience-loop-and-hub-git.md)、[04](./04-jms-and-multi-ci-execution-plane.md)、[05](./05-decision-gate-and-human-control.md)、[06](./06-migration-cutover-and-verification.md)，并核对指定 DSH 工作树的实现和测试正文。DSH HEAD 为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`。额外核对了 Detent 的 inbox、通知和 JMS 持久化入口。全程只读。实际运行了内存中的 JSON 往返与批量计算，未运行仓库测试、真实 MySQL 压测或 W1–W9。下文「证」编号对应末尾精确源码 URI。DSH 测试是已有故障语义的证据，Detent 反例的成立条件单列在各行。

## 二、按攻击向量核查

### 向量 1 · E1–E6 重启与经验持久性

| ID、严重度、位置 | 被证伪的假设与源码反证 | 精准修复与验收 |
|---|---|---|
| **R1 · Fatal · 02 §1–2，03 §2–3、§6** | 03:65 要求「冻结源码、执行物、toolchain_lock、manifest 与 code_digest，创建影子 run」；03:135 到 `PASSED` 才创建发布待办。02:25–26 的 `Asset` 已要求 `git_sha` 和包含报告的 `content_digest`，02:50、62–69 的 `stage/preload/evaluate` 又只接受这种资产。刚生成的 watcher 没有这些值。填临时 SHA 或空报告会使验证对象与最终装载对象身份不清。DSH 的发布实现把待验 stage 和已验证目标明确分开。证 2。 | 定义 `CandidateArtifact{candidate_id,code_digest,manifest,blob_refs,toolchain_digest}`，只允许影子装载。`PublishedAsset{candidate_id,git_sha,path,content_digest,report_digest}` 才允许激活。W5 从**没有任何 Git 版本**的候选开始，先算出预测，后签报告，再发布。 |
| **R2 · High · 00 §4 E1，01 §2，02 §3，05 §2** | 03:36 写「重复传输关联原 request_key，新采样另给请求键和时间」，05:37 又允许同一观察行 `UNKNOWN→DUE`。一次请求在发出前后都可能只留下 `INTENT`。若复领覆盖行内时间和证据，I42 的原查询便会被解释成后来那次采样。DSH 的 repair 根据**是否已记调用开始**区分 `TOOL_NOT_STARTED` 和 `TOOL_OUTCOME_UNKNOWN`，后者还引用原调用序号。证 3。 | 保留共享观察逻辑键，给每次实际采样分配不可变 `attempt_id`。E1 上分别记录 `INTENT`、`DISPATCH_STARTED`、`RESULT`，新采样以 `supersedes_attempt_id` 回链。先持久化开始再发包，开始后无回执保守记未知。断在三个边界分别验原时刻、原缺口及新样本。 |
| **R3 · High · 03 §2、§4、§6，06 §3.2 E2** | 03:49 写「合并成员并校正计数、作废受影响的数据集与报告」，03:114 写「撤销旧报告的晋升资格」。反例是第三个 episode 触发候选，资产已生效，迟到证据才证明第 2、3 个属于同一事故。撤销**晋升资格**没有定义已生效注册该如何处置。另有 03:57 要求反思归档复用发布意图，但无可执行版本的失败假设并没有 `code_digest`、版本占位或通过报告。证 2、4。 | 给聚类及报告加 `evidence_revision`。合并或改标签时同事务失效报告、写唯一复核待办；激活及已激活版本的续领检查该修订。反思归档复用传输与回读器，意图区分 `artifact_publish` 和 `reflection_archive`，后者只需冻结笔记、访问范围与内容摘要。验「已生效后成员合并」和「只有失败假设、从未有可执行资产」。 |
| **R4 · High · 01 §1、§5，03 §3–4** | 03:109 要「同批提交矩阵、待标注、延迟累加器、前 K、反例索引和镜像区间」。01:38–42 公开的 `ShadowSample` 只有一个输入位置、标签、预测及证据摘要，没有标签版本、原计数贡献、连接代、覆盖起止或计时数据。接管时不能从该 DTO 判定一次更正应撤销哪个桶，也不能从两条事件的时间差推导中间在线。**单片事务中途死亡已被 03:105–111 正确覆盖**，问题发生在提交材料缺失和封报告的跨片切面。证 1、4。 | 03 独占影子写入器。输入至少区分 `prediction`、`label_revision`、`coverage_interval`。成员从旧贡献迁到新贡献时，按同一事务减旧桶、加新桶。报告固定每片末位、标签修订和必需源覆盖的交集。验证两个分片同时提交、断连无心跳、迟到改标、提交成功丢 ACK，逐项比成员集和矩阵。 |
| **R5 · High · 00 §4 E4，01 §4–6，02 §5** | 02:176 已允许「稀疏键可 seq<c」，也要求拒绝 `seq>c`。剩余缺口在**游标和源前缀可能一起失真**。恢复到 `c=43`、当前快照也为 43，但可核验在线加归档前缀只到 42，单比状态与游标仍会接受错误基线或永久等 44。输入 DDL 只有 `kind,payload`，没有逐行格式代或等价的不可变来源格式映射。DSH 从最低可用水位回读锚点，检查日志末端、连续序号和 `stateSchema.parse`，格式目录另列 codec 与相邻迁移。证 1、2、5。 | 每个恢复清单绑定 `source_format`、`partitioner_digest`、`runtime_digest`、`cursor`、源前缀证明。恢复先证 `snapshot.seq ≤ cursor ≤ proven_prefix_end`，再验尾部连续。稀疏键仍用键目录证明。每个旧格式固定 reader 或显式迁移，转换只发新代。加「游标和快照同时超前」「归档缺一行」「同 ver 不同 fold」「跨片同名状态键」四例。 |
| **R6 · High · 02 §4–5，06 §3.2** | 02:155 写「失败窗口不前推业务游标」，01:215 要求「受影响分片下一批有效输入提交」≤30 秒。合法输入使某键首次超过 32 KiB、键数限额或窗口成员上限时，换 Pod 会在同一位置重复失败。增加 worker 无法处理这条有序前缀。状态主键已取 32 字节摘要，真正还需限制的是**哈希前维度、值及整批状态总量**。DSH 有按编码后 UTF-8 字节验边界及超一字节不改变状态的测试。证 6。 | 在准入时限制原始键维度字节数，批计算增加总键数和总字节上限。运行时持久记录 `(generation,stream,seq,reason)` 和受影响键；保留该键未结输入，可恢复后续算。只有已证明独立的键才可绕行。分别验合法最长键、状态超一字节、整批预算耗尽和永久错误；将「隔离完成」与「原分片恢复有效提交」分开计时。 |
| **R7 · Medium · 03 §6，00 §4 E5，06 §3.2 E5** | 03:188 已规定「按受信 ref 的提交历史、请求标记、路径及内容查远端」。因此，**Git 推成、SQL 仍为 `STAGED` 本身不能证伪 E5**。剩余窗口是两名发布者依不同父提交得到内容相同、OID 不同的提交，或回读期间报告已被撤销。相同内容不自动给出唯一 SQL 胜者。DSH 在发布前重验源身份，独占发布失败后逐项验证已经胜出的目标。证 2。 | `VERIFIED` CAS 带预期 `publication_revision`、`report_revision`、目标路径与受信 ref，固化首次核验成功的实际 OID。输家只读胜方并验证同一内容、治理凭据及可达性。远端不可查询时保持待核，不因当前 HEAD 不匹配而重推。加「响应丢失后 ref 连进两笔」和「回读期间报告撤销」。 |

### 向量 2 · 切换、排空与围栏

| ID、严重度、位置 | 被证伪的假设与源码反证 | 精准修复与验收 |
|---|---|---|
| **T1 · Fatal · 02 §1–2，06 §1.3** | 02:22 允许 `provides: Capability[]`；02:123 同时规定「无关槽保留其 epoch」和「新 ACTIVE 和旧 DRAINING」。设 A 同时服务 X、Y，只将 X 切给 B：Y 的路由和 epoch 都保留，但 A 整体已经禁止新准入。若放宽检查让 Y 继续，排空器又可能看到 A 的计数永远不归零。Forge 的替换句柄明确限制在一个 forge family，不能把这个前提直接推广到多槽注册。证 7。 | 二选一写死。最小改法是**一个逻辑安装整体切换**，从旧路由反查此注册的全部活动槽，将其并入目标修订；仍有任一活动引用就拒绝 `ACTIVE→DRAINING`。若产品必须单槽替换，则将准入状态放在 `(registration_id,slot)`，注册只在最后一槽撤销后退役。W7 增加 X 切换期间 Y 连续提交。 |
| **T2 · High · 02 §2，06 §1.3、W4** | 06:82 写「B 半装失败……A 继续接新输入」。单看 SQL 指针无法证明这一点。DSH host runner 更新时先 `retract(plugin)`，测试明确得到 `currentPackageId=first`、`nextPackageId=second`、`activeRun===undefined`，显式重跑才恢复。Forge 则先校验新 provider，拒绝替换时旧服务继续存在。两种实现都符合「留着旧版本号」。证 7、8。 | `stage` 的后置条件加上「候选使用独立 realm、资源名和可并存的远端订阅；无权撤销活动句柄」。不能并存的后端须声明能力并采用稳定宿主转发器，或显式走停机迁移。W4 在第二项依赖失败后，**通过旧业务入口送入新事件并等到有效提交**，只查 `applied_revision` 不算通过。 |
| **T3 · High · 02 §2，06 §1.3** | 02:125 写「到 deadline 先持久取消、隔离回调，才可解引用」；06:80 写「释放对 A 的引用，再等旧调用完成/硬超时」。迟到结果可以被 epoch 拒绝，调用本身仍可能需要旧连接、收尾监听器或回执写入器。DSH Forge 测试刻意让 provider 收到 abort 后继续悬挂，直到原 Promise 结束才允许 disposer 返回。Cordis 等待依赖者后，用 `Promise.all` 启动同一 fiber 的兄弟 disposer；只有组合 effect 内才有串行逆序。证 7、9。 | 分开「停止新准入」「取消已接单」「完成写回或确认隔离」「释放依赖」。沿旧 committed 图从叶到根等待**实际完成任务**。同一资源拥有者显式 `await` 收尾，再关连接；清理某项失败仍处理独立资源并保留失败项。W7 在 A 排空中再触发 B→A′，让 A 最后一笔审计写被闸住，断言 A′ 可用、A 的写入器尚在、旧结果不能进业务表。 |
| **T4 · High · 02 §1–3，05 §2，06 §1.2** | 02:124 写「订阅意图以逻辑 service_key 持久化」，公开的却是 `subscribe(t: Ticket, filter): Promise<ResourceId>`；`ResourceId` 属于具体安装和 Pod。I42 和告警共享 A，I42 在 A 撤出、B 到达之间取消。若从旧资源重建订阅，会复活 I42；若删除旧资源时一并删除意图，又会丢告警。Forge-Session 专门测了 provider 离开、返回及通知中另一订阅取消，最后只重挂仍有效的一项。证 10。 | 明确 `setSubscriptionIntent(scope,subscriber_id,service_key,filter,expected_revision)` 和安装级 `attach/detach` 两个接口。切换、重启和 provider 返回均由当前获权意图重算句柄集合。按 `(subscription_id,intent_revision,registration_id)` 验晚到回调。取消最后一个消费者后，按需组件的定时器、配额和采样均应归零。 |
| **T5 · High · 06 §1.2–1.3** | 06:44 写「绑定版本变化……CAS 失败，续补屏障」。高热发布域内，只要每轮封存与提交之间都有既有对象产生新义务，安全检查就可以无限正确地失败。06:56 的稳定键规则只说明如何接新业务，没有给既有对象增量一个可完成的切点。DSH 的重入测试以已登记的完成任务等待旧一代收敛，能具体指出必须等谁。证 9。 | 切源前确定每片封存位置和义务代；在登记该切点的短事务后，新义务直接进入持久待分类后缀。CAS 验冻结前缀和后缀接收者可用性。业务决定需要后缀结果时继续阻塞该对象。压测时保持 R17 连续产生边沿，要求切换完成或返回具体不可覆盖的义务，不能无限重建全域清单。 |

### 向量 3 · MySQL 批流、调度与投递

| ID、严重度、位置 | 被证伪的假设与源码反证 | 精准修复与验收 |
|---|---|---|
| **Q1 · High · 01 §5、§7，03 §3，06 §3.3** | 01:188 写「每轮给有积压领域 2,000 条信用」，06:134 只要求低量域哨兵每 5 秒推进。热域中普通 MR 可以持续获配，同时同域 standing tick、shadow 和晚到标签一直得不到工位。DSH 明确测出 source 连赢三个准入周期，原定时项仍在，直到第四分钟才投递；目标 Agent 长时间 busy 还会独立拒绝新任务。证 11。 | 域内再按 `work_class` 调度，至少覆盖业务投影、到期探针和影子/标签。保存最早 `due_at`，在每批边界按等待时长分配最低服务份额，空闲份额可借。W2 同时注入**同域**三类哨兵和一个低量异域 Mission，分别检查到期延迟、连续最大停顿和峰后追平。 |
| **Q2 · High · 01 §5，04 §3，05 §3、§5** | 04:95 写「先写幂等收件箱再 ACK 并唤醒」，05:87 又写「结论、下一待办、原输入 ACK 同事务」。这至少有入流、入箱、消费完成三个不同确认点。DSH 有实测断言：`followup` 一次、`flush` 一次、任务 receipt 写失败，原任务记录未变；重开后恢复旧消息身份，并拒绝新的 busy 输入。Detent 已有 `UNIQUE(session_id,event_id)`，但 `INSERT IGNORE … WHERE status <> 'DONE'` 返回零，既可能是重复，也可能是目标已关或不存在。证 12、13。 | 固定 `session_inbox.event_id=effect_key` 或其唯一规范映射。把 `enqueueSessionInbox(tx,…)` 改为 `inserted / existing_same / conflicting_payload / target_unavailable`。同库同连接提交「入箱确认＋outbox 已交接」，消费完成另以原消息 ID 提交。busy 只改 `next_due`。测试分别杀在入箱后、首次执行后、消费 ACK 前，再加目标关闭后重开。 |
| **Q3 · High · 01 §5，02 §2、§5，03 §3，06 §1.3** | 01:193 先锁路由和授权、再锁游标；03:106 先「锁 run 状态与本片 cursor」，之后验证注册和依赖；06:63 则要求路由在游标前。若影子提交先拿 cursor 再取路由共享锁，同时切换先持路由排他锁再等该 cursor，就形成等待环。每片都先排他锁同一 `run` 时，影子的多片提交还会被串行化。DSH 的投递实现在成功发出后才提交 receipt，恰好说明死锁重试不能包住网络发送。证 12。[MySQL 8.0 死锁处理](https://dev.mysql.com/doc/refman/8.0/en/innodb-deadlocks-handling.html) | 用同一个事务入口规定所有路径的锁序，覆盖 `sealReport`、撤权、切换、投影和认领。影子批共享锁或校验 run 版本，计数写片内行，封报告再独占。事实、成员、状态按完整 PK 排序。死锁按原键重试**整个 SQL 事务**，网络 I/O 留在事务外。两连接用闸门构造上述反序并记录重试次数。 |
| **Q4 · Medium · 01 §4–5、§7，06 §3.3** | 01:179 写「微批攒至 256 项或 10 ms，按源和分片拆子批，每个子批单事务」。在一个均匀到达的入口，500/s 每 10 ms 约 5 项，1,000/s 约 10 项。按示例 32 片均匀散列，10 项分摊后，每个非空片平均约 **1.15 项/事务**。最热键则相反，所有提交串争同一 head。日均百万事件只有 **11.57/s**。这些数字足以推翻“天然形成大批”的容量推算，尚不足以断言 MySQL 扛不住 500/s。Forge 的批处理也显式按实际 provider 批上限和 lane 取工作。证 14。 | W2 分别测均匀、单热键、断线重送和双源重叠。记录实际行数/事务、各片 `head` 锁等待、receipt 冲突、提交延迟、影子写放大及每域 p99。再决定是否按片设置有界短缓冲。保留非分区 receipt 和单片提交锁，去重与连续前缀依赖它们。 |

### 向量 4 · QuickJS-Wasm、虚拟时钟与确定性

| ID、严重度、位置 | 被证伪的假设与源码反证 | 精准修复与验收 |
|---|---|---|
| **W1 · High · 02 §3–5，03 §4** | 02:143 已记录 `completion_index`，03:129 要求「逐窗输出摘要 100% 一致」。若 live 在完成 A 后运行其 continuation，再交付 B；replay 虽然也按 A、B settle，却在两者之后才执行 pending jobs，A 的 continuation 可能看到不同状态，下一次 Broker 请求也会改变。外部 50 ms 墙时看门狗又可能只在繁忙宿主触发。DSH workflow 的并行实现使用 `Promise.all`，收尾另行等待 pending 工作；它没有提供确定性调度证明。证 15。 | 固定一条调度规则：每个外部交付、tick 或取消为一轮，其后将可运行微任务执行到规定边界，再交付下一项。将逻辑轮次写带；固定 ABI、引擎构建和输入。语义重播比较同一带的输出，物理超时单列资源失败。回放必须消费完全部预期帧，少调用、多调用和余帧都报 `GAP`。 |
| **W2 · High · 02 §3、§5，03 §3–4** | 02:172 要求严格 JSON，但有限且在安全整数范围内的 `-0` 仍可通过普通数值检查。我在本机内存验证：`JSON.stringify(-0)` 得 `0`，落盘前后 `Object.is(value,-0)` 改变；`{b:2,a:1}` 若一条路径保留原插入顺序，另一条从规范字节解析，首键从 `b` 变 `a`。JCS 规定正负零都序列化为 `0`。DSH 的 realm 测试还显示读取 getter 能执行代码，不能把任意 JS 对象直接视作纯数据。证 16。[RFC 8785 附录 B](https://www.rfc-editor.org/rfc/rfc8785.html#appendix-B) | 将**规范编码后重新解码的值**作为 live、批内下一窗和 replay 三条路径唯一输入。明确拒绝或统一处理 `-0`，键顺序按同一 decoder，拒绝非数据属性、非有限数、稀疏数组和有损整数。固定引擎构建；跨构建的数学近似函数须重新验证。加「同批连续两窗」对「两批中间重启」的逐窗差分。 |
| **W3 · High · 00 §5.2，02 §3，03 §3–4，06 §1.1** | 03:79 写「采新后端需单独读额度」。额度解决的是可以采，无法给历史上的新后端补出一次真实回答。旧带只含 JMS 的 10:00 采样，新 Exporter 在 10:05 首次出现；拿其新值补旧窗，算法可以百分之百重现一份时间上错误的“证据”。DSH 的恢复测试比较的是相同持久输入的全量与后缀结果。证 4。 | 将样本标明 `historical_replay`、`live_paired_capture` 或 `unavailable`，每对响应保留 provider、观察时刻、容差、权限与证据。历史缺 B 响应即历史缺证；新增读只进入实时配对 cohort。两种分母、失败率和缺口独立报告，禁止用实时成功回填历史。 |
| **W4 · High · 00 C3/C5，02 §3–4，04 §2.3** | 02:150 写「Worker 只收到有界数据，无 secret 环境或后端连接」。这证明不了 Broker 返回的数据与错误都可披露，也证明不了一个租户的内存压力不会影响共进程租户。`env={}`、guest heap、Wasm memory maximum 分别约束不同资源，外部缓冲、排队帧、执行中的宿主请求仍要计费。全局槽忙闲也能形成可观察的跨租户负载信号。DSH 的 egress 测试实际放入凭证 canary、代理和 loader 路径；其 `SAFETY.md` 明确说明获授权资源仍可受影响。证 17。[Node Worker 资源限制](https://nodejs.org/api/worker_threads.html#new-workerfilename-options) | 给每个已登记 `op_digest` 定义参数、可返回字段和错误码白名单，先裁剪结构化结果再入带、日志和 guest。跨 worker 统一预占帧、Wasm、宿主缓冲及并发预算，确认退出后归还；公平性按信任域测。用合成 canary 检查成功、超时、截断与错误路径，压满一个域仍须证明另一域提交。要求硬进程故障隔离的部署，把 worker 池放到无凭证、独立内存上限的进程。当前没有发现已发生的凭证泄露。 |

### 向量 5 · 跨模块可实现性与验收口径

| ID、严重度、位置 | 被证伪的假设与源码反证 | 精准修复与验收 |
|---|---|---|
| **C1 · High · 00 §3，01 §2，04 §5，06 §2** | 00:64 把发布自然键定义为「源仓、发布根、完整应用 SHA 与 Tag」，04:163 却定义 `app_commit` 为「发 Tag 前已存在的应用提交」。若 Tag 入自然键，发 Tag 前须伪造它、延迟建实体，或发 Tag 后另建实体。三条路都可能把既有 `decision_key`、待验条件或 R17 历史接错。DSH 的合并代码将稳定 PR 地址与可变的预期 head 分开处理。证 18。 | 把 `release_root_id` 固定为不可变业务发生身份；MR head、应用提交、Tag 构建、配置合并分别作为 subject，并用带有效期的关系连接。多 Tag 指向同一 SHA 不自动合并发布。W8 从无 Tag 的 R17 建决定，创建 Tag 后再切 CI，核对业务实体和既有答复的 ID。 |
| **C2 · High · 00 §4、§6，03 §3，06 §3.2–3.3** | 06:128 允许的对照差异「仅限租约、围栏代、故障审计与新采样元数据」，03:98 又规定停机空窗不能补成在线镜像分钟。两组同钟结束时，故障组的 E3 有效分钟本就可能更少；重新采样真实 lag 也可能改变**值**。此外 01:218 要求每域 p99≤5s，06:134 的主判据是全体 p99，小域失败可被大域淹没。相同日志的恢复等价在 DSH 有直接测试。证 4、11。 | 将 oracle 拆成三项：相同冻结输入与覆盖区间下派生值精确相等；外部真实效果按业务键比较次数及归属；真实故障窗口允许并要求记录可解释缺口。吞吐验收同时检查全局及每域 p99、每类最长等待。30 秒恢复按受影响分片计，明确 MySQL、可核验基线与可取得资产的前提。 |
| **C3 · Medium · 00 §7，01–06 §1** | 00:198 指定「06 · Hub 治理、审批与通知」，实际决策门、卡槽、选票、通知状态机在 05:93–179。05:7 自己承认「按交付文件编号 05 描述调用链」。04 又把 JMS/Workflow 写在本文件，却把执行所有者称作 05。按模块号拆团队会产生两个授权 owner，迁移反而没有独占的规范入口。这里由七份原文直接证伪；DSH 的注册实现及测试说明同一资源只有一个活动 owner 的具体含义。证 7、10。 | 以实际文件为准：01 账本，02 拓扑/Broker，03 学习与发布，04 执行与 CI，05 决策授权与通知，06 迁移编排和验收。06 驱动 02 的唯一切换接口。全文用命名端口引用所有者，模块号仅做导航。 |

### 向量 6 · 执行、补偿、投票与多 CI 交付

| ID、严重度、位置 | 被证伪的假设与源码反证 | 精准修复与验收 |
|---|---|---|
| **X1 · Fatal · 00 §5.4，04 §5，06 W6/W8** | 04:171 返回 `Pass{attestation_refs,subject_digest,policy_revision,valid_until}`；04:181 将「合并瞬间的 required check」交给平台。A 检查为绿，随后同 SHA 新 attempt 转红，预期 SHA 根本没变。若外部检查并未成为该目标的原生强制检查，单靠 `sha` 参数仍能发起写入。Tag 和部署更不能从 MR 的原生保护继承这个保证。DSH 真实 merge 请求给远端的是 `sha`，其作用域可直接核对。证 18。 | 每个 gate、每种动作分别声明 `enforcement=remote_conditional / native_required_check / observation_only`。严格发布策略只接受前两种，并验当前目标实际配置。`Pass` 绑定检查集、权威路由及 attempt 集修订。后置撤销阻断下一站；已发生的合并或部署保留。W8 固定 SHA，在查绿与发包之间改变 attempt，分别测 MR、Tag、部署。 |
| **X2 · High · 04 §3–4，06 §3.1、W9** | 04:91 先插 `UNCONFIRMED`，04:92 的真实动作却有上传 playbook、创建定义、触发执行多个阶段。死在上传成功后和死在启动成功后留下同一粗状态。只查 execution 可以安全地一直冻住，却无法识别大量仅完成准备的动作。04:106 已要求审计水位覆盖发送上界，但未把「能证明完整到何时」做成 provider 能力。DSH repair 也只在明确记过开始后标未知。证 3、19。 | 在原执行行保存 `dispatch_phase`、已确认的 preparation IDs、`send_started_at`、硬截止、远端幂等能力和可证明的审计水位。取得不可逆执行发送权之前可以恢复准备；之后只能按原批准认领。旧 sender 未封死、0 或多命中、审计水位不足均保持未知。补偿锁定同一服务/环境的冲突集合；故障测试必须有**另一个 run** 同时试图改变该容量。补偿发出后失联也按独立批准走同一协议。 |
| **X3 · High · 00 §3.3、§5.5，05 §4–5** | 05:115 要求「相同 decision_key 的待决/已答复直接返回原卡/原答复，已失效返回原因」，05:123–125 又允许实质变化后排新代。业务从包络 A 改 B 再回 A 时，语义摘要回到原值，原批准却可能已过期。若只按唯一 `decision_key` 读，会卡死或复用过期批准。Hub/IM 首票 CAS 可以解决同一代的并发，解决不了重新授权。DSH action-cards 会合并同卡在途操作，并在异步核实后重读状态，测试还覆盖核实期间 root 已关闭。证 20。 | 明确三种身份：`decision_key` 表达选择语义，`(decision_key,generation)` 表达本次裁决，`approval_id` 表达一次具体动作许可。原语义答案可展示；新生效期是否需要新批准由当前策略裁定。锁内重新读取事项、授权、槽及代。测 A→B→A、过期原票、撤权发生于身份查询期间、IM 比回执先到和相反双票。 |
| **X4 · High · 00 §5.5，05 §4–5，06 W3/W7** | 05:147 已正确允许通知 `UNKNOWN` 并保留 Hub 原卡；这能应对 **IM** 回执丢失。另一条路径更严重：05:129 要求首次 Hub 建卡结果不明时占住 `PUBLISHING` 槽。若原平台既无幂等创建、又无法证明一次发送已终止且未受理，全域唯一卡槽可以永久被占，连后来的生产决定也不能展示。证 12、20、21。 | 优先在已绑定、可寻址的固定 Hub note 上按 revision 更新，或要求支持可回查幂等键的创建适配器。不可判定时允许合格人员在**已有领域 Issue** 通过绑定 `decision_key/generation` 的治理入口完成同一项裁决，保留原发送占位并阻止重复卡。编辑失败只追原消息 ID。W3 增加「首次 Hub 请求结果永久未知」，分别验无重复、新决定可见、原选票不能复活。 |

## 三、可以直接删掉的复杂度

| 删并对象 | 最小改动 | 保留下来的保证 |
|---|---|---|
| `rsi_episode_notes` 与 `rsi_investigation_trace` 的一对一同事务记录 | 给 trace 增加有版本的 typed detail，用同一 `(scope,investigation_id,ordinal)` 保存父笔记、范围和证据引用。有独立访问策略或索引需求时再拆表。 | E1 顺序、原请求键、排除理由、按权限恢复。 |
| `rsi_shadow_runs` 的双份汇总、`rsi_shadow_intervals` 的重复并集 | 精确成员、片内累计、原始覆盖区间保留；run 汇总和区间交并在封报告的固定切面计算。`rsi_shadow_cursors` 按 03:88 保持视图。 | E3 逐批恢复、跨片不重复计时、历史与实时分母独立。 |
| `rsi_candidate_drafts` 文件与 `rsi_publication_files` 的重复字节 | 共用按权限隔离的不可变 blob 和文件清单。草稿冻结、影子、STAGED 各持清单引用，加保留期；报告完成后只生成最终资产清单。 | E5 故障恢复、字节回验、内容冲突检测、未发表材料隔离。 |
| `rsi_control_slots` 与 `rsi_domain_controls` | 若一个 `control_session_id` 只属于一个域，把当前 `decision_key/generation/slot_revision` 放进域控制行，并对会话绑定加唯一约束。历史决定与远端 note 映射仍单独保存。 | C9 单槽、跨入口 CAS、历史可读。 |
| `rsi_notify_reservations`、outbox、`notify_deliveries` 的重复状态 | 每目标只有一个发送权 owner。可由 `(scope,send_key)` 的 outbox 行承载发送阶段，`notify_deliveries` 保留真实消息 ID、编辑回执及历史；有多个真实 ID 时保留歧义。现有表的 PK 是 `(id,external_message_id)`，直接拿它做发送前互斥会失败。证 21。 | E6 发送前预占、未知不重发、真实回执审计。 |
| Workflow run 的第二个唯一索引 | 已有 `U(scope,request_key)`，再加 `U(scope,workflow_digest,request_key)` 不会拒绝更多 run。删除后者，重投时比较冻结 digest 和目标，差异报冲突。 | 同请求唯一 run、异版本重投拒绝、接管延用原代。 |
| 无跨进程效果的本地资源 SQL 日志 | 跨进程订阅、已发调用、需要远端清理的资源保留可认领记录。纯本地 timer、Wasm handle、临时 listener 由安装 owner 组合持有并等待清理；进程死亡后依 SQL 意图重建。Forge 的 `retired` 集合给出了可用的进程内原语。证 7、9。 | C3 生命周期、跨 Pod 围栏、E4 恢复；减少每次本地获取和释放的 SQL 写入。 |

**应保留三处独立记录。** 跨日原生 receipt 与可删事件分区的寿命不同；动作预占与远端回执代表不同事实；逻辑订阅与 provider 句柄由不同生命周期拥有。合并这三对记录会重新引入本次审计发现的故障。

## 四、跨模块一致性补丁清单

以下区分确实矛盾的定义、已有显式别名，以及正文已经要求但接口尚不能表达的内容。后两类同样需要在实施前处理。

| 位置 | 对不上之处 | 统一补丁 |
|---|---|---|
| 00:193–198；01:9–13；02:8、78、136；03:7、16、184；04:11–15；05:7–14、222–233；06:4、112 | 04/05/06 所有权与实际文件标题及正文错位 | 按 C3 的分工统一改号。所有 `approval` 指向 05，JMS/Workflow/CI 指向 04，迁移矩阵与 W 用例指向 06。 |
| 01:113；04:62 | 同一个资产页分别返回 `{results,next}` 和 `{items,next}` | provider 原生响应由适配层解码，宿主端口只保留 `AssetPage{items,next_cursor}`，保留现有交互式列表接口。 |
| 02:134；04:80；05:24–30 | 观察唯一键一处写 `visible_digest,service_key`，一处写 `auth_scope_digest,broker`。05 已解释 major 进入 `query_digest`，两式可映射，但各章都像在声明物理键 | 只在 02 定义物理 `U(scope,auth_scope_digest,service_key,query_digest,window_key)`；`visible_digest` 作兼容别名，删除独立 `broker` 唯一键版本。 |
| 02:45、134；04:73；05:20、32 | `observe(ticket,op,input)`、`observe({entity_id,op_digest,params,window})` 与 `observe(principal,service_key,typed_query,freshness,grant)` 返回不同类型 | 分别命名 `requestObservation`、`resolveTicket`、`invokeRead`；只有第一层返回带状态和覆盖的 Observation，录带属于 Broker。 |
| 02:32、46–47、124；06:15、80 | 资源只有安装/P​​od/ordinal，订阅却要求重启及换源仍沿用同一 ID | 增加稳定 `subscription_id` 与意图 revision，仅 attach 返回 `ResourceId`。见 T4。 |
| 02:37–41、76、99–106 | 正文称 `GraphRevision` 给出有向依赖，DTO 只给 assets 和 desired 槽。`CutoverProof` 只有位置数组及摘要，未明确哪一代绑定、哪一代 E4、哪些 pinned obligation 被核过 | 编译出带摘要的 `ResolvedGraph` 和 `SealedBarrierRef`。若从 manifest 推导图，明确编译算法、direct/broker 选择及传递边；CAS 解引用同一不可变代。 |
| 02:93、103–106 | `bindings` 含 `slot`，依赖边 PK `(scope,consumer_registration_id,service_key)` 不含 slot | 明确一个 consumer 对同一 service 只能选一槽并在编译时报错；若允许多槽，把 slot 加入 PK 和反向查询。 |
| 02:94；06:16、72–79 | `applied_revision` 在 02 属于域 head，06 将其写成路由行字段。无关槽又可以不更新 | head 独占当前域修订；路由若需审计，字段命名 `last_changed_revision`。读取整幅视图使用同一数据库快照。 |
| 01:30–31、186；02:175、190；03:88 | 01 的 consumer generation 可有多片，02 的 namespace 又被描述为固定到单个 Stream，03 按 run/cohort 绑定 generation | 明确 `generation→namespace`，`(generation,source,shard)→cursor`，`(namespace,source,shard)→baseline` 的基数。禁止单个 namespace 元数据中的一个 seq 覆盖多片。 |
| 01:38–42；02:66–69；03:102–114 | `SandboxRuntime.evaluate` 返回 facts/intents，没有预测或条件；live delta 要 conditions，shadow delta 需要预测和标签；`member_key` 在公开 DTO 出现但成员表按 `cluster_key` 唯一 | 以模式区分运算返回值。声明谁从预测生成条件、谁提交标签；每簇一票时以 cluster 为计数键，member 只作证据身份。见 R4。 |
| 01:76–85、91；03:28、34、38 | `appendEvidence` 的公开结构没有 typed episode 扩展；「结论＋反思待办＋关闭调查」也没有对应的原子入口 | 提供 `closeInvestigation(tx,expected_revision,conclusion,next_work)`，并把笔记扩展纳入同一条版本化 trace。 |
| 01:96–97；06:41、60 | Fact 物理唯一键含 `evidence_digest`，跨源屏障允许「同一事实……两个来源摘要」 | 明确 `(scope,fact_key)` 唯一业务发生，`(scope,fact_key,evidence_digest)` 唯一来源贡献。条件、独立 episode 和报警按前者计数。 |
| 01:188–194；02:122、182–185；03:106–111；06:63 | 四份章内锁序不能直接拼成一个全局偏序 | 一份规范列全所需行及锁模式。`commitBatch`、`commitShadowBatch`、`sealReport`、`activate` 引用它，用真实两连接做反序回归。见 Q3。 |
| 02:62–69、142–143；03:75–79、129 | tape 既指原带，又允许影子独立采新后端；`TapedAnswer` 只能表达成功值，正文还有失败、缺带、权限拒绝、超时 | 区分 `source_tape_id` 与本次只追加的 `capture_tape_id`，标准化 `value / recorded_error / gap / access_denied`。录带完成后封存并校验消费完毕。 |
| 02:154；04:84；05:35–37 | Broker I/O 超时 2 秒，JMS 采样硬截止可到 10 秒。调用方结束等待时，后端可能仍合法运行 8 秒 | 明确 `caller_wait_until` 和 `operation_hard_deadline`。前者只结束等待，后者或真实终止证据才释放实际执行槽。 |
| 02:134；04:82；05:28 | 配额表同一 PK，字段却分别写 `owner_token,lease_generation,deadline` 与 `owner,claim_token,hard_deadline`，限额维度也有差异 | 固定 `quota_scope,slot_no,claim_token,hard_deadline`，将全局、域、节点、资产及选配租户/后端列成一个稳定取锁序。 |
| 01:24；02:31、39；04:29、35；05:79；06:8、63 | `U64/UInt64`、`policy_revision/policy_digest/grant_revision` 混用，且三个政策字段承担不同职责 | `U64` 统一为十进制串。权限失效比较 `grant_revision`，策略新鲜度比较 `policy_revision`，内容身份比较 `policy_digest`。跨模块 DTO 明确携带所需子集。 |
| 03:89–92、114、133；06:64 | 报告与 run 唯一且签发后不可变，同时要求晚到更正生成替代评估 | 新 `evaluation_revision` 或新 run 二选一，写明唯一键；保留旧报告及 `superseded_by`，当前报告指针和已激活资格同一套失效规则。 |
| 00:85；01:186、191；06:54–55、80 | 「生产起点至多为 41」若解释成已提交 cursor 就会跳过 41。按 06:80 它只能表示**下一条**。这里是术语歧义，不能据此宣称实现已丢事件 | 全文只用 `last_committed_seq` 与 `next_seq`。示例改为 `B_prefix=40,next_seq=41`，42 已配对仍须按序经过。 |
| 00:87、124；04:123、125；05:110–117、167–172 | 通用决定的选票、PENDING approval 与真实动作批准交叉使用；一项 ASK/PLAN 可能没有外部动作 | 票据绑定 `decision_key,generation`；具体动作才有可消费的执行批准。若沿用 Core interaction approval，明确其用途，禁止调查类票据进入 Actuator。 |
| 00:175；01:215–218；02:205；03:98、202；06:116、128、134 | 冷启前提、故障时段、逐域 p99 与全局 p99 的判定不一致 | 在 00 定义一张判据表，各章引用。在 Git 和缓存均不可用时记录不可用原因和真实恢复时间；E3 用有效覆盖区间比对。见 C2。 |
| 06:147–154、173–184 | P1b 要跑 W2，压力/归档到 P2a 才实现；P3b 要跑 W4，Git 发布部分在 P4a；W9 横跨 P3a、P7a、P7b | 给 W2/W4/W9 的子例稳定命名，逐批点名已可运行的子例。只有全组真实端点通过才记整项通过。 |

## 五、源码与回归证据

同一编号可用于多处发现。每个 URI 指向本次实际检查的实现或断言起点。

| 证 | 已核对的实现或回归断言 |
|---|---|
| **1** | checkpoint 保存 `ver/observedSeq/structuredClone(state)`，恢复检查日志末端、schema、后缀连续性。`deepseek-harness/packages/session/session-projection/src/index.ts#L627` · `deepseek-harness/packages/session/session-projection/src/index.ts#L742` · `deepseek-harness/packages/session/session-projection/tests/registry.spec.ts#L891` · `deepseek-harness/packages/session/session-projection/tests/registry.spec.ts#L908` |
| **2** | stage 校验字节与摘要，发布前重验源，排他发布，验证并发胜方。同字节胜方可复用，异字节报冲突；有损 JSON 不发新代。`deepseek-harness/packages/session/session-persistence-jsonl/src/generation.ts#L893` · `deepseek-harness/packages/session/session-persistence-jsonl/src/generation.ts#L921` · `deepseek-harness/packages/session/session-persistence-jsonl/tests/generation.spec.ts#L581` · `deepseek-harness/packages/session/session-persistence-jsonl/tests/generation.spec.ts#L923` |
| **3** | repair 按调用 ID 匹配请求、开始和结果，分别验证未开始、已开始但结果未知。`deepseek-harness/packages/core/session/src/repair.ts#L124` · `deepseek-harness/packages/core/session/src/repair.ts#L166` · `deepseek-harness/packages/core/session/tests/repair.spec.ts#L136` · `deepseek-harness/packages/core/session/tests/repair.spec.ts#L338` |
| **4** | Forge-Session 对旧 checkpoint 加后缀与全量 replay 做相等断言；规则代变化时重新 fold。`deepseek-harness/packages/experimental/forge-session/src/projection.ts#L62` · `deepseek-harness/packages/experimental/forge-session/tests/service.spec.ts#L620` · `deepseek-harness/packages/experimental/forge-session/tests/service.spec.ts#L641` |
| **5** | 当前格式目录列出 v0–v4 codec 和相邻迁移；测试拒绝把 v3 判别符当作合法 v2 输入。`deepseek-harness/packages/session/session-format-catalog/src/generated.ts#L16` · `deepseek-harness/packages/session/session-format-catalog/src/current.ts#L36` · `deepseek-harness/packages/session/session-format-catalog/tests/catalog.spec.ts#L240` |
| **6** | 按编码后的 UTF-8 JSON 字节测上限，超一字节即拒绝，原记录不变。`deepseek-harness/packages/schedule/schedule/tests/source-delivery.spec.ts#L205` |
| **7** | Forge 保存 retiring calls，撤销时等待；替换先验新 provider，异步返回再次比较注册及 watch 身份。`deepseek-harness/packages/experimental/forge/src/index.ts#L165` · `deepseek-harness/packages/experimental/forge/src/index.ts#L208` · `deepseek-harness/packages/experimental/forge/src/index.ts#L968` · `deepseek-harness/packages/experimental/forge/tests/lifecycle.spec.ts#L163` · `deepseek-harness/packages/experimental/forge/tests/lifecycle.spec.ts#L194` |
| **8** | host runner 先撤当前 run；失败候选被清理；回归直接断言 `activeRun` 为空。`deepseek-harness/packages/extensions/cordis-host-runner/src/index.ts#L870` · `deepseek-harness/packages/extensions/cordis-host-runner/src/lifecycle.ts#L27` · `deepseek-harness/packages/extensions/cordis-host-runner/tests/versioning.spec.ts#L25` |
| **9** | Cordis context 隔离、registry 删除、组合 effect 的逆序、fiber 的依赖等待与并发 disposer，以及重入时等待已启动清理的测试。`deepseek-harness/vendor/cordis/src/context.ts#L35` · `deepseek-harness/vendor/cordis/src/registry.ts#L258` · `deepseek-harness/vendor/cordis/src/fiber.ts#L455` · `deepseek-harness/vendor/cordis/src/fiber.ts#L734` · `deepseek-harness/packages/extensions/tool-cordis/tests/cordis-lifecycle.spec.ts#L201` |
| **10** | Forge-Session 从现有绑定重算 watch，provider 离开又返回。Skill 只允许仍匹配的注册失效缓存，回归检查旧回调不能影响替代者。`deepseek-harness/packages/experimental/forge-session/src/index.ts#L367` · `deepseek-harness/packages/experimental/forge-session/tests/service.spec.ts#L296` · `deepseek-harness/packages/skill/skill/src/index.ts#L640` · `deepseek-harness/packages/skill/skill/tests/skill.spec.ts#L731` |
| **11** | source 连续抢到三个时隙、定时项延至第四分钟；busy 任务拒绝；真实存储重开后恢复逾期规则。`deepseek-harness/packages/schedule/schedule/src/runtime.ts#L181` · `deepseek-harness/packages/schedule/schedule/tests/source-delivery.spec.ts#L311` · `deepseek-harness/packages/schedule/schedule/tests/source-delivery.spec.ts#L376` · `deepseek-harness/packages/schedule/schedule/tests/domain-restart.spec.ts#L50` |
| **12** | 发送、Session flush 和任务 receipt 是不同完成点。测试覆盖 flush 失败、入箱已确认但 receipt 提交失败、重开恢复旧消息。`deepseek-harness/packages/schedule/schedule/src/runtime.ts#L199` · `deepseek-harness/packages/schedule/schedule/src/runtime.ts#L393` · `deepseek-harness/packages/schedule/schedule/tests/source-delivery.spec.ts#L347` · `deepseek-harness/packages/schedule/schedule/tests/source-delivery.spec.ts#L471` · `deepseek-harness/packages/schedule/schedule/tests/source-delivery.spec.ts#L483` |
| **13** | Detent 现有 inbox 唯一键、同连接插入及布尔返回。`../../packages/core/src/db/mysql.ts#L46` · `../../packages/core/src/db/repository.ts#L470` |
| **14** | Forge 按 provider 能力分批，对每部分单独读并结算。`deepseek-harness/packages/experimental/forge/src/index.ts#L955` |
| **15** | PTC 并行执行、progress drain、取消后等待迟到子资源并清理。`deepseek-harness/packages/workflow/workflow-ptc/src/runtime.ts#L283` · `deepseek-harness/packages/workflow/workflow-ptc/src/guest.ts#L16` · `deepseek-harness/packages/workflow/workflow-ptc/src/host.ts#L325` · `deepseek-harness/packages/workflow/workflow-ptc/tests/host.spec.ts#L287` |
| **16** | realm 限制数值和对象，测试明确验证 getter 在物化时执行；Skill 测试对稳定排序另做断言。`deepseek-harness/packages/workflow/workflow-ptc/src/realm.ts#L74` · `deepseek-harness/packages/workflow/workflow-ptc/tests/realm.spec.ts#L38` · `deepseek-harness/packages/skill/skill/tests/skill.spec.ts#L603` |
| **17** | DSH 自述隔离边界，PTC 用 canary 检查实际可见环境。`deepseek-harness/SAFETY.md#L7` · `deepseek-harness/SAFETY.md#L13` · `deepseek-harness/packages/workflow/workflow-ptc/tests/egress.spec.ts#L22` |
| **18** | GitHub merge 把仓、PR 和预期 SHA 传给真实远端操作。`deepseek-harness/packages/experimental/forge-github/src/provider.ts#L303` |
| **19** | Detent 每批准唯一执行索引、`UNCONFIRMED` 确认 CAS，以及有变量/无变量的不同 JMS 提交路径。`../../packages/delivery/src/db/audit.ts#L82` · `../../packages/delivery/src/db/audit.ts#L104` · `../../packages/delivery/src/jumpserver/client.ts#L425` |
| **20** | Action-cards 按卡合并进程内操作，执行前核实并重读状态；回归含相反操作并发、核实失败和核实途中关闭。这不能替代跨 Pod 的 SQL CAS。`deepseek-harness/packages/interaction/action-cards/src/index.ts#L299` · `deepseek-harness/packages/interaction/action-cards/src/index.ts#L341` · `deepseek-harness/packages/interaction/action-cards/tests/act.spec.ts#L80` · `deepseek-harness/packages/interaction/action-cards/tests/act.spec.ts#L125` |
| **21** | Detent 在 adapter 发送后保存回执，现有 notification PK 包含真实消息 ID。`../../packages/notify/src/hub.ts#L238` · `../../packages/notify/src/store.ts#L36` |

**放行顺序：**先打通「没有 Git 坐标的新候选能完成影子验证」「切一槽后另一槽仍实际服务」「入箱、忙拒和未交付可区分」三条正常入口回归。生产写能力另以**固定 SHA、在最终门禁与远端受理之间改变 attempt**作为放行条件。吞吐结论等真实 MySQL 同时给出每域、每工作类别、每热片的实测结果后再签。