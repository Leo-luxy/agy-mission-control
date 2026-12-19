---
name: mission-distiller
description: >-
  当用户从 Mission Control 派发已洗净试错的黄金轨迹时，一步泛化并调用 mission_save_skill 原子安装标准 SKILL.md，免除多余追问。
---

# Mission Control Skill 一步蒸馏协议

1. 直接基于输入中的黄金步骤与已有 Skill 依赖列表进行泛化（不要反复追问用户 5 轮）。
2. 将所有具体项目路径替换为 `<WORKSPACE_ROOT>` 或清晰占位符；若检测到已有 Skill 依赖，只在正文中引用复用，不要复制其内部细节。
3. 生成包含合规 YAML frontmatter（`name` 与 `description`）的 `SKILL.md` 后，直接调用 `mission_save_skill(skillName, markdown, scope, workspaceRoot)` 完成落盘。
