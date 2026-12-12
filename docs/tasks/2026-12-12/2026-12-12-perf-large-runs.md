# 大批量任务性能与冗余代码清理

类型为性能优化。目标是验证可达到百倍提速的操作，删除可证实冗余的代码，评估能否安全减半。

按[设计](../../design/2026-12-12/2026-12-12-large-run-performance.md)调整 Store、调度和独立报告。基线为 `4a6a3ba`。验收覆盖报告摘要和隔离、乱序分配、远端结果准入、篡改检测、构建、类型、依赖及默认测试。

## 实施与边界

Store 按任务读取尝试，Ray 可通过可选方法确认当前结果，旧 Store 继续走全量快照。单任务报告只深拷贝已选数据。准备校验、调度、远端诊断排序和时长统计复用任务索引。

核对仓库内的导入、包根导出和脚本后移除了未使用的 HuggingFaceSource、numeric-answer 和 workspace-archive 任务构造模块。现有 HuggingFaceFilesSource、HuggingFaceSnapshotSource、评分与归档传输实现保留。源码目录共增加 71 行、删除 227 行，净减 156 行，未达到减半目标。未发现足够的冗余代码可以在保留功能的前提下支持该目标。

AgentBundle CLI 是独立源码入口。已恢复并对比 Git 对象，入口和附属文件与基线一致。直接执行源码的 `--version`、`--json verify`、`install --help`、`uninstall --help`，版本为 0.1.0，DeepSWE 验证摘要与 SDK runner 一致。没有进行真实安装或卸载。

## 分项测量

使用 Node.js 24.22.1、pnpm 11.22.0。每项预热一次，随后取七次耗时中位数。两版使用相同的受控数据和真实本地文件系统。测试期间机器还有其他测试负载，倍数只描述该次测量。

| 环境与操作 | 原版 | 修改后 | 提速 |
| --- | ---: | ---: | ---: |
| Windows，2,000 个任务中生成 20 份任务快照 | 692.35 ms | 6.46 ms | 107 倍 |
| Windows，已有 500 个完成任务时导入单次尝试 | 2,142.43 ms | 29.53 ms | 73 倍 |
| WSL，同样的 20 份任务快照 | 1,121.64 ms | 3.98 ms | 282 倍 |
| WSL，导入、保存远端回执、读回所选记录和诊断 | 5,039.33 ms | 38.66 ms | 130 倍 |

导入测量先写入 500 条带 4 KiB 文件的记录，再依次上传 8 条。两版最终 508 条记录一致，含回执的测量还比对了远端诊断摘要。单任务快照包含独立的尝试历史，两版序列化摘要一致。另对比 189 份含补测、准备轮次、未完成任务或远端诊断的任务快照和四组时长统计，结果一致。测量未覆盖真实 Ray 集群、网络传输、模型推理或完整评测总耗时。

## 验证

Windows 与 WSL 均通过 `pnpm install --frozen-lockfile` 的构建、`pnpm typecheck` 和 `pnpm check:dependencies`。Windows 另执行 `pnpm build`，定向运行 run-store、agentx-reports、ray-timeout-outcomes、agentbundle-runtime-files、deepswe-config 五个文件，93 项通过。

WSL 默认测试 `pnpm test --run` 在原版为 2,751 项通过、137 项跳过、2 项失败，在本次代码为 2,753 项通过、137 项跳过、2 项失败。两版的 `tests/integration/recommendation.test.ts:87` 均在比较结果时得到退出码 2，预期为 0。原版另有一个 CLI 用例超时，本次另有一个插件加载用例超时。原样单独重跑 `pnpm test --run tests/integration/plugin-loading.test.ts`，28 项全部通过。

在没有安装依赖的独立目录清除 NODE_PATH 后，源码 CLI 仍能验证 DeepSWE。与原版相同，CLI 实际文件 SHA-256 与随附 provenance.json 的声明不一致，本次没有修改该记录。

状态为分项提速和有限清理完成。全量测试仍有上述失败，未验证所有场景无回归。
