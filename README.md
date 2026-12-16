# Detent

> 给它一间完全自由的实验室，和一把它永远拿不到的生产钥匙。

Detent 要做一位可靠的工程交付同事。问它“用跳板机帮我看一下 Kafka 正常不正常”，它应该自己找路、核对新鲜的样本、说清还有哪里看不见。让它修陌生项目，它应该能写程序复现问题，也能找到推翻自己判断的证据。真正改变共享环境时，人能看懂自己批准的后果。

**当前处于 Phase A。** 仓内可运行独立止血服务、数据库迁移和底座测试。原版 DeepSeek Harness（DSH）的 `colleague` Profile、可信执行端和 GitLab / CLI 对话入口将在[三步路线](docs/ROADMAP.md)中实现。

## 留下的底座

| 目录 | 当前能力 |
| --- | --- |
| [storage/](storage/) | MySQL 8 角色配置、事务、命名锁、迁移与测试库 |
| [clearinghouse/](clearinghouse/) | 持久防重放、累计预算、围栏和签名回执 |
| [effects/](effects/) | 独立仅缩权 Kill Switch |
| [runtime/src/isolation/](runtime/src/isolation/) | macOS Seatbelt 与 Linux Rootless 启动器 |
| [gitlab/](gitlab/) | Issue / MR、Note、Discussion、成员与受众检查、基础出站脱敏 |

## 本地校验

使用满足 [package.json](package.json) 的 Node.js（`^24.22.3 || >=26.13.1`）。首次安装使用锁文件。已有对应依赖时可直接校验。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run deadcode
npm run lint:guard
npm run build
npm test
```

`npm run check` 汇总上述五项校验。完整测试需要启用 TLS 的 MySQL 8 专用实例及本机回环端口。按 [.env.example](.env.example) 设置开发态 `MYSQL_*`，测试账号须能创建和删除临时 `detent_test_*` 库。只检查无需数据库的三个独立套件可运行 `npm test -- gitlab runtime scripts`。

## 迁移与止血服务

预先创建两个独立数据库，配置各自的角色与 TLS。迁移账号需要建表权限。服务运行时仅注入止血角色配置、独立 HMAC 密钥 `DETENT_KILL_SWITCH_SECRET` 和按资源限定的 `DETENT_SHRINK_ACTIONS`。空白名单拒绝全部动作。

```sh
npm run db:migrate -- --role clearinghouse --domain clearinghouse
npm run db:migrate -- --role kill_switch --domain effects
npm run start:kill-switch
```

默认端口 `3001`。`GET /healthz` 检查进程，`POST /callbacks/kill-switch` 验证 `x-detent-signature` 后追加保护记录。目标写入口必须读取并执行保护。服务没有解除保护的接口。

[服务镜像](docker/detent.Dockerfile)默认运行止血服务。[实验室镜像](docker/dsh-lab.Dockerfile)提供原版 DSH、Git 和本地工具。完整网络隔离与模型代理仍待 Step 1 实机验收。

## 从哪里读起

[设计准则](design.md) · [核心架构与时序](docs/CORE.md) · [同事](docs/COLLEAGUE.md) · [执行端](docs/EXECUTOR.md) · [交互规范](docs/DESIGN_SYSTEM.md) · [验收路线](docs/ROADMAP.md) · [开发与审查](AGENTS.md)
