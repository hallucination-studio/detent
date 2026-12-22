# GitHub PR 与 Actions 接入

1. 只把本目录的 `*.mjs` 复制到受保护的 `hub/adapters/github/`。请求步骤声明 GitHub REST 版本和媒体类型，无需改动平台内核。
2. 在宿主将 [连接示例](connections.example.json) 中的条目加入 `DETENT_CONNECTIONS_FILE` 指向的数组。分别注入 `GITHUB_READ_TOKEN`、`GITHUB_WRITE_TOKEN`。前者只读仓库、PR、Checks 与 Actions，后者按需开放 PR 和内容写入。令牌留在宿主。
3. 在项目的 `resources` 下登记资源，按实际仓库替换示例值。

```yaml
app_repo:
  binding: github
  type: repository
  canonicalId: acme/shop
  identity:
    owner: acme
    repo: shop
    targetBranch: main
    allowedBranchPrefixes: [detent/]
    allowedPaths: [src/**, tests/**, README.md]
    requiredChecks: [test]
  allowedOperations: [github.repo, github.pull-request, github.workflow-run, github.open-pr, github.merge-pr]
```

用 `github.repo` 查仓库，按 `prNumber` 查 PR，按 `runId` 观察工作流并注册等待。Webhook 和通道适配器可在内核外独立接入。

建 PR 提供 `head`、`title` 和 `expectedHeadSha`。合并提供 `prNumber`、`expectedHeadSha` 和 `expectedBaseSha`，可附加 `runId` 核验同一分支和提交的工作流。仅接受同仓变更，检查须全部成功且覆盖登记项。[比较文件列表](https://docs.github.com/en/rest/commits/commits#compare-two-commits)达到 300 项或检查列表不完整时停止。

两种写操作都需要人工批准。请在 GitHub 启用分支保护与必需检查。[合并接口](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)只对源 SHA 做原子核验。目标 SHA 在写前复核，写后通过合并提交的两个父节点与请求标识查证。查证不明时保持未知，禁止重发。
