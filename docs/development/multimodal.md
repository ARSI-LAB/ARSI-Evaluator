# 为插件提供图片和 PDF 输入

> [English](./multimodal.en.md) | 中文

开发 `harness` 多模态插件时，题库负责声明公开附件，Solver 负责按输入能力向模型发送图片或 PDF。下面说明如何锁定文件来源、选择 PDF 传递方式，并检查每次尝试保存的证据。

使用方法与限制见[用户指南](../users/multimodal.zh-CN.md)，最小实现见[多模态示例](../../tests/fixtures/multimodal/plugin.mjs)。推理服务的图片负载见[AISBench](../users/benchmarks/aisbench.zh-CN.md)。

## 题库如何提供公开文件

`PublicTask.prompt` 保持文本，`attachments` 是有序的可选数组。附件只能引用求解工作区内的公开文件：

```ts
const attachments: TaskAttachment[] = [{
  kind: "image",
  path: "figures/question.png",
  mediaType: "image/png",
  sha256: publicFile.sha256,
}];
```

PDF 需要指定 `mode`：

```ts
const nativePdf: TaskAttachment = {
  kind: "pdf", path: "document.pdf", sha256, mode: "native",
};
const renderedPages: TaskAttachment = {
  kind: "pdf", path: "document.pdf", sha256, mode: "pages",
  pages: [3, 1], dpi: 144, rendererVersion: "22.02.0",
};
```

`pages` 的顺序就是输入顺序；页码从 1 开始。不要自动补全未指定的页或在失败时切换模式。

1. 在 `resolveSource()` 下载、校验并锁定公开文件，将其 SHA-256 放入 `SourceLock.files`。附件选择、顺序、页码和渲染策略由配置或已锁定的任务元数据决定。
2. 在 `prepare()` 使用当前执行节点的来源缓存，通过 `solveEnv.initialFiles` 提供文件。`target` 和附件 `path` 对应；不要发送协调端的绝对路径。
3. 把附件放入 `input.attachments`，把答案和隐藏测试留在 `verification` 或独立验证环境。禁止根据私有答案提示挑选“相关图片”。
4. 多步骤任务分别在每个 `step.task.input` 声明附件。Harness [核对路径、类型和来源摘要](../../src/domains/harness/execution/attachments.ts)，并在[调用 Solver 前检查输入能力](../../src/domains/harness/execution/attempt-resources.ts)。

第三方插件从 `arsi-evaluator` 包根导入 `TaskAttachment`、`InputModality` 和 `parseTaskAttachments`。不依赖 `src/runtimes` 内部文件。

## 作答工具如何发送附件

在 Solver 对象上声明 `inputModalities`。下面这个例子只接收文字和图片。

```ts
const inputModalities = ["text", "image"] as const;
```

把这个值作为对象属性返回。若 `prepare()` 返回的 `PreparedSolver` 声明了自己的 `inputModalities`，优先使用本次声明。两处均未声明时只支持文本。声明的能力必须和实际发给模型的内容一致。

外部 Solver 负责使用 `EnvironmentSession.download()` 读取目标环境中的文件，校验大小、实际格式和摘要，检查模型/API 能力，并把字节转换成目标 SDK 的输入。`payload` 不能替代附件协议。读取附件、渲染和请求均需遵循 `AttemptContext.signal`。失败时保留任务、附件及失败原因。

内置适配器复用 `runtimes/multimodal/input.ts`，具体 SDK 转换留在各 Harness 目录。PDF 页图在执行节点生成；缓存按内容和渲染参数区分，文件进入当前 attempt 的独立产物后才传递给 Runner。核心模块不识别 Harness 名称。

运行中读图还需验证下一轮模型请求。只返回路径、OCR 或工具输出里的文字不算视觉输入。Pi 使用 `read`，DSH 使用原生 `read_image`；DeepAgents 的 `view_image` 通过工具回执和图像用户消息继续调用原目标模型。Hermes 禁止切换到辅助视觉模型。

## 输入策略和证据

- 纯文本任务可以省略附件。没有声明输入能力的插件按文本处理。
- 模型配置的 `inputModalities` 经过 YAML、有效配置、导出和分布式配置传输。显式声明覆盖目录推断；目录版本受运行时来源摘要保护。
- 每个附件的摘要必须出现在来源锁中。更换输入策略需要更改配置、来源元数据或插件版本，不能复用旧成绩。
- 在 `result.json` 中，`result.payload.inputAttachments` 保存最后一步的附件声明，程序可用 `harnessResult(record)?.inputAttachments` 读取。声明附件不会自动开启提示词和答案保存。逐步输入看每次调用的清单和轨迹。源文件、页图和模型产生的图像另存为文件。
- 不修改活动会话中的图片编码来减少日志。Pi 在会话结束后整理证据，保证压缩上下文期间仍能读到原图。
- Dify 检查开始节点文件变量直接进入 LLM 的文件选择器或普通提示模板，且该 LLM 位于通向结束节点的路径上；动态模型选择、文本提取后再进入 LLM 或孤立节点均不能通过此检查。原生 PDF 保留原字节并绑定为 `document`。执行前通过 Console 检查部署 Provider 的 `document` / `vision` 能力。
- JiuwenSwarm 0.2.11 使用 JSONL 进程 CLI。Runner 保留原生权限、超时、取消和输出。附件适配确保后续模型请求同时包含初始图片和 `read_file` 读出的图片。运行时摘要覆盖该 Runner。

## 受控验证

```bash
pnpm exec vitest run tests/unit/multimodal-input.test.ts tests/integration/multimodal.test.ts tests/integration/multimodal-runners.test.ts
```

PDF 渲染用例需要 PATH 中的 `pdftoppm` 和 `pdfinfo`，没有时明确跳过。完整 DeepAgents/DSH 受控请求测试不自动安装外部 Harness，分别设置：

```bash
export EVALUATOR_DEEPAGENTS_TEST_PYTHON=/path/to/venv/bin/python
# 此 venv 安装 deepagents==0.7.15 与 langchain-openai。
export EVALUATOR_DSH_TEST_RUNTIME=/path/to/dsh-runtime
# 此目录含 package.json 以及同版本 dsh、dsh-sdk-client 的 node_modules。
export ARSI_EVALUATOR_API_KEY=fixture
pnpm exec vitest run tests/integration/multimodal-runners.test.ts

# 在测试环境安装 workswarm==0.2.11 后运行真实 Harness 请求回归。
export EVALUATOR_JIUWENSWARM_TEST_PYTHON=/path/to/jiuwenswarm-venv/bin/python
pnpm exec vitest run tests/integration/jiuwenswarm-multimodal.test.ts tests/unit/jiuwenswarm-multimodal.test.ts tests/integration/dify-multimodal.test.ts
```

这些测试启动本地受控服务并检查请求中的图像/文件块、工具后的请求、用量和资源释放，不调用真实计费模型。
