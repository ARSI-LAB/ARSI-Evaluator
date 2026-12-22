# Verify a Solver runtime

[中文](runtime-verification.zh-CN.md) · [Solver setup](../solvers.md) · [Portable projects](custom-artifacts.md)

## Pi and SimpleAgent

Both Solvers load `@earendil-works/pi-coding-agent` as an SDK. Select the standard workspace root with `runtime: { path: ./pi }` to rebuild in an isolated copy. With a lockfile and the SDK sources, Evaluator runs `npm ci --ignore-scripts` and `npm run build`. If the snapshot includes the provider data manifest and the project declares `build:offline`, it uses that script instead. Git-ignored files are excluded from a checkout. Alternatively, supply `runtime.build` or point directly at a built package. The manual check below gives an independent reference for both paths.

The following checks used [Pi 1.1.0](https://github.com/earendil-works/pi/tree/abe508e1b89912adde45528136c3221eb69acdd7) on Linux x86-64 with Node 24.22.1 and npm 11.19.1. In a clean checkout, run the following commands. Set `PI_AI` to the unpacked `@earendil-works/pi-ai@1.1.0` package. That release supplies generated provider data missing from the Git archive. Keep the manifest alongside the JSON files.

```sh
npm ci --ignore-scripts
cp -R "$PI_AI/dist/providers/data" packages/ai/src/providers/
node packages/ai/scripts/check-model-data.ts
npm run build:offline
node packages/coding-agent/dist/cli.js --version
```

Dependency installation can require network access. Only the build used offline mode. The upstream model-data validator and CLI version check passed, and the original lockfile digest remained unchanged. With `runtime: { path: ./pi/packages/coding-agent }`, each Solver installed the package in a separate runtime and imported the SDK, including `createAgentSession`. Both installed `dist/index.js` files matched the compiled entry's SHA-256 prefix `5482298b995d`. The npm lock must select `file:pi-sdk` even when the registry release has the same version. Other workspace packages still follow the runtime dependency lock. Check any sibling-package changes separately.

To distinguish a rebuilt package from the release, we added a single named export to `packages/coding-agent/src/index.ts`, left the version at 1.1.0 and rebuilt that workspace. Both Solvers imported the new value, exposing 157 exports instead of 156. Their entry digest changed to `512da6bc28d7`, while their dependency digest stayed at `7042eccad970`. This verifies SDK selection and loading. It does not measure task quality.

We also supplied the modified workspace root to both Solvers. The prepared source copy contained the matching model data. Each built the workspace without relying on the old `dist` output. Both loaded the same custom export, exposed 157 symbols and matched the independent entry digest `512da6bc28d7`. Their dependency digest prefix was `df0d3fbfcfcc`. This source build has limited reproducibility.

## DSH with custom build commands

On Linux, we selected the modified DSH 0.2.2-rc.1 checkout and supplied steps for a frozen offline pnpm install and the project's TypeScript library build. After the native preparation checks, a standalone test loaded a normal profile and one with a single UTF-8 BOM. It rejected malformed JSON and repeated BOMs. This checks build selection and the modified loader. It does not exercise model generation or distributed builds.

## Two Ray workers

The controlled fixture always awards one point. Use the execution traces and worker receipts to verify actual behavior. These checks used two Ray worker containers with separate Docker daemons on one WSL host. Each run had two distinct node IDs. We recomputed both copies of the submitted archive and compared every distributed file using SHA-256.

| Input | Archive digest prefix | Observed on both workers |
| --- | --- | --- |
| Official Codex 0.177.3 executable | `5f56dcb980` | A controlled Responses endpoint requested a command reading a Skill. Two distinct receipts contained its random value. |
| Custom Node project | `cd32015545` | Build stamp, plugin call, Skill read and separate MCP tool receipts |
| Custom Python project | `72c8c5e2aa` | Private CPython 3.12.14, imported helper and the same checks through a Node helper |
| Qwen Code 0.28.0 parser with resources | `ce9a1e02bf` → `de6ade005d` | A leading BOM produced `MALFORMED_JSON` before the change and the expected argument after it |
| Python retry | `10202109a3` | An injected download failure produced `NETWORK_FAILURE`. Retry completed under the original run ID with the same archive. |

Run the following commands inside the controlled coordinator with BuildKit enabled as described in [the check script](../../../scripts/ray-smoke/accept-extensions.mjs). The project checks terminate the submitting CLI after submission and reconnect with `--resume`. The retry case uses a separate failure path.

```sh
node scripts/ray-smoke/accept-extensions.mjs --project
node scripts/ray-smoke/accept-extensions.mjs --python-project
node scripts/ray-smoke/accept-extensions.mjs --python-project --retry-project
export QWEN_CORE_ARGUMENTS=/experiment/original.ts
export QWEN_CORE_CANDIDATE=/experiment/winner.ts
node scripts/ray-smoke/accept-extensions.mjs --baseline
node scripts/ray-smoke/accept-extensions.mjs --project
```

For the final pair, supply the original and edited copies of `packages/core/src/core/tool-call-arguments.ts`. The parser runs inside CustomSolver. This check covers the module and accompanying resources. The full Qwen CLI, external model performance, worker loss and hosts on different machines were outside its scope.

The exported Python application also produced a fresh MCP receipt in a network-disabled container with no Evaluator or ARSI installation. We supplied the pinned interpreter, Node and the same test resources separately. The fixture checks the interpreter prefix explicitly.
