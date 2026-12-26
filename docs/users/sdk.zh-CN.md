# Node.js SDK

> [English](./sdk.md) | 中文

Evaluator 同时提供 CLI 和 ESM SDK，要求 Node.js 24.22.1 或更新的 24.x。从包根导入 `Evaluator`，创建实例后即可调用 `run()`、`report()`、`inspect()`、`doctor()` 和 `cleanup()`。现有 `loadConfig`、`bootstrap`、`runEngine` 等低层 API 继续保留。

[用户文档](README.zh-CN.md) · [安装指南](installation.zh-CN.md) · [插件开发](../development/plugins.md)

## 在业务项目中安装

业务项目使用 ESM 和 pnpm，在其目录执行以下命令。这里的 `pnpm` 读取业务项目自己的 `packageManager` 配置，不会自动沿用 Evaluator 的配置：

```bash
pnpm add 'arsi-evaluator@link:../arsi-evaluator'
```

根据实际目录修改路径。`link:` 不会自动编译源码，更新 Evaluator 后重新构建。业务项目需要保留可访问的 Evaluator 目录及其已安装依赖。

固定构建产物可以在 Evaluator 根目录打包，再在业务项目安装：

```bash
pnpm pack --pack-destination .scratch/packages
```

```bash
pnpm add '/path/to/arsi-evaluator-0.1.0.tgz'
```

Evaluator 的包清单设置了 `private: true`。上面的命令通过本地链接或 `.tgz` 文件安装 SDK。

## 执行 YAML 实验

业务项目的 `package.json` 设置 `"type": "module"`。例如创建 `evaluate.mjs`：

```js
import { Evaluator, EvaluatorRunError } from "arsi-evaluator";

const evaluator = new Evaluator();
const controller = new AbortController();

try {
  const result = await evaluator.run({
    configPath: "/path/to/config.yaml",
    signal: controller.signal,
    onProgress(event) {
      console.log(event.phase, event.message);
    },
  });
  console.log(result.runId, result.exitCode, result.reportPath);
  if (result.kind === "local") {
    console.log(result.snapshot.run.status);
  } else {
    console.log(result.jobId, result.collectionError, result.reportError);
  }
} catch (error) {
  if (!(error instanceof EvaluatorRunError)) throw error;
  console.error(error.phase, error.message);
  console.error("部分结果：", error.result?.runDirectory);
}
```

内置领域共用 `run({ configPath })`。更换 YAML 就能改测[作答](quick-start.zh-CN.md)、[推理服务](benchmarks/inference-workloads.zh-CN.md)或[已有算子](benchmarks/kernel-npu.zh-CN.md)。请提供该文件引用的环境变量、数据和运行条件。算子无需模型密钥。

如果实验使用[外部插件提供的评测领域](../development/add-domain.md)，调用 `run({ configPath, patchPath })` 加载插件。`patchPath` 指向插件清单，作用与 CLI 的 `--patch` 相同。

### 读取每个任务的结论

将下面的函数和导入放在同一模块的顶层，在上面的 `try` 内拿到 `result` 后调用 `listOutcomes(result)`。返回的 `directory` 相对 `result.runDirectory`。

```js
import { resultDirectory } from "arsi-evaluator";

function listOutcomes(result) {
  if (result.kind !== "local") return [];
  const { run, records } = result.snapshot;
  return records.map(record => ({
    unitId: record.key.unitId,
    attemptId: record.key.attemptId,
    execution: record.executionStatus,
    assessment: record.assessment,
    cleanup: record.cleanupStatus,
    directory: resultDirectory(run, record.key),
  }));
}
```

`snapshot.records` 保留每个任务当前选中的记录，`pendingUnitIds` 列出待处理任务。程序要查历次尝试时再读 `attemptHistory`。先判断 `assessment.status`，仅在有效且存在时使用 `passed`、`score`。包根导出 `harnessResult`、`inferenceResult` 和 `operatorResult`，它们接收单条记录并校验对应结果。没有匹配的数据会返回 `undefined`，匹配到不支持的版本会报错。[结果字段与目录](reference/results.zh-CN.md)

## 按题读取 Harness 评测证据

用包根的 `openHarnessEvidence` 打开本地运行目录或已下载的 Ray 运行。读取端不启动 Solver、加载实验插件、调用模型或写入运行目录。传入包含 `manifest.json` 的目录和宿主批准的 `unitIds`。空数组只授权空集。宿主应代替优化器执行查询，并隔离原始目录的文件访问权限。

```ts
import { openHarnessEvidence } from "arsi-evaluator";

async function inspect(directory: string, unitIds: string[], signal: AbortSignal) {
  const view = await openHarnessEvidence({ directory, unitIds, signal });
  const page = await view.listCases({ limit: 20 });
  for (const item of page.items) {
    const history = await view.listAttempts(item.unitId);
    if (!item.selected) continue;
    const key = item.selected.key;
    const detail = await view.getAttempt(key, ["task", "verification", "resources", "trajectory"]);
    const primary = detail.trajectories?.find(file => file.primary);
    const steps = primary && await view.readSteps(key, { ref: primary.ref, limit: 5, maxBytes: 8192 });
    console.log(item.unitId, item.outcome, history.total, detail.task?.status, steps?.total);
  }
  return page.nextOffset;
}
```

列表按清单顺序返回。用上次的 `nextOffset` 作为下次的 `offset`，直到它为 `null`。每页最多 100 条。每次分配都有完整的 `runId + unitId + attemptId`，可用 `ordinal`、`committed`、`selected`、`remote` 区分历史尝试、正式选中结果和未回传分配。`passed`、`failed` 来自有效的二元判定，`score_only` 只有分数，`unavailable` 没有可用判定，`pending` 尚未提交。Agent 超时被正式判零时同时保留 `timeout` 和 `failed`。

| 字段授权 | 可读取的信息 |
| --- | --- |
| 默认的 `task`、`configuration`、`verification`、`resources` | 已执行步骤的公开题面、配置摘要、获准的检查或奖励、资源来源和实际观测。参考答案与私有验证日志始终排除 |
| 默认的 `performance`、`deliverables`、`trajectory`、`behavior` | 请求分位数与覆盖、已登记交付物和轨迹引用、工具行为、上下文事件与有身份依据的子会话。列表不扫描 ATIF，查询行为时才解析主轨迹 |
| 显式授权的 `finalAnswer`、`patch`、`legacyPrompt` | 允许读取求解器的最终答复、登记的文本补丁、没有独立证据的旧单步结果题面。分别配合 `finalAnswer`、`deliverables`、`task` 请求相关字段 |
| 显式授权的 `messages`、`toolArguments`、`toolOutputs` | 需同时授权 `trajectory`，并在 `readSteps` 中打开对应布尔选项。用户消息标为 `observed_input`，不等同于原题。返回 Agent 消息还要授权 `finalAnswer`。系统消息和推理原文始终省略 |

提供 `fields` 会替换默认授权。`getAttempt(key, fields)` 可进一步缩小范围。`readSteps` 支持 `fromStep`、`throughStep`、`callId` 和指定轨迹引用。`readEvidence(ref, options)` 只接受当前视图签发的引用。文本片段按 UTF-8 字节限制，续读直接使用返回的偏移量。结构化证据页最多 256 KiB，单段文本最多 64 KiB。读取页只限制响应体，解析仍需要打开整份目标 JSON。超过 32 MiB 的 ATIF 和超过 8 MiB 的补丁会被拒绝。

可选证据异常见 `issues` 或字段的 `status`。直接读取失败会抛出 `EvidenceReadError`，按 `code` 区分 `denied`、`missing`、`unsupported`、`integrity_failure`、`too_large`、`invalid_query`。收到 `snapshot_changed` 后重新打开视图，丢弃旧页和引用。传入的 `AbortSignal` 对整个视图有效。

### 比较独立运行与资源使用

调用 `compareHarnessRuns(before, after, ["resources"])` 声明本次允许资源变化。两个视图都需授权 `configuration`、`task`、`resources`、`verification`。协议、来源、题面、步骤与评分条件必须可核对且一致。允许指定的变量还有 `model`、`runtime`、`environment`、`budget`。条件缺失时保留 `unverified`，条件不兼容时保留 `incompatible`。仅可比样本计入持续通过、转为通过、转为失败或持续失败。一次翻转无法说明原因。

`compareHarnessCases` 可逐对核对，`summarizeHarnessSamples` 按独立运行保留二元判分分母。定向重测用 `run.unitIds` 启动不同运行。自动重试和补测仍属于原运行。`summarizeHarnessResource({ type: "skill", name, scope: "user" }, details)` 接受多条 `getAttempt` 结果，按尝试去重。读取率与加载率只统计资源可用并且相应事实可判定的尝试。未知、不可用、不适用分别计数。调用成功率只计能与返回唯一配对的调用。

例如，要找出改动 Skill 后仍未通过的题目，可使用两个默认授权视图。先核对可比条件，只对持续失败的题目读取分项、Skill 证据、修改后自测与产物摘要。这样可以发现总分未变但通过了更多检查的题目。没有明确自测证据时，`testAfterModification` 保持 `unknown`。

```ts
import { compareHarnessRuns, type HarnessEvidence } from "arsi-evaluator";

async function inspectPersistentFailures(before: HarnessEvidence, after: HarnessEvidence) {
  const pairs = await compareHarnessRuns(before, after, ["resources"]);
  for (const row of pairs.items) {
    if (row.transition !== "failed_both" || !row.before || !row.after) continue;
    const fields = ["verification", "resources", "behavior", "deliverables"] as const;
    const left = await before.getAttempt(row.before, fields);
    const right = await after.getAttempt(row.after, fields);
    for (const item of [left, right]) {
      console.log(item.key, item.assessment?.score, item.verification?.overall.checks,
        item.behavior?.data?.testAfterModification, item.deliverables?.items);
      if (item.resources && "items" in item.resources) {
        for (const resource of item.resources.items) {
          if (resource.type === "skill") console.log(resource.scope, resource.name,
            resource.version, resource.facts.read, resource.facts.loaded);
        }
      }
    }
  }
  return pairs.totals;
}
```

详见[产物与完整性](reference/artifacts.zh-CN.md)和 [Tracer 的轨迹分析](tracer.zh-CN.md#分析轨迹)。

## 参数与路径

`EvaluatorRunOptions` 和进度类型 `ProgressEvent`、`ProgressListener` 从包根导出。

| 参数 | 类型 | 必填 | 用法与省略时的行为 |
| --- | --- | --- | --- |
| `configPath` | `string` | 是 | 实验 YAML 路径。相对路径从调用时的工作目录解析 |
| `networkConfigPath` | `string` | 否 | 网络 YAML 路径，相对当前工作目录解析。省略时优先使用 `EVALUATOR_NETWORK_CONFIG` 指定的文件，未设置该变量时使用 `~/.arsi-evaluator/network.yaml` |
| `patchPath` | `string` | 否 | 额外插件的 patch 文件路径，相对当前工作目录解析。省略时只加载默认插件 |
| `overrides` | `CliOverrides` | 否 | 省略时沿用实验配置。可覆盖绑定服务的 `model`、`endpoint`、`apiKey` 或 `apiKeyEnv`。两个密钥选项互斥。`plugins` 可启用已安装的运行扩展，如 [Tracer](tracer.zh-CN.md) |
| `env` | `Record<string, string \| undefined>` | 否 | 用于展开 YAML 变量和读取模型凭据。省略时使用 `process.env`，显式传入时只使用给定对象 |
| `allowNativeAuthInDocker` | `boolean` | 否 | 默认关闭。仅在信任本机 Docker 中的任务时设为 `true`，允许其使用个人订阅凭据。详见[原生订阅登录](native-auth.zh-CN.md) |
| `signal` | `AbortSignal` | 否 | 传入后可通过对应的 `AbortController` 取消本次调用 |
| `resume` | `boolean` 或 `string` | 否 | 省略或传 `false` 时新建运行。传 `true` 时，输出目录中必须恰好有一条运行记录。传字符串时按指定的运行 ID 续跑 |
| `onProgress` | `ProgressListener` | 否 | 省略时不接收进度回调。回调同步执行，任务事件可带 `unitId` 和 `attemptId`，Ray Jobs 日志使用 `deployment` 阶段 |

YAML 内的资源目录、输出等路径仍相对 YAML 目录；patch 内的模块路径相对 patch 文件。SDK 不调用 `process.chdir()`，也不修改 `process.env`。单个实例可并行调用，各次运行有独立 Registry 和资源；仍应给不同实验选择合适的输出路径，避免主动对同一个 run 同时续跑。

`env` 提供实验和网络 YAML 的变量值，不自动与 `process.env` 合并。Docker daemon、Ray 网关认证等部署变量仍由实际进程或执行节点提供；例如 Ray Jobs 的 token 仍按原 `tokenEnv` 或安全文件读取，不会通过 `env` 修改进程全局变量。

## 网络和本地数据

```js
const result = await evaluator.run({
  configPath: "/path/to/experiment.yaml",
  networkConfigPath: "/path/to/network.yaml",
  env: { ...process.env, DOWNLOAD_PROXY: "http://proxy.example:8080" },
});
```

在网络 YAML 中，将 `proxy.https` 设为 `"${DOWNLOAD_PROXY}"` 即可从环境变量读取代理地址。省略 `networkConfigPath` 时，先读取 `EVALUATOR_NETWORK_CONFIG`，再使用用户目录中的默认网络文件。空文件使用程序默认值，受支持的环境变量仍可覆盖它们。完整字段见[网络配置字段](reference/network.zh-CN.md)。

本地数据路径写在实验 YAML 中。记录型题库使用 `benchmark.config.localPath`。Harbor 任务将 `benchmark.config.source.kind` 设为 `local`，并将 `benchmark.config.source.path` 设为数据目录，例如 `./dataset`。相对路径按实验 YAML 目录解析，SDK 和 CLI 行为相同；格式和限制见[本地数据集](local-datasets.zh-CN.md)。

## 诊断与镜像清理

```js
const configPath = "/path/to/experiment.yaml";
const inspection = await evaluator.inspect({ configPath });
console.log(inspection.protocol);
const { checks, network } = await evaluator.doctor({ configPath });
const preview = await evaluator.cleanup({ configPath });
```

`inspect()` 返回展开后的实验设置和来源信息，不做下载探测。`doctor()` 会实际检查依赖和网络。`cleanup()` 默认只预览本次配置拥有的镜像。明确传入 `{ configPath, execute: true }` 才执行清理，处理结果见 `nodes`。

## 多轮实验锁定同一个 Harness

通过已注册的 Solver 检查、锁定程序并导出回放。示例假设当前目录有 `agent/main.py`，锁和回放使用工程外的新目录。以下调用不会执行用户程序。

```ts
import {
  inspectHarnessRuntime, lockHarnessRuntime, exportHarnessRuntime,
  type HarnessRuntimeRequest,
} from "arsi-evaluator";
import { resolve } from "node:path";

const request: HarnessRuntimeRequest = {
  solver: { name: "custom", config: {
    runtime: { path: "./agent", entry: { executable: "python3", args: ["main.py"] } },
  } },
  directory: process.cwd(),
  environment: "local",
  signal: new AbortController().signal,
};
const preview = await inspectHarnessRuntime(request);
const destination = resolve("experiment");
const lock = await lockHarnessRuntime({ ...request, destination });
const restored = await lockHarnessRuntime({ ...request, previous: lock, destination });
const replay = await exportHarnessRuntime({
  ...request, previous: restored, destination: resolve("replay"),
  solver: { ...request.solver, config: { ...request.solver.config, runtime: restored.config } },
});
```

传入评测使用的 `environment` 和 `platform`。如果 YAML 省略了环境，传入 `benchmark`，包括 `name` 以及可选的 `version` 和 `scenario`，SDK 会复用评测 Profile 的默认值。例如 GPQA 默认使用 Docker，MMLU 默认在本机执行。独立调用两个选择都省略时按本机处理。

1. `inspectHarnessRuntime` 离线检查程序和目标环境，不查询最新版本、不安装依赖、不执行构建。显式 Git 工程先调用 `resolveRuntimeProject`。`preview.requested` 保留原选择并将路径转为绝对路径，`preview.config` 给出解析结果。只有明确提供的工程才会返回 `preview.source`，编辑范围仍由调用方授权。
2. 将完整的锁作为实验私有数据保存。仅用 `lock.config` 替换 `solver.config.runtime`。Dify、choice-logprobs 等返回空配置时省略这个字段。浮动版本首次锁定时解析一次。续跑用原选择和 `previous` 重新校验，文件丢失、摘要或选择变化都会报错。兼容旧记录时，原程序记录传入 `previous`，仅保存了精确版本的实验传入 `previousConfig`。
3. 导出时把返回的 `replay.runtime` 写入回放 YAML。未返回该字段时省略。`files` 使用导出目录下的相对路径，`requirements` 说明回放机需准备的依赖。JiuwenSwarm 本地安装导出 `source: local` 和所需发行版本，原机续跑仍须保留启动器及配套解释器。
4. 如果调用方另外保存了授权的候选源码，锁定时传入 `candidateSource: true`。用 `bindHarnessSource` 绑定每个候选目录，导出时传入 `sourceDirectory`。保留 `entry` 和 `build`。比较候选时用 `fixedHarnessRuntimeIdentity` 保留平台、依赖和构建差异。

应用单独提供源码时，Custom 和原生 CLI Solver 可以先声明 `entry` 和可选的 `build`，此时不必提供路径。SDK 先检查命令格式，绑定工程后再检查入口。构建命令可生成声明的产物。

首次锁定 Git 工程时，按 Solver 的排除规则收集已跟踪和未忽略的工作文件。显式声明的预构建 `portable.files` 可包含被忽略的产物。原生二进制目录只收集可执行文件及配套文件。锁目录应放在源码树外。复制失败只清理本次创建的未完成快照，可用原目录重试。已有锁时传入 `previous`。Windows 输入短路径时，锁中保存的路径可能为长路径。

TRAE 和 ZCode 的非内置版本需先调用 `lockHarnessRuntime`。只给版本号无法导出，导出过程不会联网补查。

TRAE 和 ZCode 的导出配置可能带有自动生成的 `runtime.releaseLock`。它记录与该版本匹配的发布文件校验信息或源码提交。原样保留这个字段，后续准备和回放就能在上游发布新版本后继续定位原来的文件。手写配置只需选择版本，切换版本时重新锁定。对未内置映射的版本，首次锁定需联网读取 TRAE 对应版本的清单，或 ZCode 的发布列表和 CLI 源码。ZCode 匹配最近 100 个发布，较早的版本请保留并使用已导出的锁。

旧版 ARSI 在省略 JiuwenSwarm 运行时的情况下曾默认选择本机程序。传入原程序记录后按旧选择校验，恢复时不会改用发布版。新实验仍默认选择最新正式版。

这份锁用于多轮实验。单次评测仍沿用原有 manifest、分发机制和[续跑限制](solvers.zh-CN.md)。标记为 `limited` 的程序可能无法直接续跑同一次评测。仍可使用 `resolveSolverRuntime`、`resolveSolverRuntimeFile` 查询版本和路径。

## 取消、续跑与报告

调用 `controller.abort()` 取消当前调用。SDK 不注册 SIGINT/SIGTERM 监听器；服务端应把 HTTP 断开、任务取消或自己的进程信号转换为 AbortSignal。取消后的环境回收和部分证据保存需要时间，等待 `run()` 结束后再退出进程。不要用 `Promise.race` 超时后直接丢弃仍在运行的评测。

```js
const result = await evaluator.run({
  configPath: "/path/to/config.yaml",
  resume: "saved-run-id",
});

const reportPath = await evaluator.report("/path/to/results/saved-run-id");
```

查 `manifest.json` 的 `protocol.recovery`。只有 `resume` 允许续跑。`single-run` 需要新建运行，但已有结果仍可用 `report()` 重建报告。保持配置、来源、协议身份和外部插件一致，详见[续跑说明](usage.zh-CN.md#续跑与重建报告)。离线报告需要相应的结果读取、指标和报告插件，无需模型密钥。`run()` 返回或抛出前会释放本次资源。

进度回调应快速完成；异步消息可由业务方自行入队。同步回调抛错会中止本次运行并释放资源，SDK 抛出 `EvaluatorRunError`，保留已保存的部分结果。

## 结果和异常

先看 `kind`，再决定怎么取数据。`local` 表示当前进程负责协调，包括用 Docker 或直接连接 Ray 的情况。`ray-jobs` 要看远端回执和结果收集状态。

| 字段 | 含义 |
| --- | --- |
| `exitCode` | `0` 流程完成、`1` 运行故障、`2` 配置/准备入口错误、`130` 取消；普通错题也可能为 `0` |
| `runId` | 本地 run ID，或远端回执中的 run ID；远端回执尚未提供时可为 `null` |
| `runDirectory` / `reportPath` | 已保存的结果与报告位置；尚未生成或收集失败时可为 `null` |
| `kind: "local"` 的 `snapshot` | 当前进程协调执行的结果快照，包含任务和运行状态；也适用于 Docker 或直接 Ray Client 调度 |
| `kind: "ray-jobs"` 的 `jobId` | Ray Jobs 标识，沿用 CLI 的回执、跟随和取消流程 |
| `collectionError` / `reportError` | Ray Jobs 下载或报告失败的脱敏原因，不把缺失结果解释为成功 |

任务正常答错或 Engine 已保存的任务级失败通过返回结果表示，应检查 `exitCode`、快照和报告。`run()` 的配置、装配、入口执行、报告或释放异常抛出 `EvaluatorRunError`，含 `phase`、`exitCode`、`result` 和脱敏的 `cause` 链；`result` 可能为 `null`。错误诊断脱敏不等于任务内容脱敏，分享轨迹前仍需检查实际文件。

## Ray Jobs 与构建包的条件

SDK 与 CLI 选择相同部署分支，包括显式 Ray Jobs 和 Ray 配置触发的配套本机集群。配置方法见[Ray 与执行节点](config.zh-CN.md#ray-与执行节点)。普通远端日志通过 `onProgress` 的 `deployment` 阶段传递文本；独立进度通道提供含 task/attempt 身份的瞬时活动，不从文本日志反推事件。

`ProgressEvent.transient` 表示无需保存的呈现事件；可选 `live` 提供操作 ID、父 ID、序号、开始/更新/完成/失败/取消状态、累计耗时、无活动时长及最多 10 行脱敏预览，`live.preparation` 标识可使任务环境就绪的步骤。可选 `summary` 提供任务总数、准备就绪数和完成数；`connection` 提供远端进度连接中断、恢复或不支持的通知。重复快照不会表示有新工作，消费方应按操作 ID 和序号去重；结束操作不接受迟到更新。SDK 本身不会绘制终端，也不会将这些事件写入 Store 或轨迹。能力限制和部署要求见[实时执行预览](usage.zh-CN.md#实时执行预览)。

来源解析、任务枚举与整批规划也发送 `live` 操作。内置来源会报告下载字节、文件校验及处理计数；规划会更新当前任务和序号。`message` 可以随实际活动变化，同一个 `live.id` 的 `elapsedMs` 从操作开始累计；这些规划计数不增加 `summary.prepared`。

配套本机集群需要仓库中的 `scripts/ray-smoke/`、Docker 和本机部署资源，适合源码 `link:` 方式；仅安装 `.tgz` 不包含这些管理脚本。独立包连接已部署的 Ray Jobs 时，显式提供 endpoint、CA、网关认证并设置 `managedLocal: false`；各节点运行包、插件与认证要求保持不变。SDK 的存在不表示任意业务服务器已经具有运行 Docker 或 Ray 的条件。
