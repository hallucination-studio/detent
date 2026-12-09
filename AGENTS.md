# Detent 开发与审查

当前生产运行时契约、持久化路由、会话租约与安全边界见[架构设计](docs/DESIGN.md)。面向薄内核与自演化（RSI）的冻结目标总纲见[核心架构总纲](docs/rsi/CORE.md)，分模块工程落地设计依次为：[01 受控写底线](docs/rsi/01-controlled-write-floor.md)、[02 委托四态与唤醒](docs/rsi/02-mission-lifecycle-and-wakeup.md)、[03 控制面与事实账本](docs/rsi/03-control-plane-forges-and-facts.md)、[04 声明式资产与版本化](docs/rsi/04-declarative-assets-and-versioning.md)、[05 RSI 演化与独立验证](docs/rsi/05-rsi-evolution-and-verification.md)。高自主性 Agent 铁律与交互体验遵循[设计第九章](docs/DESIGN.md#九高自主性-agent-设计原则)与[第十章](docs/DESIGN.md#十-产品交互与用户体验准则user-first-principles)。配置入口见[环境示例](.env.example)和 [Hub 工作区](examples/hub-workspace/AGENTS.md)。

薄内核与三类副作用边界：父进程内核持有外部写凭据、实时鉴权、审批 CAS、受控目标世界写的发前占位/冲突锁/`UNCONFIRMED` 止血及接缝契约；各 Provider 自持远端版本核验、回执解释与对账逻辑。治理配置（`users.json`、`capabilities.json`、`.claude/settings.json`）由人维护、配置异常 fail-closed，与 Hub 声明式资产（`.claude/agents/*.md`、`skills/**/SKILL.md` 等）彻底正交。开单正文与评论的 `/plan` 均校验 Hub 权限，可规划会话使用 `ExitPlanMode` 提交正文或本轮私有目录的方案草稿；项目元数据读取按端点校验 Reporter/Developer/Maintainer；`auto` 模式的本地沙箱与非受保护候选分支/MR 协作核对实际源分支、项目权限和原讨论串；生产级操作核验人工审批卡、`prod_approver` 和适用的资产约束；交付 Agent 按环境绑定执行，技能指导部署后复验。

## 开发与 E2E 验收

每批聚焦一个主题，建议控制在 20 个文件内。先用单测固定不变量，再用目标 E2E 验证跨系统结果。接缝一致性与反例测试套件由 `@detent/core` 导出，在各 Provider 归属包内运行（避免包间循环依赖）。修改已有契约时同步文档、规则与验收断言，保留真实业务结果、隔离边界和授权检查。需要改变尚未授权的业务或安全边界时，说明根因与影响，等待人工决定。用 `npm run e2e:up` 准备基础设施与常驻 Hub，在本机运行 `npm run e2e:serve`。每个栈同时运行一个 `npm run e2e` 驱动，串行验收临时目标组，逐例复原 Hub 配置并回收夹具。

## 三级审查

| 关口 | 时机与动作 |
| --- | --- |
| L1 · 0 额度 | 每次提交运行 `npm run check`，依次执行 `tsc --noEmit`、`knip`、`lint-guard`、`vitest run`。用 `npm run prepare` 启用 pre-commit，严禁 `--no-verify`。 |
| L2 · 0 额外 OCR 额度 | 开发与 E2E 调试使用 `open-code-review-delegate`。由 OCR 选择文件、解析规则，当前 Coding Agent 阅读完整差异并审查。开发/调试循环严禁反复调用付费原生审查。 |
| L3 · 合入前按需一次 | 所有单测及目标 E2E 通过，准备合入 `main` 时，由合入者核对最终差异并按需运行一次原生审查。修复 Critical、High 和合理的 Medium 后重跑 L1。 |

OCR CLI 每个文件取首条匹配规则。以下命令把预览中的路径交给仓库规则合成器，保留公共与专项规则。L2 在工作区运行。把下方示例路径替换为预览列出的待审文件，可分批传入。对默认排除的 Markdown、测试与锁文件，按变更范围由宿主补读 diff，并核对适用的专项规则。

```sh
rules=$(mktemp)
ocr delegate preview
ocr delegate preview --format json | npm run --silent review:rules > "$rules"
ocr delegate rule --rule "$rules" packages/core/src/agent/permission-gate.ts
rm -f "$rules"
```

L3 在干净的待合入分支上使用相同的比较范围。先阅读预览并确认范围，再执行最后的审查命令。

```sh
rules=$(mktemp)
ocr delegate preview --from main --format json | npm run --silent review:rules > "$rules"
ocr review --preview --from main --rule "$rules"
```

预览通过后，在同一终端运行一次并清理临时规则。

```sh
ocr review --audience agent --from main --rule "$rules" -b "本次变更背景"
rm -f "$rules"
```

## 静态门禁与活文档

- 高自主性 Agent 铁律：不在 Prompt、角色、Skill 或工具描述里教 Agent 一步步走路（禁止操作剧本、工具顺序/参数套路、原语用法教学、复述代码守卫或为单用例/特定报错追加补丁话术），通过高内聚的观察工具、清晰的 Handoff 载荷、健壮的外部依赖层与并发测试架构提升决策质量。使用 `--prompts` 合成逐文件规则并预览全部 Prompt 与 MCP 工具契约。

  ```sh
  rules=$(mktemp)
  npm run --silent review:rules -- --prompts > "$rules"
  ocr scan --preview --rule "$rules" --path "$(npm run --silent review:rules -- --prompts --paths)"
  rm -f "$rules"
  ```

- 生产 `packages/*/src/` 的 `InMemory*` 假实现归入测试目录。来源键解析集中在 Core 的 `source-key.ts`。超过 80 字符的正则改用结构化解析。空捕获限有理由的探测，长正则豁免限必需的标准格式校验。豁免写在命中行正上一行，独立注明 `// lint-guard:ignore <理由>`。
- 文档正向描述当前行为、操作和边界。删去否定式历史对比、废弃概念、空泛口号、重复说明和实现流水账。直接更新所属章节并删去过时段落，禁止在文末追加补丁备忘录。
- 表结构、状态机、接缝契约、审批或工具清单改动，在同一提交同步[架构设计](docs/DESIGN.md)、[实施与验收索引](docs/IMPLEMENTATION_PLAN.md)、[OCR 规则](.opencodereview/rule.json)及对应的 `docs/rsi/01`–`05` 模块设计文档；涉及冻结目标总纲变更时同步[核心架构总纲](docs/rsi/CORE.md)。入口或门禁变化同步本文件。涉及角色工具、审批、环境拓扑或运行时契约时，逐项核对设计、实现、Hub 的 `.claude/agents/*.md` 与 `skills/**/SKILL.md`。
