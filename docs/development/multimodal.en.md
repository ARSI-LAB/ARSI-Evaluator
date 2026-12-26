# Images and PDFs in Harness plugins

> English | [中文](./multimodal.md)

This guide covers `harness`. See the [user guide](../users/multimodal.md) for capabilities and limitations and the [multimodal fixture](../../tests/fixtures/multimodal/plugin.mjs) for a minimal implementation. For images in inference load tests, see [AISBench](../users/benchmarks/aisbench.md).

## Declare public files in a benchmark

Keep `PublicTask.prompt` as text. The optional `attachments` array lists public files in the solver workspace in input order.

```ts
const attachments: TaskAttachment[] = [{
  kind: "image",
  path: "figures/question.png",
  mediaType: "image/png",
  sha256: publicFile.sha256,
}];
```

Choose an explicit PDF mode. In these fragments, `sha256` is the digest of the source PDF.

```ts
const nativePdf: TaskAttachment = {
  kind: "pdf", path: "document.pdf", sha256, mode: "native",
};
const renderedPages: TaskAttachment = {
  kind: "pdf", path: "document.pdf", sha256, mode: "pages",
  pages: [3, 1], dpi: 144, rendererVersion: "22.02.0",
};
```

`pages` lists one-based page numbers in delivery order. The example sends page 3 before page 1. Preserve the requested pages and mode even if conversion fails.

For `mode: "pages"`, set `dpi` to an integer from 1 to 300 dots per inch. Pin `rendererVersion` to the exact three-part Poppler version reported by `pdftoppm -v` on the execution node. The renderer checks this version before use. The cache key includes the PDF digest, page number, resolution and renderer version.

1. Download, verify and lock public files in `resolveSource()`. Include their SHA-256 digests in `SourceLock.files`. Derive order, pages and rendering settings from configuration or locked task metadata.
2. In `prepare()`, stage files from the execution node's cache with `solveEnv.initialFiles`. Match `target` to the attachment `path`. Keep coordinator-local absolute paths off the wire.
3. Put attachments in `input.attachments`. Keep answers and hidden tests in `verification` or a private environment. Select public images independently of hidden answers.
4. For multi-step tasks, declare attachments in each `step.task.input`. Harness [checks paths, types and locked digests](../../src/domains/harness/execution/attachments.ts) and [checks solver support](../../src/domains/harness/execution/attempt-resources.ts) before calling the solver.

Import `TaskAttachment`, `InputModality` and `parseTaskAttachments` from `arsi-evaluator` when writing an external plugin.

## Send the files through the solver

This example declares support for text and images.

```ts
const inputModalities = ["text", "image"] as const;
```

Declare the input modalities that the solver can deliver to the model in `inputModalities`. If `prepare()` returns a `PreparedSolver` with its own `inputModalities`, that list takes precedence. If neither declares input modalities, the solver supports text only.

External solvers use `EnvironmentSession.download()` to read the file in the target environment. Check size, actual format, digest and model/API capabilities. Convert the bytes to the target SDK format. Use the attachment contract for files and propagate `AttemptContext.signal` through reading, rendering and requests. Preserve task and attachment identity on failure.

Built-in adapters use `runtimes/multimodal/input.ts` and convert messages in each runner. The execution node renders selected PDF pages. The cache keys on content and rendering parameters. Each attempt collects its own outputs before passing them to the runner.

For tool-based reading, check the next model request for an image block. A path, OCR or a text tool result alone cannot demonstrate visual input. Pi uses `read` and DSH uses `read_image`. DeepAgents sends the tool receipt and a user image message to the selected model after `view_image`. Hermes must keep the same vision model.

## Input policy and evidence

- Text-only tasks may omit attachments. Plugins without capability declarations default to text.
- Model `inputModalities` survives YAML loading, export and distributed configuration. An explicit list overrides catalog inference. Runtime provenance records the catalog version.
- Lock every attachment digest. When changing the input policy, version the configuration, source metadata or plugin and start a new run.
- In `result.json`, `result.payload.inputAttachments` holds the final step's declarations. Read them via `harnessResult(record)?.inputAttachments`. Attachments do not enable prompt or answer retention. Check each invocation's inputs and trajectory for earlier steps. Source files, rendered pages and generated images are collected separately.
- Retain original images during an active session. Pi finalizes the evidence after the session so context compaction can still read the images.
- Dify checks that the start node's file variable reaches the file selector or prompt of an LLM on the path to the end node. Dynamic model selection, text extraction and disconnected nodes fail that check. Native PDFs keep their bytes and use `document`. Check the provider's `document` and `vision` capabilities in the Console.
- JiuwenSwarm 0.2.11 uses the JSONL CLI. The runner preserves native permissions, deadlines, cancellation and output. Its attachment bridge keeps both initial images and images returned by `read_file` in later model calls. Runtime provenance includes the runner digest.

## Controlled checks

```bash
pnpm exec vitest run tests/unit/multimodal-input.test.ts tests/integration/multimodal.test.ts tests/integration/multimodal-runners.test.ts
```

PDF rendering requires `pdftoppm` and `pdfinfo` on PATH. Check for skipped cases when tools are unavailable. For the optional runner checks, supply preinstalled runtimes.

```bash
# Install deepagents==0.7.15 and langchain-openai in this virtual environment.
export EVALUATOR_DEEPAGENTS_TEST_PYTHON=/path/to/venv/bin/python
# Provide package.json and matching dsh and dsh-sdk-client in node_modules.
export EVALUATOR_DSH_TEST_RUNTIME=/path/to/dsh-runtime
export ARSI_EVALUATOR_API_KEY=fixture
pnpm exec vitest run tests/integration/multimodal-runners.test.ts

# Install workswarm==0.2.11 in the test environment first.
export EVALUATOR_JIUWENSWARM_TEST_PYTHON=/path/to/jiuwenswarm-venv/bin/python
pnpm exec vitest run tests/integration/jiuwenswarm-multimodal.test.ts tests/unit/jiuwenswarm-multimodal.test.ts tests/integration/dify-multimodal.test.ts
```

These tests use controlled local services to check image and file blocks, follow-up requests, usage and cleanup without paid model calls.
