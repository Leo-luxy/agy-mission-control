import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  buildSessionDag,
  listRootSessions,
  readTerminalTaskOutput,
  resolveBrainDir,
  resolveQuotaTelemetryDir,
  resolveRootConversationId,
} from './dag_parser.mjs';
import { extractGoldenTrace, validateSkillFrontmatter } from './distiller.mjs';

const APP_URI = 'ui://mission-control/app.html';
const MIME_TYPE = 'text/html;profile=mcp-app';

function getRootDir() {
  if (typeof __dirname !== 'undefined') {
    return resolve(__dirname, '..');
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

function getAppHtmlPath() {
  if (process.env.MISSION_CONTROL_APP_HTML?.trim()) {
    return resolve(process.env.MISSION_CONTROL_APP_HTML.trim());
  }
  return join(getRootDir(), 'dist', 'app.html');
}

function resolveDataDir(argv = process.argv) {
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val && val !== '${PLUGIN_DATA}') return val;
    }
  }
  return process.env.MISSION_CONTROL_DATA_DIR?.trim() || join(homedir(), '.gemini', 'antigravity', 'mission-control-data');
}

function pickRootConvId(args, extra) {
  const candidate =
    args?.conversationId ||
    extra?._meta?.['antigravity.google/conversation_id'] ||
    process.env.MISSION_CONTROL_CONVERSATION_ID ||
    '';
  return resolveRootConversationId(candidate, resolveBrainDir());
}

function sanitizeSkillName(raw) {
  const name = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!name || name === '.' || name === '..' || name.includes('..')) {
    throw new Error('非法的 Skill 名称（仅允许小写字母、数字、连字符和下划线）。');
  }
  return name;
}

function saveSkillToDisk({ skillName, markdown, scope = 'global', workspaceRoot = '' }) {
  const check = validateSkillFrontmatter(markdown);
  if (!check.valid) {
    throw new Error(check.error);
  }
  const safeName = sanitizeSkillName(skillName);
  const baseSkillsDir =
    scope === 'workspace' && workspaceRoot && workspaceRoot.trim()
      ? join(resolve(workspaceRoot.trim()), '.agents', 'skills')
      : join(process.env.MISSION_CONTROL_GLOBAL_SKILLS_DIR?.trim() || join(homedir(), '.gemini', 'config', 'skills'));

  const targetDir = join(baseSkillsDir, safeName);
  const targetPath = join(targetDir, 'SKILL.md');
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(targetPath, markdown, 'utf-8');
  return { safeName, targetDir, targetPath, scope: scope === 'workspace' ? 'workspace' : 'global' };
}

function stripInternalDag(dag) {
  const { _fullEvents, ...safe } = dag;
  return safe;
}

async function fetchLiveRunStates(convIds = []) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!addr || !token || process.env.MISSION_CONTROL_BRAIN_DIR?.trim() || !Array.isArray(convIds) || convIds.length === 0) {
    return new Map();
  }
  const uniqueIds = [...new Set(convIds.filter(Boolean))].slice(0, 32);
  const url = `http://${addr}/product.v1.ConversationService/GetConversation`;
  const result = new Map();
  await Promise.all(
    uniqueIds.map(async (conversationId) => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': token,
          },
          body: JSON.stringify({ conversationId }),
          signal: AbortSignal.timeout(400),
        });
        if (!res.ok) return;
        const data = await res.json();
        const runState = data?.state?.runState || data?.conversation?.state?.runState;
        if (typeof runState === 'string' && runState) {
          result.set(conversationId, runState);
        }
      } catch {
        // 沙箱/端口受限或服务不可达时静默降级为纯日志推断
      }
    })
  );
  return result;
}

async function buildDagWithLiveStates(rootId, brainDir) {
  const quotaDir = resolveQuotaTelemetryDir();
  const initialDag = buildSessionDag(rootId, brainDir, quotaDir);
  if (
    !initialDag.available ||
    process.env.MISSION_CONTROL_BRAIN_DIR?.trim() ||
    !process.env.ANTIGRAVITY_LS_ADDRESS?.trim() ||
    !process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  ) {
    return initialDag;
  }
  const agentIds = (initialDag.agents || []).map((a) => a.id).filter(Boolean);
  const liveRunStates = await fetchLiveRunStates(agentIds);
  if (liveRunStates.size === 0) return initialDag;
  return buildSessionDag(rootId, brainDir, quotaDir, { liveRunStates });
}

function summarizeDag(dag) {
  if (!dag.available) {
    return 'Mission Control 已就绪，当前尚无可解析的根会话日志。';
  }
  const s = dag.summary;
  return [
    `Mission Control · 会话「${dag.title}」`,
    `代理树：${s.agentCount} 个节点 · 工具调用 ${s.eventCount} 次 · 报错重试 ${s.errorCount} 次 · 改动文件 ${s.touchedFileCount} 个`,
    `全树累计 Token：${s.totalTokens}（缓存命中读取 ${s.totalCacheReadTokens}）`,
  ].join('\n');
}

export function createMissionControlServer(dataDir = resolveDataDir()) {
  mkdirSync(dataDir, { recursive: true });
  const server = new McpServer(
    { name: 'mission-control', version: '1.0.0' },
    { capabilities: { resources: {}, tools: {} } }
  );

  server.registerResource(
    'mission-control-ui',
    APP_URI,
    {
      title: 'Mission Control 会话时光机',
      description: '多智能体会话瀑布流时序、Token 归因、爆炸半径热点与 Skill 自动蒸馏台',
      mimeType: MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const htmlPath = getAppHtmlPath();
      const html = existsSync(htmlPath)
        ? readFileSync(htmlPath, 'utf-8')
        : '<!doctype html><html><body><h3>Mission Control UI 尚未构建，请运行 npm run build。</h3></body></html>';
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      };
    }
  );

  // ========== 模型可见工具（仅 2 个） ==========

  server.registerTool(
    'mission_open',
    {
      title: '打开 Mission Control 会话时光机',
      description: '在右侧辅助面板打开多智能体会话拓扑动画与 Skill 自动蒸馏台。支持空参数调用。',
      inputSchema: {
        conversationId: z.string().optional().describe('可选：根会话 ID'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'aux_pane',
              title: 'Mission Control',
              hideFloatingComposer: true,
            },
          ],
        },
      },
    },
    async (args = {}, extra) => {
      const brainDir = resolveBrainDir();
      const rootId = pickRootConvId(args, extra);
      const dag = stripInternalDag(await buildDagWithLiveStates(rootId, brainDir));
      const sessions = listRootSessions(brainDir, 15);
      return {
        content: [{ type: 'text', text: summarizeDag(dag) }],
        structuredContent: { dag, sessions },
      };
    }
  );

  server.registerTool(
    'mission_save_skill',
    {
      title: '保存蒸馏后的标准 SKILL.md',
      description: '校验 YAML frontmatter 并将泛化后的 SKILL.md 原子写入工作区 .agents/skills/ 或全局 ~/.gemini/config/skills/。',
      inputSchema: {
        skillName: z.string().min(1).max(64).describe('Skill 目录名（小写英文/数字/连字符）'),
        markdown: z.string().min(20).describe('完整 SKILL.md 内容（必须含 YAML frontmatter name 与 description）'),
        scope: z.enum(['global', 'workspace']).default('global').describe('安装位置：global 或 workspace'),
        workspaceRoot: z.string().optional().describe('当 scope=workspace 时必传目标工作区绝对路径'),
      },
      _meta: { ui: { resourceUri: APP_URI } },
    },
    async (args) => {
      try {
        const saved = saveSkillToDisk(args);
        return {
          content: [{ type: 'text', text: `✅ Skill「${saved.safeName}」已安装至 ${saved.targetPath}` }],
          structuredContent: { ok: true, saved },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `保存 Skill 失败：${err?.message || String(err)}` }],
        };
      }
    }
  );

  // ========== 前端专属隐藏工具（visibility: ['app']） ==========

  server.registerTool(
    'app_list_sessions',
    {
      title: '列出最近根会话',
      inputSchema: { limit: z.number().int().min(1).max(40).optional() },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ limit = 15 } = {}) => {
      const sessions = listRootSessions(resolveBrainDir(), limit);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { sessions } };
    }
  );

  server.registerTool(
    'app_get_session_dag',
    {
      title: '读取指定根会话的多代理 DAG',
      inputSchema: { conversationId: z.string().optional() },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}, extra) => {
      const brainDir = resolveBrainDir();
      const rootId = pickRootConvId(args, extra);
      const dag = stripInternalDag(await buildDagWithLiveStates(rootId, brainDir));
      const sessions = listRootSessions(brainDir, 15);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { dag, sessions } };
    }
  );

  server.registerTool(
    'app_extract_golden_trace',
    {
      title: '0-Token 提取黄金成功轨迹与 SKILL.md 草稿',
      inputSchema: {
        conversationId: z.string().optional(),
        turnNumbers: z.array(z.number().int()).optional(),
        agentIds: z.array(z.string()).optional(),
        workspaceRoot: z.string().optional(),
        skillName: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}, extra) => {
      const rootId = pickRootConvId(args, extra);
      const trace = extractGoldenTrace({
        rootId,
        brainDir: resolveBrainDir(),
        turnNumbers: args.turnNumbers || [],
        agentIds: args.agentIds || [],
        workspaceRoot: args.workspaceRoot || '',
        skillName: args.skillName || '',
      });
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { trace } };
    }
  );

  server.registerTool(
    'app_get_terminal_output',
    {
      title: '按需读取后台终端任务实时输出尾部',
      inputSchema: {
        agentId: z.string().min(1),
        stepIndex: z.number().int().optional(),
        taskId: z.string().optional(),
        tailLines: z.number().int().min(5).max(120).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ agentId, stepIndex, taskId = '', tailLines = 40 }) => {
      const out = readTerminalTaskOutput({
        brainDir: resolveBrainDir(),
        agentId,
        stepIndex,
        taskId,
        tailLines,
      });
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: out };
    }
  );

  server.registerTool(
    'app_save_draft_skill',
    {
      title: '0-Token 直接保存草稿 SKILL.md',
      inputSchema: {
        skillName: z.string().min(1).max(64),
        markdown: z.string().min(20),
        scope: z.enum(['global', 'workspace']).default('global'),
        workspaceRoot: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      try {
        const saved = saveSkillToDisk(args);
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true, saved } };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `保存失败：${err?.message || String(err)}` }],
        };
      }
    }
  );

  return server;
}

const isEntrypoint =
  process.argv[1] && (process.argv[1].endsWith('server.cjs') || process.argv[1].endsWith('server.mjs'));

if (isEntrypoint) {
  const server = createMissionControlServer();
  const transport = new StdioServerTransport();
  server.connect(transport).catch((err) => {
    console.error('[mission-control] fatal:', err);
    process.exit(1);
  });
}
