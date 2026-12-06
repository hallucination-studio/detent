# MR 合并与分支治理

实现由中心 Hub 工单的 branch-promote 角色和 Core 的 verifyAndMergeMr 负责。按来源工单登记 MR，记录分支与当前 SHA，检查完整差异和流水线，再通过受守卫的合并工具提交。人工 MR 的协作使用 mr-assist。处理步骤与验收分别见 [架构设计](DESIGN.md) 和 [实施计划](IMPLEMENTATION_PLAN.md)。
