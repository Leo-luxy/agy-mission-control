<div align="center">

<img src="docs/images/banner.svg" alt="Mission Control for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-4f46e5.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/MCP%20App-零%20API%20成本-0ea5e9.svg" alt="MCP App 零 API 成本" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
  <a href="https://www.bilibili.com/video/BV1PoUpzVEKa/"><img src="https://img.shields.io/badge/B%20站-4K%20宣传演示视频-fb7299.svg" alt="B 站 4K 宣传演示视频" /></a>
  <a href="https://www.agensi.io/r/LEOLU?to=/skills/workflow-skill-distiller-session-logs-to-clean-skill-md&utm_source=github"><img src="https://img.shields.io/badge/Agensi-跨%20Agent%20通用%20SKILL.md-7c3aed.svg" alt="Agensi 跨 Agent 通用 SKILL.md" /></a>
  <a href="https://m8ven.ai/mcp/leo-luxy-agy-mission-control-feywft?s=readme"><img src="https://m8ven.ai/badge/mcp/leo-luxy-agy-mission-control-feywft?v=9c74a0468d6ed280e7e6837b5a2d1ec1" alt="M8ven Score" /></a>
</p>

<p>
  <a href="README.md">English</a> | <strong>简体中文</strong> · <a href="https://www.bilibili.com/video/BV1PoUpzVEKa/">B 站 4K 宣传片</a> · <a href="https://leo-luxy.github.io/plugins/?tab=agy-mission-control">在线交互体验台</a>
</p>

</div>

Antigravity 2.0 原生 **MCP App** 插件，与 `agy-quota-monitor` 互补：**0 外部 API 成本**直接解析本地 `transcript.jsonl`，跨目录拼装多级父子代理拓扑树，实时监控后台终端任务进度，支持 6 种运行环节差异化流光与完成态 `0ms` 静止，并一键洗净试错蒸馏标准 `SKILL.md`。

> **使用 Claude Code、Cursor、Codex CLI、Copilot 或 Gemini CLI？** 可在 Agensi 获取跨 20+ 智能体通用的独立 `SKILL.md` 版本（**Workflow Skill Distiller: Session Logs to Clean SKILL.md**）：**[直达该技能](https://www.agensi.io/r/LEOLU?to=/skills/workflow-skill-distiller-session-logs-to-clean-skill-md&utm_source=github)** · **[全部技能商店 (agensi.io/r/LEOLU)](https://www.agensi.io/r/LEOLU?to=/creators/leo-lu&utm_source=github)**

---

## 侧边栏实景预览

<div align="center">

**亮色模式 · 多级代理集群拓扑画布与后台终端任务实时进度/日志**
<img src="docs/images/topology-terminal-light.png" alt="Mission Control 拓扑画布与终端进度" width="820" />

**亮色模式 · 6 环节差异化流光图例与时序瀑布流**
<img src="docs/images/shimmer-timeline-light.png" alt="Mission Control 流光图例与时序瀑布流" width="820" />

**暗色模式 · 去试错 `SKILL.md` 蒸馏台与依赖识别预览**
<img src="docs/images/distiller-dark.png" alt="Mission Control 暗色蒸馏台" width="820" />

</div>

---

## 核心特性

- **代理集群拓扑画布 + 层级树双视图**：可拖拽缩放的点阵拓扑画布、已完成子代理一键折叠与平滑布局动画；底部抽屉（`>_ 终端` / `时序` / `文件` / `蒸馏`）紧凑可折叠、可拖拽调高，突出多代理集群主体。
- **确定性 8 态环节检测与 6 种差异化流光**：
  - 彻底废除旧版 `ageMs < 45s` 猜测逻辑，精准识别 `thinking`（星云紫极光呼吸）、`researching`（雷达青激光扫描）、`coding`（翠青双峰斜切 + 写入磁头光边）、`terminal`（琥珀 `-45°` 无缝斜纹推进带）、`delegating`（协同洋红连线数据包流）、`waiting_user`（暖金信标呼吸）。
  - 任务完成（`done`）或异常（`error`）后 **`0ms` 立即熄灭全部流光**，并支持右下角 **`✦ 流光`** 浮层随时预览对比各环节效果。
- **后台终端任务全生命周期追踪**：
  - 精确匹配只追加日志中的后台 `<uuid>/task-<step>` 与后续 `SYSTEM_MESSAGE` 完成回执、`manage_task(status/kill/list)`、原生 `.system_generated/tasks/*.log` 日志以及只读 `ps` PID/CPU/内存探针；自动解析百分比与 `Epoch/Step X/Y` 进度，杜绝跨步骤日志串台。
- **真实异步跨度与全树 Token 归因**：
  - 按「派发 → `sender=<childUuid>` 回调」还原真实子代理耗时，被 `manage_subagents(kill)` / `CANCELED` 终止的子代理准确标记为 `已终止`。
- **防截断双回源 `SKILL.md` 蒸馏**：
  - 自动清洗失败重试，优先从磁盘源文件或 `transcript_full.jsonl` 回源防 `<truncated>`，识别已有 Skill 依赖；支持 **`0-Token 直接安装`** 与 **`后台零污染泛化安装`**。
- **滚动防回弹保护**：三重机制（全容器 `scrollTop` 同步快照恢复 + 菜单展开/触控板惯性期暂缓轮询重绘 + DAG 指纹无变化跳过重绘）。

## 安装（免构建即用）

仓库已包含全内联构建产物 `dist/server.cjs` 与 `dist/app.html`：

```bash
git clone https://github.com/Leo-luxy/agy-mission-control.git ~/.gemini/config/plugins/mission-control
```

在 Antigravity **Customizations → Plugins** 中启用 **`Mission Control`**，然后从右侧辅助面板 **`+`** 菜单打开即可。

## 构建与测试

```bash
npm install
npm run build   # 构建 dist/server.cjs + 全内联 dist/app.html
npm test        # 运行解析器、环节识别、后台回执收敛与 MCP 端到端测试
```

## 开源协议

[MIT](LICENSE) © [Leo-luxy](https://github.com/Leo-luxy)
