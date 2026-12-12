# 安装与部署

> [English](./installation.md) | 中文

[返回项目主页](../../README.zh-CN.md) · [用户手册](README.zh-CN.md)

## 直接安装

普通用户需要 Git、网络和系统基础工具。Linux、WSL 与 macOS 使用 Bash、curl、tar 和 sha256sum 或 shasum。Windows x64 使用 PowerShell。安装器下载并校验私有 Node.js 24.22.1，在临时目录使用 pnpm 11.22.0 构建并按锁安装生产依赖。基础安装无需系统 Node.js、pnpm、Docker、Python 或模型密钥。

```bash
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git
cd ARSI-Evaluator
bash install.sh
```

Windows 在克隆后的仓库根目录执行 `./install.ps1`。重新打开终端，执行 `arsi-evaluator doctor --installation --json`，确认输出中有 `"mode":"managed"` 和 `"result":"PASS"`。再运行 `arsi-evaluator benchmark list` 查看可用的评测集。具体实验需要的 Python、SSH、Docker 或加速卡由相应组件检查。

Linux x64 是持续集成必测环境。Windows x64、macOS 和 Linux ARM64 提供对应发行包，兼容性以实际验证结果为准。使用 WSL 时请在同一个 Linux 环境中克隆、安装和执行。

## 管理本地安装

Linux 和 macOS 默认安装在 `~/.arsi-evaluator`，Windows 默认安装在 `%LOCALAPPDATA%\arsi-evaluator`。安装目录内只有一个有效版本，`bin` 是命令入口，`installation` 是可替换的程序。可移走原仓库，保留自己的实验配置和结果。执行升级、重装或卸载时可以重新克隆仓库。

| 用途 | Bash | PowerShell |
| --- | --- | --- |
| 选择目录 | `bash install.sh --prefix /path/to/app` | `./install.ps1 -Prefix D:\Apps\Evaluator` |
| 不修改 PATH | `bash install.sh --no-modify-path` | `./install.ps1 -NoModifyPath` |
| 强制重建 | `bash install.sh --force` | `./install.ps1 -Force` |
| 卸载 | `bash uninstall.sh` | `./uninstall.ps1` |

自定义目录后，后续操作传入同一个 prefix。手动管理 PATH 时使用安装根目录下的 `bin`。原来用 `pnpm add -g .` 注册过的用户，可用 `type -a arsi-evaluator` 或 `Get-Command arsi-evaluator -All` 检查优先级。

升级前结束运行中的评测，在干净的源码目录执行 `git pull --ff-only`，再执行安装脚本。需要旧版时先执行 `git fetch --tags` 和 `git switch --detach <tag-or-commit>`，再重新安装。早于安装器的版本使用对应版本的安装说明。同一版本号的不同源码也会重新构建。安装过程需要同时容纳旧程序和临时构建。失败后重试相同命令即可检查中断的替换事务。提示锁归属无法确认时先检查锁中的进程记录，避免删除活动锁。

程序升级与卸载保留配置、实验结果和独立的 Solver Runtime 缓存。Agent 版本按实验选择。Node 下载镜像可通过 `EVALUATOR_NODE_MIRROR` 指定，镜像文件必须匹配工具链摘要。其他下载源和代理见[网络部署指南](deployment/network.zh-CN.md)。

安装器将程序文件放在 `installation/app` 下。请先把要修改的 Playbook 复制到自己的实验目录，明确设置结果路径。使用相对路径引用的 Bundle 时，一并复制资源并调整路径。内置 `workbuddy-office-pi.yaml` 使用随包提供的 Office 指引 Bundle。它没有包含旧示例引用的外部 Office 工具。复现实验时请指定原 Bundle，并核对其版本。

本地 Ray 集群把配置、证书及结果挂载到安装根目录的 `ray-local/`。它们独立于程序升级和卸载。升级后再运行托管集群时会检查部署摘要，必要时重建镜像并更新服务。请先结束正在运行的 Ray Jobs。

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
