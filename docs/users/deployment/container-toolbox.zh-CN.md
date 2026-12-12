# 在管理容器中安装和运行评测

> [English](./container-toolbox.md) | 中文

适用于已有 Docker Engine 的 Linux 服务器。宿主机需准备 Evaluator 仓库，并能访问 `/var/run/docker.sock`；Node.js 和 Python 等依赖由管理容器提供。

## 在宿主机启动管理容器

在宿主机的 Evaluator 仓库根目录执行：

```bash
bash scripts/toolbox/run.sh
```

构建镜像时，启动脚本会读取 `network.yaml` 中的构建代理、软件源和 `docker.buildNetwork`。拉取基础镜像仍使用 Docker 守护进程的网络设置。

托管 Ray 将状态和凭据写入宿主仓库的 `.scratch/ray-smoke/`。管理容器和宿主 Docker 使用相同的绝对路径。请勿共享或提交其中的令牌。

首次启动会构建镜像，完成后进入容器终端。退出后，再执行同一命令即可重新进入。

## 验证容器中的 Evaluator

镜像构建时已安装 CLI，进入后执行 `arsi-evaluator --help`。也可直接在宿主机执行 `bash scripts/toolbox/run.sh arsi-evaluator benchmark list`。

## 在容器中运行实验

按[快速上手](../quick-start.zh-CN.md)设置模型变量并准备配置，然后运行：

```bash
arsi-evaluator doctor /path/to/config.yaml
arsi-evaluator run /path/to/config.yaml
```

示例配置见 [Playbook](../../../playbook/README.md)。重新进入容器后需要重新设置模型变量；使用 Ray 时，参阅 [Ray 配置](../config.zh-CN.md#ray-与执行节点)。

需要另开终端进入正在运行的容器时，在宿主机执行：

```bash
docker exec -it arsi-evaluator-toolbox bash
```

## 环境边界

- 默认结果写入宿主仓库的 `results/`，退出容器后仍可读取。程序依赖在镜像中，用户配置和缓存保存在 Docker 卷中。
- 容器使用宿主机 Docker，可以管理其容器和镜像。
- 保留启动脚本设置的挂载路径。本方案不适用于 Windows Docker Desktop 或远程 Docker daemon。
- 退出管理容器不会自动停止 Ray 集群。

<details>
<summary>特殊环境与排障（按需查看）</summary>

## 构建网络与旧 Docker API 的兼容配置

管理容器已自动配置 Docker 适配脚本。自行部署时，若遇到镜像构建网络问题或旧 Docker API 错误，可在 YAML 中指定：

```yaml
environment:
  name: docker
  config:
    dockerExecutable: /path/to/arsi-evaluator/scripts/toolbox/docker-host.sh
```

该脚本仅适用于本机 Linux Docker。下载和网络问题见 [Docker 排障](../faq/docker.zh-CN.md)。

## ARM64 宿主机上的 x86 模拟与恢复

在 ARM64 服务器上运行 amd64 镜像需要 QEMU。缺失时，管理员可在宿主机执行以下命令；它会修改宿主机的模拟器注册：

```bash
docker run --privileged --rm tonistiigi/binfmt --install amd64
```

仅当该注册由本次新增时，停止 x86 任务后可撤销：

```bash
docker run --privileged --rm tonistiigi/binfmt --uninstall qemu-x86_64
```

模拟运行可能较慢，优先使用与镜像架构匹配的机器。平台选择规则见 [Docker 目标平台](docker-platform.zh-CN.md)。

</details>

[返回用户手册](../README.zh-CN.md) · [快速上手](../quick-start.zh-CN.md)
