/**
 * Mission Control 多级会话树解析器（Session DAG Stitcher v3）
 *
 * 新增：
 * - 修复跨目录通用子目录重名（如 agy-paper-arena/ui/styles.css）与步骤缓存输出名（步骤输出缓存 #165）
 * - 放宽 run_command toolSummary 截断至 180 字符，交由 CSS ellipsis 自适应宽度
 * - 终端与后台任务全生命周期追踪（in_flight 前台执行 / WaitMsBeforeAsync 后台异步 / IsDaemon 守护 / schedule 定时）
 * - stdout 进度解析（百分比 & Epoch/Step/Batch X/Y）与可选只读 ps 进程探针（PID/CPU/内存）
 * - 代理节点挂载 activeTaskLabel 供主拓扑画布直接展示正在执行的终端进度
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const CONV_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const SENDER_RE = /sender=([0-9a-fA-F-]{8,64})/;
const CHILD_CONV_RE = /(?:"conversationId"\s*:\s*"|conversationId\s*[:=]\s*["']?)([0-9a-fA-F-]{8,64})/i;
const CHILD_LOG_RE = /(?:"logAbsoluteUri"\s*:\s*"|logAbsoluteUri\s*[:=]\s*["']?)file:\/\/([^\s"']+)/i;
const CREATED_AT_LINE_RE = /Created At:\s*([0-9T:+\-.Z]+)/;
const COMPLETED_AT_LINE_RE = /Completed At:\s*([0-9T:+\-.Z]+)/;
const EXIT_CODE_RE = /Command exited with code\s+(-?\d+)/i;
const STEP_OUTPUT_PATH_RE = /\.system_generated\/steps\/(\d+)\/output\.txt$/;
const TASK_ID_RE = /(?:task[_\s-]*id|TaskId)["']?\s*[:=]?\s*["']?([a-zA-Z0-9._/-]{2,120})/i;
const BACKGROUND_HINT_RE = /(?:still running|running in the background|background task|task id|TaskId|daemon)/i;
const FILE_URI_RE = /file:\/\/(\/[^\s"'<>]+)/g;
const DURATION_TEXT_RE = /Duration:\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(\d+(?:\.\d+)?)s/i;
const ACTIVE_PHASE_PRIORITY = ['waiting_user', 'terminal', 'coding', 'researching', 'thinking', 'delegating'];
const THINKING_STALE_MS = 10 * 60_000;
const MTIME_MAX_SKEW_MS = 30 * 60_000;
const NON_CALLBACK_SYS_RE = /(?:\bstill running\b|BROWSER_HOST_FACTS)/i;
const CHILD_SCAN_WINDOW_MS = 48 * 3600_000;

export const PHASE_META = {
  thinking: { state: 'running', label: '思考规划', shortLabel: '思考' },
  researching: { state: 'running', label: '调研检索', shortLabel: '调研' },
  coding: { state: 'running', label: '编码写入', shortLabel: '编码' },
  terminal: { state: 'running', label: '终端执行', shortLabel: '终端' },
  delegating: { state: 'running', label: '派发协同', shortLabel: '协同' },
  waiting_user: { state: 'running', label: '等待确认', shortLabel: '待确认' },
  done: { state: 'done', label: '已完成', shortLabel: '完成' },
  error: { state: 'error', label: '执行异常', shortLabel: '异常' },
};
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const GENERIC_DIRS = new Set([
  'src', 'ui', 'dist', 'tests', 'test', 'scripts', 'lib',
  'components', 'assets', 'rules', 'skills', 'logs', 'sidecars',
]);

export function resolveAppDataDir() {
  return process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || join(homedir(), '.gemini', 'antigravity');
}

export function resolveBrainDir() {
  if (process.env.MISSION_CONTROL_BRAIN_DIR?.trim()) {
    return process.env.MISSION_CONTROL_BRAIN_DIR.trim();
  }
  return join(resolveAppDataDir(), 'brain');
}

export function resolveQuotaTelemetryDir() {
  if (process.env.MISSION_CONTROL_QUOTA_DIR?.trim()) {
    return process.env.MISSION_CONTROL_QUOTA_DIR.trim();
  }
  return join(resolveAppDataDir(), 'sidecar_data', 'quota-monitor', 'quota_card', 'data', 'telemetry');
}

export function extractCleanUserPrompt(rawContent) {
  const text = String(rawContent || '');
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]) {
    return reqMatch[1].replace(/\s+/g, ' ').trim();
  }
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/<ORCHESTRATOR>[\s\S]*?<\/ORCHESTRATOR>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatModelBadge(slug) {
  const s = String(slug || '').trim();
  if (!s) return '';
  const tierMap = { low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max' };
  const cleaned = s.replace(/-tiered$/i, '');
  let tier = '';
  let base = cleaned;
  const tm = cleaned.match(/[-_](low|medium|high|xhigh|max)$/i);
  if (tm) {
    tier = tierMap[tm[1].toLowerCase()] || tm[1];
    base = cleaned.slice(0, tm.index);
  }
  const lower = base.toLowerCase();
  let family = '';
  if (lower.includes('carbon')) family = 'Carbon';
  else if (lower.includes('helium')) family = 'Helium';
  else if (lower.includes('hydrogen')) family = 'Hydrogen';
  else if (lower.includes('neon')) family = 'Neon';
  else if (lower.includes('argon')) family = 'Argon';
  else if (lower.includes('opus')) family = 'Opus';
  else if (lower.includes('sonnet')) family = 'Sonnet';
  else if (lower.includes('haiku')) family = 'Haiku';
  else if (lower.includes('flash')) family = 'Flash';
  else if (lower.includes('pro')) family = 'Pro';
  else family = base.split(/[-_]/).filter(Boolean).slice(-1)[0] || base;
  return tier ? `${family} ${tier}` : family;
}

/**
 * 路径消歧：
 * - 步骤缓存输出转为「步骤输出缓存 #165」
 * - 通用子目录（src/ui/dist/...）向上多取一级项目名，如「agy-paper-arena/ui/styles.css」
 */
export function shortDisambiguatedPath(rawPath) {
  const p = String(rawPath || '').trim().replace(/\/+$/, '');
  if (!p) return '';
  const stepMatch = p.match(STEP_OUTPUT_PATH_RE);
  if (stepMatch) {
    return `步骤输出缓存 #${stepMatch[1]}`;
  }
  const file = basename(p);
  const dir1 = dirname(p);
  const parent1 = basename(dir1);
  if (!parent1 || parent1 === '.' || parent1 === '/' || parent1 === file) return file;
  if (GENERIC_DIRS.has(parent1.toLowerCase())) {
    const dir2 = dirname(dir1);
    const parent2 = basename(dir2);
    if (parent2 && parent2 !== '.' && parent2 !== '/' && !GENERIC_DIRS.has(parent2.toLowerCase())) {
      return `${parent2}/${parent1}/${file}`;
    }
    const dir3 = dirname(dir2);
    const parent3 = basename(dir3);
    if (parent3 && parent3 !== '.' && parent3 !== '/') {
      return `${parent3}/${parent1}/${file}`;
    }
  }
  return `${parent1}/${file}`;
}

export function unwrapToolArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null' ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return trimmed.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
      return val;
    }
  }
  return val;
}

export function unwrapToolArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    out[k] = unwrapToolArgValue(v);
  }
  return out;
}

/**
 * 解析终端 stdout 文本中的实时进度（百分比 / Epoch X/Y）与干净尾部日志。
 */
export function parseTerminalProgress(rawOutput, tailLines = 18) {
  const cleaned = String(rawOutput || '').replace(ANSI_RE, '');
  const segments = cleaned
    .split(/\r\n|\r|\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  let progressPct = null;
  let progressLabel = '';

  const tailSlice = segments.slice(-Math.max(1, tailLines));
  // 倒序查找最新有效的百分比或 Epoch/Step 进度
  for (let i = segments.length - 1; i >= Math.max(0, segments.length - 40); i--) {
    const line = segments[i];
    if (progressLabel === '') {
      const ratioMatch = line.match(
        /\b((?:epoch|step|batch|iter|iteration|phase|chunk|stage|task)s?\s*[:#]?\s*(\d+)\s*\/\s*(\d+))/i
      ) || line.match(/\[(\d+)\s*\/\s*(\d+)\]/);
      if (ratioMatch) {
        if (ratioMatch.length >= 4) {
          const cur = Number(ratioMatch[2]);
          const total = Number(ratioMatch[3]);
          if (total > 0 && cur >= 0 && cur <= total) {
            progressLabel = ratioMatch[1].replace(/\s+/g, ' ').trim();
            if (progressPct === null) {
              progressPct = Math.round((cur / total) * 100);
            }
          }
        } else {
          const cur = Number(ratioMatch[1]);
          const total = Number(ratioMatch[2]);
          if (total > 0 && cur >= 0 && cur <= total) {
            progressLabel = `${cur}/${total}`;
            if (progressPct === null) {
              progressPct = Math.round((cur / total) * 100);
            }
          }
        }
      }
    }
    if (progressPct === null) {
      const pctMatch = line.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
      if (pctMatch) {
        const val = Number(pctMatch[1]);
        if (Number.isFinite(val) && val >= 0 && val <= 100) {
          progressPct = Math.round(val);
        }
      }
    }
    if (progressPct !== null && progressLabel !== '') break;
  }

  return {
    progressPct,
    progressLabel: progressLabel || (progressPct !== null ? `${progressPct}%` : ''),
    lastOutputLine: segments.length > 0 ? segments[segments.length - 1].trim().slice(0, 140) : '',
    outputTail: tailSlice.join('\n'),
  };
}

function readTranscriptRows(logPath) {
  if (!existsSync(logPath)) return [];
  try {
    const raw = readFileSync(logPath, 'utf-8');
    const rows = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        obj.__lineNo = i;
        rows.push(obj);
      } catch {
        // 忽略损坏行
      }
    }
    return rows;
  } catch {
    return [];
  }
}

export function readFullTranscriptRow(brainDir, convId, lineNo) {
  const fullPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (!existsSync(fullPath)) return null;
  try {
    const lines = readFileSync(fullPath, 'utf-8').split(/\r?\n/);
    const target = lines[lineNo];
    if (!target || !target.trim()) return null;
    return JSON.parse(target);
  } catch {
    return null;
  }
}

function readStepOutputTail(outputPath, maxBytes = 64 * 1024) {
  if (!outputPath || !existsSync(outputPath)) return '';
  try {
    const st = statSync(outputPath);
    if (!st.isFile()) return '';
    const raw = readFileSync(outputPath, 'utf-8');
    return raw.length > maxBytes ? raw.slice(-maxBytes) : raw;
  } catch {
    return '';
  }
}

function extractFileUriPath(text) {
  const s = String(text || '');
  FILE_URI_RE.lastIndex = 0;
  let m;
  while ((m = FILE_URI_RE.exec(s)) !== null) {
    try {
      const decoded = decodeURIComponent(m[1].replace(/[.,;:"')\]}>]+$/, ''));
      if (decoded && existsSync(decoded)) return decoded;
    } catch {
      // 忽略非法编码 URI
    }
  }
  return '';
}

function extractCommandOutputSection(text) {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  const marker = raw.match(/Command output:\s*\r?\n([\s\S]*)$/i);
  if (marker && marker[1].trim()) return marker[1];
  const lines = raw.split(/\r?\n/).filter((line) => {
    const t = line.trim();
    if (!t) return false;
    if (/^(?:Created At|Completed At|Tool is running as a background task|Task Description|Task|Status|Log|Last progress|Command exited with code|Duration|Wait cancelled):/i.test(t)) return false;
    if (/^Tool is running as a background task/i.test(t)) return false;
    if (/^The tool's output was truncated/i.test(t)) return false;
    return true;
  });
  return lines.join('\n');
}

function parseDurationFromText(text) {
  const m = String(text || '').match(DURATION_TEXT_RE);
  if (!m) return null;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const sec = Number(m[3] || 0);
  const total = Math.round(((h * 3600) + (min * 60) + sec) * 1000);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function resolveTaskLogPath(brainDir, agentId, taskId, genStepIdx) {
  if (!agentId || !CONV_ID_RE.test(agentId)) return '';
  const fileBase = taskId ? basename(String(taskId)) : Number.isFinite(Number(genStepIdx)) ? `task-${Math.floor(Number(genStepIdx))}` : '';
  if (!fileBase) return '';
  const candidates = [
    join(brainDir, agentId, '.system_generated', 'tasks', fileBase.endsWith('.log') ? fileBase : `${fileBase}.log`),
  ];
  if (Number.isFinite(Number(genStepIdx))) {
    const byStep = join(brainDir, agentId, '.system_generated', 'tasks', `task-${Math.floor(Number(genStepIdx))}.log`);
    if (!candidates.includes(byStep)) candidates.push(byStep);
  }
  for (const p of candidates) {
    try {
      if (existsSync(p) && statSync(p).size > 0) return p;
    } catch {
      // 忽略
    }
  }
  return '';
}

function resolveTerminalOutput({ brainDir, agentId, stepIndex, taskId = '', genText = '', completionText = '' }) {
  // 1. 原生后台任务日志 .system_generated/tasks/task-<step>.log
  const taskLog = resolveTaskLogPath(brainDir, agentId, taskId, stepIndex);
  if (taskLog) {
    return { text: readStepOutputTail(taskLog), source: taskLog, hasFile: true };
  }
  // 2. 完成回执 SYSTEM_MESSAGE 或 genText 内显式给出的 file:///... 日志文件
  const uriFromCompletion = extractFileUriPath(completionText);
  if (uriFromCompletion) {
    return { text: readStepOutputTail(uriFromCompletion), source: uriFromCompletion, hasFile: true };
  }
  const uriFromGen = extractFileUriPath(genText);
  if (uriFromGen) {
    return { text: readStepOutputTail(uriFromGen), source: uriFromGen, hasFile: true };
  }
  // 3. 当前命令自身对应的 steps/<stepIndex>/output.txt
  if (agentId && CONV_ID_RE.test(agentId) && Number.isFinite(Number(stepIndex))) {
    const stepOut = join(brainDir, agentId, '.system_generated', 'steps', String(Math.floor(Number(stepIndex))), 'output.txt');
    if (existsSync(stepOut)) {
      return { text: readStepOutputTail(stepOut), source: stepOut, hasFile: true };
    }
  }
  // 4. 完成回执或工具输出中的 Command output 段落（过滤元信息头）
  const cleanCompletion = extractCommandOutputSection(completionText);
  if (cleanCompletion) {
    return { text: cleanCompletion, source: 'system_message', hasFile: false };
  }
  return { text: extractCommandOutputSection(genText), source: 'transcript', hasFile: false };
}

/**
 * 读取指定终端任务的完整尾部日志（供前端按需拉取）。
 * 严禁跨步骤乱抓无关 output.txt，严格按任务自身日志路径回源。
 */
export function readTerminalTaskOutput({ brainDir = resolveBrainDir(), agentId, stepIndex, taskId = '', tailLines = 40 }) {
  if (!agentId || !CONV_ID_RE.test(agentId)) {
    return { ok: false, outputTail: '', progressPct: null, progressLabel: '', lastOutputLine: '' };
  }
  let completionText = '';
  let genText = '';
  const logPath = join(brainDir, agentId, '.system_generated', 'logs', 'transcript.jsonl');
  const rows = readTranscriptRows(logPath);
  if (Number.isFinite(Number(stepIndex))) {
    const gen = rows.find((r) => Number(r.step_index) === Number(stepIndex) && r.type === 'GENERIC');
    if (gen) {
      const full = readFullTranscriptRow(brainDir, agentId, gen.__lineNo);
      genText = String(full?.content || gen.content || '');
    }
  }
  const matchTaskId = taskId || (Number.isFinite(Number(stepIndex)) ? `${agentId}/task-${Math.floor(Number(stepIndex))}` : '');
  if (matchTaskId) {
    const sys = rows.find(
      (r) =>
        r.type === 'SYSTEM_MESSAGE' &&
        typeof r.content === 'string' &&
        r.content.includes(matchTaskId) &&
        !/\bstill running\b/i.test(r.content) &&
        /(?:finished with result|has already finished|completed|exited with code)/i.test(r.content)
    );
    if (sys) {
      const fullSys = readFullTranscriptRow(brainDir, agentId, sys.__lineNo);
      completionText = String(fullSys?.content || sys.content || '');
    }
  }
  const resolved = resolveTerminalOutput({ brainDir, agentId, stepIndex, taskId: matchTaskId, genText, completionText });
  const parsed = parseTerminalProgress(resolved.text, tailLines);
  return { ok: true, source: resolved.source, ...parsed };
}

function isRootRows(rows) {
  return rows.some((r) => Number(r?.step_index) === 0 && r?.type === 'USER_INPUT');
}

function extractParentSender(rows) {
  for (const r of rows.slice(0, 16)) {
    if (r?.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
      const m = r.content.match(SENDER_RE);
      if (m && m[1]) return m[1];
    }
  }
  return '';
}

export function resolveRootConversationId(candidateId, brainDir = resolveBrainDir()) {
  let cur = typeof candidateId === 'string' ? candidateId.trim() : '';
  if (cur && CONV_ID_RE.test(cur)) {
    const visited = new Set();
    for (let depth = 0; depth < 8; depth++) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const logPath = join(brainDir, cur, '.system_generated', 'logs', 'transcript.jsonl');
      const rows = readTranscriptRows(logPath).slice(0, 16);
      if (rows.length === 0) return cur;
      if (isRootRows(rows)) return cur;
      const parent = extractParentSender(rows);
      if (!parent || !CONV_ID_RE.test(parent)) return cur;
      cur = parent;
    }
    return cur;
  }
  const roots = listRootSessions(brainDir, 1);
  return roots[0]?.id || 'default';
}

function extractUserTitle(rows) {
  const firstUser = rows.find((r) => r?.type === 'USER_INPUT' && typeof r.content === 'string');
  if (!firstUser) return '未命名会话';
  const cleaned = extractCleanUserPrompt(firstUser.content);
  return cleaned.slice(0, 54) || '未命名会话';
}

export function listRootSessions(brainDir = resolveBrainDir(), limit = 20) {
  if (!existsSync(brainDir)) return [];
  const entries = readdirSync(brainDir, { withFileTypes: true });
  const raw = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !CONV_ID_RE.test(ent.name)) continue;
    const logPath = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(logPath)) continue;
    try {
      const st = statSync(logPath);
      raw.push({ id: ent.name, logPath, mtimeMs: st.mtimeMs, sizeBytes: st.size });
    } catch {
      // 忽略
    }
  }
  raw.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const roots = [];
  for (const item of raw) {
    if (roots.length >= limit) break;
    const head = readTranscriptRows(item.logPath).slice(0, 8);
    if (!isRootRows(head)) continue;
    roots.push({
      id: item.id,
      title: extractUserTitle(head),
      updatedAt: new Date(item.mtimeMs).toISOString(),
      sizeBytes: item.sizeBytes,
    });
  }
  return roots;
}

function parseGenericTiming(content, fallbackStartMs) {
  let startMs = fallbackStartMs;
  let endMs = fallbackStartMs;
  const text = String(content || '');
  const c = text.match(CREATED_AT_LINE_RE);
  const e = text.match(COMPLETED_AT_LINE_RE);
  if (c) {
    const parsed = Date.parse(c[1]);
    if (Number.isFinite(parsed)) startMs = parsed;
  }
  if (e) {
    const parsed = Date.parse(e[1]);
    if (Number.isFinite(parsed)) endMs = parsed;
  }
  return { startMs, endMs, durationMs: Math.max(0, endMs - startMs) };
}

function loadQuotaHookMs(quotaDir, convId) {
  if (!quotaDir || !existsSync(quotaDir)) return 0;
  const p = join(quotaDir, `${convId}.jsonl`);
  if (!existsSync(p)) return 0;
  try {
    let total = 0;
    for (const line of readFileSync(p, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      const elapsed = Number(obj.elapsedMs ?? obj.durationMs ?? 0);
      if (Number.isFinite(elapsed) && elapsed > 0) total += elapsed;
    }
    return total;
  } catch {
    return 0;
  }
}

export function classifyToolCategory(name) {
  switch (name) {
    case 'read_file':
    case 'read_resource':
    case 'list_resources':
      return 'read';
    case 'search_web':
    case 'tavily_search':
    case 'tavily_extract':
    case 'tavily_crawl':
      return 'web';
    case 'search_marketplace':
    case 'grep_search':
    case 'find_by_name':
    case 'list_dir':
      return 'search';
    case 'write_file':
    case 'edit_file':
      return 'edit';
    case 'run_command':
    case 'manage_task':
      return 'command';
    case 'invoke_subagent':
      return 'subagent';
    case 'exit_plan_mode':
    case 'enter_plan_mode':
    case 'ask_question':
    case 'schedule':
      return 'plan';
    case 'call_mcp_tool':
      return 'mcp';
    default:
      return 'tool';
  }
}

function buildToolSummary(name, args) {
  if (name === 'read_file') return shortDisambiguatedPath(args.Path);
  if (name === 'write_file') return `新建 ${shortDisambiguatedPath(args.Path)}`;
  if (name === 'edit_file') return `修改 ${shortDisambiguatedPath(args.Path)}`;
  if (name === 'run_command') {
    return String(args.toolSummary || args.CommandLine || '执行终端命令').replace(/\s+/g, ' ').trim().slice(0, 180);
  }
  if (name === 'invoke_subagent') return `${args.Role || args.TypeName || 'Subagent'}`;
  if (name === 'search_web' || name === 'tavily_search') return `检索 ${String(args.query || '').slice(0, 80)}`;
  if (name === 'search_marketplace') {
    const q = Array.isArray(args.queries) ? args.queries.join(' / ') : String(args.queries || '');
    return `市场搜索 ${q.slice(0, 64)}`;
  }
  if (name === 'exit_plan_mode') return '确定实施方案并开始执行';
  if (name === 'enter_plan_mode') return `切换回规划：${String(args.reason || '').slice(0, 64)}`;
  if (name === 'manage_task') return `任务管理 · ${args.Action || ''} ${args.TaskId || ''}`.trim();
  if (name === 'schedule') return `定时任务 · ${String(args.Prompt || '').slice(0, 48)}`;
  if (name === 'call_mcp_tool') return `${args.ServerName || 'mcp'} · ${args.ToolName || ''}`;
  return String(args.toolSummary || name || '').slice(0, 90);
}

const META_STATE_TOOLS = new Set(['update_focus', 'update_steps']);

function classifyPhaseFromToolCalls(calls) {
  const active = (Array.isArray(calls) ? calls : []).filter((c) => c && !META_STATE_TOOLS.has(c.name));
  if (active.length === 0) return 'thinking';
  const names = active.map((c) => String(c.name || ''));
  if (names.includes('ask_question')) return 'waiting_user';
  if (names.some((n) => n === 'run_command' || n === 'manage_task')) return 'terminal';
  if (names.some((n) => n === 'write_file' || n === 'edit_file')) return 'coding';
  if (names.some((n) => n === 'invoke_subagent' || n === 'send_message' || n === 'swarm' || n === 'run_workflow' || n === 'manage_subagents')) {
    return 'delegating';
  }
  if (
    names.some(
      (n) =>
        n === 'read_file' ||
        n === 'search_web' ||
        n === 'search_marketplace' ||
        n === 'list_resources' ||
        n === 'read_resource' ||
        n === 'grep_search' ||
        n === 'find_by_name' ||
        n === 'list_dir' ||
        n.startsWith('tavily_')
    )
  ) {
    return 'researching';
  }
  for (const c of active) {
    if (c.name === 'call_mcp_tool') {
      const args = unwrapToolArgs(c.args);
      const tName = String(args.ToolName || '');
      return /search|extract|crawl|map|research|query|resolve|docs|get_|list_|preflight|status|open|state/i.test(tName)
        ? 'researching'
        : 'coding';
    }
  }
  if (names.some((n) => n === 'exit_plan_mode' || n === 'enter_plan_mode' || n === 'schedule')) return 'thinking';
  if (names.some((n) => /read|list|get|search|query|find|fetch|inspect/i.test(n))) return 'researching';
  return 'coding';
}

function phaseResult(phase) {
  const meta = PHASE_META[phase] || PHASE_META.done;
  return {
    phase: PHASE_META[phase] ? phase : 'done',
    state: meta.state,
    phaseLabel: meta.label,
    phaseShortLabel: meta.shortLabel,
  };
}

function hasRunningDescendant(node) {
  for (const ch of node?.children || []) {
    if (ch.state === 'running' || hasRunningSubtree(ch)) return true;
  }
  return false;
}

function hasRunningSubtree(node) {
  if (!node) return false;
  if (node.state === 'running') return true;
  if ((node.terminalTasks || []).some((t) => t.state === 'running' && t.mode !== 'daemon')) return true;
  return hasRunningDescendant(node);
}

function collectRunningLeafRoles(node, out = []) {
  for (const ch of node?.children || []) {
    const childRunningLeaves = [];
    collectRunningLeafRoles(ch, childRunningLeaves);
    if (childRunningLeaves.length > 0) {
      out.push(...childRunningLeaves);
    } else if (ch.state === 'running') {
      out.push(ch.role || ch.id.slice(0, 6));
    }
  }
  return out;
}

function formatDelegatingLabel(node) {
  const roles = collectRunningLeafRoles(node);
  if (roles.length === 0) {
    const direct = (node?.children || []).filter((c) => c.state === 'running').map((c) => c.role || c.id.slice(0, 6));
    if (direct.length === 0) return '';
    return `等待 ${direct.length} 个子代理 · ${direct[0]}`;
  }
  return `等待 ${roles.length} 个子代理 · ${roles[0]}`;
}

function readTranscriptHeadRows(logPath, maxRows = 16) {
  if (!existsSync(logPath)) return [];
  try {
    const raw = readFileSync(logPath, 'utf-8');
    const rows = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length && rows.length < maxRows; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        obj.__lineNo = i;
        rows.push(obj);
      } catch {
        // 忽略损坏行
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function buildChildIndexByParent(brainDir, minMtimeMs = Date.now() - CHILD_SCAN_WINDOW_MS) {
  const index = new Map();
  if (!brainDir || !existsSync(brainDir)) return index;
  let entries = [];
  try {
    entries = readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return index;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || !CONV_ID_RE.test(ent.name)) continue;
    const logPath = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(logPath)) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(logPath).mtimeMs;
    } catch {
      continue;
    }
    if (Number.isFinite(minMtimeMs) && mtimeMs < minMtimeMs) continue;
    const head = readTranscriptHeadRows(logPath, 16);
    if (head.length === 0 || isRootRows(head)) continue;
    const parentId = extractParentSender(head);
    if (!parentId || !CONV_ID_RE.test(parentId)) continue;
    const firstSys = head.find((r) => r?.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string');
    const firstUser = head.find((r) => r?.type === 'USER_INPUT' && typeof r.content === 'string');
    const entry = {
      childId: ent.name,
      mtimeMs,
      firstUserOrSysText: String(firstUser?.content || firstSys?.content || ''),
    };
    const arr = index.get(parentId) || [];
    arr.push(entry);
    index.set(parentId, arr);
  }
  return index;
}

function createPlaceholderRunningChild({ childId, parentId, role, depth, dispatchMs }) {
  const safeDispatchMs = Number.isFinite(dispatchMs) && dispatchMs > 0 ? dispatchMs : Date.now();
  return {
    id: childId,
    parentId,
    role: role || `Subagent (${childId.slice(0, 6)})`,
    depth,
    models: [],
    cleanModelLabel: '',
    latestFocus: '正在启动并初始化上下文…',
    activeTaskLabel: '',
    assistantTail: '',
    lastActionLabel: '启动中',
    state: 'running',
    phase: 'thinking',
    phaseLabel: PHASE_META.thinking.label,
    phaseShortLabel: PHASE_META.thinking.shortLabel,
    firstStepMs: safeDispatchMs,
    lastStepMs: safeDispatchMs,
    lastActivityMs: safeDispatchMs,
    wallMs: Math.max(0, Date.now() - safeDispatchMs),
    quotaElapsedMs: 0,
    tokens: { input: 0, cacheRead: 0, output: 0, total: 0 },
    retryCount: 0,
    unresolvedErrorCount: 0,
    errorCount: 0,
    events: [],
    terminalTasks: [],
    children: [],
  };
}

/**
 * 确定性 8 态环节检测机（彻底废除 ageMs < 45_000 猜测规则，精准识别多级协同与二次唤醒）。
 */
export function detectAgentPhase({
  rows = [],
  depth = 0,
  parentId = null,
  lastStepMs = NaN,
  lastActivityMs = NaN,
  unresolvedErrorCount = 0,
  hasActiveNonDaemonTerm = false,
  hasRunningChildren = false,
  parentReceivedCallback = false,
  backgroundedCallKeys = new Set(),
  nowMs = Date.now(),
}) {
  if (depth > 0 && parentReceivedCallback) {
    return phaseResult(unresolvedErrorCount > 0 ? 'error' : 'done');
  }
  const safeRows = Array.isArray(rows) ? rows : [];
  const lastRow = safeRows[safeRows.length - 1];
  if (lastRow) {
    const ls = String(lastRow.status || '').toUpperCase();
    if (ls === 'CANCELED' || ls === 'CANCELLED') {
      return phaseResult('done');
    }
    if (lastRow.type === 'ERROR_MESSAGE' || ls === 'ERROR') {
      return phaseResult('error');
    }
  }

  const effectiveLastMs = Number.isFinite(lastActivityMs) ? lastActivityMs : lastStepMs;
  const ageMs = Number.isFinite(effectiveLastMs) ? Math.max(0, nowMs - effectiveLastMs) : Infinity;

  let lastPlannerIdx = -1;
  for (let i = safeRows.length - 1; i >= 0; i--) {
    if (safeRows[i]?.type === 'PLANNER_RESPONSE') {
      lastPlannerIdx = i;
      break;
    }
  }

  if (lastPlannerIdx === -1) {
    return phaseResult(ageMs < THINKING_STALE_MS ? 'thinking' : unresolvedErrorCount > 0 ? 'error' : 'done');
  }

  const lastPlanner = safeRows[lastPlannerIdx];
  const calls = Array.isArray(lastPlanner.tool_calls) ? lastPlanner.tool_calls : [];
  let hasWakeup = false;
  for (let j = lastPlannerIdx + 1; j < safeRows.length; j++) {
    const r = safeRows[j];
    const rMs = r?.created_at ? Date.parse(r.created_at) : NaN;
    const wakeupAgeMs = Number.isFinite(rMs) ? Math.max(0, nowMs - Math.max(rMs, effectiveLastMs || 0)) : ageMs;
    if (r?.type === 'USER_INPUT') {
      if (wakeupAgeMs < THINKING_STALE_MS) hasWakeup = true;
    } else if (r?.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
      if (!NON_CALLBACK_SYS_RE.test(r.content) && wakeupAgeMs < THINKING_STALE_MS) {
        hasWakeup = true;
      }
    }
  }

  if (calls.length === 0) {
    const pStatus = String(lastPlanner.status || '').toUpperCase();
    if ((pStatus === 'RUNNING' || pStatus === 'PENDING') && ageMs < THINKING_STALE_MS) {
      return phaseResult('thinking');
    }
    if (hasActiveNonDaemonTerm) return phaseResult('terminal');
    if (hasRunningChildren) return phaseResult('delegating');
    if (hasWakeup) return phaseResult('thinking');
    return phaseResult(unresolvedErrorCount > 0 ? 'error' : 'done');
  }

  const generics = [];
  for (let j = lastPlannerIdx + 1; j < safeRows.length && generics.length < calls.length; j++) {
    const next = safeRows[j];
    if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT') break;
    if (next.type === 'SYSTEM_MESSAGE') continue;
    if (next.type === 'GENERIC') generics.push(next);
  }

  const pendingCalls = [];
  for (let k = 0; k < calls.length; k++) {
    const callKey = `${lastPlanner.step_index ?? lastPlannerIdx}:${k}`;
    if (backgroundedCallKeys.has(callKey)) continue;
    const gen = generics[k] || null;
    const gStatus = String(gen?.status || '').toUpperCase();
    if (!gen || gStatus === 'RUNNING' || gStatus === 'PENDING') {
      pendingCalls.push(calls[k]);
    }
  }

  if (pendingCalls.length > 0 && ageMs < THINKING_STALE_MS) {
    return phaseResult(classifyPhaseFromToolCalls(pendingCalls));
  }

  // 活跃终端与子代理优先级高于历史 send_message 判定
  if (hasActiveNonDaemonTerm) return phaseResult('terminal');
  if (hasRunningChildren && !hasWakeup) return phaseResult('delegating');

  const nonMetaCalls = calls.filter((c) => c && !META_STATE_TOOLS.has(c.name));
  const isSendToParent = (c) => {
    if (!c || c.name !== 'send_message') return false;
    const recipient = String(unwrapToolArgs(c.args).Recipient || '').trim();
    if (parentId) {
      return Boolean(recipient) && recipient.toLowerCase() === parentId.toLowerCase();
    }
    return !recipient;
  };
  const hasOutwardDelegate = nonMetaCalls.some(
    (c) =>
      c.name === 'invoke_subagent' ||
      c.name === 'swarm' ||
      c.name === 'run_workflow' ||
      (c.name === 'send_message' && !isSendToParent(c))
  );
  if (depth > 0 && !hasWakeup && nonMetaCalls.some(isSendToParent) && !hasOutwardDelegate) {
    return phaseResult(unresolvedErrorCount > 0 ? 'error' : 'done');
  }

  if (ageMs < THINKING_STALE_MS) return phaseResult('thinking');
  return phaseResult(unresolvedErrorCount > 0 ? 'error' : 'done');
}

function extractAssistantTail(text) {
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 96) : '';
}

function commandMatchToken(cmd) {
  const tokens = String(cmd || '')
    .replace(/['"`]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !/^(?:sudo|cd|&&|\|\||export|env|node|python|python3|bash|zsh|sh)$/i.test(t));
  // 优先挑出脚本名（如 train.py / server.cjs / vitest）
  const scriptLike = tokens.find((t) => /\.(?:py|mjs|cjs|js|ts|sh)$/i.test(t));
  return scriptLike ? basename(scriptLike) : tokens[0] || '';
}

/**
 * 可选只读本机进程探针：仅当存在 running 终端任务时以 ≤800ms 超时匹配 PID/CPU/内存。
 */
function enrichRunningTasksWithPs(runningTasks) {
  if (!Array.isArray(runningTasks) || runningTasks.length === 0) return;
  let psOut = '';
  try {
    psOut = execFileSync('ps', ['-axo', 'pid=,pcpu=,rss=,etime=,command='], {
      encoding: 'utf-8',
      timeout: 800,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return;
  }
  const procs = psOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^(\d+)\s+([0-9.]+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      if (!m) return null;
      return {
        pid: Number(m[1]),
        cpuPct: Number(m[2]),
        memMb: Math.round((Number(m[3]) / 1024) * 10) / 10,
        etime: m[4],
        command: m[5],
      };
    })
    .filter(Boolean);

  for (const task of runningTasks) {
    const token = commandMatchToken(task.command);
    if (!token) continue;
    const hit = procs.find((p) => p.command.includes(token) && p.pid !== process.pid);
    if (hit) {
      task.pid = hit.pid;
      task.cpuPct = hit.cpuPct;
      task.memMb = hit.memMb;
      task.etime = hit.etime;
    }
  }
}

function parseSingleAgent(convId, brainDir, roleLabel, parentId, depth, visited, quotaDir, childIndexByParent = null) {
  if (visited.has(convId) || depth > 8) return null;

  const logPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const rows = readTranscriptRows(logPath);
  if (rows.length === 0) return null;

  visited.add(convId);

  // 预处理：记录每个子代理最后一次非进度 SYSTEM_MESSAGE 回调，以及最后一次通过 send_message 发给每个 Recipient 的时间与行号
  const lastCallbackBySender = new Map();
  const lastSentByRecipient = new Map();
  const sysMessages = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    const rowTs = r?.created_at ? Date.parse(r.created_at) : NaN;
    if (r?.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
      sysMessages.push({ content: r.content, ts: rowTs });
      if (!NON_CALLBACK_SYS_RE.test(r.content)) {
        const m = r.content.match(SENDER_RE);
        if (m && m[1]) {
          const prev = lastCallbackBySender.get(m[1]);
          const tsVal = Number.isFinite(rowTs) ? rowTs : (prev?.ts ?? 0);
          lastCallbackBySender.set(m[1], { ts: tsVal, rowIndex: idx });
        }
      }
    } else if (r?.type === 'PLANNER_RESPONSE' && Array.isArray(r.tool_calls)) {
      const hasSendCall = r.tool_calls.some((tc) => tc?.name === 'send_message');
      if (!hasSendCall) continue;
      let effectiveCalls = r.tool_calls;
      const isTrunc = Array.isArray(r.truncated_fields) && r.truncated_fields.includes('tool_calls');
      if (isTrunc && r.__lineNo !== undefined) {
        const fullRow = readFullTranscriptRow(brainDir, convId, r.__lineNo);
        if (Array.isArray(fullRow?.tool_calls)) effectiveCalls = fullRow.tool_calls;
      }
      const generics = [];
      for (let j = idx + 1; j < rows.length && generics.length < effectiveCalls.length; j++) {
        const next = rows[j];
        if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT') break;
        if (next.type === 'SYSTEM_MESSAGE') continue;
        if (next.type === 'GENERIC') generics.push(next);
      }
      for (let k = 0; k < effectiveCalls.length; k++) {
        const tc = effectiveCalls[k];
        if (tc?.name !== 'send_message') continue;
        const tArgs = unwrapToolArgs(tc.args);
        const recipient = String(tArgs.Recipient || '').trim();
        if (!recipient) continue;
        const genText = typeof generics[k]?.content === 'string' ? generics[k].content : '';
        const tTiming = parseGenericTiming(genText, Number.isFinite(rowTs) ? rowTs : 0);
        const sendTs = tTiming.endMs || (Number.isFinite(rowTs) ? rowTs : 0);
        lastSentByRecipient.set(recipient, { ts: sendTs, rowIndex: idx });
      }
    }
  }

  let currentTurn = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let firstStepMs = NaN;
  let lastStepMs = NaN;
  let lastActivityMs = NaN;
  let latestFocus = '';
  let assistantTail = '';
  let lastActionLabel = '';
  let latestModel = '';
  let lastRowStatus = 'DONE';
  const modelSet = new Set();
  const events = [];
  const terminalTasks = [];
  const terminalByTaskId = new Map();
  const children = [];
  const childEventsById = new Map();
  const pendingPlaceholders = [];
  const killedSubagentIds = new Set();
  const subagentListSnapshots = [];
  const backgroundedCallKeys = new Set();
  const spawnedChildIds = new Set();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowMs = row.created_at ? Date.parse(row.created_at) : NaN;
    if (Number.isFinite(rowMs)) {
      if (!Number.isFinite(firstStepMs)) firstStepMs = rowMs;
      lastStepMs = rowMs;
      if (!Number.isFinite(lastActivityMs) || rowMs > lastActivityMs) lastActivityMs = rowMs;
    }
    if (row.status) lastRowStatus = String(row.status);

    if (row.type === 'USER_INPUT') {
      currentTurn++;
      const cleanPrompt = extractCleanUserPrompt(row.content);
      events.push({
        id: `${convId}:turn:${currentTurn}`,
        agentId: convId,
        agentRole: roleLabel,
        turn: currentTurn,
        kind: 'user',
        category: 'user',
        name: `Turn #${currentTurn}`,
        summary: cleanPrompt.slice(0, 120) || `Turn #${currentTurn}`,
        startMs: Number.isFinite(rowMs) ? rowMs : 0,
        endMs: Number.isFinite(rowMs) ? rowMs : 0,
        durationMs: 0,
        isError: false,
        recoveredRetry: false,
        exitCode: null,
        truncated: false,
        lineNo: row.__lineNo,
        filePath: '',
        displayPath: '',
        childId: '',
        childStatus: '',
      });
      continue;
    }

    if (row.type !== 'PLANNER_RESPONSE') continue;

    if (row.model) {
      latestModel = String(row.model);
      modelSet.add(latestModel);
    }
    totalInputTokens += Number(row.input_tokens) || 0;
    totalCacheReadTokens += Number(row.cache_read_tokens) || 0;
    totalOutputTokens += Number(row.output_tokens) || 0;

    if (typeof row.content === 'string' && row.content.trim()) {
      const tail = extractAssistantTail(row.content);
      if (tail) assistantTail = tail;
    }

    const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
    if (calls.length === 0) continue;

    const truncatedToolCalls = Array.isArray(row.truncated_fields) && row.truncated_fields.includes('tool_calls');

    const generics = [];
    for (let j = i + 1; j < rows.length && generics.length < calls.length; j++) {
      const next = rows[j];
      if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT') break;
      if (next.type === 'SYSTEM_MESSAGE') continue;
      if (next.type === 'GENERIC') generics.push(next);
    }

    for (let k = 0; k < calls.length; k++) {
      const call = calls[k];
      const gen = generics[k] || null;
      const genText = typeof gen?.content === 'string' ? gen.content : '';
      const args = unwrapToolArgs(call.args);

      if (META_STATE_TOOLS.has(call.name)) {
        if (call.name === 'update_focus' && typeof args.focus === 'string' && args.focus.trim()) {
          latestFocus = args.focus.trim();
        }
        continue;
      }

      const timing = parseGenericTiming(genText, Number.isFinite(rowMs) ? rowMs : 0);
      if (Number.isFinite(timing.endMs) && timing.endMs > 0 && (!Number.isFinite(lastActivityMs) || timing.endMs > lastActivityMs)) {
        lastActivityMs = timing.endMs;
      }
      let isError = false;
      let exitCode = null;
      const exitMatch = genText.match(EXIT_CODE_RE);
      if (exitMatch) {
        exitCode = Number(exitMatch[1]);
        if (exitCode !== 0) isError = true;
      }
      if (
        /\b(?:error|failed|exception|ENOENT|SyntaxError)\b/i.test(genText) &&
        call.name !== 'read_file' &&
        exitCode === null &&
        gen?.status !== 'DONE'
      ) {
        isError = true;
      }

      // 追踪 manage_subagents 对子代理的终止或活跃快照
      if (call.name === 'manage_subagents') {
        const subAct = String(args.Action || '').toLowerCase();
        if (subAct === 'kill' && Array.isArray(args.ConversationIds)) {
          for (const cid of args.ConversationIds) {
            if (typeof cid === 'string' && CONV_ID_RE.test(cid)) killedSubagentIds.add(cid);
          }
        } else if (subAct === 'kill_all') {
          for (const cid of spawnedChildIds) killedSubagentIds.add(cid);
        } else if (subAct === 'list' && String(gen?.status || '').toUpperCase() === 'DONE' && genText) {
          const isTruncatedList =
            (Array.isArray(gen?.truncated_fields) && gen.truncated_fields.length > 0) ||
            /<truncated\b/i.test(genText);
          if (/(?:active subagent|no active subagent)/i.test(genText)) {
            subagentListSnapshots.push({
              ts: timing.endMs || rowMs || 0,
              rowIndex: i,
              content: genText,
              truncated: isTruncatedList,
            });
          }
        }
      }

      // 追踪 manage_task(status/kill) 对已有后台终端任务的更新
      if (call.name === 'manage_task' && args.TaskId) {
        const tidRaw = String(args.TaskId).trim();
        const target = terminalByTaskId.get(tidRaw) || terminalByTaskId.get(basename(tidRaw));
        if (target) {
          if (String(args.Action).toLowerCase() === 'kill') {
            target.state = 'killed';
            target.endMs = timing.endMs || Date.now();
          } else if (String(args.Action).toLowerCase() === 'status') {
            const p = parseTerminalProgress(extractCommandOutputSection(genText));
            if (p.outputTail) {
              target.progressPct = p.progressPct ?? target.progressPct;
              target.progressLabel = p.progressLabel || target.progressLabel;
              target.lastOutputLine = p.lastOutputLine || target.lastOutputLine;
              target.outputTail = p.outputTail;
            }
            if (/Status:\s*(?:COMPLETED|FINISHED|DONE)/i.test(genText)) {
              target.exitCode = exitMatch ? Number(exitMatch[1]) : 0;
              target.state = target.exitCode === 0 ? 'done' : 'error';
              target.endMs = timing.endMs;
            } else if (/Status:\s*(?:FAILED|ERROR)/i.test(genText)) {
              target.exitCode = exitMatch ? Number(exitMatch[1]) : 1;
              target.state = 'error';
              target.endMs = timing.endMs;
            } else if (/Status:\s*(?:KILLED|CANCELLED|CANCELED|TERMINATED)/i.test(genText)) {
              target.state = 'killed';
              target.endMs = timing.endMs;
            } else if (exitMatch) {
              target.exitCode = Number(exitMatch[1]);
              target.state = target.exitCode === 0 ? 'done' : 'error';
              target.endMs = timing.endMs;
            }
          }
        }
      }

      // 追踪 run_command 生命周期（后台异步 / IsDaemon 守护 / 前台执行 / 已完成）
      if (call.name === 'run_command') {
        const isDaemon = Boolean(args.IsDaemon);
        const cmdStr = String(args.CommandLine || '').trim();
        const title = String(args.toolSummary || cmdStr || '终端命令').replace(/\s+/g, ' ').trim();
        const genStepIdx = gen && Number.isFinite(Number(gen.step_index)) ? Number(gen.step_index) : Number(row.step_index);
        const genStatusUpper = String(gen?.status || '').toUpperCase();
        const rawTaskIdMatch = genText.match(TASK_ID_RE);
        const extractedTaskId = rawTaskIdMatch ? rawTaskIdMatch[1].replace(/[.,;:"')\]}]+$/, '') : '';
        const isPendingGen = !gen || genStatusUpper === 'RUNNING' || genStatusUpper === 'PENDING';
        const isBackgrounded =
          Boolean(gen) &&
          exitCode === null &&
          (isDaemon || Boolean(extractedTaskId) || BACKGROUND_HINT_RE.test(genText));
        const taskId = extractedTaskId || (isBackgrounded && Number.isFinite(genStepIdx) ? `${convId}/task-${genStepIdx}` : '');
        const taskBase = taskId ? basename(taskId) : '';
        const stepTaskKey = Number.isFinite(genStepIdx) ? `${convId}/task-${genStepIdx}` : '';

        if (isBackgrounded) {
          backgroundedCallKeys.add(`${row.step_index ?? i}:${k}`);
        }

        let state = 'done';
        let mode = isDaemon ? 'daemon' : 'sync';
        let endMs = timing.endMs;
        let durationMs = timing.durationMs;
        let completionText = '';

        if (isBackgrounded) {
          state = 'running';
          mode = isDaemon ? 'daemon' : 'background';
          endMs = 0;

          // 向后扫描所有生命周期事件（无论 gen.status 是否仍为 RUNNING，jsonl 都是只追加的！）
          const startIdx = Math.min(rows.length, i + 1);
          for (let j = startIdx; j < rows.length; j++) {
            const later = rows[j];
            const laterText = typeof later?.content === 'string' ? later.content : '';
            const laterMs = later?.created_at ? Date.parse(later.created_at) : NaN;
            const matchesTask =
              (taskId && (laterText.includes(taskId) || laterText.includes(`sender=${taskId}`))) ||
              (stepTaskKey && laterText.includes(stepTaskKey));

            if (later.type === 'SYSTEM_MESSAGE' && matchesTask) {
              // 忽略进度提醒类消息（"Background command is still running after 300s"）
              if (/\bstill running\b/i.test(laterText)) continue;
              if (/(?:finished with result|has already finished|completed|exited with code|terminated|killed|failed|canceled|cancelled)/i.test(laterText)) {
                completionText = laterText;
                let fullCompletionText = laterText;
                const fullLater = later.__lineNo !== undefined ? readFullTranscriptRow(brainDir, convId, later.__lineNo) : null;
                if (typeof fullLater?.content === 'string' && fullLater.content.length > fullCompletionText.length) {
                  fullCompletionText = fullLater.content;
                  completionText = fullLater.content;
                }
                const completionFile = extractFileUriPath(fullCompletionText);
                const completionFileText = completionFile ? readStepOutputTail(completionFile) : '';
                const exitSource = completionFileText || fullCompletionText;
                const smExit = exitSource.match(EXIT_CODE_RE);
                if (smExit) {
                  exitCode = Number(smExit[1]);
                  state = exitCode === 0 ? 'done' : 'error';
                } else if (/\b(?:killed|terminated|canceled|cancelled)\b/i.test(fullCompletionText)) {
                  state = 'killed';
                } else if (/\bfailed\b/i.test(fullCompletionText) && !/finished with result/i.test(fullCompletionText)) {
                  exitCode = 1;
                  state = 'error';
                } else {
                  exitCode = 0;
                  state = 'done';
                }
                const parsedDur = parseDurationFromText(fullCompletionText);
                if (Number.isFinite(laterMs)) {
                  endMs = laterMs;
                  durationMs = parsedDur ?? Math.max(0, laterMs - (timing.startMs || rowMs || laterMs));
                } else if (parsedDur !== null) {
                  durationMs = parsedDur;
                }
                break;
              }
            }

            if (later.type === 'GENERIC' && matchesTask && /has already finished/i.test(laterText)) {
              state = exitCode !== null && exitCode !== 0 ? 'error' : 'done';
              if (exitCode === null) exitCode = 0;
              if (Number.isFinite(laterMs)) {
                endMs = laterMs;
                durationMs = Math.max(0, laterMs - (timing.startMs || rowMs || laterMs));
              }
            }

            if (later.type === 'GENERIC' && /background task\(s\) currently running|no background task/i.test(laterText)) {
              const hasId = (taskId && laterText.includes(taskId)) || (taskBase && laterText.includes(taskBase));
              if (!hasId && state === 'running') {
                state = 'done';
                if (exitCode === null) exitCode = 0;
                if (Number.isFinite(laterMs)) {
                  endMs = laterMs;
                  durationMs = Math.max(0, laterMs - (timing.startMs || rowMs || laterMs));
                }
              }
            }

            if (later.type === 'PLANNER_RESPONSE' && Array.isArray(later.tool_calls)) {
              const killCall = later.tool_calls.find((tc) => {
                if (tc?.name !== 'manage_task') return false;
                const a = unwrapToolArgs(tc.args);
                const t = String(a.TaskId || '').trim();
                return String(a.Action || '').toLowerCase() === 'kill' && (t === taskId || (taskBase && basename(t) === taskBase));
              });
              if (killCall) {
                state = 'killed';
                if (Number.isFinite(laterMs)) {
                  endMs = laterMs;
                  durationMs = Math.max(0, laterMs - (timing.startMs || rowMs || laterMs));
                }
                break;
              }
            }
          }
          if (state === 'running') {
            durationMs = Math.max(0, Date.now() - (timing.startMs || rowMs || Date.now()));
          }
        } else if (isPendingGen) {
          // 真正前台阻塞命令：若后续已有新 PLANNER_RESPONSE 且超过 60s，视作日志断行收敛为 done
          const hasLaterPlanner = rows.slice(i + 1).some((nr) => nr?.type === 'PLANNER_RESPONSE');
          const ageSinceCmd = Number.isFinite(rowMs) ? Date.now() - rowMs : 0;
          if (hasLaterPlanner && ageSinceCmd > 60_000) {
            state = 'done';
            mode = 'sync';
            endMs = timing.endMs || rowMs;
            durationMs = timing.durationMs;
          } else {
            state = 'running';
            mode = 'foreground';
            endMs = 0;
            durationMs = Math.max(0, Date.now() - (timing.startMs || rowMs || Date.now()));
          }
        } else if (exitCode !== null && exitCode !== 0) {
          state = 'error';
        }

        const resolvedOut = resolveTerminalOutput({
          brainDir,
          agentId: convId,
          stepIndex: genStepIdx,
          taskId,
          genText,
          completionText,
        });
        const prog = parseTerminalProgress(resolvedOut.text);

        const tRecord = {
          id: `${convId}:term:${row.step_index}:${k}`,
          taskId,
          agentId: convId,
          agentRole: roleLabel,
          stepIndex: genStepIdx,
          title: title.slice(0, 120),
          command: cmdStr.slice(0, 260),
          mode, // 'foreground' | 'background' | 'daemon' | 'sync'
          state, // 'running' | 'done' | 'error' | 'killed'
          startMs: timing.startMs || (Number.isFinite(rowMs) ? rowMs : Date.now()),
          endMs,
          durationMs,
          exitCode,
          progressPct: prog.progressPct,
          progressLabel: prog.progressLabel,
          lastOutputLine: prog.lastOutputLine,
          outputTail: prog.outputTail,
          hasOutputFile: resolvedOut.hasFile,
          pid: null,
          cpuPct: null,
          memMb: null,
          etime: '',
        };
        terminalTasks.push(tRecord);
        if (taskId) {
          terminalByTaskId.set(taskId, tRecord);
          terminalByTaskId.set(taskBase, tRecord);
        }
      }

      const filePath = typeof args.Path === 'string' ? args.Path : '';
      const displayPath = filePath ? shortDisambiguatedPath(filePath) : '';
      const hasInlineMedia = Array.isArray(gen?.media) && gen.media.length > 0;
      const category = classifyToolCategory(call.name);
      const summary = buildToolSummary(call.name, args);
      if (summary) lastActionLabel = summary;

      const ev = {
        id: `${convId}:${row.step_index}:${k}`,
        agentId: convId,
        agentRole: roleLabel,
        turn: Math.max(1, currentTurn),
        kind: call.name === 'invoke_subagent' ? 'subagent' : hasInlineMedia ? 'media' : 'tool',
        category,
        name: call.name || 'tool',
        summary,
        argsPreview: args,
        startMs: timing.startMs,
        endMs: timing.endMs,
        durationMs: timing.durationMs,
        isError,
        recoveredRetry: false,
        exitCode,
        truncated: truncatedToolCalls,
        zeroMatches: /0 matches|No results found/i.test(genText),
        lineNo: row.__lineNo,
        resultSnippet: genText.slice(0, 240),
        filePath,
        displayPath,
        commandPreview: call.name === 'run_command' ? String(args.CommandLine || '').slice(0, 220) : '',
        childId: '',
        childStatus: '',
      };

      if (call.name === 'invoke_subagent') {
        let matchText = genText;
        let cm = matchText.match(CHILD_CONV_RE);
        let lm = matchText.match(CHILD_LOG_RE);
        if (!cm && !lm && Array.isArray(gen?.truncated_fields) && gen.truncated_fields.length > 0 && gen.__lineNo !== undefined) {
          const fullGen = readFullTranscriptRow(brainDir, convId, gen.__lineNo);
          if (typeof fullGen?.content === 'string') {
            matchText = fullGen.content;
            cm = matchText.match(CHILD_CONV_RE);
            lm = matchText.match(CHILD_LOG_RE);
          }
        }
        const childId = cm?.[1] || (lm?.[1] ? basename(join(lm[1], '..', '..', '..')) : '');
        if (childId && CONV_ID_RE.test(childId)) {
          ev.childId = childId;
          spawnedChildIds.add(childId);
          const childRole = String(args.Role || args.TypeName || 'Subagent');
          const dispatchMs = timing.startMs || (Number.isFinite(rowMs) ? rowMs : Date.now());
          const childNode = parseSingleAgent(childId, brainDir, childRole, convId, depth + 1, visited, quotaDir, childIndexByParent);
          if (childNode) {
            ev.endMs = Math.max(childNode.lastActivityMs || childNode.lastStepMs || timing.endMs || dispatchMs, dispatchMs);
            ev.durationMs = Math.max(0, ev.endMs - dispatchMs);
            ev.childStatus = childNode.state;
            children.push(childNode);
            childEventsById.set(childId, { ev, dispatchRowIndex: i, dispatchMs });
          } else if (!visited.has(childId)) {
            pendingPlaceholders.push({ childId, role: childRole, ev, dispatchRowIndex: i, dispatchMs });
          }
        }
      }

      events.push(ev);
    }
  }

  // 使用受限 mtimeMs 补全 lastActivityMs（仅当差距 <= MTIME_MAX_SKEW_MS，防止历史 fixture 被污染）
  try {
    const st = statSync(logPath);
    const mtimeMs = st.mtimeMs;
    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
      if (!Number.isFinite(lastActivityMs)) {
        lastActivityMs = mtimeMs;
      } else if (mtimeMs > lastActivityMs && mtimeMs - lastActivityMs <= MTIME_MAX_SKEW_MS) {
        lastActivityMs = mtimeMs;
      }
    }
  } catch {
    // 忽略
  }

  // 为刚派发但 transcript 尚未落盘的子代理生成占位运行节点
  for (const ph of pendingPlaceholders) {
    const hasCb = lastCallbackBySender.has(ph.childId);
    const isKilled = killedSubagentIds.has(ph.childId);
    const phAge = Number.isFinite(ph.dispatchMs) ? Math.max(0, Date.now() - ph.dispatchMs) : Infinity;
    if (!hasCb && !isKilled && phAge < THINKING_STALE_MS) {
      const placeholder = createPlaceholderRunningChild({
        childId: ph.childId,
        parentId: convId,
        role: ph.role,
        depth: depth + 1,
        dispatchMs: ph.dispatchMs,
      });
      visited.add(ph.childId);
      ph.ev.childStatus = 'running';
      children.push(placeholder);
      childEventsById.set(ph.childId, { ev: ph.ev, dispatchRowIndex: ph.dispatchRowIndex, dispatchMs: ph.dispatchMs });
    }
  }

  // 反向目录补漏：挂载未被 invoke_subagent 正则捕获到的子代理（如 swarm / run_workflow / 输出截断）
  const discoveredKids = childIndexByParent?.get(convId) || [];
  for (const dk of discoveredKids) {
    if (visited.has(dk.childId) || spawnedChildIds.has(dk.childId)) continue;
    const roleGuess = `Subagent (${dk.childId.slice(0, 6)})`;
    const childNode = parseSingleAgent(dk.childId, brainDir, roleGuess, convId, depth + 1, visited, quotaDir, childIndexByParent);
    if (childNode) {
      spawnedChildIds.add(dk.childId);
      children.push(childNode);
      childEventsById.set(dk.childId, {
        ev: null,
        dispatchRowIndex: -1,
        dispatchMs: childNode.firstStepMs || dk.mtimeMs || 0,
      });
    }
  }

  // 统一子代理状态结算：修复历史 callback 永久锁死 done 的致命问题
  for (const ch of children) {
    const meta = childEventsById.get(ch.id);
    const lastCb = lastCallbackBySender.get(ch.id);
    const lastSent = lastSentByRecipient.get(ch.id);
    const dispatchMs = meta?.dispatchMs || ch.firstStepMs || 0;
    const childLastAct = Number.isFinite(ch.lastActivityMs) ? ch.lastActivityMs : ch.lastStepMs;

    const rewokenAfterCb = Boolean(lastSent && (!lastCb || lastSent.rowIndex > lastCb.rowIndex));
    const activeAfterCb = Boolean(lastCb && Number.isFinite(childLastAct) && childLastAct > lastCb.ts + 2000);
    const childHasRunningTerm = (ch.terminalTasks || []).some((t) => t.state === 'running' && t.mode !== 'daemon');
    const childHasRunningKids = hasRunningDescendant(ch);
    const latestEventRowIdx = Math.max(meta?.dispatchRowIndex ?? -1, lastSent?.rowIndex ?? -1);
    const missingInLaterList = subagentListSnapshots.some(
      (snap) =>
        !snap.truncated &&
        snap.rowIndex > latestEventRowIdx &&
        !snap.content.includes(ch.id) &&
        (!Number.isFinite(childLastAct) || childLastAct <= snap.ts + 2000)
    );

    if (killedSubagentIds.has(ch.id) || ((!lastCb || rewokenAfterCb) && missingInLaterList)) {
      ch.state = 'done';
      ch.phase = 'done';
      ch.phaseLabel = '已终止';
      ch.phaseShortLabel = '已终止';
      if (meta?.ev) meta.ev.childStatus = 'done';
    } else if (lastCb && !rewokenAfterCb && !activeAfterCb && !childHasRunningTerm && !childHasRunningKids) {
      const fin = phaseResult(ch.unresolvedErrorCount > 0 ? 'error' : 'done');
      ch.state = fin.state;
      ch.phase = fin.phase;
      ch.phaseLabel = fin.phaseLabel;
      ch.phaseShortLabel = fin.phaseShortLabel;
      if (meta?.ev) {
        meta.ev.endMs = Math.max(lastCb.ts, childLastAct || 0, dispatchMs);
        meta.ev.durationMs = Math.max(0, meta.ev.endMs - dispatchMs);
        meta.ev.childStatus = ch.state;
      }
    } else if (
      rewokenAfterCb &&
      ch.state !== 'running' &&
      (!Number.isFinite(childLastAct) || childLastAct < lastSent.ts - 1000) &&
      Date.now() - lastSent.ts < THINKING_STALE_MS
    ) {
      const wake = phaseResult('thinking');
      ch.state = wake.state;
      ch.phase = wake.phase;
      ch.phaseLabel = wake.phaseLabel;
      ch.phaseShortLabel = wake.phaseShortLabel;
      if (!ch.latestFocus) ch.latestFocus = '收到新指令，正在处理…';
      if (meta?.ev) {
        meta.ev.endMs = Math.max(lastSent.ts, childLastAct || 0, dispatchMs);
        meta.ev.durationMs = Math.max(0, meta.ev.endMs - dispatchMs);
        meta.ev.childStatus = 'running';
      }
    } else if (meta?.ev) {
      meta.ev.endMs = Math.max(lastCb?.ts || 0, childLastAct || ch.lastStepMs || 0, dispatchMs);
      meta.ev.durationMs = Math.max(0, meta.ev.endMs - dispatchMs);
      meta.ev.childStatus = ch.state;
    }
  }

  // 智能区分「已恢复重试」与「未恢复错误」
  const toolOnly = events.filter((e) => e.kind !== 'user');
  let retryCount = 0;
  let unresolvedErrorCount = 0;
  for (let idx = 0; idx < toolOnly.length; idx++) {
    const ev = toolOnly[idx];
    if (!ev.isError) continue;
    const hasLaterSuccess = toolOnly.slice(idx + 1).some((later) => !later.isError);
    if (hasLaterSuccess) {
      ev.recoveredRetry = true;
      retryCount++;
    } else {
      unresolvedErrorCount++;
    }
  }

  const activeNonDaemonTerm = terminalTasks.find((t) => t.state === 'running' && t.mode !== 'daemon') || null;
  let activeTaskLabel = activeNonDaemonTerm
    ? `>_ ${activeNonDaemonTerm.title.slice(0, 22)}${activeNonDaemonTerm.progressLabel ? ` · ${activeNonDaemonTerm.progressLabel}` : ''}`
    : '';

  const quotaElapsedMs = loadQuotaHookMs(quotaDir, convId);
  const wallMs = Number.isFinite(firstStepMs) && Number.isFinite(lastStepMs) ? Math.max(0, lastStepMs - firstStepMs) : 0;
  const phaseInfo = detectAgentPhase({
    rows,
    depth,
    parentId,
    lastStepMs,
    lastActivityMs,
    unresolvedErrorCount,
    hasActiveNonDaemonTerm: Boolean(activeNonDaemonTerm),
    hasRunningChildren: children.some((c) => c.state === 'running'),
    parentReceivedCallback: false,
    backgroundedCallKeys,
  });

  const node = {
    id: convId,
    parentId,
    role: roleLabel,
    depth,
    models: [...modelSet],
    cleanModelLabel: formatModelBadge(latestModel || [...modelSet][0] || ''),
    latestFocus,
    activeTaskLabel,
    assistantTail,
    lastActionLabel,
    state: phaseInfo.state,
    phase: phaseInfo.phase,
    phaseLabel: phaseInfo.phaseLabel,
    phaseShortLabel: phaseInfo.phaseShortLabel,
    firstStepMs: Number.isFinite(firstStepMs) ? firstStepMs : 0,
    lastStepMs: Number.isFinite(lastStepMs) ? lastStepMs : 0,
    lastActivityMs: Number.isFinite(lastActivityMs) ? lastActivityMs : (Number.isFinite(lastStepMs) ? lastStepMs : 0),
    wallMs,
    quotaElapsedMs,
    tokens: {
      input: totalInputTokens,
      cacheRead: totalCacheReadTokens,
      output: totalOutputTokens,
      total: totalInputTokens + totalOutputTokens,
    },
    retryCount,
    unresolvedErrorCount,
    errorCount: retryCount + unresolvedErrorCount,
    events,
    terminalTasks,
    children,
  };

  if (node.phase === 'delegating' && !activeNonDaemonTerm) {
    node.activeTaskLabel = formatDelegatingLabel(node);
  }

  return node;
}

/**
 * 自底向上使用权威 ConversationService runState 校准代理树状态。
 */
export function applyLiveRunStates(rootNode, liveRunStates) {
  if (!rootNode) return rootNode;
  const stateMap = liveRunStates instanceof Map ? liveRunStates : new Map();

  const walk = (node) => {
    for (const ch of node.children || []) {
      walk(ch);
    }

    const hasRunningKids = (node.children || []).some((c) => c.state === 'running');
    const hasRunningTerm = (node.terminalTasks || []).some((t) => t.state === 'running' && t.mode !== 'daemon');
    const rs = stateMap.get(node.id);

    if (rs === 'RUN_STATE_RUNNING') {
      if (node.state !== 'running') {
        const nextPhase = phaseResult(hasRunningTerm ? 'terminal' : hasRunningKids ? 'delegating' : 'thinking');
        node.state = nextPhase.state;
        node.phase = nextPhase.phase;
        node.phaseLabel = nextPhase.phaseLabel;
        node.phaseShortLabel = nextPhase.phaseShortLabel;
      }
    } else if (rs === 'RUN_STATE_CANCELLING') {
      node.state = 'done';
      node.phase = 'done';
      node.phaseLabel = '已终止';
      node.phaseShortLabel = '已终止';
    } else if (rs === 'RUN_STATE_IDLE') {
      if (hasRunningKids) {
        const del = phaseResult('delegating');
        node.state = del.state;
        node.phase = del.phase;
        node.phaseLabel = del.phaseLabel;
        node.phaseShortLabel = del.phaseShortLabel;
      } else if (hasRunningTerm) {
        const term = phaseResult('terminal');
        node.state = term.state;
        node.phase = term.phase;
        node.phaseLabel = term.phaseLabel;
        node.phaseShortLabel = term.phaseShortLabel;
      } else {
        const fin = phaseResult(node.unresolvedErrorCount > 0 ? 'error' : 'done');
        node.state = fin.state;
        node.phase = fin.phase;
        node.phaseLabel = fin.phaseLabel;
        node.phaseShortLabel = fin.phaseShortLabel;
      }
    } else if (hasRunningKids && node.state !== 'running') {
      const del = phaseResult('delegating');
      node.state = del.state;
      node.phase = del.phase;
      node.phaseLabel = del.phaseLabel;
      node.phaseShortLabel = del.phaseShortLabel;
    }

    if (node.phase === 'delegating' && !hasRunningTerm) {
      node.activeTaskLabel = formatDelegatingLabel(node);
    } else if (node.phase !== 'delegating' && !hasRunningTerm) {
      node.activeTaskLabel = '';
    }

    // 同步父事件中的 childStatus
    const childStatusById = new Map((node.children || []).map((c) => [c.id, c.state]));
    for (const ev of node.events || []) {
      if (ev.childId && childStatusById.has(ev.childId)) {
        ev.childStatus = childStatusById.get(ev.childId);
      }
    }
  };

  walk(rootNode);
  return rootNode;
}

function flattenAgents(node, out = []) {
  if (!node) return out;
  out.push(node);
  for (const ch of node.children || []) flattenAgents(ch, out);
  return out;
}

export function buildGroupedTimeline(events) {
  const groups = [];
  const canGroup = (ev) => ev.kind === 'tool' && (ev.category === 'read' || ev.category === 'search' || ev.category === 'web') && !ev.isError;

  for (const ev of events) {
    if (ev.kind === 'user') {
      groups.push({ ...ev, isGroup: false, children: [] });
      continue;
    }
    const prev = groups[groups.length - 1];
    if (
      canGroup(ev) &&
      prev &&
      prev.isGroup &&
      prev.agentId === ev.agentId &&
      prev.turn === ev.turn &&
      prev.category === ev.category
    ) {
      prev.children.push(ev);
      prev.count = prev.children.length;
      prev.durationMs += ev.durationMs || 0;
      prev.endMs = Math.max(prev.endMs || 0, ev.endMs || 0);
      prev.summary = formatGroupSummary(prev.category, prev.count);
      continue;
    }
    if (canGroup(ev)) {
      groups.push({
        id: `grp:${ev.id}`,
        isGroup: true,
        agentId: ev.agentId,
        agentRole: ev.agentRole,
        turn: ev.turn,
        kind: 'group',
        category: ev.category,
        name: ev.category,
        count: 1,
        summary: ev.summary,
        startMs: ev.startMs,
        endMs: ev.endMs,
        durationMs: ev.durationMs || 0,
        isError: false,
        recoveredRetry: false,
        children: [ev],
      });
    } else {
      groups.push({ ...ev, isGroup: false, children: [] });
    }
  }

  return groups.map((g) => {
    if (g.isGroup && g.count === 1) {
      return { ...g.children[0], isGroup: false, children: [] };
    }
    return g;
  });
}

function formatGroupSummary(category, count) {
  if (category === 'read') return `批量读取了 ${count} 个文件`;
  if (category === 'search') return `连续执行了 ${count} 次检索`;
  if (category === 'web') return `连续查阅了 ${count} 次网页`;
  return `执行了 ${count} 次操作`;
}

export function buildSessionDag(rootIdInput, brainDir = resolveBrainDir(), quotaDir = resolveQuotaTelemetryDir(), options = {}) {
  const rootId = resolveRootConversationId(rootIdInput, brainDir);
  const visited = new Set();
  const childIndexByParent = buildChildIndexByParent(brainDir, Date.now() - CHILD_SCAN_WINDOW_MS);
  const rootNode = parseSingleAgent(rootId, brainDir, '主代理 (Root)', null, 0, visited, quotaDir, childIndexByParent);

  if (!rootNode) {
    return {
      rootId,
      available: false,
      title: '未找到会话日志',
      summary: {
        wallMs: 0,
        agentCount: 0,
        eventCount: 0,
        retryCount: 0,
        unresolvedErrorCount: 0,
        errorCount: 0,
        touchedFileCount: 0,
        totalTokens: 0,
        totalCacheReadTokens: 0,
        quotaConnected: false,
        runningTerminalCount: 0,
        runningAgentCount: 0,
        dominantPhase: 'done',
      },
      agents: [],
      tokenBreakdown: [],
      slowestTop3: [],
      blastRadius: [],
      terminalTasks: { runningCount: 0, nonDaemonRunningCount: 0, daemonCount: 0, totalCount: 0, active: [], recent: [] },
      turns: [],
      events: [],
      groupedTimeline: [],
    };
  }

  applyLiveRunStates(rootNode, options?.liveRunStates);

  const allAgents = flattenAgents(rootNode);
  const allEvents = allAgents.flatMap((a) => a.events);
  const allTerminals = allAgents.flatMap((a) => a.terminalTasks || []);
  let activeTerminals = allTerminals.filter((t) => t.state === 'running').sort((a, b) => b.startMs - a.startMs);
  enrichRunningTasksWithPs(activeTerminals);

  // 历史已结束会话僵尸进程兜底：根会话已终态且超过 5 分钟无新日志，若 ps 未命中存活 PID，则收敛为 done
  const rootAgeMs = rootNode.lastStepMs > 0 ? Date.now() - rootNode.lastStepMs : Infinity;
  if (rootNode.state !== 'running' && rootAgeMs > 5 * 60_000) {
    for (const t of activeTerminals) {
      if (t.pid === null) {
        t.state = 'done';
        if (t.exitCode === null) t.exitCode = 0;
        t.endMs = rootNode.lastStepMs || t.startMs;
        t.durationMs = Math.max(0, t.endMs - t.startMs);
      }
    }
    activeTerminals = activeTerminals.filter((t) => t.state === 'running');
  }

  const nonDaemonRunningCount = activeTerminals.filter((t) => t.mode !== 'daemon').length;

  const recentTerminals = allTerminals
    .filter((t) => t.state !== 'running')
    .sort((a, b) => b.startMs - a.startMs)
    .slice(0, 20)
    .map(({ outputTail, ...rest }) => ({ ...rest, outputTail: String(outputTail || '').slice(-900) }));

  const toolEvents = allEvents.filter((e) => e.kind !== 'user');
  const totalTokens = allAgents.reduce((s, a) => s + a.tokens.total, 0);
  const totalCacheRead = allAgents.reduce((s, a) => s + a.tokens.cacheRead, 0);
  const retryCount = allAgents.reduce((s, a) => s + a.retryCount, 0);
  const unresolvedErrorCount = allAgents.reduce((s, a) => s + a.unresolvedErrorCount, 0);
  const quotaConnected = allAgents.some((a) => a.quotaElapsedMs > 0);

  const runningPhases = allAgents.filter((a) => a.state === 'running').map((a) => a.phase);
  let dominantPhase = 'done';
  for (const p of ACTIVE_PHASE_PRIORITY) {
    if (runningPhases.includes(p)) {
      dominantPhase = p;
      break;
    }
  }
  if (dominantPhase === 'done') {
    if (nonDaemonRunningCount > 0) dominantPhase = 'terminal';
    else if (unresolvedErrorCount > 0) dominantPhase = 'error';
  }

  const agentsMeta = allAgents.map((a) => ({
    id: a.id,
    role: a.role,
    depth: a.depth,
    parentId: a.parentId,
    state: a.state,
    phase: a.phase,
    phaseLabel: a.phaseLabel,
    phaseShortLabel: a.phaseShortLabel,
    cleanModelLabel: a.cleanModelLabel,
    latestFocus: a.latestFocus,
    activeTaskLabel: a.activeTaskLabel,
    assistantTail: a.assistantTail,
    lastActionLabel: a.lastActionLabel,
    wallMs: a.wallMs,
    quotaElapsedMs: a.quotaElapsedMs,
    totalTokens: a.tokens.total,
    cacheReadTokens: a.tokens.cacheRead,
    sharePct: totalTokens > 0 ? Math.round((a.tokens.total / totalTokens) * 1000) / 10 : 0,
    retryCount: a.retryCount,
    unresolvedErrorCount: a.unresolvedErrorCount,
    errorCount: a.errorCount,
    toolCalls: a.events.filter((e) => e.kind !== 'user').length,
    models: a.models,
  }));

  const slowestTop3 = [...toolEvents]
    .filter((e) => e.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 3)
    .map((e) => ({
      id: e.id,
      agentRole: e.agentRole,
      name: e.name,
      category: e.category,
      summary: e.summary,
      durationMs: e.durationMs,
      turn: e.turn,
      isError: e.isError,
      recoveredRetry: e.recoveredRetry,
    }));

  const fileMap = new Map();
  let lastErrorAfterEdit = null;
  for (const e of toolEvents) {
    if (e.isError && lastErrorAfterEdit && fileMap.has(lastErrorAfterEdit)) {
      fileMap.get(lastErrorAfterEdit).errorAfterEdit = true;
    }
    if (e.filePath) {
      if (!fileMap.has(e.filePath)) {
        fileMap.set(e.filePath, {
          path: e.filePath,
          name: shortDisambiguatedPath(e.filePath),
          reads: 0,
          writes: 0,
          edits: 0,
          errorAfterEdit: false,
          agents: new Set(),
          lastEventId: e.id,
        });
      }
      const entry = fileMap.get(e.filePath);
      entry.agents.add(e.agentRole);
      entry.lastEventId = e.id;
      if (e.name === 'read_file') entry.reads++;
      else if (e.name === 'write_file') {
        entry.writes++;
        lastErrorAfterEdit = e.filePath;
      } else if (e.name === 'edit_file') {
        entry.edits++;
        lastErrorAfterEdit = e.filePath;
      }
    }
  }

  const blastRadius = [...fileMap.values()]
    .filter((f) => f.writes > 0 || f.edits > 0)
    .map((f) => {
      const modCount = f.writes + f.edits;
      const isHotspot = modCount >= 3 || (f.errorAfterEdit && modCount >= 2);
      return {
        path: f.path,
        name: f.name,
        reads: f.reads,
        writes: f.writes,
        edits: f.edits,
        modCount,
        errorAfterEdit: f.errorAfterEdit,
        isHotspot,
        agents: [...f.agents],
        lastEventId: f.lastEventId,
      };
    })
    .sort((a, b) => Number(b.isHotspot) - Number(a.isHotspot) || b.modCount - a.modCount);

  const turns = [...new Set(rootNode.events.filter((e) => e.kind === 'user').map((e) => e.turn))].map((t) => {
    const userEv = rootNode.events.find((e) => e.kind === 'user' && e.turn === t);
    return { turn: t, title: userEv?.summary || `Turn #${t}` };
  });

  const stripCompact = ({ argsPreview, resultSnippet, ...rest }) => ({
    ...rest,
    resultSnippet: String(resultSnippet || '').slice(0, 140),
  });

  const compactEvents = allEvents.map(stripCompact);
  const groupedRaw = buildGroupedTimeline(compactEvents);

  return {
    rootId,
    available: true,
    title: turns[0]?.title || rootId.slice(0, 8),
    summary: {
      wallMs: rootNode.wallMs,
      agentCount: allAgents.length,
      eventCount: toolEvents.length,
      retryCount,
      unresolvedErrorCount,
      errorCount: retryCount + unresolvedErrorCount,
      touchedFileCount: blastRadius.length,
      totalTokens,
      totalCacheReadTokens: totalCacheRead,
      quotaConnected,
      runningTerminalCount: activeTerminals.length,
      runningAgentCount: allAgents.filter((a) => a.state === 'running').length,
      dominantPhase,
    },
    agents: agentsMeta,
    tokenBreakdown: agentsMeta,
    slowestTop3,
    blastRadius,
    terminalTasks: {
      runningCount: activeTerminals.length,
      nonDaemonRunningCount,
      daemonCount: activeTerminals.filter((t) => t.mode === 'daemon').length,
      totalCount: allTerminals.length,
      active: activeTerminals,
      recent: recentTerminals,
    },
    turns,
    events: compactEvents.slice(-220),
    groupedTimeline: groupedRaw.slice(-180),
    _fullEvents: allEvents,
  };
}
