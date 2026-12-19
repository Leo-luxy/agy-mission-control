# Mission Control 运行规范

- 当收到来自 Mission Control 蒸馏台的独立后台泛化请求时，直接调用 `mission_save_skill` 落盘，不要追问用户。
- 严格保留检测到的已有 Skill 依赖引用，避免把既有 Skill 内部流程重复硬编码进新 Skill。
- 所有本地分析优先走 `mission_control` MCP 工具（0 外部 API 成本）。
