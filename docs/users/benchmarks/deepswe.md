# DeepSWE Evaluation

> English | [中文](./deepswe.zh-CN.md)

DeepSWE evaluates agents on repository changes and test passing. The built-in `deepswe` profile defaults to version `1.1`, pins its Git source, and locks task content.

[User documentation](../README.md) · [Benchmarks](README.md) · [Harbor execution rules](harbor.md)

## Configuration and Execution

Complete [installation](../installation.md) and prepare model variables, Docker, and task images. Models and agents must support tools and code file edits.

| Execution mode | Configuration |
| --- | --- |
| Minimal | [deepswe.yaml](../../../playbook/deepswe/deepswe.yaml) |
| Single-machine SimpleAgent | [deepswe-simpleagent.yaml](../../../playbook/deepswe/deepswe-simpleagent.yaml) |
| Ray + DSH | [deepswe-dsh-ray.yaml](../../../playbook/deepswe/deepswe-dsh-ray.yaml) |

Check and run from the Evaluator root:

```bash
arsi-evaluator doctor playbook/deepswe/deepswe-simpleagent.yaml
arsi-evaluator run playbook/deepswe/deepswe-simpleagent.yaml
```

Limit `run.maxUnits` initially. After checking images, model access, and verification, start a new full experiment. See the [profile](../../../src/domains/harness/benchmarks/profiles/deepswe.yaml) for default tasks, source, and version, and [daily operations](../usage.md) for selection and resume.

## Submission and grading

The v1.1 [public instructions](https://github.com/datacurve-ai/deep-swe/blob/0b9fabbb63b9104d678fe965e1632f2dd9eaa2ea/tasks/abs-module-cache-flags/instruction.md#L39) ask the agent to create a branch from `main` and commit its changes when done. Evaluator passes through the original instructions without adding a prompt plugin or running `git commit` on the agent's behalf.

The [task's collection command](https://github.com/datacurve-ai/deep-swe/blob/0b9fabbb63b9104d678fe965e1632f2dd9eaa2ea/tasks/abs-module-cache-flags/task.toml#L30-L31) runs `git diff --binary <base> HEAD` to produce `model.patch` for independent verification. Only committed changes appear in the patch. If the patch is empty, check the trajectory for a successful commit.

## Environment and Verification

Solving uses the prebuilt task image from `task.toml`; independent verification builds `tests/Dockerfile` as declared by the task. If task TOML omits architecture and the image supports only amd64, set `environment.platform: linux/amd64` in experiment YAML. ARM64 nodes also require QEMU/binfmt; see [Docker platforms](../deployment/docker-platform.md).

DeepSWE uses `harness`. Task declarations specify CPU, memory and verification limits. Preparation and execution have separate budgets. See [concurrency and preparation](../concurrency.md).

Start with `assessment.status` and `assessment.score` in the [attempt result](../reference/results.md), then check `result.payload.verdict` and the test logs. The `harbor-score` metric aggregates `f2p`, `p2p` and `partial` from saved rewards. Missing dimensions are unknown. Preserve the official tests and check whether they ran before interpreting a failure.

## Common Issues

- Go/esbuild crashes or slow cold builds: [Docker FAQ](../faq/docker.md).
- GitHub 403 despite downloaded data: [data cache FAQ](../faq/downloads.md#why-access-sources-despite-existing-caches).
- CPU visibility, evidence permissions, or cleanup failures: [Docker FAQ](../faq/docker.md).
