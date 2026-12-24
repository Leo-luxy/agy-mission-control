<div align="center">

<img src="docs/images/banner.svg" alt="Mission Control for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-4f46e5.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/MCP%20App-Zero%20API%20Cost-0ea5e9.svg" alt="MCP App Zero API Cost" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
  <a href="https://www.bilibili.com/video/BV1PoUpzVEKa/"><img src="https://img.shields.io/badge/Bilibili-4K%20Demo%20Video-fb7299.svg" alt="Bilibili 4K Demo Video" /></a>
  <a href="https://www.agensi.io/r/LEOLU?to=/skills/workflow-skill-distiller-session-logs-to-clean-skill-md&utm_source=github"><img src="https://img.shields.io/badge/Agensi-Cross--Agent%20SKILL.md-7c3aed.svg" alt="Agensi Cross-Agent SKILL.md" /></a>
  <a href="https://m8ven.ai/mcp/leo-luxy-agy-mission-control-feywft?s=readme"><img src="https://m8ven.ai/badge/mcp/leo-luxy-agy-mission-control-feywft?v=9c74a0468d6ed280e7e6837b5a2d1ec1" alt="M8ven Score" /></a>
</p>

<p>
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a> · <a href="https://www.bilibili.com/video/BV1PoUpzVEKa/">Bilibili 4K Video</a> · <a href="https://leo-luxy.github.io/plugins/?tab=agy-mission-control">Live Interactive Demo</a>
</p>

</div>

**Mission Control** is a native **Google Antigravity 2.0 MCP App** (`@modelcontextprotocol/ext-apps`) that parses local `transcript.jsonl` logs at **zero external API cost**. It stitches multi-level parent/child subagent DAGs across brain directories, renders distinct phase-specific animations with instant `0ms` stillness on completion, tracks live background terminal progress, and distills clean, retry-free workflows into standard `SKILL.md` skills.

> **Using Claude Code, Cursor, Codex CLI, Copilot, or Gemini CLI?** Get the standalone cross-agent `SKILL.md` edition (**Workflow Skill Distiller: Session Logs to Clean SKILL.md**) on Agensi: **[Install Skill](https://www.agensi.io/r/LEOLU?to=/skills/workflow-skill-distiller-session-logs-to-clean-skill-md&utm_source=github)** · **[All Skills (agensi.io/r/LEOLU)](https://www.agensi.io/r/LEOLU?to=/creators/leo-lu&utm_source=github)**

---

## Sidebar Preview

<div align="center">

**Light Mode · Multi-Agent Cluster Topology & Live Background Terminal Progress**
<img src="docs/images/topology-terminal-light.png" alt="Mission Control Topology & Terminal Progress" width="820" />

**Light Mode · 6-Stage Shimmer Legend & Timeline Waterfall**
<img src="docs/images/shimmer-timeline-light.png" alt="Mission Control Shimmer Legend & Timeline" width="820" />

**Dark Mode · Retry-Free `SKILL.md` Distiller & Dependency Detection**
<img src="docs/images/distiller-dark.png" alt="Mission Control Dark SKILL.md Distiller" width="820" />

</div>

---

## Key Features

- **Dominant Multi-Agent Cluster Canvas &amp; Hairline Tree**:
  - Zoomable, pannable dot-grid topology canvas with smooth layout tweening and settled-node folding, plus a compact elbow-line tree toggle.
  - Compact collapsible, drag-resizable bottom drawer (`>_ 终端` / `时序` / `文件` / `蒸馏`) that keeps the agent cluster as the visual focus.
- **Deterministic 8-State Phase Machine &amp; Distinct Shimmers**:
  - Accurately classifies `thinking`, `researching`, `coding`, `terminal`, `delegating`, `waiting_user`, `done`, and `error` straight from `transcript.jsonl` (zero stale `ageMs < 45s` ghost shimmers).
  - Each active phase carries its own color, shimmer geometry, dot pulse, and SVG edge flow (`✦ 流光` preview legend included).
  - Completed (`done`) and failed (`error`) nodes extinguish **immediately (`0ms`)** with zero lingering animations.
- **Live Background Terminal Task Tracking**:
  - Reconciles append-only `RUNNING` background `run_command` entries against completion `SYSTEM_MESSAGE` receipts (`<uuid>/task-<step>`), `manage_task(status/kill/list)`, native `.system_generated/tasks/*.log`, and optional read-only `ps` PID/CPU/memory probes.
  - Parses stdout progress (`%`, `Epoch/Step X/Y`) with live elapsed timers and expandable tail logs.
- **Real Async Subagent Duration &amp; Token Attribution**:
  - Tracks `invoke_subagent` from dispatch to `sender=<childUuid>` callback (and cleanly marks killed/canceled subagents as `已终止`).
  - Aggregates token usage and cache-read share across the entire agent tree.
- **Dual-Source `SKILL.md` Distiller**:
  - Strips failed retries automatically, recovers truncated `write_file` payloads from disk or `transcript_full.jsonl`, detects existing Skill dependencies, and installs either via **0-Token direct write** or **isolated background generalization** (`mission_save_skill`).
- **Scroll-Stable UI**: Saves and restores scroll positions across polling updates and defers destructive re-renders while dropdown menus are open or trackpad scrolling is active.

---

## Installation

Pre-built self-contained bundles (`dist/server.cjs` and `dist/app.html`) are committed for zero-dependency setup:

```bash
git clone https://github.com/Leo-luxy/agy-mission-control.git ~/.gemini/config/plugins/mission-control
```

Enable **`Mission Control`** under **Customizations → Plugins**, then open **Mission Control** from the Auxiliary Pane **`+`** menu.

---

## Development &amp; Testing

```bash
npm install
npm run build   # Builds dist/server.cjs + self-contained dist/app.html
npm test        # Runs parser, phase, terminal reconciliation & MCP e2e tests
```

## License

[MIT](LICENSE) © [Leo-luxy](https://github.com/Leo-luxy)
