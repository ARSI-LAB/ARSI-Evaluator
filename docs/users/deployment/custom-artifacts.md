# Distribute a custom project to Docker workers

[中文](custom-artifacts.zh-CN.md) · [Solver setup](../solvers.md) · [Runtime verification](runtime-verification.md)

This procedure applies to CustomSolver and native CLI projects with an explicit `runtime.entry`. Keep the original Solver name for a compatible CLI. Workers still validate its version and native interface, including ACP initialization for Kimi Code, OpenCode and Qwen Code. SDK projects and Python package adapters have separate installation procedures.

Use `runtime.portable.files` to distribute a self-contained Linux/amd64 executable, a Node project or a Python project with its required files. Choose only regular files relative to the project root, including the entry script or binary. Package all dependencies into your outputs. The submitter needs Docker with BuildKit when `build` is present. Workers do not need the original directory, build tools or credentials for dependency installation.

Without `build`, the manifest may explicitly select Git-ignored prebuilt outputs such as `dist/agent.mjs`. List each required regular file. Unlisted siblings are not distributed, and links and sensitive files remain prohibited.

```yaml
evaluation:
  solver:
    name: custom
    config:
      runtime:
        path: ./agent
        build:
          - { executable: node, args: [build.mjs] }
          - { executable: node, args: [--check, dist/agent.mjs] }
          - { executable: node, args: [test.mjs] }
        entry: { executable: node, args: [dist/agent.mjs] }
        portable:
          files: [dist/agent.mjs, data/rules.json]
environment: docker
```

For a ready-to-run project omit `build`. The submitter then copies just the selected files. To build with another toolchain, specify `portable.image` as an immutable `repository@sha256:…` reference. A custom builder controls compilation only. Any native libraries required at runtime must be present on the target.

For Python, replace the `runtime` block in the Docker example with the following settings.

```yaml
runtime:
  path: ./agent
  build:
    - { executable: python3, args: [-B, test.py] }
  entry: { executable: python3, args: [agent.py] }
  portable:
    files: [agent.py, helper.py]
```

The first argument of a `python` or `python3` entry must be a relative `.py` file. Evaluator uses a pinned CPython 3.12 image for the default build and copies its interpreter and standard library into a private directory on the target. It runs the entry with `-E -s -S -B` so that the task's PYTHONPATH, site packages and user settings do not provide dependencies. Package imports alongside the script and list their files explicitly. A virtual environment on the submitter is never copied. The installed interpreter must pass its version and library probe on the target OS. Node and native builds default to the pinned Node image.

## Build and recovery

- The submitter snapshots the source tree, including dependency locks. Docker runs each command as literal arguments in `/project` or its specified relative `cwd`, with build networking disabled. Prepare a digest-pinned image containing any necessary build dependencies. Image resolution itself may use the network. Use a trusted builder and reviewed code. Keep credentials and private files outside the build tree.
- The submitter exports only the declared files. File names must use ASCII letters, numbers, periods, plus signs, underscores, dashes and directory separators. Glob patterns, directory selection and overlapping entries are rejected. Workers check the output hashes and build recipe before installation. Resources such as skills travel separately in the same archive.
- The manifest records `runtimeSourceContent`, `runtimeBuildContent`, `runtimeDependencyContent` (recognized lock files), `runtimeArtifactContent`, target platform, Node image, `runtimePythonImage` for Python and optional builder. BuildKit can reuse identical stages. Run all validation commands as explicit build steps. A build failure stops submission.
- `run --resume` can reattach to a live job. When resubmitting a saved run with a path, preserve deterministic outputs. Changes to the source, recipe, locks, outputs or resources invalidate the original archive. [Network retries](../network-retry.md) use the retained archive. `locked` refers to the transferred artifact and recipe. External services, the task's base OS and user code remain separate dependencies.
- Source projects without an explicit output set are prepared at each installation. Local interpreters, editable virtual environments and unlocked dependencies preclude distributed execution and retries. A local [resume](../usage.md#resume-and-rebuild-reports) can only reuse completed results.

## Export the evaluated files

For a completed Docker run with the original `.solver-runtime` archive retained locally, call the SDK with a new destination directory.

```js
import { exportPortableArtifact } from "arsi-evaluator";
const receipt = await exportPortableArtifact(runDirectory, "./delivery");
console.log(receipt.runId, receipt.artifactDigest);
```

The SDK checks the saved configuration, archive, build receipt and installation against the manifest without executing the project. It writes the selected outputs under `delivery/files/` and digests and platform information in `delivery/receipt.json`. For the example above, run `node delivery/files/dist/agent.mjs` with the required inputs. Supply any external resources and credentials separately. Keep run metadata in a trusted location. Digest checks detect inconsistencies but cannot authenticate a substituted complete run. A Ray Jobs client download excludes the private archive, so the function refuses a report-only copy.

For the Python example, use `python3.12 -E -s -S -B delivery/files/agent.py`. The receipt's `pythonImage` identifies the interpreter image used for evaluation. The export contains the listed application files only.
