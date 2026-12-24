# Benchmark Guides

> English | [中文](./README.zh-CN.md)

Choose a task guide, then an executable YAML. Profiles and source locks determine available tasks; `--dry-run` and the manifest show the actual selected range.

[User documentation](../README.md) · [Playbook configurations](../../../playbook/README.md) · [Scoring](../reference/scoring.md)

| Scenario | Guide | Quick start / configuration |
| --- | --- | --- |
| Math, knowledge, and record-based QA | [Two-question quick start](../quick-start.md), [scoring](../reference/scoring.md) | [All Playbooks](../../../playbook/README.md) |
| Custom Harbor task packages | [Sources, images, networking, and verification](harbor.md) | [Custom source configuration](harbor.md#add-a-dataset-with-yaml-only) |
| Office, Code, Web, Security | [WorkBuddy](workbuddy.md) | [Scenario configurations](../../../playbook/workbuddy/) |
| Full-document retrieval and fiscal QA | [OfficeQA Pro V2](officeqa-pro-v2.md) | [Full parsed JSON set](../../../playbook/officeqa-pro-v2/officeqa-pro-v2-parsed-json-simpleagent.yaml), [original PDF](../../../playbook/officeqa-pro-v2/officeqa-pro-v2-original-pdf.yaml), [parsed JSON + Ray](../../../playbook/officeqa-pro-v2/officeqa-pro-v2-parsed-json-ray.yaml); excludes image-only protocol |
| Software engineering code edits | [DeepSWE](deepswe.md) | [Single-machine configuration](../../../playbook/deepswe/deepswe-simpleagent.yaml) |
| Terminal operations | [Terminal-Bench](terminalbench.md) | [4.0 quick start](../quick-start/terminalbench.md) |
| SWE-bench Pro Public V2 | [Scoring and replay](swebench-pro.md) | [Run](../../../playbook/swebench-pro/simpleagent.yaml) · [Replay](../../../playbook/swebench-pro/replay.yaml) |
| SWE-bench Verified | [Harbor execution rules](harbor.md) | [DSH configuration](../../../playbook/swebench/swebench-dsh.yaml) |
| Constrained recommendation on SGLang-GR | [Recommendation](recommendation.md) | [North Star](../../../playbook/recommendation/north-star.yaml) |
| Model service throughput and latency | [AgentX](agentx.md) | [Performance quick start](../quick-start/agentx.md) |
| Service load tests and prefix caching | [AISBench](aisbench.md) | [Deployment and examples](../../../plugins/aisbench/README.md) |
| NPU kernel correctness and speed | [Existing kernels](kernel-npu.md) | [Kernel configuration](../../../playbook/kernel/existing.yaml) |
| Document tasks | [DocOps plugin](../../../plugins/docops/README.md) | [Docker configuration](../../../plugins/docops/playbook/docops.yaml) |

Each benchmark guide documents its versions, scoring, and limitations. See [FAQ](../faq/README.md) for general Docker/download issues, and [development documentation](../../development/README.en.md) for benchmark implementation and plugins.
