# 评测资源的归属、清理和恢复

[English](resource-lifecycle.en.md) · [源码架构](architecture.md) · [产物规范](../users/reference/artifacts.zh-CN.md)

一次评测可能只借用用户的推理服务，也可能自己启动多个容器。框架决定谁有权结束哪个操作、何时可以取走文件。领域决定要做哪些事、哪些步骤共用环境，以及业务结果是否有效。

## 如何配置

```yaml
run:
  timeoutSeconds: 600
  cleanupTimeoutSeconds: 120
```

第一项限制评测对象的业务执行时间。第二项限制单次尝试结束后等待所有清理动作的总时间，默认 120 秒。两个释放操作各花 33 秒时，先后执行共花 66 秒，可以在默认时限内结束。正常诊断导出可以使用领域的 `exportTimeoutSeconds` 和剩余业务时间。

超时、取消或最终收尾时，框架按单调时钟计算同一个截止时间。证据回收最多使用总预算扣除预留时间后的部分，预留时间取预算的四分之一和 30 秒中的较小值。Ray 的取消等待至少为 90 秒，且须比清理预算多 30 秒。默认值为 150 秒。

## 一个环境为什么可以用两次

```mermaid
sequenceDiagram
  participant A as 单次尝试
  participant E as 共享环境
  participant P as 正式压测
  participant D as 诊断
  A->>E: 创建环境
  A->>P: 申请发压组件
  P-->>A: 结束发压并交回数据
  A->>A: 保存阶段结果和稳定文件
  A->>D: 复用环境并建立诊断会话
  D-->>A: 结束采集并确认
  A->>E: 释放环境
  A->>A: 校验文件并提交记录
```

`runStage({ id }, fn)` 为每次调用分配序号，结束时关闭阶段资源。`activity(name, fn)` 只跟踪耗时、进度和取消。多次模型请求可以属于同一求解阶段。环境申请要明确给出 `access`。例如公开工作区使用 `public`，需要私有验证材料时由领域请求 `private`。阶段名称不会授予原生认证权限。认证只注入获准的运行时插槽，Benchmark 工厂拿不到该实例。

| 在哪里申请 | 使用到什么时候 | 示例 |
| --- | --- | --- |
| `stage.resources` | 当前阶段结束 | 一次发压会话 |
| `context.resources` | 本次尝试结束 | 多步复用的求解环境 |
| 预先声明的 `worker` | 当前工作节点退出 | 可重建的节点缓存 |
| 预先声明的 `run` | 本轮结束 | 多档并发共用的临时输入 |

共享资源在协议中声明键、范围、共享方式和状态。独占资源按声明顺序申请。无法提供跨尝试共享的部署会拒绝此类声明。需要保存状态的实验遵守协议的恢复限制。

## 哪些资源可以关闭

| 所有权 | 申请和结束方法 | 约束 |
| --- | --- | --- |
| `owned` | `create` 与 `cleanup` | 仅清理本次创建的容器、进程、文件或作业 |
| `borrowed` | `acquire` 与可选的 `returnLease` | 归还访问权，保留用户服务、设备、模型、缓存和数据 |
| `operation` | `target`、`control`、`start` 和 `cleanup` | 只结束身份和控制权仍可核实的操作 |

```mermaid
flowchart LR
  S[请求停止写入] --> C{确认已停止}
  C -->|确认| E[回收证据]
  C -->|不确定| Q[隔离文件]
  E -->|完成或失败| R[释放自有资源]
  Q --> R
  R --> L[归还借用权]
```

[清理动作](../../src/core/contracts/resources.ts)可以分别提供 `stop`、`confirm`、`collect`、`release`。通过 `resources.plan` 声明多个动作时，`after` 只要求前面的动作结束，`requires` 要求成功。例如导出要求写入者确认停止，容器释放只需等待导出结束。无关分支可以同时执行。依赖环、未知依赖和重复动作会被拒绝。插件必须传递信号并等待实际工作结束。宿主无法用 TypeScript 类型隔离有本机执行权限的恶意插件。

## 服务端 Profiling

```yaml
evaluation:
  collect: all
  profiling:
    preset: full
    exclusive: true
    exportTimeoutSeconds: 600
```

只有实际保留了独占时间窗口才设置 `exclusive: true`。普通发压、只读监控和不使用全局启停的采样无需授权。通过 SSH 操作时在服务节点申请控制记录。使用共享存储控制远端时指定稳定的 `profiling.controlTarget`，并让所有客户端使用同一受控采集根目录。多条转发地址指向同一服务时也要遵守这条规则。

程序独占创建 `.arsi-profile.control`，停止前重新核对持有者。明确拒绝启动时不发送停止请求。启动响应丢失时，只有能验证控制权才会尝试停止。无法确认停止时保留控制记录，停止后续发压。先由服务维护者核实实际状态和控制者，切勿直接抢占或清空采集目录。文件租约只能协调遵守同一约定的参与者。

## 查看和恢复

1. 通过 `results.jsonl` 定位 `result.json`。分别检查 `executionStatus`、`assessment`、`cleanupStatus`、`collection.status`。有效零分和没有结论的处理方式不同。
2. `cleanup.issues` 列出失败或跳过的动作。`cleanupStatus: unconfirmed` 会停止后续派发。成功释放资源的同时也可能有证据缺失，查阅 `files.json.missing`。
3. `cleanup.quarantine` 形如 `host/arsi-xxxxxx`。在该执行节点的系统临时目录下查看 `arsi-xxxxxx/quarantine/arsi-xxxxxx.json`，其中的 `root` 指向原工作目录。原位保留可以避免破坏打开的文件句柄。环境身份记录在相邻的 `resource-state/`，只保存摘要和归属。临时目录受节点保留策略约束。隔离文件不会自动回传或加入已发布结果。
4. 恢复时核实容器标签、进程创建身份或远端作业指纹。无法判断归属时保留现场。允许续跑的协议在恢复前检查旧资源，清理检查结果写入 `manifest.resourceRecoveries`，原尝试的记录保留。真实推理服务压测仍须新建运行。

## 第四种评测如何接入

[记忆示例](../../tests/fixtures/memory/plugin.mjs)用 `registerDomain` 分别声明 `components`、`configuration`、`execution` 和 `results`。配置解析通过 `configCatalog()` 取得可复制的 Profile 和显式配置表，执行工厂留在注册表。示例在运行范围创建监听服务，在写入阶段借用地址并建立单独会话，随后查询和判定。证据位于 `observations/`，指标位于 `quality/recall.json`。

领域或 Benchmark 可以提供 `reporting.sections`、`unitReports` 和 `diagnostics.requirements`。指标组件可提供自己的报告内容。默认 Markdown 报告按顺序和标识组织区块。离线重建只加载报告所需组件。诊断使用只读探测，不能发起真实采集。详见[新增领域](add-domain.md)和[插件接口](plugins.md)。
