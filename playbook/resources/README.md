# 评测示例使用的原生资源

从下表选择实验 YAML 运行。每份 YAML 在 `evaluation.solver.config.resources` 下选择所需资源，相对路径以该 YAML 所在目录为准。换用自己的资源时，修改对应路径即可，无需把文件复制到这里。

| 实验 YAML | Solver | 加载方式与资源 | 对 Agent 的指导 |
| --- | --- | --- | --- |
| [GSM8K](../gsm8k/gsm8k-pi-ray.yaml) | Pi | `skills` 选择 [check-units](arithmetic/skills/check-units/SKILL.md) | 先统一数量单位，计算后用逆运算检查答案 |
| [DeepSWE](../deepswe/deepswe-dsh-ray.yaml) | DSH | `path` 指向 [dsh-deepswe](dsh-deepswe/README.md) | 完成修改后提交 Git Commit，供 DeepSWE 导出补丁 |
| [WorkBuddy Code](../workbuddy/workbuddy-code-dsh-ray.yaml) | DSH | `path` 指向 [dsh-workbuddy-code](dsh-workbuddy-code) | 阅读项目约定，实施修改并运行相关检查 |
| [WorkBuddy Office](../workbuddy/workbuddy-office-dsh-ray.yaml) | DSH | `path` 指向 [dsh-workbuddy-office](dsh-workbuddy-office) | 按指定位置生成文件，重新打开并核对内容 |
| [WorkBuddy Security](../workbuddy/workbuddy-sec-dsh-ray.yaml) | DSH | `path` 指向 [dsh-workbuddy-sec](dsh-workbuddy-sec) | 优先做静态分析，依据任务材料给出结论 |
| [WorkBuddy Web](../workbuddy/workbuddy-web-dsh-ray.yaml) | DSH | `path` 指向 [dsh-workbuddy-web](dsh-workbuddy-web) | 遵循项目路由和样式约定，检查页面行为和布局 |

DSH 插件通过 `system-prompt` 添加场景指导。选择插件时要核对题库如何收集结果。例如，DeepSWE 收集已提交的改动，SWE-bench Pro 需要把改动留在工作区，直接复用 DeepSWE 插件可能得到空补丁。
