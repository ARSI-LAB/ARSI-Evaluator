# 安装与部署

> [English](./installation.md) | 中文

[返回项目主页](../../README.zh-CN.md) · [用户手册](README.zh-CN.md)

## 直接安装

### 1. 准备环境

需要 Node.js 24.x（至少 24.22.1）、Git 和 pnpm。首次安装推荐使用 pnpm 11.22.0。

如果已安装 pnpm 且全局命令目录已加入 `PATH`，可直接跳到第 2 步。如果只缺少全局命令目录配置，只需执行 `pnpm setup`。

```bash
npm install -g pnpm@11.22.0
pnpm setup
```

执行 `pnpm setup` 后，请重新打开终端。

仓库的 [package.json](../../package.json) 指定了 `pnpm@11.22.0`。已有 pnpm 的用户可以沿用当前安装。进入仓库后，pnpm 可能会自动下载并切换到指定版本。可在仓库外和仓库内分别运行 `pnpm --version`，查看实际使用的版本。

### 2. 安装 CLI

如果已经克隆仓库，请在仓库根目录从 `pnpm install --frozen-lockfile` 开始执行。

```bash
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git arsi-evaluator
cd arsi-evaluator
pnpm install --frozen-lockfile
pnpm add -g .
arsi-evaluator --help
```

看到帮助信息即安装成功。安装依赖时，pnpm 会从 GitHub 下载 [AgentBundle SDK](https://github.com/ARSI-LAB/agentbundle) 并自动构建 SDK 和 Evaluator，无需再执行 `pnpm build`。`pnpm add -g .` 将全局命令链接到本地仓库，请保留仓库目录及其依赖。

顶层 `--help` 列出各命令用途。使用 `arsi-evaluator run --help` 查看运行参数，使用 `arsi-evaluator cleanup images --help` 查看嵌套命令；各命令的帮助会列出位置参数和选项含义。

更新源码后重新执行 `pnpm install --frozen-lockfile`。使用 WSL 时，安装和运行都在同一个 WSL 环境中完成。

## 安装全局命令

如果 `pnpm add -g .` 提示全局命令目录未配置，或终端找不到 `arsi-evaluator`，先运行 `pnpm bin -g`。如果目录已配置，检查该目录是否在当前终端的 `PATH` 中。如果尚未配置，执行 `pnpm setup` 并重新打开终端。然后回到仓库根目录，重试 `pnpm add -g .` 和 `arsi-evaluator --help`。

## 安装问题排查

- **下载失败**。检查当前终端能否访问 npm 包仓库和 GitHub。首次切换 pnpm 版本时也可能需要联网。请在安装前配置好 pnpm 和 Git 所需的代理。Evaluator 的 `--network` 选项只在运行 Evaluator 时生效。
- **Linux 提示缺少 `libatomic.so.1`**。如果错误出现在 pnpm 自动切换版本时，可先在仓库外执行 `npm install -g pnpm@11.22.0`。如果仍缺少该库，请安装系统提供的运行库（Ubuntu 和 Debian 上为 `libatomic1`）。

## 在任意目录运行

按[配置指南](config.zh-CN.md)选择实验。做题时设置 YAML 引用的模型变量。压测时先启动推理服务，配置好发请求的机器。运行现有算子时准备候选清单、Python 和 NPU，无需模型密钥。可以先执行 `inspect` 查看最终配置。

```bash
arsi-evaluator inspect '/path/to/config.yaml'
arsi-evaluator doctor '/path/to/config.yaml'
arsi-evaluator run '/path/to/config.yaml'
```

YAML 中的相对路径以配置文件所在目录为准；`--patch` 建议使用绝对路径。需要 Docker 等额外环境时，按对应[场景指南](README.zh-CN.md)准备。

## 在管理容器中运行（Linux 服务器）

宿主机已有 Docker 时，可以在管理容器内安装和运行，无需在宿主机安装 Node.js 等依赖。步骤见[管理容器指南](deployment/container-toolbox.zh-CN.md)。

## 本机运行时缓存与 Windows 路径长度

Windows 默认运行时缓存位于 `%LOCALAPPDATA%\arsi\r`。若出现 `WinError 206`，可指定更短的缓存路径后重试：

```powershell
$env:EVALUATOR_RUNTIME_CACHE_DIR = "D:\ae"
arsi-evaluator run "D:\experiments\config.yaml"
```

Windows 本机运行需要 Bash 时，可以用 `ARSI_EVALUATOR_BASH_PATH` 指定原生 `bash.exe` 的绝对路径，例如 Git for Windows 自带的 `bash.exe`。

其他安装或运行问题见[常见问题](faq/README.zh-CN.md)。
