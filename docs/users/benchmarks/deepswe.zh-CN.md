# DeepSWE 评测

> [English](./deepswe.md) | 中文

DeepSWE 用代码仓库任务评测 Agent 修改代码和通过测试的能力。内置 Profile 为 `deepswe`，默认版本 `1.1`，来源固定到 Git 提交并按任务锁定内容。

[用户文档](../README.zh-CN.md) · [Benchmark 目录](README.zh-CN.md) · [Harbor 执行规则](harbor.zh-CN.md)

## 配置与运行

先完成[安装](../installation.zh-CN.md)，准备模型变量、Docker 和任务所需镜像。模型及 Agent 需要能调用工具并修改代码文件。

| 运行方式 | 配置 |
| --- | --- |
| 最简配置 | [deepswe.yaml](../../../playbook/deepswe/deepswe.yaml) |
| 单机 SimpleAgent | [deepswe-simpleagent.yaml](../../../playbook/deepswe/deepswe-simpleagent.yaml) |
| Ray + DSH | [deepswe-dsh-ray.yaml](../../../playbook/deepswe/deepswe-dsh-ray.yaml) |

在 Evaluator 仓库根目录检查并运行：

```bash
arsi-evaluator doctor playbook/deepswe/deepswe-simpleagent.yaml
arsi-evaluator run playbook/deepswe/deepswe-simpleagent.yaml
```

首次运行先在所选 YAML 中限制 `run.maxUnits`，确认镜像、模型和验证都可用后再新建全量实验。默认题目范围、来源和版本见[内置 Profile](../../../src/domains/harness/benchmarks/profiles/deepswe.yaml)；选题与续跑见[日常操作](../usage.zh-CN.md)。

## 提交与评分

v1.1 的[公开题面](https://github.com/datacurve-ai/deep-swe/blob/0b9fabbb63b9104d678fe965e1632f2dd9eaa2ea/tasks/abs-module-cache-flags/instruction.md#L39)要求 Agent 从 `main` 新建分支，完成修改后提交。Evaluator 将原始题面交给 Agent，不额外加载提交提示插件，也不会代为执行 `git commit`。

[任务的收集命令](https://github.com/datacurve-ai/deep-swe/blob/0b9fabbb63b9104d678fe965e1632f2dd9eaa2ea/tasks/abs-module-cache-flags/task.toml#L30-L31)用 `git diff --binary <base> HEAD` 生成 `model.patch`，再交给独立环境验证。只有已提交的差异会进入补丁。遇到空补丁时，先检查轨迹中提交是否成功。

## 环境与验证

求解阶段使用 `task.toml` 指定的预构建任务镜像，独立验证按任务声明构建 `tests/Dockerfile`。任务 TOML 未声明架构，而所用镜像只有 amd64 时，在实验 YAML 中设置 `environment.platform: linux/amd64`。ARM64 节点还需可用的 QEMU/binfmt；平台选择与检测见[Docker 平台](../deployment/docker-platform.zh-CN.md)。

DeepSWE 使用 `harness`。任务声明决定 CPU、内存和验证时限。整题和环境准备分别计时，见[并发与环境准备](../concurrency.zh-CN.md)。

先看[每题结果](../reference/results.zh-CN.md)中的 `assessment.status` 和 `assessment.score`，再看 `result.payload.verdict` 和原始测试日志。汇总成绩时，`harbor-score` 从已保存的奖励中读取 `f2p`、`p2p` 和 `partial`。若某个维度缺失，应保留缺失状态，不能按 0 计算。排查时请保留官方测试，并根据日志区分测试未通过和测试未运行。

## 常见问题

- Go、esbuild 崩溃或冷构建过慢：见 [Docker FAQ](../faq/docker.zh-CN.md)。
- 已下载数据仍报 GitHub 403：见[数据缓存 FAQ](../faq/downloads.zh-CN.md#已有缓存为什么还会访问数据源)。
- CPU 可见数量、证据权限或清理失败：见 [Docker FAQ](../faq/docker.zh-CN.md)。
