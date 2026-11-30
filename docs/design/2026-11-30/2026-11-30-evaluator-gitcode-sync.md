# Evaluator 的单向 PR 同步

沿用 ARSI 的 PR 重建和进度检查点机制。以已完成人工迁移且文件树相同的一对提交为起点。GitHub 默认分支变动时顺序导入新合入的 PR，核对 GitCode 合并结果后推进检查点。GitCode 中有独立改动时停止。

以 GitHub PR 发起人的账号 ID 决定是否启用署名转换。在启用的 PR 内分别检查每个提交的作者与提交者。成员各自持有发起 PR 的身份，管理员账号负责合并。凭证、账号映射和提交邮箱通过仅限默认分支的 Actions 环境提供。运行和维护方式见[开发指南](../../development/gitcode-sync.md)。

实现参考 [ARSI 的同步工作流](https://github.com/ARSI-LAB/ARSI/tree/b625f11a578c63a54b65c84947e0b84e0f1bc2d4/.github/workflows)。
