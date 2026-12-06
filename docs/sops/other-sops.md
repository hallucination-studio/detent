# 接入、研发、巡检与分支协作

日常交付使用 code-delivery，独立巡检可指定 audit。

| 任务 | 入口和验收 |
| --- | --- |
| code-delivery | 指定目标项目和验收条件。发言人有 Reporter 访问权后检出工作树，提交关联 MR；多 MR 交付监听全部终态。 |
| audit | 使用只读仓库、流水线和 JumpServer 检查，记录资产、时刻、退出码和证据。 |
| onboarding | 盘点仓库，确认维护者授权后安装托管回调、核对现有订阅。通过 Hub MR 登记分流项目。 |
| branch-sync | main 有新提交时，在本项目工单使用最新 main、develop 双亲回流。冲突时保留两端 SHA 交给维护者。 |
| branch-promote | develop 推送追加至本项目唯一活跃晋级工单。拆分依赖，按当前 SHA 等 CI、跑原生 OCR 并逐个合并。 |
| mr-assist | 独立 MR 显式指派或点名 Bot 后映射至 Hub Issue。在原讨论串回复，跨 Fork 写入先核验源仓权限。 |

已关联的 MR 事件和已登记的 Watch 优先唤醒原工单。其余接入事件由只读 triage 根据 skills/triage/SKILL.md 分流。
