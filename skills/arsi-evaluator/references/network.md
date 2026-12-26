# 网络排障

遇到下载失败、模型服务不可达或代理未生效时，先定位发起请求的进程和节点，再调整对应的下载源或代理，并在同一环境中复查。

1. 运行 `arsi-evaluator doctor experiment.yaml`，记录失败操作、端点和执行位置。宿主机上的探测只能验证宿主机的网络，因此还要根据失败操作，在相应的 Docker daemon、构建容器、任务运行时或 Ray 节点上检查连通性。`doctor` 只提供诊断，网络配置需另行应用。
2. 按问题选择设置。下载地址控制请求发往哪个源，代理控制请求经过哪条路径。针对数据集、镜像或包下载的慢链路，可以选 [network Playbook](../../../playbook/network/) 的方案，或复制一份到本地实验目录，调整对应源或代理。做题时按 `services` 排查模型服务。压测时按 `evaluation.target` 分别核对发压机和服务节点。`doctor` 可能读取模型列表，不执行正式推理。算子评测先检查本地清单、Python 和设备。
3. 在自己的 `network.yaml` 中保留需要的字段。以下示例假设宿主机上运行着可用的代理，地址必须替换为当前环境的实际值。

   ```yaml
   proxy:
     http: http://127.0.0.1:7890
     https: http://127.0.0.1:7890
     noProxy: [localhost, 127.0.0.1, "::1"]
   ```

   `proxy.overrides.host`、`daemon`、`build` 和 `runtime` 可覆盖各位置的代理。每个位置的 `127.0.0.1` 都指它自身。已有 Docker daemon 的原生拉取需要在该 daemon 上应用代理配置，Docker Desktop 则核对 Desktop 的代理设置。远端 daemon 或 Ray 节点必须能从自己的网络访问代理。认证代理使用环境变量引用，避免把含认证信息的地址写入共享配置。
4. 运行 `inspect experiment.yaml --network network.yaml` 检查实际生效的配置，特别是代理环境变量覆盖。再运行 `doctor experiment.yaml --network network.yaml` 复检，并在预热中验证之前失败的下载步骤。外部插件场景带上原 `--patch`。通过后使用同一网络配置执行后续命令。

查字段、覆盖顺序和部署方式时，读[网络配置参考](../../../docs/users/reference/network.zh-CN.md)和[部署网络](../../../docs/users/deployment/network.zh-CN.md)。
