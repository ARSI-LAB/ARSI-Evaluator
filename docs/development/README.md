# 开发文档

> [English](./README.en.md) | 中文

本目录面向修改 Evaluator 或编写插件的开发者。安装、运行实验和故障处理见[用户文档](../users/README.zh-CN.md)。

## 修改现有代码

| 你要解决的问题 | 入口 |
| --- | --- |
| 判断改动是否影响公平性、计分、用量或复现 | [评测可信度](evaluation-integrity.md) |
| 根据改动选择测试并说明证据范围 | [验收指南](verification.md) |
| 从报错、配置或报告定位实现和回归测试 | [架构决策与源码地图](../../ARCHITECTURE.md) |
| 确认插件注册、加载与实验基线 | [组件约束](component-rules.md) |
| 排查程序锁、Docker 隔离和取消 | [运行时约束](runtime-rules.md) · [资源生命周期](resource-lifecycle.md) |
| 排查网关、ATIF、超时和统计 | [结果与用量验收](result-rules.md) |
| 选择验证范围、准备 PR 和检查合入条件 | [贡献指南](../../CONTRIBUTING.md) · [PR 模板](../../.github/pull_request_template.md) |

## 第一次新增组件

| 你想做什么 | 从这里开始 | 需要深入时 |
| --- | --- | --- |
| 增加一个使用现有评测方式的数据集 | [Benchmark 开发](benchmarks.md) | [评测要求和验收](benchmark-evaluation-requirements.md) |
| 为新领域定义评测对象、执行流程和指标 | [从本地记忆示例开始](add-domain.md) | [领域与公共框架如何分工](architecture.md#领域与公共框架如何分工) |
| 给 `harness` 增加一个作答方式 | [新增 Solver](add-solver.md) | [模型、运行时和资源清理](solver-development.md) |
| 在已有公共角色下增加实现 | [选择插件入口](add-built-in-plugin.md) | [一步步添加指标](built-in-role-development.md) |
| 把自己写的文件用 `--patch` 加载进来 | [新增外部插件](add-external-plugin.md) | [TypeScript、包名加载和 Ray](external-plugins.md) |

## 其他开发文档

| 目标 | 文档 |
| --- | --- |
| 查看公共插件、评测方式和各自的组件如何注册 | [插件开发与加载](plugins.md) |
| 接入数据集：确认官方要求，配置镜像、平台、资源、超时并验收 | [Benchmark 评测要求与验收指南](benchmark-evaluation-requirements.md) |
| 编写插件：实现接口、注册 Profile，处理生命周期并运行回归测试 | [Benchmark 开发指南](benchmarks.md) |
| 接入图片或 PDF | [附件与模型输入](multimodal.md) |
| 准备和验证任务镜像 | [任务镜像归档](image-archives.md) |
| 查看仓库同步方式 | [GitCode 同步](gitcode-sync.md) |
| 抛出结构化错误并保留诊断 | [插件错误处理](diagnostics.md) |
| 检查 Office Ray 多槽位与 AgentX 桥接协议 | [运行时与并发检查](runtime-validation.md) |
| 查看目录职责、依赖规则、执行顺序和资源释放责任 | [源码架构与执行流程](architecture.md) |

新功能的中间设计和实施记录按[文档规范](../AGENTS.md)放入 `docs/design/` 与 `docs/tasks/`；测试 fixture 的用法和受控验证放在本目录，用户指南只描述当前操作、结果和限制。
