<h1 align="center">
  <img src="imgs/arsi-evaluator-logo.png" alt="ARSI-Evaluator" width="520">
</h1>

<h3 align="center">Many ways to evaluate. One framework to bring them together.</h3>

<p align="center">
  A plugin-based framework for evaluating agent harnesses, inference engines, and kernels, with more areas to come.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-24.x-339933?logo=nodedotjs&amp;logoColor=white" alt="Node.js 24.x">
  <img src="https://img.shields.io/badge/pnpm-11.22.0-F69220?logo=pnpm&amp;logoColor=white" alt="pnpm 11.22.0">
  <img src="https://img.shields.io/badge/License-Apache--2.0-blue" alt="License: Apache-2.0">
</p>

<p align="center">
  English | <a href="./README.zh-CN.md">中文</a>
</p>

<p align="center">
  <a href="docs/users/quick-start.md">Quick Start</a> ·
  <a href="docs/users/README.md">Documentation</a> ·
  <a href="playbook/README.md">Playbooks</a> ·
  <a href="docs/development/plugins.en.md">Plugins</a>
</p>

## ℹ️ Introduction

**ARSI-Evaluator** answers three different questions. Can an agent solve the task? How quickly does a service respond under load? Does a kernel compute the right values, and how long does it take?

All three use the same machinery to prepare environments, schedule work, save results, and produce reports. Each defines its own work and evidence. An incorrect answer can earn zero, while a successful load test can produce latency and throughput without a score.

![Agent, inference and operator evaluations share preparation, scheduling, storage and reporting. Each defines its own steps and criteria](imgs/01-flowchart-evaluation-architecture.png)

See [Source architecture and execution flow](docs/development/architecture.en.md) for the division of responsibilities.

## ⚙️ Features

- Choose an experiment from the [Playbook](playbook/README.md). Use `benchmark` to select what to evaluate and `evaluation` for settings specific to that kind of evaluation. [Configuration guide](docs/users/config.md)
- Choose local execution, Docker, or Ray where supported. Use `inspect` to check settings and `doctor` to check prerequisites. [Execution modes](docs/users/usage.md#local-docker-and-ray)
- Read the [Artifact specification](docs/users/reference/artifacts.md) for `results.jsonl`, categorized metrics and raw evidence.
- [Rebuild reports offline](docs/users/reference/results.md) and distinguish a failed run from an incorrect answer. For resumable runs, [continue interrupted work](docs/users/usage.md#resume-and-rebuild-reports) or [retry network failures](docs/users/network-retry.md).
- [Write a plugin](docs/development/README.en.md#add-your-first-component) to add an evaluation, agent, or metric. Use the [Node.js SDK](docs/users/sdk.md) to run experiments in your own application.

## 🧪 Supported Benchmarks

ARSI-Evaluator covers three types of evaluation. See the [benchmark list](docs/users/README.md#supported-benchmarks) for the full list and run requirements.

| Evaluation area | Representative benchmarks | What it evaluates |
| --- | --- | --- |
| Model and agent capabilities | GSM8K, MMLU, SWE-bench, Terminal-Bench, WorkBuddy, OfficeQA, DocOps | Evaluate an answer, a patch, or a submitted file for a question or session. [Benchmark guides](docs/users/benchmarks/README.md) |
| Inference engine performance | [AgentX](docs/users/benchmarks/agentx.md), [AISBench](docs/users/benchmarks/aisbench.md), [Recommendation](docs/users/benchmarks/recommendation.md) | Vary the workload and concurrency to measure throughput, time to first token, and other service metrics. |
| Kernel correctness and performance | [Kernel](docs/users/benchmarks/kernel-npu.md) | Compare an existing candidate with a reference implementation. Choose an operation to check correctness, time execution, or collect a profile. |

## 📊 Evaluation Results

### OfficeQA Pro V2

<table width="100%">
  <thead>
    <tr>
      <th scope="col" width="50%">Different models with their own agents</th>
      <th scope="col" width="50%">Same model with different solvers</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center" valign="middle">
        <a href="docs/experiment/officeqa-pro-v2/accuracy-by-model.png">
          <img src="docs/experiment/officeqa-pro-v2/accuracy-by-model.png" alt="OfficeQA Pro V2 model accuracy. deepseek-v4.1-flash-1017 64.44%, hy4-flash 56.67%, MiniMax-M3.1-Flash 53.33%, qwen3.8-flash 51.11%, glm-5.3-flash 47.78%" width="100%">
        </a>
      </td>
      <td align="center" valign="middle">
        <a href="docs/experiment/officeqa-pro-v2/deepseek-v4.1-flash-1017/accuracy.en.png">
          <img src="docs/experiment/officeqa-pro-v2/deepseek-v4.1-flash-1017/accuracy.en.png" alt="OfficeQA Pro V2 accuracy across eleven solvers, ranging from 53.33% to 64.44%" width="100%">
        </a>
      </td>
    </tr>
  </tbody>
  <tbody>
    <tr>
      <th scope="col" width="50%">Reported token usage</th>
      <th scope="col" width="50%">Solve time</th>
    </tr>
    <tr>
      <td align="center" valign="middle">
        <a href="docs/experiment/officeqa-pro-v2/deepseek-v4.1-flash-1017/token-usage.en.png">
          <img src="docs/experiment/officeqa-pro-v2/deepseek-v4.1-flash-1017/token-usage.en.png" alt="Median and 90th percentile of reported tokens per question for 11 solvers, with reporting coverage" width="100%">
        </a>
      </td>
      <td align="center" valign="middle">
        <a href="docs/experiment/officeqa-pro-v2/deepseek-v4.1-flash-1017/solve-time.en.png">
          <img src="docs/experiment/officeqa-pro-v2/deepseek-v4.1-flash-1017/solve-time.en.png" alt="Median and 90th percentile solve times for 11 solvers, with the number of questions included" width="100%">
        </a>
      </td>
    </tr>
  </tbody>
</table>

See the [experiment archive](docs/experiment/README.md#officeqa-pro-v2) for full scores, run settings, and original run reports, and the [MiniMax Code per-question snapshot](docs/experiment/officeqa-pro-v2/minimax-m3.1-flash/minimax-code-snapshot.json) to reproduce its accuracy and percentiles.

## 📦 Installation

### Install with a Coding Agent

Give your coding agent the following instructions to install and verify the CLI and Skill.

```text
Install the ARSI-Evaluator CLI and the accompanying arsi-evaluator Skill from https://github.com/ARSI-LAB/ARSI-Evaluator.
Follow the manual installation steps in the README to install the CLI, then install the Skill for yourself in the current project.
Run arsi-evaluator --help to verify the CLI and confirm that you can discover and read the Skill. Stop after verifying both.
```

### Manual Installation

#### 1. Install the CLI

Use Git, Node.js 24.x (at least 24.22.1), and the repository's pinned pnpm 11.22.0. To install pnpm, run `npm install -g pnpm@11.22.0`.

```bash
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git arsi-evaluator
cd arsi-evaluator
pnpm install --frozen-lockfile
pnpm build
pnpm add -g .
arsi-evaluator --help
```

The help output confirms the CLI is installed.

#### 2. Install the Agent Skill (Optional)

Run the following commands in your target project to install the Skills for your coding agent.

```bash
# Inspect, diagnose, run, resume, and report with an existing YAML
npx skills add ARSI-LAB/ARSI-Evaluator --skill arsi-evaluator
# Generate the YAML through batched questions, preflight the network, and run
npx skills add ARSI-LAB/ARSI-Evaluator --skill arsi-evaluator-setup
```

For other installation methods and troubleshooting, see the [installation guide](docs/users/installation.md).

## 🚀 Quick Start

Run two GSM8K questions with the built-in SimpleAgent. Use Bash from the repository root and configure a model service that supports OpenAI Chat Completions and tool calling.

```bash
export MODEL_NAME="your-model-id"
export MODEL_ENDPOINT="https://your-model-service.example/v1"
export MODEL_API_KEY="your-api-key"

arsi-evaluator inspect playbook/gsm8k/gsm8k-quick-start.yaml
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml
```

Use `inspect` to check the experiment configuration and `run` to start the evaluation. When it finishes, open `report.md` in the results directory. See the [quick-start guide](docs/users/quick-start.md) for the full walkthrough and command-line examples.

For terminal tasks, follow the [Terminal-Bench walkthrough](docs/users/quick-start/terminalbench.md). To measure a running service, choose a workload in the [AgentX walkthrough](docs/users/quick-start/agentx.md). For an existing kernel, start with the [NPU kernel guide](docs/users/benchmarks/kernel-npu.md) and skip the model variables above.

## 🔥 Warmup Before Evaluation (Optional)

For evaluations that need Docker images, you can check the environment and prepare images and runtime dependencies ahead of time to reduce setup time during the evaluation.

```bash
arsi-evaluator doctor playbook/terminalbench/terminalbench-4.0.yaml
arsi-evaluator warmup playbook/terminalbench/terminalbench-4.0.yaml
arsi-evaluator run playbook/terminalbench/terminalbench-4.0.yaml
```

Use `doctor` to check the environment, `warmup` to prepare images and dependencies, and `run` to start the evaluation. Warmup makes no model calls and performs no scoring. The evaluation can reuse the prepared images. See the [warmup guide](docs/users/usage.md#warm-images-without-evaluation) for details.

The project publishes benchmark evaluation images in its [ModelScope image repository](https://www.modelscope.cn/datasets/evolving-foundry/ember-evaluator). Use `--network` to configure the image source. See the [image download guide](docs/users/image-downloads.md#download-task-images-from-modelscope) for instructions.

## 🛰️ Tracer for Trajectory and Feedback Analysis

Tracer lets you inspect agent trajectories, performance metrics, and optimization feedback. It shows model calls, tool events, and their timing, and provides rule-based diagnostics and optional LLM analysis. Add `--tracer` to enable it for an evaluation.

```bash
arsi-evaluator run playbook/gsm8k/gsm8k-quick-start.yaml --tracer
```

Tracer starts the local Collector on demand. On the machine running the Collector, open `http://127.0.0.1:8787` in your browser to view trajectories and feedback.

![Tracer waterfall showing the timing of model calls and tool events](imgs/tracer-trajectory.png)

*Tracer trajectory analysis view. See the [Tracer guide](docs/users/tracer.md) for configuration and troubleshooting.*

## 📖 Guides

- **Configure experiments**: [Configuration guide](docs/users/config.md) · [Solvers and model services](docs/users/solvers.md)
- **Choose an evaluation scenario**: [Benchmark guides](docs/users/benchmarks/README.md) · [AgentX performance evaluation](docs/users/benchmarks/agentx.md) · [Playbook examples](playbook/README.md)
- **Run and manage evaluations**: [Daily operations](docs/users/usage.md) · [Concurrency and environment preparation](docs/users/concurrency.md) · [Image cleanup](docs/users/usage.md#delete-evaluation-images)
- **Extend and integrate**: [Plugin development and loading](docs/development/plugins.en.md) · [SDK integration](docs/users/sdk.md)
- **Troubleshoot and recover**: [FAQ](docs/users/faq/README.md) · [Error code reference](docs/users/reference/errors.md) · [Retrying network failures](docs/users/network-retry.md)

## 🔗 Related Projects

- [RSI](https://github.com/ARSI-LAB/ARSI) is a plugin-based recursive self-improvement (RSI) framework for agents and AI infrastructure. It uses feedback from ARSI-Evaluator to generate and refine candidate solutions across iterations.
- [AgentBundle](https://github.com/ARSI-LAB/agentbundle) packages and manages configurations, skills, and plugins across agent harnesses, making it easier to integrate and evaluate different agents in ARSI-Evaluator.

## 🙏 Acknowledgments

Thanks to the maintainers and contributors of [Cordis](https://github.com/cordiverse/cordis) and [Harbor](https://github.com/harbor-framework/harbor). ARSI-Evaluator uses Cordis to manage plugins and their lifecycles and supports running and verifying evaluation tasks using the Harbor protocol.

[Execution, resource ownership and recovery](docs/development/resource-lifecycle.en.md)
