# 向 Docker 工作节点分发自研工程

[English](custom-artifacts.md) · [Solver 配置](../solvers.zh-CN.md) · [运行时核验](runtime-verification.zh-CN.md)

本节适用于 CustomSolver 和明确指定 `runtime.entry` 的原生 CLI 工程。兼容原生协议的 CLI 继续使用原 Solver 名称。工作节点仍会检查版本和原生接口，包括 Kimi Code、OpenCode 和 Qwen Code 的 ACP 初始化握手。依赖 SDK 或 Python 包的适配器使用各自的安装流程。

使用 `runtime.portable.files` 指定自包含的 Linux/amd64 可执行程序，或 Node、Python 脚本和所需附属文件。按工程根目录填写普通文件的相对路径，必须包含入口。请将运行所需依赖打入产物。指定了 `build` 时，提交端需要带 BuildKit 的 Docker。工作节点无需原始目录、构建工具或安装依赖的凭据。

省略 `build` 时，清单可显式包含 Git 忽略的预构建产物，例如 `dist/agent.mjs`。请逐一列出所需的普通文件。未列出的同目录文件不会随产物分发，链接和敏感文件仍会被拒绝。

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

可直接运行的工程可以省略 `build`，此时只复制选中的文件。需要其他构建工具链时，可在 `portable.image` 填写带有完整摘要的 `repository@sha256:…`。自定义构建镜像只影响编译，运行时需要的系统库仍需目标环境提供。

Python 工程可将上例中的 `runtime` 替换为以下配置。

```yaml
runtime:
  path: ./agent
  build:
    - { executable: python3, args: [-B, test.py] }
  entry: { executable: python3, args: [agent.py] }
  portable:
    files: [agent.py, helper.py]
```

`python` 或 `python3` 的第一个入口参数必须是相对路径的 `.py` 文件。Evaluator 默认使用固定摘要的 CPython 3.12 镜像构建，并把解释器和标准库放到任务镜像内的专用目录。启动参数为 `-E -s -S -B`，避免依赖任务的 PYTHONPATH、site 包和用户设置。请把需要导入的模块放在入口脚本旁并逐一列出。提交端的虚拟环境不会随工程分发。镜像中的解释器需要通过版本和必要库检查。Node 和原生工程默认使用固定摘要的 Node 镜像构建。

## 构建和恢复

- 提交端为源码和依赖锁生成快照。Docker 在 `/project` 或指定的相对 `cwd` 下逐条执行命令，逐项传入参数，构建步骤禁用网络。外部依赖请预装进固定摘要的镜像。拉取镜像仍可能需要联网。只使用可信的构建环境和经过检查的代码，密钥与私有文件放在工程之外。
- 提交端只导出列出的文件。文件名允许英文字母、数字、点、加号、下划线、短横线及目录分隔符，不支持通配符、目录和重叠项。工作节点安装前核对构建配方和实际文件摘要。技能等资源在同一归档内单独存放。
- 在 manifest 查看 `runtimeSourceContent`、`runtimeBuildContent`、`runtimeDependencyContent`（识别到的依赖锁）、`runtimeArtifactContent`、目标平台、Node 镜像、Python 入口的 `runtimePythonImage` 和可选的构建镜像。BuildKit 可以重用相同构建阶段。将类型检查和测试写作独立构建步骤，步骤失败会阻止提交。
- `run --resume` 可重新连接仍在运行的作业。以路径重新提交已有实验时，请保证产物可重复构建。源码、构建配方、依赖锁、产物或资源发生改变会导致原归档校验失败。[网络补测](../network-retry.zh-CN.md)使用保留的归档。`locked` 表示已固定分发产物及配方。外部服务、任务系统环境和程序本身仍可能影响结果。
- 未显式声明产物集合的工程在每次安装时准备。本机解释器、可变虚拟环境及未锁定的依赖不能用于分布式执行或补测。本机[续跑](../usage.zh-CN.md#续跑与重建报告)只能复用已完成的结果。

## 导出已评测的产物

如果 Docker 实验已完成，并且本机保留了原始 `.solver-runtime` 归档，可使用 SDK 导出到新目录。

```js
import { exportPortableArtifact } from "arsi-evaluator";
const receipt = await exportPortableArtifact(runDirectory, "./delivery");
console.log(receipt.runId, receipt.artifactDigest);
```

SDK 对照 manifest 校验保存的配置、归档、构建收据和安装身份，全程无需执行工程代码。选中的产物写入 `delivery/files/`，摘要和目标平台信息写入 `delivery/receipt.json`。上例可运行 `node delivery/files/dist/agent.mjs` 并按程序约定提供输入。外部资源和凭据需单独提供。请妥善保管实验数据，摘要可以检查内容一致性，无法鉴别整套被替换的记录。Ray Jobs 客户端下载的结果不包含私有归档，只有报告副本时导出会被拒绝。

Python 示例可使用 `python3.12 -E -s -S -B delivery/files/agent.py` 运行。导出目录只包含显式列出的应用文件。可在收据的 `pythonImage` 核对评测时使用的解释器镜像。
