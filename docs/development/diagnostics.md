# 插件错误处理

> [English](./diagnostics.en.md) | 中文

插件通过 `EvaluatorError` 报告执行失败，通过 `diagnostics.requirements` 声明服务就绪检查。下面以读取奖励失败和检查记忆服务为例，说明如何保留错误原因、排查服务可用性。

[开发文档](README.md) · [错误码参考](../users/reference/errors.zh-CN.md)

## 插件接入

推荐新插件抛出明确类型，避免依赖字符串诊断：

```typescript
import { EvaluatorError } from "arsi-evaluator";

throw new EvaluatorError(
  // 框架按已登记的错误码选择处理策略，消息中只写可以公开的诊断信息。
  "VERIFY_RESULT_INVALID",
  "Verifier reward must be a finite number",
  // 用组件名和操作名定位故障，底层异常保存在 cause 中。
  { component: "custom-benchmark", operation: "read-reward" },
  { cause: originalError },
);
```

包根导出 `ErrorCode`、`ERROR_CODES`、`EvaluatorError`、`classifyError`、`normalizeFailure` 和 `failureDecision`。处理策略由注册表重新计算，不信任插件自填的 retryable/action。`Failure` 必须使用版本 1 的完整结构，校验拒绝简版错误、未登记的码、不一致策略、未知元数据和任意认证字段。存储、补测与远端接收都要求完整的错误记录。

单次尝试的 `result.json` 使用 `schemaVersion: 4`，其中 `errors[]` 的错误元数据单独使用版本 1。`warnings[]` 仅保存阶段、错误码和消息。执行是否完成看 `executionStatus`，结论能否使用看 `assessment`。若协议只产生了部分证据，使用 `context.evidence.retain` 保留，详情见[结果指南](../users/reference/results.zh-CN.md)。

框架异常和警告的 `code` 只接受 `ErrorCode`。需要新增有独立处理行为的错误时，先在 `ERROR_CODES` 声明，再修改抛出点和消费者；不要增加插件私有的框架错误码或别名转换表。Harbor 与其他插件直接使用 `TASK_DATA_INVALID`、`BENCHMARK_UNSUPPORTED` 等标准码。

操作系统 errno、外部 SDK 异常名、HTTP 状态和进程退出码保留为 `cause` 或 `details`，由适配器结合实际操作分类。不要把 SDK 异常名直接发送为 Pi／Ray 协议的 `code`。自有协议拒绝未登记的错误码；旧框架码不再转换，新插件不能依赖旧码获得处理策略。

## 只读服务检查

领域或基准可以从 `diagnostics.requirements` 返回下列声明。框架合并相同声明，同名不同地址会报错。就绪检查地址必须公开，不带凭据、查询参数和片段。框架发送 HEAD 请求，不跟随重定向，也不会启动或停止采集。

```typescript
return { endpoints: [{ name: "memory", url: "https://memory.example.org/ready" }] };
```
