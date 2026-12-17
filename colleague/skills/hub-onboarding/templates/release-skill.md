---
name: release
description: 从业务仓或 hub 的 Issue 发起跨仓发版，冻结版本、等待流水线、验证 Helm 和存活实例。
---

# 一次发版

1. 从业务仓或 hub 的 Issue 识别同一项目与版本。先读受保护 hub 的 projects、skills 和 capabilities，包括全部适用检查。确认发布范围、各环境 Owner 和回退锚点，查重已有分支、Tag、Release、MR 与作业。记录来源和核对时间。
2. 读取 main 最新 SHA，按团队规则创建 release/<ver>，回读分支头。锁定同一 SHA 打 Tag 并生成 Release，复核两者内容。标签已指向别处就停。每次写入使用已登记操作和对应一次性授权。
3. 用 register_watch 等待 gitlab_pipeline，传入 projectId、流水线编号或 ref 以及 targetSha。终态立即继续，否则结束本轮。醒来后核对 SHA、所有必需作业和镜像摘要。红灯或证据不全时停止晋级。
4. 读懂 Helm 仓的 values 分层，只改对应环境的 image.tag。运行 helm lint 与 helm template，比对渲染前后镜像、资源和环境边界。提 dev MR，按已登记策略合入并执行 dev 更新，回读实际镜像和带时间戳的业务探针。
5. 为 prod 单独提 Helm MR，锁定源 SHA、目标 SHA、已审核内容和作业输入。默认用一次 prepare，operation 为 composite，candidate.steps 依次列出三项，每项包含 operation 和 candidate。第一步合入 prod Helm MR，第二步通过 JumpServer Job Center 执行固定版本，第三步独立回读线上探针。核实探针能区分新旧版本。缺少任何一步的登记就停止。
6. 默认一张三栏卡、一个短码、一次人类批准。审批人必须同时符合每步资格，检查加严时按更高人数执行。任一步未确认，或 Bot 与人工并发合并导致目标基线前移，立即停下复核。断线只按原编号查证。报告工程验证、目标回执和实际业务结果各自的证据与缺口。

把团队确认的新流程、适用范围、来源提交、最近验证时间与反例补入 hub Skill 和项目记录，走 MR 审核。下次重新获取证据和授权。
