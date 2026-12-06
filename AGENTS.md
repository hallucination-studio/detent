# Detent 开发与审查

运行时契约、持久化路由、会话租约与安全边界见[架构设计](docs/DESIGN.md)。交互文案和黑盒验收遵循[设计第十章](docs/DESIGN.md#十-产品交互与用户体验准则user-first-principles)。配置入口见[环境示例](.env.example)和 [Hub 工作区](examples/hub-workspace/AGENTS.md)。

开单正文的 `/plan` 与评论切换按 Hub 规划权限验收。MR 协作门禁分别核验研发角色的 workspace 额度和环境角色的人工审批卡。环境部署单派发下一站和关单前须核对部署后的成功只读巡检，派单出卡前也执行同一校验。

## 开发与 E2E 停顿条件

每批聚焦一个主题，建议控制在 20 个文件内。先用纯单测固定核心不变量，再用目标 E2E 验收跨系统结果。分别说明生产修复和必要的测试更新，保留原验收强度。

修复 E2E 若需要以下任一改动，**立即停止修改**。用不超过 5 行说明根因、选项与影响，等待人工决定。

1. 改写 `scripts/e2e/` 中的业务需求、交互流或放宽断言。
2. 改变权限、审批或沙箱隔离边界，包括增设开关、静默降级工具。
3. 在运行时提示词或 Skill 中针对单条失败用例追加话术。
4. 用正则对特定命令或输出打点状补丁。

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

- 生产 `packages/*/src/` 的 `InMemory*` 假实现归入测试目录。来源键解析集中在 Core 的 `source-key.ts`。超过 80 字符的正则改用结构化解析。空捕获限有理由的探测，长正则豁免限必需的标准格式校验。豁免写在命中行正上一行，独立注明 `// lint-guard:ignore <理由>`。
- 文档正向描述当前行为、操作和边界。删去否定式历史对比、废弃概念、空泛口号、重复说明和实现流水账。直接更新所属章节并删去过时段落，禁止在文末追加补丁备忘录。
- 表结构、状态机、扩展接口、审批或工具清单改动，在同一提交同步[设计](docs/DESIGN.md)、[实施与验收索引](docs/IMPLEMENTATION_PLAN.md)及 [OCR 规则](.opencodereview/rule.json)。入口或门禁变化同步本文件。涉及角色工具、审批、环境拓扑或运行时契约时，逐项核对设计、实现、Hub 的 `.claude/agents/*.md` 与 `skills/**/SKILL.md`。
