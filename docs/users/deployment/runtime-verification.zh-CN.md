# 核验 Solver 运行时

[English](runtime-verification.md) · [Solver 配置](../solvers.zh-CN.md) · [工程分发](custom-artifacts.zh-CN.md)

## Pi 与 SimpleAgent

两个 Solver 都以 SDK 方式加载 `@earendil-works/pi-coding-agent`。用 `runtime: { path: ./pi }` 选择标准工作区根目录，在独立副本中重新构建。锁文件和 SDK 源码齐备时，Evaluator 执行 `npm ci --ignore-scripts` 和 `npm run build`。若快照含模型数据清单且工程声明了 `build:offline`，则使用该离线构建脚本。工作树中被 Git 忽略的文件不会进入快照。也可指定 `runtime.build` 或直接提供构建后的包。以下手工构建步骤可用于独立比对。

本次使用 [Pi 1.1.0](https://github.com/earendil-works/pi/tree/abe508e1b89912adde45528136c3221eb69acdd7)、Linux x86-64、Node 24.22.1 和 npm 11.19.1。以下命令在干净的 Pi 工作树中执行。先将 `PI_AI` 设为解包后的 `@earendil-works/pi-ai@1.1.0` 目录。Git 归档缺少模型数据，需从同版发布包取得 JSON 文件及其隐藏校验清单。

```sh
npm ci --ignore-scripts
cp -R "$PI_AI/dist/providers/data" packages/ai/src/providers/
node packages/ai/scripts/check-model-data.ts
npm run build:offline
node packages/coding-agent/dist/cli.js --version
```

安装依赖可能需要联网，构建阶段使用离线模式。上游数据校验和 CLI 版本检查通过，原始锁文件摘要保持不变。设置 `runtime: { path: ./pi/packages/coding-agent }` 后，两个 Solver 分别在独立目录安装并导入了含 `createAgentSession` 的 SDK。安装后的 `dist/index.js` 均与编译结果一致，SHA-256 前缀为 `5482298b995d`。即使与注册表版本相同，运行锁也必须指向 `file:pi-sdk`。其他工作区包仍按运行锁解析，改动这些包时需另行核验。

为区分本地构建和同版本发布包，又在 `packages/coding-agent/src/index.ts` 增加一个具名导出，保持版本 1.1.0 并重新编译该包。两个 Solver 都导入了新增值，导出项从 156 增至 157，入口文件摘要前缀变为 `512da6bc28d7`，依赖摘要前缀仍为 `7042eccad970`。这项检查验证了 SDK 选择和实际加载，未评估解题质量。

随后将定制工作区根目录分别提供给两个 Solver。本次使用包含同版模型数据的源码副本，两个 Solver 都在剔除旧 `dist` 后自动构建，均导入定制标记和 157 个导出项。入口文件摘要前缀与独立构建的 `512da6bc28d7` 一致，依赖摘要前缀为 `df0d3fbfcfcc`。这条源码构建路径的复现性有限。

## DSH 自定义构建命令

在 Linux 上选择修改后的 DSH 0.2.2-rc.1 源码工程，按指定步骤执行 pnpm 离线锁定安装和工程内的 TypeScript 库构建。原生准备检查完成后，独立测试成功加载普通配置和含单个 UTF-8 BOM 的配置，拒绝异常 JSON 和重复 BOM。该检查覆盖构建选择及修改后的配置加载逻辑，未运行模型或分布式构建。

## 两个 Ray 工作节点

受控测试的题目固定给一分，因此需要核对执行轨迹和节点回执。本次使用同一台 WSL 主机上的两个 Ray 工作容器，各有独立的 Docker daemon。每次执行核对了两个不同的节点 ID，在两端分别重新计算分发归档及其内每个文件的 SHA-256。

| 输入 | 归档摘要前缀 | 两个节点的实际行为 |
| --- | --- | --- |
| 官方 Codex 0.177.3 可执行文件 | `5f56dcb980` | 受控 Responses 服务要求执行命令读取 Skill，两个不同回执均包含其中的随机值 |
| 自研 Node 工程 | `cd32015545` | 核验构建标记、插件调用、Skill 读取和两个独立 MCP 工具回执 |
| 自研 Python 工程 | `72c8c5e2aa` | 使用专用 CPython 3.12.14，导入本地模块并经 Node 辅助脚本完成上述核验 |
| Qwen Code 0.28.0 核心解析模块及资源 | `ce9a1e02bf` → `de6ade005d` | 带前导 BOM 的输入在修改前触发 `MALFORMED_JSON`，修改后得到正确参数 |
| Python 补测 | `10202109a3` | 注入下载故障后得到 `NETWORK_FAILURE`，补测沿用原实验号和原归档并成功完成 |

按[验收脚本](../../../scripts/ray-smoke/accept-extensions.mjs)顶部说明为受控协调容器配置 BuildKit，在其中执行以下命令。工程检查会在提交后终止客户端，再用 `--resume` 重新连接。补测走单独的故障流程。

```sh
node scripts/ray-smoke/accept-extensions.mjs --project
node scripts/ray-smoke/accept-extensions.mjs --python-project
node scripts/ray-smoke/accept-extensions.mjs --python-project --retry-project
export QWEN_CORE_ARGUMENTS=/experiment/original.ts
export QWEN_CORE_CANDIDATE=/experiment/winner.ts
node scripts/ray-smoke/accept-extensions.mjs --baseline
node scripts/ray-smoke/accept-extensions.mjs --project
```

最后两条命令需要提前准备好 `packages/core/src/core/tool-call-arguments.ts` 的原版与修改版。此次由 CustomSolver 执行核心模块和配套资源，未覆盖完整 Qwen CLI、外部模型质量、工作节点宕机和跨物理机部署。

从保留的归档导出 Python 应用后，另在禁网、未安装 Evaluator 和 ARSI 的容器中运行，得到新的 MCP 回执。固定版本的解释器、Node 和原测试资源另行提供。验收程序会显式检查解释器路径前缀。
