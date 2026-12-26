# DocOps 插件使用说明

`@arsi-evaluator/docops` 是一个独立的本地插件包，通过 Evaluator 公共 API 提供 DocOps Benchmark 和配套的 `docops-docker` 执行环境。插件随根项目构建和发布，CLI 和 SDK 默认注册该插件。

## 环境准备

在仓库根目录安装 Evaluator 依赖并构建 CLI。

```bash
pnpm install --frozen-lockfile
pnpm build
```

完整评测在 Docker 中运行。确认 Docker daemon 可用后，在执行评测的终端设置 [Playbook](./playbook/docops.yaml) 读取的三个环境变量。

| 环境变量 | 填写内容 |
| --- | --- |
| `MODEL_NAME` | 模型服务返回的模型 ID，须与服务端部署的名称一致 |
| `MODEL_ENDPOINT` | OpenAI 兼容服务的 API 基址，例如 `https://model.example.org/v1`，无需追加具体请求路径 |
| `MODEL_API_KEY` | 模型服务提供的访问密钥。通过环境变量传入，避免将密钥写入 YAML 或提交到仓库 |

## 单独开发 DocOps

DocOps 有自己的 `package.json` 和 `pnpm-lock.yaml`，与根项目分开安装和构建：

```bash
pnpm --dir plugins/docops install --ignore-workspace --ignore-scripts --frozen-lockfile
pnpm --dir plugins/docops build
```

安装命令使用 DocOps 自己的锁文件。构建会先做 TypeScript 类型检查，再生成 `plugins/docops/dist/index.js`。从根目录运行 `pnpm build` 也会生成这个入口。

## 运行 Playbook

在仓库根目录启动示例实验：

```bash
arsi-evaluator run plugins/docops/playbook/docops.yaml
```

DocOps 注册 `benchmark/docops` 和 `environment/docops-docker`。CLI 和 SDK 构建后可直接选用，无需再传 `--patch`。`docops` 按 `harness` 的方式评测，`evaluation.solver` 负责完成文档操作，私有验证在独立环境进行。

示例配置默认使用 `icip-cas/DocOps` 的 `main` revision，执行一个 task，并按 YAML 所在目录解析 `../../results/docops`，即仓库中的 `plugins/results/docops/`。从运行目录打开 `report.md`，在 `tasks/` 下查看 `result.json` 中的 `assessment` 和 `result.payload.verdict`。详见[结果指南](../../docs/users/reference/results.zh-CN.md)。可按需修改 [Playbook](./playbook/docops.yaml) 中的 repository、revision、task ID、Docker profile 和输出目录。

框架先准备选中题目的执行镜像和验证镜像，再创建 attempt。两个环境分别以题目 `environment.build_timeout_sec` 为基础时限（缺省 600 秒），乘 `min(本节点有效准备并发, 10)`；默认不设置整轮上限。缺少 DocOps 基础镜像时，在构建任务镜像之前从 GitHub/Git LFS 获取并校验归档；并发请求共享同一标签的下载和加载，取消一个任务不影响仍在等待的任务。已验证的归档保存在 `docops-docker.cacheDir`，任务镜像缓存命中时跳过归档下载和加载。`run.preparation.mode: pipeline` 可使用本地流水线准备。

Ray 节点上的缓存目录和 Docker 可执行文件由节点配置提供，协调端的本机路径不会传到节点。节点需要部署相同版本的 Evaluator，部署方式见[插件开发与加载说明](../../docs/development/plugins.md)。

只需枚举任务并检查 benchmark 数据源时，可加 `--dry-run`：

```bash
arsi-evaluator run plugins/docops/playbook/docops.yaml --dry-run
```
