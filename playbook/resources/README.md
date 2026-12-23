# Pi 技能对照实验

| GSM8K 实验 | 额外资源 |
| --- | --- |
| [Pi 基线](../gsm8k/gsm8k-pi-ray.yaml) | 无 |
| [Pi + Skill](../gsm8k/gsm8k-pi-with-skill-ray.yaml) | [check-units](arithmetic/skills/check-units/SKILL.md)，提示模型统一数量单位并用逆运算检查结果 |

两份 YAML 使用相同的模型配置、Docker 环境、Ray 调度和两题上限。后者通过 `evaluation.solver.config.resources.skills` 选择技能目录，路径相对于 YAML 解析。

该技能由示例提供，GSM8K 本身不要求加载。技能可用时，模型仍可能直接作答。要确认实际使用情况，请检查轨迹中是否有读取 `check-units/SKILL.md` 的调用及返回内容。
