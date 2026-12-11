# Evaluator 的 GitCode 同步

GitHub 的 `master` 是源分支。合并 PR 或直接推送到该分支后，GitHub Actions 读取上次已确认的位置，按合入顺序向 GitCode 的 `Ascend/AscendAgent-Evaluator:master` 提 PR。每个源 PR 单独处理。连续的直接推送提交按批次生成同步 PR。GitCode PR 保留原标题、描述和源链接，由 `ARSI-BOT` 合并。

| GitHub PR 发起人 | GitCode PR 发起人 | 业务提交的处理 |
| --- | --- | --- |
| 已启用映射的成员 | 该成员的 GitCode 账号 | 分别匹配 author 和 committer，仅替换名单中命中的署名 |
| 其他成员、无源 PR 的直接推送 | 配置中的后备账号 | 保留所有提交的原始署名 |

重建的提交保留源文件树、提交消息、作者时间和提交时间。父提交或署名变化会产生新的 SHA，原有的加密签名也无法沿用。两端独立产生合并提交。每批完成时，工作流核对 GitCode 合并人和 GitHub、GitCode 的 Git tree ID。

## 配置成员

在 GitHub 仓库的 Environments 中维护仅允许 `master` 使用的 `gitcode-sync`。每个成员的 PAT 存放在独立的环境 Secret 中。配置 Secret `EVALUATOR_SYNC_CONFIG` 的 `members` 数组记录 GitHub 与 GitCode 的账号 ID 和用户名、`source_signature` 和 `target_signature` 的姓名邮箱，以及 `gitcode_pr_token_secret` 对应的 Secret 名称。新增成员时，在工作流的同步步骤显式注入该 Secret，然后在成员配置中启用。轮换现有成员的 PAT 只需更新同名 Secret。后备账号由 `fallback_github_id` 指定，合并凭证由 `EVALUATOR_SYNC_BOT_TOKEN` 提供。

在 Actions 的 **Sync Evaluator to GitCode** 页面选择 **Run workflow → master → check**，可只读验证全部已启用账号、文件树和待同步范围。令牌缺失或账号 ID 不匹配会使检查失败。

## 恢复中断

GitCode 的 `evaluator-sync-state` 分支保存已确认的源提交、目标提交以及正在处理的 PR。修复权限或网络问题后，从 `master` 运行 `apply`，工作流会读取进度并复用已经创建的 PR。保留该状态分支，避免手动改写两端的同步分支。GitCode 出现独立文件改动时，先核对并协调两边的文件树，再继续同步。
