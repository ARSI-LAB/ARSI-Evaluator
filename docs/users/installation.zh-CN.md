# 安装与部署

> [English](./installation.md) | 中文

[返回项目主页](../../README.zh-CN.md) · [用户手册](README.zh-CN.md)

## 直接安装

安装 CLI 需要 Git 和网络连接，无需预装 Node.js、pnpm、Docker 或 Python，也不需要模型密钥。

### Linux、WSL 和 macOS

请准备 Bash、curl、tar，以及 sha256sum 或 shasum。使用 WSL 时，请在同一个 Linux 发行版中克隆、安装和运行 Evaluator。

```bash
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git
cd ARSI-Evaluator
bash scripts/installer/install.sh
```

### Windows x64

```powershell
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git
Set-Location ARSI-Evaluator
.\scripts\installer\install.ps1
```

### 验证安装

重新打开终端，运行 `arsi-evaluator --help` 查看可用命令。再运行 `arsi-evaluator benchmark list` 查看可用的评测集。

安装器下载并校验 Node.js 24.22.1，在临时目录中使用 pnpm 11.22.0 构建 Evaluator，并按锁文件安装生产依赖。Evaluator 使用安装目录中的 Node.js。具体实验需要的 Python、SSH、Docker 或加速卡由相应组件检查。

Linux x64 是持续集成必测环境。Windows x64、macOS 和 Linux ARM64 提供对应发行包，兼容性以实际验证结果为准。

## 管理本地安装

Linux 和 macOS 默认安装在 `~/.arsi-evaluator`，Windows 默认安装在 `%LOCALAPPDATA%\arsi-evaluator`。安装目录内只有一个有效版本，`bin` 是命令入口，`installation` 是可替换的程序。可移走原仓库，保留自己的实验配置和结果。升级或重装时可重新克隆仓库。卸载不需要源码或网络。

| 用途 | Bash | PowerShell |
| --- | --- | --- |
| 选择目录 | `bash scripts/installer/install.sh --prefix /path/to/app` | `./scripts/installer/install.ps1 -Prefix D:\Apps\Evaluator` |
| 不修改 PATH | `bash scripts/installer/install.sh --no-modify-path` | `./scripts/installer/install.ps1 -NoModifyPath` |
| 强制重建 | `bash scripts/installer/install.sh --force` | `./scripts/installer/install.ps1 -Force` |
| 卸载 | `arsi-evaluator uninstall` | `arsi-evaluator uninstall` |

升级或重装时传入原来的 prefix。卸载时运行目标安装的 `bin` 下的命令，无需指定 prefix。确认提示默认取消，自动化可使用 `arsi-evaluator uninstall --yes`。请先结束其他 CLI 会话。源码运行和容器模式不提供自卸载。

手动管理 PATH 时使用安装根目录下的 `bin`。原来用 `pnpm add -g .` 注册过的用户，可用 `type -a arsi-evaluator` 或 `Get-Command arsi-evaluator -All` 检查优先级。

升级前结束运行中的评测，在干净的源码目录执行 `git pull --ff-only`，再执行安装脚本。需要旧版时先执行 `git fetch --tags` 和 `git switch --detach <tag-or-commit>`，再重新安装。早于安装器的版本使用对应版本的安装说明。同一版本号的不同源码也会重新构建。安装过程需要同时容纳旧程序和临时构建。失败后重试相同命令即可检查中断的替换事务。提示锁归属无法确认时先检查锁中的进程记录，避免删除活动锁。

程序升级与卸载保留配置、实验结果和独立的 Solver Runtime 缓存。Agent 版本按实验选择。Node 下载镜像可通过 `EVALUATOR_NODE_MIRROR` 指定，镜像文件必须匹配工具链摘要。其他下载源和代理见[网络部署指南](deployment/network.zh-CN.md)。

省略 `output.directory` 时，结果写入 `<安装前缀>/results/`，与 `installation/` 同级。升级或卸载时，安装器会将旧版 `installation/app/results/` 整体移到该目录。如果目标已存在，旧结果另存为 `results-recovered/`，重名时依次加上 `-2`、`-3` 等后缀。旧版卸载命令没有此保护，请先用新版安装脚本重装，或手动备份旧结果。

从 `installation/app/playbook` 复制 YAML 到自己的实验目录。自定义结果路径时，请选在 `installation/` 之外。Evaluator 安装 [AgentBundle](https://github.com/ARSI-LAB/agentbundle) SDK，运行实验用的 Bundle 由用户另行准备。Local 的 `workbuddy-office-pi.yaml` 通过 `AGENT_BUNDLE_PATH` 指定外部 Pi Bundle 的绝对路径。托管 Ray 以 YAML 所在目录为基准解析 `./bundles/<名称>`，例如 `./bundles/dsh-deepswe/bundle.yaml`。请使用该实验专用的 `bundles/` 目录，整个目录会只读挂载到集群。

本地 Ray 集群把配置、证书及结果挂载到安装根目录的 `ray-local/`。CLI 默认从 `ray-local/security/` 读取本地网关证书和提交令牌。请妥善保管令牌。升级和卸载会保留这些文件。升级后再运行托管集群时会检查部署摘要，必要时重建镜像并更新服务。请先结束正在运行的 Ray Jobs。

反复安装时，可选用环境变量 `EVALUATOR_INSTALL_CACHE_DIR` 指向安装目录和源码目录之外的独立绝对路径。只使用自己信任的缓存目录。安装器复用 Node 发行包、npm 下载和 pnpm Store，仍会校验摘要和执行冻结安装。外部缓存由使用者管理，卸载不会清理。未设置时，安装器仍在临时目录中准备并清理这些文件。

## 开发者源码运行

开发者自行提供 Node.js 和 pnpm。标准环境用 Node.js 24.22.1、pnpm 11.22.0。其他版本可以尝试，未经验证的组合不承诺兼容，缺少必要能力时会报错。

```bash
pnpm install --frozen-lockfile
pnpm check:install-dependencies
pnpm dev benchmark list
pnpm dev run experiment.yaml
```

安装生命周期会自动构建。开发者可选 `pnpm add -g .` 注册源码链接，此方式需保留源码和依赖。直接执行 `pnpm dev` 不切换正式安装。

## 在任意目录运行

按[快速上手](quick-start.zh-CN.md)准备评测配置和模型变量，再执行：

```bash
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
