# 用同一套执行端接入两种发布栈

选择一份项目、计划和手册，配上 [adapters/](adapters/) 里的三个适配器包。共享文件只维护一份。组装后的 hub 可以独立入库，不依赖软链接、npm 包或外部脚本。

| 预设 | 生产计划 | 最后核实什么 |
| --- | --- | --- |
| [GitLab + JumpServer](gitlab-jumpserver-helm-ansible/hub/) | [release-prod](gitlab-jumpserver-helm-ansible/hub/plans/release-prod.yaml) 合并 Helm MR，按合并提交下载 ZIP，在生产执行机运行 Helm | 监控报告 ready、部署版本和采样时间 |
| [GitLab + Argo CD](gitlab-argocd-gitops/hub/) | [手动同步](gitlab-argocd-gitops/hub/plans/release-prod-sync.yaml) 合并后向指定应用提交 revision，默认不清理资源 | 同步成功、版本一致、应用健康且样本新鲜 |
| 同上，开启 Auto-Sync | [自动同步](gitlab-argocd-gitops/hub/plans/release-prod-autosync.yaml) 合并后只读 Application | 控制器已同步到本次提交，且应用健康 |

## 组装

在本目录执行。切换预设时改第一行，重新组装到空目录。

```sh
stack=gitlab-jumpserver-helm-ansible
# stack=gitlab-argocd-gitops
case "$stack" in
  gitlab-jumpserver-helm-ansible) platform=jumpserver ;;
  gitlab-argocd-gitops) platform=argocd ;;
  *) exit 1 ;;
esac
hub=$(mktemp -d)
cp -R "$stack/hub/." "$hub/"
mkdir "$hub/adapters"
cp -R adapters/gitlab adapters/monitoring "adapters/$platform" "$hub/adapters/"
git -C "$hub" init -b main
git -C "$hub" add projects adapters policies plans audiences skills
git -C "$hub" diff --cached --stat
```

1. 把同级的 `connections.example.json` 复制到**宿主受保护目录**，以 `DETENT_CONNECTIONS_FILE` 指向它。替换地址、组织、SSH 服务端公钥和命令白名单。按文件中的变量名分别注入读写身份，观察进程只拿读身份。不要将连接文件、私钥或口令提交到 hub。GitLab 通道用 `GITLAB_BASE_URL`、`GITLAB_READ_TOKEN` 自动补齐 `gitlab` 连接，写入另需 `GITLAB_WRITE_TOKEN`，Webhook 密钥由宿主注入。
2. 核实项目 101、102、103 和成员 41、42 的实际替代值，核对项目与环境 Owners、分支保护、目录、必需作业、Webhook 地址和受众。这里的资产名与模板名均为示例，替换为现场 ID。核对模板绑定的资产集合与账号，确认模板接受 `jms_external_key`。示例预发环境的十台主机运行逐节点检查，生产由一台执行机运行 Helm。监控 `/services/{service}/health` 要返回 `ready`、配置仓提交号 `version` 和 ISO 时间 `timestamp`。
3. 保护默认分支，按原有负责人规则审核六个目录。加载器只读 Git 提交。核准后令 `DETENT_GIT_REPO` 指向受保护镜像，固定修订并用 `loadHubRepository`、`synthesizeHubRegistrations` 的严格连接模式核对。以 `observe_capabilities` 检查实际登记，先做只读验证。UTC 周五全局检查要求两位不同的合格审批人。
4. 计划里的 MR 17 只是示例。用现场编号和已核实的源、目标 SHA 填写第 0 步。将计划的 `steps` 交给 `prepare`，操作名用 `composite`。保留后续 `$fromStep` 和 `$runtimeFact`。核实目标采用可检查第一父提交的合并方式。并发前移、回执丢失或部分成功时，保留原编号查证，禁止整批重发。

## 更换交付方式

已有 hub 可在一个受审 MR 中替换 `adapters/` 下的部署包、`projects/` 中的资源和允许操作、`plans/` 的步骤及 `skills/` 的手册。先核对 Argo CD Application 指向同一配置仓、环境和分支，再按现场同步策略二选一。纯自动同步环境可移除手动同步计划、写操作和写身份。新平台若不在 L1 范围内，须由宿主先挂载相应连接。加入同一实例上的另一个应用，只需新增独立资源。无需修改执行端代码。

应用控制器的 Healthy 只能证明其管理的资源状态。用户请求是否恢复，还要看业务探针和用户遇到的原始问题。离线协议验证可在 Detent 仓库根目录运行 `DETENT_TEST_OFFLINE=1 npx vitest run executor/tests/dual-stack-presets.test.ts`。内网真实环境另行验收。
