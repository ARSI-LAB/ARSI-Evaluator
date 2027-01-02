# Terminal-Bench 评测

> [English](./terminalbench.md) | 中文

使用 `benchmark.name: terminalbench` 选择内置 Profile。默认版本为 `2.0`；选择 `version: "4.0"` 或 `"4.0.0"` 使用 4.0 任务包。

[Benchmark 目录](README.zh-CN.md) · [4.0 快速入门](../quick-start/terminalbench.zh-CN.md)

## 选择版本与运行配置

| 版本 | 配置与条件 |
| --- | --- |
| 2.0 | [SimpleAgent 示例](../../../playbook/terminalbench/terminalbench-simpleagent.yaml)，使用 Docker 和任务内验证器 |
| 2.1 | [Docker 示例](../../../playbook/terminalbench/terminalbench-2.1-services.yaml)，固定上游提交 `d49e28f`，题源共 89 题，求解和验证时限取各题的 `task.toml` |
| 4.0 | [全量示例](../../../playbook/terminalbench/terminalbench-4.0.yaml)，官方 v4.0.0 预构建归档、固定 SHA-256、amd64 任务镜像 |

4.0 来源包含对应提交的 66 道任务；这是来源范围，不表示所有任务都已执行或通过。首次运行先按快速入门限制两题。默认 Agent 时限为每题 28800 秒，外层整题预算为 86400 秒；完整默认值见[Profile](../../../src/domains/harness/benchmarks/profiles/terminalbench.yaml)。

## 环境与支持条件

任务声明了镜像时优先使用固定镜像；没有镜像声明时才按 Dockerfile 构建。Compose 服务组按任务声明启动，GPU 等尚未实现的能力记录为 unsupported；资源不足记录 `ENV_RESOURCE_REQUIREMENTS_UNMET`。不要通过删除来源中的失败任务来解释为完整题集成绩。

ARM64 节点运行 amd64 镜像需要 QEMU/binfmt，见[Docker 平台规则](../deployment/docker-platform.zh-CN.md)。求解与验证的镜像选择、网络和产物交付见[Harbor 指南](harbor.zh-CN.md#执行与验证边界)，预算与并发见[环境准备](../concurrency.zh-CN.md)。

Terminal-Bench 使用 `harness`。任务内的测试脚本负责给分。打开[单题结果](../reference/results.zh-CN.md)，用 `assessment.status` 确认评分有效，再读 `assessment.score`。遇到零分，检查 `verifier/` 的日志，确认测试确实执行。更换版本或来源后新建运行。

## Docker 验证模式

[2.1 服务交接示例](../../../playbook/terminalbench/terminalbench-2.1-services.yaml)使用 DSH。可替换为已配置的 Solver。先用同一份 YAML、选题文件和 `--network` 执行 `warmup`，再执行 `run`。版本、题集排除项和轮次仍由实验配置决定。

任务的 `[verifier].environment_mode` 决定验证方式。Shared 直接在求解容器中运行验证，正常切换保留后台服务、回环端口、进程视图和工作区。Separate 启动独立验证容器，按任务协议交付声明的文件。旧实验请移除 `environment.config.serviceHandoff`，无需指定宿主机挂载或进程投影方式。

Shared 适用于可信任务。求解结束后先关闭受管 Solver、撤销认证租约、检查可见进程是否仍携带私有变量，切换网络与用户，再上传私有测试及其依赖。检查受进程权限限制。上传后，同一容器内的高权限进程可以读取测试或改写日志。需要强隔离时请使用支持 Separate 的任务。模型用量和轨迹沿用求解期的采集规则。

求解超时会终止当前进程组。若必须强制停止容器，后续验证只能恢复工作区，环境记录中 `restartedAfterAbort` 为 true。无法确认正常交接时报告 `ENV_SERVICE_STATE_LOST`。多步骤任务在重新进入求解前仍会停止残留进程、清除私有测试和本步日志，后台进程不保证跨步骤存活。

## Shell 验证器依赖与判分

验证前清除旧的奖励与测试报告，清理失败即停止。直接执行可执行的 `/tests/test.sh`，保留脚本指定的解释器及参数。两种奖励同时存在时优先读取 JSON。CTRF 中可识别的失败阶段按 `setup`、`call`、`teardown` 和 `unknown` 计入 `verdict.details.evidence.report.phases`。在 `reviewReasons` 查看复核原因。阶段线索不改变官方分数。

在 `evaluation.verifier` 中选择 `harbor-shell`，按完整 unit ID 声明验证器拥有的资源。下面是配置结构，需替换示例值。

```yaml
evaluation:
  verifier:
    name: harbor-shell
    config:
      plans:
        - unitIds: [example/service]
          requireCtrf: true
          assets:
            - name: wheels
              kind: dependency
              source: https://example.org/releases/wheels
              revision: release-1
              cache: ./private/wheels
              requiredFiles: [example-1.0-py3-none-any.whl]
              sha256: "<64 位小写十六进制>"
          env:
            PIP_FIND_LINKS: wheels
```

本地目录可用 `requiredFiles` 指定 1 至 128 个不同的相对文件路径。预热时检查普通文件是否存在，交付后用验证用户检查可读性。不要填写缓存链接、目录或宿主绝对路径。单文件下载不使用此字段。

- `cache` 为 worker 上的受信任文件或目录，按配置文件目录解析。默认只读。单文件可加 `download: true`，仅在预热发现缺失时经网络配置下载，校验后发布。源地址限无凭据、查询参数或片段的 HTTPS。修改来源、版本或摘要要新建运行。不要在运行中并发写入本地缓存。
- 文件直接计算 SHA-256。目录按各层文件名的 JavaScript 默认排序深度优先遍历，逐文件追加紧凑 JSON 数组 `[相对 POSIX 路径,内容 SHA-256]` 和一个 LF，最后对全部 UTF-8 字节计算 SHA-256。拒绝空树、硬链接、符号链接和特殊文件。摘要绑定内容，不验证第三方发布者身份。目录由操作者提前备好，包括固定版本的裸 Git 仓库和对应 gitconfig，或按验证器版本与分片生成的离线数据。
- 只在验证阶段上传到 `/tests/.verifier-cache/<name>`。路径变量只允许 `GIT_CONFIG_GLOBAL`、`PIP_FIND_LINKS`、`UV_CACHE_DIR`、`HF_HOME`，值以资源名开头。另可设置 `HF_HUB_OFFLINE` 和 `HF_DATASETS_OFFLINE` 为字符串 `"1"`。题库声明的环境变量优先。不能自动推断脚本中的全部下载、编译和动态 fixture。预热成功只证明声明项及镜像已就绪，请在真实镜像用对应工具验证可用性。
- `requireCtrf` 仅在官方约定必须生成 CTRF 时启用。报告缺失、不可读、超过 1 MiB、为空、计数不一致或没有实际执行项时，保留原始奖励与日志并标记无有效判分。未启用时，缺失报告只提示复核。异常关键词不自动撤销判分。检查 `verdict.details.evidence.validity` 和 `assessment`，完整执行且断言失败仍是零分。协议已有的超时政策不变。
- `metrics/quality/harbor-score.json` 的 `data.verification` 汇总当前结果的原始零奖励、验证基础设施错误、待复核 ID 和按错误码分组的可补测 ID。有效零分与待复核的有分结果保留在分母。沿用已有统计规则排除无效评测，待运行项仍单列。选取 `retryByCause` 对应的 ID，重复使用 `retry --run <目录> --unit-id <ID>` 的 `--unit-id` 参数。只对已确认清理的失败开放此补测。新 Attempt 保留原记录。缓存内容变化需要新建实验。用 `report <目录>` 从已有记录重建报告，旧记录不会被追溯推断。

某些工具的缓存把索引指向解包目录。在单个本地目录资源中用 `links: { "index/item": "objects/item" }` 声明相对路径映射。源树中的 `index` 和 `objects/item` 必须是已存在的普通目录，`index/item` 必须不存在。预热验证路径，验证侧用 `ln -sT` 建立目录链接。链接布局摘要独立于内容摘要。禁止引用宿主链接、绝对路径、上级目录或其他链接，不允许覆盖现有文件。
