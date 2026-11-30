# GitHub 到 GitCode 同步

[ARSI-Evaluator](https://github.com/ARSI-LAB/ARSI-Evaluator) 的 `master` 通过 GitHub Actions 同步到 [AscendAgent-Evaluator](https://gitcode.com/Ascend/AscendAgent-Evaluator) 的 `master`。流程参考 [GitHub → GitCode 单向同步方案](https://github.com/xiaohei366/github-gitcode-bidirectional-sync)。

## 准备机器人

1. 用专用 GitCode 账号创建 [个人访问令牌](https://gitcode.com/setting/token-classic)。目标仓管理员应授予该账号读取仓库、推送 `github-sync/arsi-evaluator/*` 分支以及读写 PR 和评论的权限。启用自动合入时，还需允许机器人按目标分支规则合入它自己发起的 PR。
2. 在 GitHub 源仓库打开 **Settings → Environments**，创建 `gitcode-sync` 环境。将部署分支限制为 `master`，在 **Environment secrets** 中把令牌存为 `GITCODE_ROBOT_TOKEN`。工作流根据令牌识别 GitCode 登录名。
3. 有作者映射时，在同一个环境中添加 Secret `GITCODE_AUTHOR_MAP_JSON`，格式见下文。
4. 在 GitHub 进入 **Actions → Sync to GitCode → Run workflow**，选择 `master` 和 `check`。日志显示两端的 SHA、`CURRENT` 或文件差异统计。GitCode 的首次写入应在完成检查后进行。

### 作者映射

`GITCODE_AUTHOR_MAP_JSON` 接受 JSON 数组。`source_email` 是 GitHub 原始 Git 提交的作者邮箱，可用 `git show -s --format=%ae <SHA>` 核对。`target_name` 和 `target_email` 是写入 GitCode 提交的作者信息。GitCode 账号归属取决于目标邮箱是否已绑定到相应账号。

```json
[
  {"source_email":"old@example.com","target_name":"Mapped Author","target_email":"author@example.org"}
]
```

如需只调整某几个提交，在对应规则中添加 `commits` 数组，填写完整的 GitHub SHA。指定 SHA 的规则优先于相同邮箱的通用规则。导入保留原始提交说明、文件树、作者时间和 committer。改写作者及随之更新父提交引用会产生新的 Git SHA，受影响的签名也会移除。请在首次导入前确认历史映射。后续可添加只匹配尚未导入提交的规则，影响已导入提交的调整会中止同步。

## 首次对齐

| `check` 结果 | 操作 |
| --- | --- |
| `CURRENT` | 两端文件树一致，可以启用自动同步。 |
| `READY` | 目标分支匹配 GitHub 的某个提交。运行 `apply` 补同步并核查 GitCode PR。 |
| `BASELINE MISMATCH` | 先决定如何处理目标仓独有文件。若确认目标分支应采用 GitHub 的文件树，运行 `reconcile`，把 `check` 打印的 GitCode SHA 填入 `expected_target_sha`。 |

`reconcile` 在 GitCode 创建对齐 PR，PR 的文件差异可包含目标独有文件的删除和修改。审核后使用普通合并提交合入，保留两边历史。合入后再跑一次 `check` 或 `apply`，确认两端已对齐或继续补同步。

## 自动同步和重试

在 GitHub **Settings → Secrets and variables → Actions → Variables** 中创建仓库变量 `GITCODE_SYNC_ENABLED=true`。之后 GitHub `master` 的推送会触发 `apply`。每次运行以 GitHub 当前 `master` 为准，并通过 GitCode PR 合入尚未同步的提交。GitCode 审核或 CI 拦截合入时，日志会附上 PR 链接。规则满足后再次运行 `apply`，会续办该 PR。合入后日志中的 `VERIFIED` 给出来源与导入的 SHA，并核验文件树一致。

单个 GitHub PR 对应一个同步批次时，GitCode PR 沿用标题和正文。批次来自多个 GitHub PR 时，GitCode PR 列出各原始 PR。工作流会在合入前以机器人身份转载带正文的讨论、评审及行内评论，附原作者、链接和可用的文件位置。行内评论和回复作为普通 GitCode PR 评论呈现。历史对齐 PR 导入 GitHub 提交和文件树，保留 GitCode 已有历史。
