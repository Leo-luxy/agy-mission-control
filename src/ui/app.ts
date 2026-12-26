import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

type AgentPhase =
  | 'thinking'
  | 'researching'
  | 'coding'
  | 'terminal'
  | 'delegating'
  | 'waiting_user'
  | 'done'
  | 'error';

const ACTIVE_PHASES = new Set<AgentPhase>([
  'thinking',
  'researching',
  'coding',
  'terminal',
  'delegating',
  'waiting_user',
]);

const PHASE_DISPLAY: Record<AgentPhase, { label: string; short: string; previewText: string }> = {
  thinking: { label: '思考规划', short: '思考', previewText: '正在规划下一步方案…' },
  researching: { label: '调研检索', short: '调研', previewText: '正在读取并检索上下文…' },
  coding: { label: '编码写入', short: '编码', previewText: '正在修改代码与配置…' },
  terminal: { label: '终端执行', short: '终端', previewText: '>_ 正在执行构建与测试…' },
  delegating: { label: '派发协同', short: '协同', previewText: '正在等待子代理回传…' },
  waiting_user: { label: '等待确认', short: '待确认', previewText: '等待你的确认或回答…' },
  done: { label: '已完成', short: '完成', previewText: '已完成 · 全部任务已静止' },
  error: { label: '执行异常', short: '异常', previewText: '异常 · 需要排查报错' },
};

interface AgentMeta {
  id: string;
  role: string;
  depth: number;
  parentId: string | null;
  state: 'running' | 'done' | 'error';
  phase?: AgentPhase;
  phaseLabel?: string;
  phaseShortLabel?: string;
  cleanModelLabel: string;
  latestFocus: string;
  activeTaskLabel?: string;
  assistantTail: string;
  lastActionLabel: string;
  wallMs: number;
  totalTokens: number;
  sharePct: number;
  retryCount: number;
  unresolvedErrorCount: number;
  toolCalls: number;
}

interface TerminalTask {
  id: string;
  taskId: string;
  agentId: string;
  agentRole: string;
  stepIndex: number;
  title: string;
  command: string;
  mode: 'foreground' | 'background' | 'daemon' | 'sync';
  state: 'running' | 'done' | 'error' | 'killed';
  startMs: number;
  endMs: number;
  durationMs: number;
  exitCode: number | null;
  progressPct: number | null;
  progressLabel: string;
  lastOutputLine: string;
  outputTail: string;
  hasOutputFile: boolean;
  pid: number | null;
  cpuPct: number | null;
  memMb: number | null;
  etime: string;
}

interface TimelineItem {
  id: string;
  isGroup?: boolean;
  count?: number;
  agentId: string;
  agentRole: string;
  turn: number;
  kind: 'user' | 'tool' | 'subagent' | 'media' | 'group';
  category: string;
  name: string;
  summary: string;
  durationMs: number;
  isError: boolean;
  recoveredRetry: boolean;
  exitCode?: number | null;
  displayPath?: string;
  filePath?: string;
  commandPreview?: string;
  resultSnippet?: string;
  children?: TimelineItem[];
}

interface BlastFile {
  path: string;
  name: string;
  reads: number;
  writes: number;
  edits: number;
  modCount: number;
  errorAfterEdit: boolean;
  isHotspot: boolean;
  agents: string[];
}

interface SessionDag {
  rootId: string;
  available: boolean;
  title: string;
  summary: {
    wallMs: number;
    agentCount: number;
    eventCount: number;
    retryCount: number;
    unresolvedErrorCount: number;
    touchedFileCount: number;
    totalTokens: number;
    runningTerminalCount?: number;
    runningAgentCount?: number;
    dominantPhase?: AgentPhase;
  };
  agents: AgentMeta[];
  slowestTop3: Array<{ id: string; summary: string; durationMs: number }>;
  blastRadius: BlastFile[];
  terminalTasks?: {
    runningCount: number;
    nonDaemonRunningCount?: number;
    daemonCount: number;
    totalCount: number;
    active: TerminalTask[];
    recent: TerminalTask[];
  };
  turns: Array<{ turn: number; title: string }>;
  events: TimelineItem[];
  groupedTimeline: TimelineItem[];
}

interface GoldenTrace {
  rootId: string;
  skillName: string;
  prunedCount: number;
  keptCount: number;
  dependencies: string[];
  draftMarkdown: string;
}

interface LayoutBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface GraphNodeModel {
  id: string;
  kind: 'agent' | 'fold';
  depth: number;
  parentId: string | null;
  agent?: AgentMeta;
  foldCount?: number;
  foldErrors?: number;
}

const NODE_W = 192;
const NODE_H = 90;
const FOLD_H = 66;
const GAP_X = 20;
const GAP_Y = 32;
const PAD = 20;
const MIN_FIT_SCALE = 0.78;
const MAX_FIT_SCALE = 1.24;
const CLICK_TOLERANCE = 4;

const app = new App({ name: 'Mission Control', version: '1.0.0' }, {});
let dag: SessionDag | null = null;
let sessions: Array<{ id: string; title: string; updatedAt: string }> = [];
let sessionMenuOpen = false;
let viewMode: 'graph' | 'tree' = 'graph';
let foldSettled = false;
let expandedFoldIds = new Set<string>();
let selectedAgentId = '';
let activeTab: 'terminals' | 'timeline' | 'files' | 'distill' = 'terminals';
let drawerCollapsed = false;
let drawerHeight = 168;
let selectedTurns = new Set<number>();
let expandedGroupIds = new Set<string>();
let expandedFiles = new Set<string>();
let expandedTermIds = new Set<string>();
let termTailCache = new Map<string, string>();
let livePolling = true;
let pollTimer: number | null = null;
let pollIntervalMs = 0;
let pollInFlight = false;
let focusRunningCursor = 0;
let tickTimer: number | null = null;
let phaseLegendOpen = false;
let previewPhase: AgentPhase | '' = '';

// 滚动状态快照与交互防打断（根治定时轮询 innerHTML 导致的自动回弹）
let savedPopScrollTop = 0;
let savedTabsScrollTop = 0;
let savedTreeScrollTop = 0;
let savedKpiScrollLeft = 0;
const savedTermTailScroll = new Map<string, number>();
let lastScrollOrWheelAt = 0;
let pendingDeferredRender = false;
let deferredRenderTimer: number | null = null;
let lastRenderedDigest = '';

// 蒸馏态
let trace: GoldenTrace | null = null;
let skillNameDraft = '';
let skillScope: 'global' | 'workspace' = 'global';
let workspaceRootDraft = '';
let draftMarkdownEdit = '';
let showDraftEditor = false;
let notice = '';
let errorMsg = '';

// 画布平移/缩放/平滑插值状态
let tf = { x: 0, y: 0, k: 1 };
let userTouchedView = false;
let dragging = false;
let dragTravel = 0;
let mountedNodeIds = new Set<string>();
let prevBoxes = new Map<string, LayoutBox>();
let drawnBoxes = new Map<string, LayoutBox>();
let tweenFrame = 0;
let glideFrame = 0;
let stageWidth = 360;
let stageHeight = 360;

const ICON = {
  hub: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="M12 7.5v4.5M12 12l-5.5 5M12 12l5.5 5"/></svg>`,
  chevron: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>`,
  chevronUp: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="m18 15-6-6-6 6"/></svg>`,
  refresh: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>`,
  check: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m5 12 5 5 9-10"/></svg>`,
  tree: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 4v16M6 9h7M6 16h11"/></svg>`,
  graph: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2"/></svg>`,
  fit: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 8V5a2 2 0 0 1 2-2h3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M21 16v3a2 2 0 0 1-2 2h-3"/></svg>`,
  read: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`,
  search: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`,
  edit: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>`,
  command: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m4 17 6-5-6-5M12 19h8"/></svg>`,
  web: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/></svg>`,
  subagent: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="8" r="3"/><path d="M3 19a6 6 0 0 1 12 0"/></svg>`,
  plan: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/></svg>`,
  ext: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 17 17 7M9 7h8v8"/></svg>`,
};

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '<1s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${s}s`;
}

function fmtTokens(n: number): string {
  if (!n) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function catIcon(cat: string): string {
  if (cat === 'read') return ICON.read;
  if (cat === 'search') return ICON.search;
  if (cat === 'edit') return ICON.edit;
  if (cat === 'command') return ICON.command;
  if (cat === 'web') return ICON.web;
  if (cat === 'subagent') return ICON.subagent;
  if (cat === 'plan') return ICON.plan;
  return ICON.command;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function easeOut(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - c, 3);
}

function modeBadgeText(mode: TerminalTask['mode']): string {
  if (mode === 'daemon') return '守护进程';
  if (mode === 'background') return '后台任务';
  if (mode === 'foreground') return '执行中';
  return '命令';
}

function buildGraphModels(agents: AgentMeta[]): GraphNodeModel[] {
  if (agents.length === 0) return [];
  const childrenMap = new Map<string, AgentMeta[]>();
  for (const a of agents) {
    if (!a.parentId) continue;
    const list = childrenMap.get(a.parentId) || [];
    list.push(a);
    childrenMap.set(a.parentId, list);
  }
  const root = agents.find((a) => !a.parentId) || agents[0];
  const out: GraphNodeModel[] = [];
  const visit = (node: AgentMeta, depth: number) => {
    out.push({ id: node.id, kind: 'agent', depth, parentId: node.parentId, agent: node });
    const kids = childrenMap.get(node.id) || [];
    if (kids.length === 0) return;
    if (foldSettled && !expandedFoldIds.has(node.id)) {
      const runningKids = kids.filter((k) => k.state === 'running');
      const settledKids = kids.filter((k) => k.state !== 'running');
      for (const rk of runningKids) visit(rk, depth + 1);
      if (settledKids.length > 0) {
        out.push({
          id: `fold:${node.id}`,
          kind: 'fold',
          depth: depth + 1,
          parentId: node.id,
          foldCount: settledKids.length,
          foldErrors: settledKids.reduce((s, k) => s + k.unresolvedErrorCount, 0),
        });
      }
      return;
    }
    for (const k of kids) visit(k, depth + 1);
  };
  visit(root, 0);
  return out;
}

function layoutGraph(models: GraphNodeModel[], viewW: number): { boxes: Map<string, LayoutBox>; width: number; height: number } {
  const boxes = new Map<string, LayoutBox>();
  if (models.length === 0) return { boxes, width: 320, height: 180 };

  const usable = Math.max(NODE_W, (viewW || 360) / MIN_FIT_SCALE - PAD * 2);
  const maxCols = Math.min(4, Math.max(1, Math.floor((usable + GAP_X) / (NODE_W + GAP_X))));
  const kidsByParent = new Map<string, GraphNodeModel[]>();
  for (const m of models) {
    if (!m.parentId) continue;
    const arr = kidsByParent.get(m.parentId) || [];
    arr.push(m);
    kidsByParent.set(m.parentId, arr);
  }
  const root = models.find((m) => !m.parentId) || models[0];
  const heights = (m: GraphNodeModel) => (m.kind === 'fold' ? FOLD_H : NODE_H);
  const subSize = new Map<string, { w: number; h: number }>();

  const measure = (m: GraphNodeModel): { w: number; h: number } => {
    const kids = kidsByParent.get(m.id) || [];
    const ownH = heights(m);
    if (kids.length === 0) {
      const s = { w: NODE_W, h: ownH };
      subSize.set(m.id, s);
      return s;
    }
    const kidSizes = kids.map(measure);
    const cols = Math.min(maxCols, kids.length);
    let bandW = 0;
    let totalKidsH = 0;
    for (let i = 0; i < kids.length; i += cols) {
      const slice = kidSizes.slice(i, i + cols);
      const rowW = slice.reduce((acc, s) => acc + s.w, 0) + GAP_X * (slice.length - 1);
      const rowH = Math.max(...slice.map((s) => s.h));
      bandW = Math.max(bandW, rowW);
      totalKidsH += rowH + (i > 0 ? GAP_Y : 0);
    }
    const size = { w: Math.max(NODE_W, bandW), h: ownH + GAP_Y + totalKidsH };
    subSize.set(m.id, size);
    return size;
  };
  measure(root);

  const place = (m: GraphNodeModel, leftX: number, topY: number) => {
    const totalW = subSize.get(m.id)?.w || NODE_W;
    const ownH = heights(m);
    boxes.set(m.id, { x: leftX + (totalW - NODE_W) / 2, y: topY, w: NODE_W, h: ownH });
    const kids = kidsByParent.get(m.id) || [];
    if (kids.length === 0) return;
    const cols = Math.min(maxCols, kids.length);
    let curY = topY + ownH + GAP_Y;
    for (let i = 0; i < kids.length; i += cols) {
      const rowKids = kids.slice(i, i + cols);
      const rowW = rowKids.reduce((acc, k) => acc + (subSize.get(k.id)?.w || NODE_W), 0) + GAP_X * (rowKids.length - 1);
      let curX = leftX + (totalW - rowW) / 2;
      let maxRowH = 0;
      for (const k of rowKids) {
        const ks = subSize.get(k.id) || { w: NODE_W, h: NODE_H };
        place(k, curX, curY);
        curX += ks.w + GAP_X;
        maxRowH = Math.max(maxRowH, ks.h);
      }
      curY += maxRowH + GAP_Y;
    }
  };

  place(root, PAD, PAD);
  const rootSize = subSize.get(root.id) || { w: NODE_W, h: NODE_H };
  return { boxes, width: rootSize.w + PAD * 2, height: rootSize.h + PAD * 2 };
}

function computeFitTransform(layoutW: number, layoutH: number, cw: number, ch: number) {
  if (cw <= 0 || ch <= 0 || layoutW <= 0 || layoutH <= 0) return { x: 0, y: 0, k: 1 };
  const pad = 18;
  const raw = Math.min((cw - pad * 2) / layoutW, (ch - pad * 2) / layoutH);
  const k = Math.max(MIN_FIT_SCALE, Math.min(MAX_FIT_SCALE, raw));
  return { x: (cw - layoutW * k) / 2, y: Math.max(10, (ch - layoutH * k) / 2), k };
}

function edgePath(from: LayoutBox, to: LayoutBox): string {
  const x1 = from.x + from.w / 2;
  const y1 = from.y + from.h;
  const x2 = to.x + to.w / 2;
  const y2 = to.y;
  const stub = Math.min(8, Math.max(0, y2 - y1) / 3);
  const dy = Math.max(12, (y2 - y1 - stub * 2) / 2);
  return `M ${x1} ${y1} L ${x1} ${y1 + stub} C ${x1} ${y1 + stub + dy} ${x2} ${y2 - stub - dy} ${x2} ${y2 - stub} L ${x2} ${y2}`;
}

function animateLayoutTo(target: Map<string, LayoutBox>, onFrame: () => void): void {
  if (tweenFrame) cancelAnimationFrame(tweenFrame);
  if (prevBoxes.size === 0 || prefersReducedMotion()) {
    drawnBoxes = new Map(target);
    prevBoxes = new Map(target);
    return;
  }
  const start = new Map(prevBoxes);
  const t0 = performance.now();
  const step = () => {
    const p = easeOut((performance.now() - t0) / 220);
    const next = new Map<string, LayoutBox>();
    for (const [id, box] of target) {
      const from = start.get(id) || box;
      next.set(id, { x: from.x + (box.x - from.x) * p, y: from.y + (box.y - from.y) * p, w: box.w, h: box.h });
    }
    drawnBoxes = next;
    prevBoxes = new Map(next);
    onFrame();
    if (p < 1) tweenFrame = requestAnimationFrame(step);
    else tweenFrame = 0;
  };
  tweenFrame = requestAnimationFrame(step);
}

function glideTransformTo(target: { x: number; y: number; k: number }): void {
  if (glideFrame) cancelAnimationFrame(glideFrame);
  if (prefersReducedMotion()) {
    tf = target;
    applyCanvasTransformOnly();
    return;
  }
  const from = { ...tf };
  const t0 = performance.now();
  const step = () => {
    const p = easeOut((performance.now() - t0) / 220);
    tf = { x: from.x + (target.x - from.x) * p, y: from.y + (target.y - from.y) * p, k: from.k + (target.k - from.k) * p };
    applyCanvasTransformOnly();
    if (p < 1) glideFrame = requestAnimationFrame(step);
    else glideFrame = 0;
  };
  glideFrame = requestAnimationFrame(step);
}

function applyCanvasTransformOnly(): void {
  const inner = document.querySelector('.mc-canvas-inner') as HTMLElement | null;
  if (inner) inner.style.transform = `translate(${tf.x}px, ${tf.y}px) scale(${tf.k})`;
  const zoomEl = document.querySelector('.mc-ctrl-zoom');
  if (zoomEl) zoomEl.textContent = `${Math.round(tf.k * 100)}%`;
}

function computeDagDigest(d: SessionDag | null): string {
  if (!d) return '';
  const agentsSig = (d.agents || [])
    .map((a) => `${a.id}:${a.state}:${a.phase || ''}:${a.phaseLabel || ''}:${a.phaseShortLabel || ''}:${a.toolCalls}:${a.totalTokens}:${a.activeTaskLabel || ''}:${a.latestFocus || ''}:${a.lastActionLabel || ''}`)
    .join('|');
  const term = d.terminalTasks;
  const termSig = term
    ? `${term.runningCount}/${term.nonDaemonRunningCount ?? 0}/${term.totalCount}:` +
      (term.active || []).map((t) => `${t.id}:${t.state}:${t.progressPct ?? ''}:${t.progressLabel || ''}:${t.lastOutputLine || ''}:${t.pid ?? ''}:${t.cpuPct ?? ''}`).join(',') +
      '|' +
      (term.recent || []).slice(0, 6).map((t) => `${t.id}:${t.state}:${t.exitCode ?? ''}`).join(',')
    : '';
  return [
    d.rootId,
    d.summary?.wallMs ?? 0,
    d.summary?.eventCount ?? 0,
    d.summary?.totalTokens ?? 0,
    d.summary?.retryCount ?? 0,
    d.summary?.unresolvedErrorCount ?? 0,
    d.summary?.runningAgentCount ?? 0,
    d.summary?.dominantPhase || '',
    agentsSig,
    termSig,
    sessions.map((s) => `${s.id}:${s.updatedAt}`).join(','),
  ].join('||');
}

function captureScrollPositions(root: HTMLElement): void {
  const pop = root.querySelector('.mc-pop-menu') as HTMLElement | null;
  if (pop) savedPopScrollTop = pop.scrollTop;
  const body = root.querySelector('.mc-tabs-body') as HTMLElement | null;
  if (body) savedTabsScrollTop = body.scrollTop;
  const tree = root.querySelector('.mc-tree') as HTMLElement | null;
  if (tree) savedTreeScrollTop = tree.scrollTop;
  const kpi = root.querySelector('.mc-kpi-strip') as HTMLElement | null;
  if (kpi) savedKpiScrollLeft = kpi.scrollLeft;
  root.querySelectorAll('.mc-term-tail[data-term-id]').forEach((el) => {
    const id = el.getAttribute('data-term-id');
    if (id) savedTermTailScroll.set(id, (el as HTMLElement).scrollTop);
  });
}

function restoreScrollPositions(root: HTMLElement): void {
  const pop = root.querySelector('.mc-pop-menu') as HTMLElement | null;
  if (pop && savedPopScrollTop > 0) pop.scrollTop = savedPopScrollTop;
  const body = root.querySelector('.mc-tabs-body') as HTMLElement | null;
  if (body && savedTabsScrollTop > 0) body.scrollTop = savedTabsScrollTop;
  const tree = root.querySelector('.mc-tree') as HTMLElement | null;
  if (tree && savedTreeScrollTop > 0) tree.scrollTop = savedTreeScrollTop;
  const kpi = root.querySelector('.mc-kpi-strip') as HTMLElement | null;
  if (kpi && savedKpiScrollLeft > 0) kpi.scrollLeft = savedKpiScrollLeft;
  root.querySelectorAll('.mc-term-tail[data-term-id]').forEach((el) => {
    const id = el.getAttribute('data-term-id');
    const prev = id ? savedTermTailScroll.get(id) : undefined;
    if (prev && prev > 0) (el as HTMLElement).scrollTop = prev;
  });
}

function isUserBusyInteracting(): boolean {
  if (sessionMenuOpen) return true;
  if (performance.now() - lastScrollOrWheelAt < 1200) return true;
  const activeId = (document.activeElement as HTMLElement | null)?.id || '';
  if (activeId === 'mc-skill-name' || activeId === 'mc-ws-root' || activeId === 'mc-draft-md') return true;
  return false;
}

function scheduleDeferredRender(): void {
  pendingDeferredRender = true;
  if (deferredRenderTimer !== null) return;
  deferredRenderTimer = window.setInterval(() => {
    if (!pendingDeferredRender) {
      if (deferredRenderTimer !== null) {
        clearInterval(deferredRenderTimer);
        deferredRenderTimer = null;
      }
      return;
    }
    if (!isUserBusyInteracting()) {
      pendingDeferredRender = false;
      if (deferredRenderTimer !== null) {
        clearInterval(deferredRenderTimer);
        deferredRenderTimer = null;
      }
      render();
    }
  }, 450);
}

function syncTimers(): void {
  const hasRunningNonDaemonTerm = (dag?.terminalTasks?.nonDaemonRunningCount ?? 0) > 0;
  const hasRunningAgent = Boolean(dag?.agents?.some((a) => a.state === 'running'));
  const shouldPoll = livePolling || hasRunningNonDaemonTerm || hasRunningAgent;
  const targetIntervalMs = hasRunningNonDaemonTerm || hasRunningAgent ? 1800 : 4000;

  if (shouldPoll && (pollTimer === null || pollIntervalMs !== targetIntervalMs)) {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollIntervalMs = targetIntervalMs;
    pollTimer = window.setInterval(() => {
      if (!dag || document.hidden || pollInFlight) return;
      pollInFlight = true;
      void callAppTool('app_get_session_dag', { conversationId: dag.rootId })
        .then(() => {
          syncTimers();
          const nextDigest = computeDagDigest(dag);
          if (nextDigest === lastRenderedDigest) return;
          if (isUserBusyInteracting()) {
            scheduleDeferredRender();
            return;
          }
          render();
        })
        .finally(() => {
          pollInFlight = false;
        });
    }, targetIntervalMs);
  } else if (!shouldPoll && pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
    pollIntervalMs = 0;
  }

  // 有运行中非守护任务或运行中代理时每秒仅刷新秒表数字，不重建 DOM
  if ((hasRunningNonDaemonTerm || hasRunningAgent) && tickTimer === null) {
    tickTimer = window.setInterval(() => {
      document.querySelectorAll('[data-live-start]').forEach((el) => {
        const start = Number(el.getAttribute('data-live-start'));
        if (Number.isFinite(start) && start > 0) {
          el.textContent = fmtMs(Date.now() - start);
        }
      });
    }, 1000);
  } else if (!hasRunningNonDaemonTerm && !hasRunningAgent && tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

async function callAppTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      errorMsg = res.content?.[0]?.text || '调用失败';
      render();
      return null;
    }
    const sc = res?.structuredContent;
    if (sc?.dag) dag = sc.dag as SessionDag;
    if (Array.isArray(sc?.sessions)) sessions = sc.sessions;
    return sc;
  } catch (err: any) {
    errorMsg = String(err?.message || err);
    render();
    return null;
  }
}

async function fetchTerminalTail(task: TerminalTask): Promise<void> {
  const sc = await callAppTool('app_get_terminal_output', {
    agentId: task.agentId,
    stepIndex: task.stepIndex,
    taskId: task.taskId || '',
    tailLines: 40,
  });
  if (sc?.outputTail !== undefined) {
    termTailCache.set(task.id, sc.outputTail || '(暂无输出)');
  }
  render();
}

async function openFilePreview(filePath: string): Promise<void> {
  if (!filePath) return;
  try {
    await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: 'file://' + encodeURI(filePath) },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
  } catch {
    errorMsg = `无法打开文件预览：${filePath}`;
    render();
  }
}

async function refreshGoldenTrace(): Promise<void> {
  if (!dag) return;
  const sc = await callAppTool('app_extract_golden_trace', {
    conversationId: dag.rootId,
    turnNumbers: [...selectedTurns],
    agentIds: selectedAgentId ? [selectedAgentId] : [],
    workspaceRoot: workspaceRootDraft.trim(),
    skillName: skillNameDraft.trim(),
  });
  if (sc?.trace) {
    trace = sc.trace as GoldenTrace;
    if (!skillNameDraft) skillNameDraft = trace.skillName;
    draftMarkdownEdit = trace.draftMarkdown;
  }
  render();
}

async function saveDraftZeroToken(): Promise<void> {
  if (!trace) return;
  errorMsg = '';
  notice = '';
  const sc = await callAppTool('app_save_draft_skill', {
    skillName: skillNameDraft.trim() || trace.skillName,
    markdown: draftMarkdownEdit || trace.draftMarkdown,
    scope: skillScope,
    workspaceRoot: workspaceRootDraft.trim() || undefined,
  });
  if (sc?.saved?.targetPath) {
    notice = `已 0-Token 安装至 ${sc.saved.targetPath}`;
  }
  render();
}

async function runBackgroundDistill(): Promise<void> {
  if (!trace) return;
  errorMsg = '';
  notice = '';
  const payload = [
    `请根据以下已洗净试错的黄金轨迹，直接调用 \`mission_save_skill\` 泛化并安装标准 SKILL.md（不要追问用户）：`,
    `- skillName: ${skillNameDraft.trim() || trace.skillName}`,
    `- scope: ${skillScope}`,
    workspaceRootDraft.trim() ? `- workspaceRoot: ${workspaceRootDraft.trim()}` : '',
    trace.dependencies.length > 0 ? `- 检测到已有 Skill 依赖: ${trace.dependencies.join(', ')}` : '',
    '',
    '--- 已剪枝黄金草稿 ---',
    draftMarkdownEdit || trace.draftMarkdown,
  ]
    .filter(Boolean)
    .join('\n');

  let dispatched = false;
  // 第 1 级：直接尝试拉起独立轻量后台会话（不以 caps?.message 前置拦截）
  try {
    const resNew: any = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: payload }],
      _meta: { 'com.google.antigravity/message': { target: 'new' } },
    } as any);
    if (!resNew?.isError) {
      dispatched = true;
      notice = '已派发至独立轻量后台会话泛化安装。';
    }
  } catch {
    // 自动降级至当前会话
  }

  // 第 2 级：尝试向当前所属会话发送
  if (!dispatched) {
    try {
      const resCur: any = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: payload }],
      });
      if (!resCur?.isError) {
        dispatched = true;
        notice = '已发送至当前会话执行泛化安装。';
      }
    } catch {
      // 自动降级至 0-Token 本地直装
    }
  }

  // 第 3 级：无对话通道时自动无缝完成 0-Token 落盘安装，无需用户再点其他按钮
  if (!dispatched) {
    await saveDraftZeroToken();
    if (!errorMsg && notice) {
      notice = `当前视图未关联对话，已自动为您 0-Token 安装完成（${notice.replace(/^已 0-Token 安装至\s*/, '')}）。`;
    }
  }
  render();
}

function resolveNodeDisplayPhase(a: AgentMeta): AgentPhase {
  if (previewPhase && ((selectedAgentId && a.id === selectedAgentId) || (!selectedAgentId && a.depth === 0))) {
    return previewPhase;
  }
  if (a.phase && PHASE_DISPLAY[a.phase]) return a.phase;
  if (a.state === 'error') return 'error';
  if (a.state === 'running') return a.activeTaskLabel ? 'terminal' : 'thinking';
  return 'done';
}

function resolveNodeBarText(a: AgentMeta, displayPhase: AgentPhase): string {
  if (previewPhase && ((selectedAgentId && a.id === selectedAgentId) || (!selectedAgentId && a.depth === 0))) {
    return `[预览] ${PHASE_DISPLAY[displayPhase].previewText}`;
  }
  if (displayPhase === 'done') {
    const settledPrefix = a.phaseShortLabel === '已终止' ? '已终止' : '已完成';
    if (a.latestFocus && /(?:完成|就绪|已终止)/.test(a.latestFocus)) return a.latestFocus;
    if (a.lastActionLabel) return `${settledPrefix} · ${a.lastActionLabel}`;
    if (a.assistantTail) return a.assistantTail;
    return `${settledPrefix} · ${a.toolCalls} 步`;
  }
  if (displayPhase === 'error') {
    return `异常 · ${a.lastActionLabel || `${a.unresolvedErrorCount || 1} 处错误`}`;
  }
  return a.activeTaskLabel || a.latestFocus || a.lastActionLabel || a.assistantTail || PHASE_DISPLAY[displayPhase].previewText;
}

function renderGraphHtml(models: GraphNodeModel[], layout: { boxes: Map<string, LayoutBox>; width: number; height: number }): string {
  const nodesHtml = models
    .map((m, idx) => {
      const box = drawnBoxes.get(m.id) || layout.boxes.get(m.id);
      if (!box) return '';
      const isNew = !mountedNodeIds.has(m.id);
      const delay = isNew ? `animation-delay:${Math.min(idx, 8) * 28}ms;` : '';
      const style = `left:${box.x}px;top:${box.y}px;width:${box.w}px;min-height:${box.h}px;${delay}`;

      if (m.kind === 'fold') {
        return `<div class="mc-node fold-node ${isNew ? 'animate-in' : ''}" data-action="expand-fold" data-id="${esc(m.parentId)}" style="${style}">
          <div class="mc-card-top depth${Math.min(3, m.depth)}">
            <div class="mc-card-badges"><span class="mc-kind-badge">已折叠 ${m.foldCount} 个</span></div>
            <div class="mc-card-name" style="font-weight:500;color:var(--mc-sub);">点击展开已完成子代理</div>
          </div>
          <div class="mc-card-bar" data-phase="done"><span class="mc-dot idle"></span><span class="mc-bar-text" style="color:var(--mc-accent);">展开${m.foldErrors ? ` · 异常 ${m.foldErrors}` : ''}</span>${ICON.chevron}</div>
        </div>`;
      }

      const a = m.agent!;
      const isSel = selectedAgentId === a.id;
      const displayPhase = resolveNodeDisplayPhase(a);
      const isActivePhase = ACTIVE_PHASES.has(displayPhase);
      const barText = resolveNodeBarText(a, displayPhase);
      const shortTag = a.phaseShortLabel && previewPhase === '' ? a.phaseShortLabel : PHASE_DISPLAY[displayPhase].short;
      const kindLabel = a.depth === 0 ? '主代理' : `L${a.depth} 子代理`;
      return `<div class="mc-node ${isNew ? 'animate-in' : ''} ${isSel ? 'selected' : ''} ${displayPhase === 'done' ? 'settled' : ''} ${displayPhase === 'error' ? 'error' : ''}" data-phase="${displayPhase}" data-action="select-agent" data-id="${esc(a.id)}" style="${style}" title="${esc(a.role)}">
        <div class="mc-card-top depth${Math.min(3, m.depth)}">
          <div class="mc-card-badges">
            <span class="mc-kind-badge">${kindLabel}</span>
            <span class="mc-model-chip">${esc(a.cleanModelLabel || `${a.toolCalls} 步`)}</span>
          </div>
          <div class="mc-card-name">${esc(a.role)}</div>
          <div class="mc-card-meta-row">
            <span>${fmtMs(a.wallMs)}</span>
            <div class="mc-mini-bar"><div class="mc-mini-fill" style="width:${Math.max(4, a.sharePct)}%;"></div></div>
            <span>${a.sharePct}%</span>
          </div>
        </div>
        <div class="mc-card-bar" data-phase="${displayPhase}" data-running="${isActivePhase ? 'true' : 'false'}">
          <span class="mc-dot" data-phase="${displayPhase}"></span>
          ${isActivePhase ? `<span class="mc-phase-tag" data-phase="${displayPhase}">${esc(shortTag)}</span>` : ''}
          <span class="mc-bar-text" title="${esc(barText)}">${esc(barText)}</span>
        </div>
      </div>`;
    })
    .join('');

  const edgesHtml = models
    .filter((m) => m.parentId)
    .map((m) => {
      const from = drawnBoxes.get(m.parentId!) || layout.boxes.get(m.parentId!);
      const to = drawnBoxes.get(m.id) || layout.boxes.get(m.id);
      if (!from || !to) return '';
      if (m.kind === 'fold') {
        return `<path class="mc-edge fold" d="${edgePath(from, to)}" />`;
      }
      const childPhase = m.agent ? resolveNodeDisplayPhase(m.agent) : 'done';
      const parentModel = models.find((x) => x.id === m.parentId);
      const parentPhase = parentModel?.agent ? resolveNodeDisplayPhase(parentModel.agent) : 'done';
      const isActive = ACTIVE_PHASES.has(childPhase);
      const edgePhase = isActive ? (parentPhase === 'delegating' ? 'delegating' : childPhase) : '';
      const cls = isActive ? 'running' : childPhase === 'error' ? 'error' : '';
      return `<path class="mc-edge ${cls}" ${edgePhase ? `data-phase="${edgePhase}"` : ''} d="${edgePath(from, to)}" />`;
    })
    .join('');

  return `<div class="mc-canvas ${dragging ? 'dragging' : ''}" id="mc-canvas">
    <div class="mc-canvas-inner" style="width:${layout.width}px;height:${layout.height}px;transform:translate(${tf.x}px, ${tf.y}px) scale(${tf.k});">
      <svg class="mc-edges" width="${layout.width}" height="${layout.height}" aria-hidden="true">${edgesHtml}</svg>
      ${nodesHtml}
    </div>
  </div>`;
}

function renderTreeHtml(agents: AgentMeta[]): string {
  const byParent = new Map<string, AgentMeta[]>();
  for (const a of agents) {
    if (!a.parentId) continue;
    const arr = byParent.get(a.parentId) || [];
    arr.push(a);
    byParent.set(a.parentId, arr);
  }
  const root = agents.find((a) => !a.parentId) || agents[0];
  if (!root) return '';
  const renderNode = (a: AgentMeta): string => {
    const kids = byParent.get(a.id) || [];
    const displayPhase = resolveNodeDisplayPhase(a);
    const isActivePhase = ACTIVE_PHASES.has(displayPhase);
    const subText = resolveNodeBarText(a, displayPhase);
    return `<div>
      <div class="mc-tree-row ${selectedAgentId === a.id ? 'selected' : ''}" data-action="select-agent" data-id="${esc(a.id)}">
        <span class="mc-dot" data-phase="${displayPhase}"></span>
        <div style="flex:1;min-width:0;">
          <div style="display:flex;align-items:center;gap:5px;min-width:0;">
            <strong style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(a.role)}</strong>
            ${isActivePhase ? `<span class="mc-phase-tag" data-phase="${displayPhase}">${esc(PHASE_DISPLAY[displayPhase].short)}</span>` : ''}
            <span class="mc-chip">${esc(a.cleanModelLabel || `L${a.depth}`)}</span>
          </div>
          <div style="font-size:10px;color:var(--mc-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(subText)}</div>
        </div>
        <span class="mc-mono" style="color:var(--mc-sub);flex-shrink:0;">${fmtTokens(a.totalTokens)} (${a.sharePct}%)</span>
      </div>
      ${
        kids.length > 0
          ? `<div class="mc-tree-kids">${kids
              .map((k, idx) => `<div class="mc-tree-child ${idx === kids.length - 1 ? 'last' : ''}">${renderNode(k)}</div>`)
              .join('')}</div>`
          : ''
      }
    </div>`;
  };
  return `<div class="mc-tree">${renderNode(root)}</div>`;
}

function render(): void {
  const root = document.getElementById('root');
  if (!root) return;
  if (!dag) {
    root.innerHTML = `<div class="mc-loading">${errorMsg ? esc(errorMsg) : '正在解析本地会话树…'}</div>`;
    return;
  }
  captureScrollPositions(root);

  const s = dag.summary;
  const termData = dag.terminalTasks || { runningCount: 0, nonDaemonRunningCount: 0, daemonCount: 0, totalCount: 0, active: [], recent: [] };
  const activeTerminals = selectedAgentId ? termData.active.filter((t) => t.agentId === selectedAgentId) : termData.active;
  const recentTerminals = selectedAgentId ? termData.recent.filter((t) => t.agentId === selectedAgentId) : termData.recent;
  const dominantPhase: AgentPhase = s.dominantPhase || (dag.agents.some((a) => a.state === 'running') ? 'thinking' : 'done');
  const effectiveHeroPhase: AgentPhase = previewPhase && ACTIVE_PHASES.has(previewPhase) ? previewPhase : dominantPhase;
  const heroWorking = ACTIVE_PHASES.has(effectiveHeroPhase);
  const activeSessionTitle = sessions.find((x) => x.id === dag?.rootId)?.title || dag.title;
  const models = buildGraphModels(dag.agents);
  const layout = layoutGraph(models, stageWidth);

  if (drawnBoxes.size === 0) {
    drawnBoxes = new Map(layout.boxes);
    prevBoxes = new Map(layout.boxes);
  }
  if (!userTouchedView) {
    tf = computeFitTransform(layout.width, layout.height, stageWidth, Math.max(200, stageHeight - 4));
  }

  const sourceTimeline = dag.groupedTimeline?.length ? dag.groupedTimeline : dag.events;
  const filteredTimeline = sourceTimeline.filter((it) => {
    if (selectedAgentId && it.agentId !== selectedAgentId) return false;
    if (selectedTurns.size > 0 && it.agentId === dag?.rootId && !selectedTurns.has(it.turn)) return false;
    return true;
  });
  const maxDur = Math.max(1000, ...filteredTimeline.map((x) => x.durationMs || 0));
  const slowIds = new Set(dag.slowestTop3.map((x) => x.id));
  const selectedAgent = dag.agents.find((a) => a.id === selectedAgentId);
  const runningAgents = dag.agents.filter((a) => a.state === 'running');
  const topActiveTask = termData.active[0];

  root.innerHTML = `
    <header class="mc-hero ${heroWorking ? 'is-working' : ''}" ${heroWorking ? `data-phase="${effectiveHeroPhase}"` : ''}>
      <div class="mc-row-nowrap">
        <div class="mc-brand-icon">${ICON.hub}</div>
        <div class="mc-pop-wrap">
          <button class="mc-pop-trigger" aria-expanded="${sessionMenuOpen ? 'true' : 'false'}" data-action="toggle-sess-menu">
            <span class="mc-pop-trigger-text">${esc(activeSessionTitle)}</span>
            ${ICON.chevron}
          </button>
          ${
            sessionMenuOpen
              ? `<div class="mc-pop-menu">
                  ${sessions
                    .map(
                      (it) => `<button class="mc-pop-opt ${it.id === dag?.rootId ? 'active' : ''}" data-action="pick-sess" data-id="${esc(it.id)}">
                        <div style="min-width:0;flex:1;">
                          <div class="mc-pop-opt-title">${esc(it.title)}</div>
                          <div class="mc-pop-opt-meta">${esc(it.updatedAt.slice(5, 16).replace('T', ' '))}</div>
                        </div>
                        ${it.id === dag?.rootId ? ICON.check : ''}
                      </button>`
                    )
                    .join('')}
                </div>`
              : ''
          }
        </div>
        <button class="mc-btn mc-btn-sm ${livePolling ? 'active' : ''}" data-action="toggle-live" title="${livePolling ? '点击暂停自动实时追踪' : '点击恢复自动实时追踪'}">
          <span class="mc-dot ${livePolling || termData.runningCount > 0 || runningAgents.length > 0 ? 'running' : 'idle'}" style="width:5px;height:5px;"></span>${livePolling ? '追踪中' : '已暂停'}
        </button>
        <button class="mc-btn mc-btn-icon" data-action="refresh" title="刷新">${ICON.refresh}</button>
      </div>

      <div class="mc-kpi-strip">
        <span class="mc-kpi-pill">耗时 <strong>${fmtMs(s.wallMs)}</strong></span>
        <span class="mc-kpi-pill">集群 <strong>${s.agentCount}</strong> 代理</span>
        ${
          runningAgents.length > 0
            ? `<button class="mc-kpi-pill running" data-action="focus-running" title="点击循环定位正在活动的子代理"><span class="mc-dot" data-phase="${effectiveHeroPhase}" style="width:5px;height:5px;"></span>活动中 <strong>${runningAgents.length}</strong></button>`
            : ''
        }
        <span class="mc-kpi-pill">Token <strong>${fmtTokens(s.totalTokens)}</strong></span>
        <span class="mc-kpi-pill ${s.unresolvedErrorCount > 0 ? 'danger' : s.retryCount > 0 ? 'warn' : 'ok'}">重试/错 <strong>${s.retryCount}/${s.unresolvedErrorCount}</strong></span>
        ${
          termData.runningCount > 0
            ? `<button class="mc-kpi-pill running" data-action="jump-terminals"><span class="mc-dot term-running" style="width:5px;height:5px;"></span>后台 <strong>${termData.runningCount}</strong> 运行中</button>`
            : ''
        }
      </div>

      ${errorMsg ? `<div class="mc-error">${esc(errorMsg)}</div>` : ''}
      ${notice ? `<div class="mc-notice">${esc(notice)}</div>` : ''}
    </header>

    <section class="mc-stage" id="mc-stage">
      ${viewMode === 'graph' ? renderGraphHtml(models, layout) : renderTreeHtml(dag.agents)}
      ${
        phaseLegendOpen
          ? `<div class="mc-phase-legend" data-graph-controls>
              <button class="mc-legend-pill ${previewPhase === '' ? 'active' : ''}" data-action="preview-phase" data-val="">实时</button>
              ${(['thinking', 'researching', 'coding', 'terminal', 'delegating', 'waiting_user', 'done'] as AgentPhase[])
                .map(
                  (p) => `<button class="mc-legend-pill ${previewPhase === p ? 'active' : ''}" data-action="preview-phase" data-val="${p}" title="在${selectedAgent ? '选中节点' : '主代理'}上预览「${PHASE_DISPLAY[p].label}」流光">
                    <span class="mc-dot" data-phase="${p}" style="width:5.5px;height:5.5px;"></span>${PHASE_DISPLAY[p].short}
                  </button>`
                )
                .join('')}
            </div>`
          : ''
      }
      <div class="mc-controls" data-graph-controls>
        <button class="mc-ctrl-btn ${phaseLegendOpen || previewPhase ? 'active' : ''}" data-action="toggle-phase-legend" title="展开/收起多环节流光图例与实时预览">✦ 流光</button>
        <button class="mc-ctrl-btn" data-action="toggle-view" title="切换拓扑图 / 层级树">${viewMode === 'graph' ? `${ICON.tree}<span>树</span>` : `${ICON.graph}<span>图</span>`}</button>
        ${viewMode === 'graph' ? `<button class="mc-ctrl-btn ${foldSettled ? 'active' : ''}" data-action="toggle-fold" title="折叠已完成子代理">${foldSettled ? '展开' : '折叠'}</button>` : ''}
        ${viewMode === 'graph' ? `<button class="mc-ctrl-btn" data-action="zoom-out" title="缩小">−</button><span class="mc-ctrl-zoom">${Math.round(tf.k * 100)}%</span><button class="mc-ctrl-btn" data-action="zoom-in" title="放大">+</button><button class="mc-ctrl-btn" data-action="zoom-fit" title="自适应居中">${ICON.fit}</button>` : ''}
      </div>
    </section>

    <section class="mc-drawer-shell ${drawerCollapsed ? 'collapsed' : ''}" id="mc-drawer" style="height:${drawerCollapsed ? 34 : drawerHeight}px;">
      <div class="mc-drawer-resize" id="mc-drawer-resize" title="拖拽调整下方抽屉高度"></div>
      <div class="mc-tabs-head">
        <div class="mc-seg">
          <button class="${activeTab === 'terminals' ? 'active' : ''}" data-action="tab" data-val="terminals">${termData.runningCount > 0 ? `<span class="mc-dot term-running" style="width:5px;height:5px;"></span>` : ''}&gt;_ 终端 (${termData.runningCount}/${termData.totalCount})</button>
          <button class="${activeTab === 'timeline' ? 'active' : ''}" data-action="tab" data-val="timeline">时序</button>
          <button class="${activeTab === 'files' ? 'active' : ''}" data-action="tab" data-val="files">文件 (${s.touchedFileCount})</button>
          <button class="${activeTab === 'distill' ? 'active' : ''}" data-action="tab" data-val="distill">蒸馏</button>
        </div>
        <div class="mc-row-nowrap" style="min-width:0;justify-content:flex-end;flex:1;">
          ${
            drawerCollapsed && topActiveTask
              ? `<span class="mc-drawer-ticker">${esc(topActiveTask.title)}${topActiveTask.progressLabel ? ` · ${esc(topActiveTask.progressLabel)}` : ''}</span>`
              : selectedAgent
                ? `<button class="mc-chip clickable active" data-action="clear-agent" title="取消代理聚焦">${esc(selectedAgent.role.slice(0, 10))} ×</button>`
                : ''
          }
          <button class="mc-btn mc-btn-icon" data-action="toggle-drawer" title="${drawerCollapsed ? '展开底部抽屉' : '收起底部抽屉（放大集群画布）'}">${drawerCollapsed ? ICON.chevronUp : ICON.chevron}</button>
        </div>
      </div>

      ${
        drawerCollapsed
          ? ''
          : `<div class="mc-tabs-body">
        ${
          activeTab === 'terminals'
            ? `
          ${activeTerminals
            .map((t) => {
              const open = expandedTermIds.has(t.id);
              const liveTail = termTailCache.get(t.id) ?? t.outputTail;
              const pct = t.progressPct !== null ? Math.max(2, Math.min(100, t.progressPct)) : null;
              return `<div class="mc-term-card">
                <div class="mc-step-head" data-action="toggle-term" data-id="${esc(t.id)}" data-agent="${esc(t.agentId)}" data-step="${t.stepIndex}">
                  <span class="mc-dot term-running"></span>
                  <span class="mc-chip cyan">${modeBadgeText(t.mode)}</span>
                  <span class="mc-step-summary" title="${esc(t.command)}"><strong>${esc(t.title)}</strong></span>
                  ${t.progressLabel ? `<span class="mc-chip cyan">${esc(t.progressLabel)}</span>` : ''}
                  <span class="mc-mono" data-live-start="${t.startMs}" style="color:var(--mc-cyan);flex-shrink:0;">${fmtMs(Date.now() - t.startMs)}</span>
                </div>
                <div class="mc-prog-track"><div class="mc-prog-fill ${pct === null ? 'indeterminate' : ''}" style="${pct !== null ? `width:${pct}%;` : ''}"></div></div>
                <div class="mc-row-between" style="font-size:10px;color:var(--mc-sub);">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(t.lastOutputLine || t.command)}</span>
                  <span class="mc-mono" style="flex-shrink:0;">${t.pid ? `PID ${t.pid} · ${t.cpuPct}% · ${t.memMb}MB` : esc(t.agentRole.slice(0, 10))}</span>
                </div>
                ${
                  open
                    ? `<div class="mc-term-tail" data-term-id="${esc(t.id)}">${esc(liveTail || '(等待输出流…)')}</div>
                       <div class="mc-row" style="justify-content:flex-end;">
                         <button class="mc-btn mc-btn-sm" data-action="refresh-term" data-id="${esc(t.id)}">刷新日志</button>
                       </div>`
                    : ''
                }
              </div>`;
            })
            .join('')}
          ${
            activeTerminals.length === 0 && recentTerminals.length === 0
              ? `<div style="color:var(--mc-sub);font-size:11px;padding:14px 6px;text-align:center;">暂无执行中或历史终端任务。</div>`
              : ''
          }
          ${recentTerminals.length > 0 && activeTerminals.length === 0 ? `<div style="font-size:10px;color:var(--mc-sub);padding:1px 2px;">当前无运行中后台任务 · 近期命令记录：</div>` : ''}
          ${recentTerminals
            .slice(0, 18)
            .map((t) => {
              const open = expandedTermIds.has(t.id);
              const liveTail = termTailCache.get(t.id) ?? t.outputTail;
              return `<div class="mc-step ${t.state === 'error' ? 'error' : ''}">
                <div class="mc-step-head" data-action="toggle-term" data-id="${esc(t.id)}" data-agent="${esc(t.agentId)}" data-step="${t.stepIndex}">
                  <span class="mc-step-icon ${t.state === 'error' ? 'error' : 'command'}">${ICON.command}</span>
                  <span class="mc-step-summary" title="${esc(t.command)}">${esc(t.title)}</span>
                  <span class="mc-chip ${t.state === 'error' ? 'danger' : t.state === 'killed' ? 'warn' : 'ok'}">${t.state === 'killed' ? '已终止' : `exit ${t.exitCode ?? 0}`}</span>
                  <span class="mc-mono" style="color:var(--mc-sub);min-width:30px;text-align:right;">${fmtMs(t.durationMs)}</span>
                </div>
                ${open ? `<div class="mc-term-tail" data-term-id="${esc(t.id)}">${esc(liveTail || t.command)}</div>` : ''}
              </div>`;
            })
            .join('')}
        `
            : ''
        }

        ${
          activeTab === 'timeline'
            ? `
          <div class="mc-row">
            ${dag.turns.map((t) => `<button class="mc-chip clickable ${selectedTurns.has(t.turn) ? 'active' : ''}" data-action="filter-turn" data-turn="${t.turn}" title="${esc(t.title)}">Turn #${t.turn}</button>`).join('')}
            ${selectedTurns.size > 0 ? `<button class="mc-chip clickable" data-action="clear-turns">全部</button>` : ''}
          </div>
          ${filteredTimeline
            .slice(-60)
            .map((ev) => {
              if (ev.kind === 'user') {
                return `<div class="mc-turn-head"><span class="mc-chip active">Turn #${ev.turn}</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(ev.summary)}</span></div>`;
              }
              const pct = Math.max(8, Math.min(100, Math.round(((ev.durationMs || 200) / maxDur) * 100)));
              const iconCls = ev.isError && !ev.recoveredRetry ? 'error' : ev.recoveredRetry ? 'retry' : ev.category;
              const open = expandedGroupIds.has(ev.id);
              const wfCls = ev.isError && !ev.recoveredRetry ? 'error' : slowIds.has(ev.id) ? 'slow' : ev.kind === 'subagent' ? 'subagent' : '';
              return `<div class="mc-step ${ev.recoveredRetry ? 'retry' : ev.isError ? 'error' : ''}">
                <div class="mc-step-head" data-action="toggle-ev" data-id="${esc(ev.id)}">
                  <span class="mc-step-icon ${iconCls}">${catIcon(ev.category)}</span>
                  <span class="mc-step-summary" title="${esc(ev.summary)}">${esc(ev.summary || ev.name)}</span>
                  ${ev.recoveredRetry ? `<span class="mc-chip warn">重试</span>` : ev.isError ? `<span class="mc-chip danger">exit ${ev.exitCode ?? 'err'}</span>` : ''}
                  <div class="mc-wf-wrap"><div class="mc-wf-fill ${wfCls}" style="width:${pct}%;"></div></div>
                  <span class="mc-mono" style="color:var(--mc-sub);min-width:30px;text-align:right;">${fmtMs(ev.durationMs)}</span>
                </div>
                ${
                  open
                    ? ev.isGroup && ev.children?.length
                      ? `<div class="mc-step-detail">${ev.children.map((ch) => `• ${esc(ch.summary)} (${fmtMs(ch.durationMs)})`).join('\n')}</div>`
                      : `<div class="mc-step-detail">${esc(ev.commandPreview || ev.displayPath || ev.filePath || ev.name)}${ev.resultSnippet ? `\n${esc(ev.resultSnippet)}` : ''}</div>`
                    : ''
                }
              </div>`;
            })
            .join('')}
        `
            : ''
        }

        ${
          activeTab === 'files'
            ? dag.blastRadius.length === 0
              ? `<div style="color:var(--mc-sub);font-size:11px;padding:10px;text-align:center;">未修改工作区文件。</div>`
              : dag.blastRadius
                  .map((f) => {
                    const open = expandedFiles.has(f.path);
                    return `<div class="mc-step">
                      <div class="mc-step-head" data-action="toggle-file" data-path="${esc(f.path)}">
                        <span class="mc-step-icon edit">${ICON.edit}</span>
                        <span class="mc-step-summary mc-mono" title="${esc(f.path)}">${esc(f.name)}</span>
                        ${f.isHotspot ? `<span class="mc-chip danger">热点</span>` : ''}
                        <span class="mc-chip">改${f.modCount}</span>
                        <button class="mc-btn mc-btn-icon" style="width:20px;height:20px;" data-action="open-file" data-path="${esc(f.path)}" title="预览文件">${ICON.ext}</button>
                      </div>
                      ${open ? `<div class="mc-step-detail">${esc(f.path)}\n读 ${f.reads} · 写 ${f.writes} · 改 ${f.edits}${f.errorAfterEdit ? ' · 改后报错' : ''}</div>` : ''}
                    </div>`;
                  })
                  .join('')
            : ''
        }

        ${
          activeTab === 'distill'
            ? `
          <div class="mc-row-nowrap">
            <input class="mc-input" id="mc-skill-name" placeholder="skill-name" value="${esc(skillNameDraft || trace?.skillName || '')}" style="flex:1;min-width:0;" />
            <div class="mc-seg">
              <button class="${skillScope === 'global' ? 'active' : ''}" data-action="set-scope" data-val="global">全局</button>
              <button class="${skillScope === 'workspace' ? 'active' : ''}" data-action="set-scope" data-val="workspace">工作区</button>
            </div>
          </div>
          ${skillScope === 'workspace' ? `<input class="mc-input" id="mc-ws-root" placeholder="工作区绝对路径" value="${esc(workspaceRootDraft)}" />` : ''}
          ${
            trace
              ? `<div class="mc-row">
                  <span class="mc-chip ok">保留 ${trace.keptCount} 步</span>
                  <span class="mc-chip warn">净洗 ${trace.prunedCount} 步</span>
                  ${trace.dependencies.length > 0 ? `<span class="mc-chip active">依赖 ${esc(trace.dependencies.join(', '))}</span>` : ''}
                  <button class="mc-btn mc-btn-sm" data-action="toggle-draft">${showDraftEditor ? '收起' : '编辑'}</button>
                </div>
                ${showDraftEditor ? `<textarea class="mc-textarea mc-mono" id="mc-draft-md" rows="4">${esc(draftMarkdownEdit || trace.draftMarkdown)}</textarea>` : ''}`
              : ''
          }
          <div class="mc-row-between">
            <button class="mc-btn mc-btn-sm" data-action="save-draft">0-Token 安装</button>
            <button class="mc-btn mc-btn-primary mc-btn-sm" data-action="bg-distill">后台泛化安装</button>
          </div>
        `
            : ''
        }
      </div>`
      }
    </section>
  `;

  for (const m of models) mountedNodeIds.add(m.id);
  lastRenderedDigest = computeDagDigest(dag);
  restoreScrollPositions(root);
  bindEvents(root, layout);
}

function bindEvents(root: HTMLElement, layout: { boxes: Map<string, LayoutBox>; width: number; height: number }): void {
  // 监听所有可滚动容器：实时记录位置并在触控板滚动/惯性滑行期间暂缓后台轮询重绘
  const attachScrollGuard = (selector: string, onScroll: (el: HTMLElement) => void) => {
    root.querySelectorAll(selector).forEach((node) => {
      const el = node as HTMLElement;
      el.addEventListener(
        'scroll',
        () => {
          onScroll(el);
          lastScrollOrWheelAt = performance.now();
        },
        { passive: true }
      );
      el.addEventListener(
        'wheel',
        () => {
          lastScrollOrWheelAt = performance.now();
        },
        { passive: true }
      );
    });
  };
  attachScrollGuard('.mc-pop-menu', (el) => { savedPopScrollTop = el.scrollTop; });
  attachScrollGuard('.mc-tabs-body', (el) => { savedTabsScrollTop = el.scrollTop; });
  attachScrollGuard('.mc-tree', (el) => { savedTreeScrollTop = el.scrollTop; });
  attachScrollGuard('.mc-kpi-strip', (el) => { savedKpiScrollLeft = el.scrollLeft; });
  attachScrollGuard('.mc-term-tail[data-term-id]', (el) => {
    const id = el.getAttribute('data-term-id');
    if (id) savedTermTailScroll.set(id, el.scrollTop);
  });

  const stageEl = root.querySelector('#mc-stage') as HTMLElement | null;
  if (stageEl) {
    stageHeight = stageEl.clientHeight || stageHeight;
  }

  // 底部抽屉拖拽调高（112px - 300px）
  const resizeHandle = root.querySelector('#mc-drawer-resize') as HTMLElement | null;
  if (resizeHandle && !drawerCollapsed) {
    resizeHandle.addEventListener('pointerdown', (e: PointerEvent) => {
      e.preventDefault();
      const startY = e.clientY;
      const origH = drawerHeight;
      const onMove = (mv: PointerEvent) => {
        const delta = startY - mv.clientY;
        const maxH = Math.min(300, Math.round(window.innerHeight * 0.36));
        drawerHeight = Math.max(112, Math.min(maxH, origH + delta));
        const dr = document.getElementById('mc-drawer');
        if (dr) dr.style.height = `${drawerHeight}px`;
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        const st = document.getElementById('mc-stage');
        if (st) {
          stageHeight = st.clientHeight;
          stageWidth = st.clientWidth;
        }
        render();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  const canvas = root.querySelector('#mc-canvas') as HTMLElement | null;
  if (canvas) {
    canvas.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      if (target.closest('.mc-node') || target.closest('[data-graph-controls]')) return;
      if (glideFrame) { cancelAnimationFrame(glideFrame); glideFrame = 0; }
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = tf.x;
      const origY = tf.y;
      dragTravel = 0;
      const onMove = (mv: PointerEvent) => {
        const dx = mv.clientX - startX;
        const dy = mv.clientY - startY;
        dragTravel = Math.max(dragTravel, Math.abs(dx) + Math.abs(dy));
        if (dragTravel <= CLICK_TOLERANCE) return;
        userTouchedView = true;
        dragging = true;
        canvas.classList.add('dragging');
        tf = { x: origX + dx, y: origY + dy, k: tf.k };
        applyCanvasTransformOnly();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        dragging = false;
        canvas.classList.remove('dragging');
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    canvas.addEventListener('dblclick', (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest('.mc-node') || (e.target as HTMLElement).closest('[data-graph-controls]')) return;
      userTouchedView = false;
      glideTransformTo(computeFitTransform(layout.width, layout.height, stageWidth, Math.max(200, stageHeight - 4)));
    });

    canvas.addEventListener(
      'wheel',
      (e: WheelEvent) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const nextK = Math.max(0.45, Math.min(2, tf.k * Math.exp(-e.deltaY * 0.0014)));
        if (nextK === tf.k) return;
        userTouchedView = true;
        tf = { x: mx - (mx - tf.x) * (nextK / tf.k), y: my - (my - tf.y) * (nextK / tf.k), k: nextK };
        applyCanvasTransformOnly();
      },
      { passive: false }
    );
  }

  root.querySelector('#mc-skill-name')?.addEventListener('input', (e) => { skillNameDraft = (e.target as HTMLInputElement).value; });
  root.querySelector('#mc-ws-root')?.addEventListener('input', (e) => { workspaceRootDraft = (e.target as HTMLInputElement).value; });
  root.querySelector('#mc-draft-md')?.addEventListener('input', (e) => { draftMarkdownEdit = (e.target as HTMLTextAreaElement).value; });

  root.querySelectorAll('[data-action]').forEach((el) => {
    el.addEventListener('click', (ev) => {
      const action = el.getAttribute('data-action');
      if (action === 'select-agent' && dragTravel > CLICK_TOLERANCE) { dragTravel = 0; return; }
      ev.stopPropagation();
      dragTravel = 0;
      if (action === 'refresh') {
        void callAppTool('app_get_session_dag', { conversationId: dag?.rootId }).then(() => { syncTimers(); render(); });
      } else if (action === 'toggle-live') {
        livePolling = !livePolling;
        syncTimers();
        render();
      } else if (action === 'focus-running') {
        const activeList = (dag?.agents || []).filter((a) => a.state === 'running');
        if (activeList.length > 0) {
          const ordered = [...activeList].sort((a, b) => {
            const aLeaf = a.phase !== 'delegating' ? 0 : 1;
            const bLeaf = b.phase !== 'delegating' ? 0 : 1;
            if (aLeaf !== bLeaf) return aLeaf - bLeaf;
            return b.depth - a.depth;
          });
          const picked = ordered[focusRunningCursor % ordered.length];
          focusRunningCursor = (focusRunningCursor + 1) % ordered.length;
          selectedAgentId = picked.id;
          if (activeTab === 'distill') void refreshGoldenTrace();
          else render();
        }
      } else if (action === 'jump-terminals') {
        drawerCollapsed = false;
        activeTab = 'terminals';
        savedTabsScrollTop = 0;
        render();
      } else if (action === 'toggle-drawer') {
        drawerCollapsed = !drawerCollapsed;
        render();
        setTimeout(() => {
          const st = document.getElementById('mc-stage');
          if (st) { stageWidth = st.clientWidth; stageHeight = st.clientHeight; render(); }
        }, 20);
      } else if (action === 'toggle-sess-menu') {
        sessionMenuOpen = !sessionMenuOpen;
        if (!sessionMenuOpen) {
          savedPopScrollTop = 0;
          pendingDeferredRender = false;
        }
        render();
      } else if (action === 'pick-sess') {
        const id = el.getAttribute('data-id') || '';
        sessionMenuOpen = false;
        savedPopScrollTop = 0;
        savedTabsScrollTop = 0;
        savedTreeScrollTop = 0;
        pendingDeferredRender = false;
        selectedAgentId = '';
        selectedTurns.clear();
        mountedNodeIds.clear();
        prevBoxes.clear();
        drawnBoxes.clear();
        userTouchedView = false;
        void callAppTool('app_get_session_dag', { conversationId: id }).then(() => { syncTimers(); render(); });
      } else if (action === 'toggle-phase-legend') {
        phaseLegendOpen = !phaseLegendOpen;
        if (!phaseLegendOpen) previewPhase = '';
        render();
      } else if (action === 'preview-phase') {
        const val = (el.getAttribute('data-val') || '') as AgentPhase | '';
        previewPhase = previewPhase === val ? '' : val;
        render();
      } else if (action === 'toggle-view') {
        viewMode = viewMode === 'graph' ? 'tree' : 'graph';
        render();
      } else if (action === 'toggle-fold') {
        foldSettled = !foldSettled;
        expandedFoldIds.clear();
        if (dag) animateLayoutTo(layoutGraph(buildGraphModels(dag.agents), stageWidth).boxes, () => render());
        render();
      } else if (action === 'expand-fold') {
        expandedFoldIds.add(el.getAttribute('data-id') || '');
        if (dag) animateLayoutTo(layoutGraph(buildGraphModels(dag.agents), stageWidth).boxes, () => render());
        render();
      } else if (action === 'zoom-in') {
        userTouchedView = true;
        glideTransformTo({ ...tf, k: Math.min(2, tf.k * 1.18) });
      } else if (action === 'zoom-out') {
        userTouchedView = true;
        glideTransformTo({ ...tf, k: Math.max(0.45, tf.k / 1.18) });
      } else if (action === 'zoom-fit') {
        userTouchedView = false;
        glideTransformTo(computeFitTransform(layout.width, layout.height, stageWidth, Math.max(200, stageHeight - 4)));
      } else if (action === 'select-agent') {
        const id = el.getAttribute('data-id') || '';
        selectedAgentId = selectedAgentId === id ? '' : id;
        if (activeTab === 'distill') void refreshGoldenTrace();
        else render();
      } else if (action === 'clear-agent') {
        selectedAgentId = '';
        if (activeTab === 'distill') void refreshGoldenTrace();
        else render();
      } else if (action === 'tab') {
        activeTab = el.getAttribute('data-val') as 'terminals' | 'timeline' | 'files' | 'distill';
        savedTabsScrollTop = 0;
        if (drawerCollapsed) drawerCollapsed = false;
        if (activeTab === 'distill' && !trace) void refreshGoldenTrace();
        else render();
      } else if (action === 'toggle-term') {
        const id = el.getAttribute('data-id') || '';
        if (expandedTermIds.has(id)) {
          expandedTermIds.delete(id);
          render();
        } else {
          expandedTermIds.add(id);
          const allT = [...(dag?.terminalTasks?.active || []), ...(dag?.terminalTasks?.recent || [])];
          const task = allT.find((x) => x.id === id);
          if (task && task.hasOutputFile) void fetchTerminalTail(task);
          else render();
        }
      } else if (action === 'refresh-term') {
        const id = el.getAttribute('data-id') || '';
        const allT = [...(dag?.terminalTasks?.active || []), ...(dag?.terminalTasks?.recent || [])];
        const task = allT.find((x) => x.id === id);
        if (task) void fetchTerminalTail(task);
      } else if (action === 'filter-turn') {
        const t = Number(el.getAttribute('data-turn'));
        if (selectedTurns.has(t)) selectedTurns.delete(t);
        else selectedTurns.add(t);
        if (activeTab === 'distill') void refreshGoldenTrace();
        else render();
      } else if (action === 'clear-turns') {
        selectedTurns.clear();
        render();
      } else if (action === 'toggle-ev') {
        const id = el.getAttribute('data-id') || '';
        if (expandedGroupIds.has(id)) expandedGroupIds.delete(id);
        else expandedGroupIds.add(id);
        render();
      } else if (action === 'toggle-file') {
        const p = el.getAttribute('data-path') || '';
        if (expandedFiles.has(p)) expandedFiles.delete(p);
        else expandedFiles.add(p);
        render();
      } else if (action === 'open-file') {
        void openFilePreview(el.getAttribute('data-path') || '');
      } else if (action === 'set-scope') {
        skillScope = el.getAttribute('data-val') === 'workspace' ? 'workspace' : 'global';
        render();
      } else if (action === 'toggle-draft') {
        showDraftEditor = !showDraftEditor;
        render();
      } else if (action === 'save-draft') {
        void saveDraftZeroToken();
      } else if (action === 'bg-distill') {
        void runBackgroundDistill();
      }
    });
  });
}

document.addEventListener('click', (e) => {
  if (!sessionMenuOpen) return;
  if (!(e.target as HTMLElement).closest('.mc-pop-wrap')) {
    sessionMenuOpen = false;
    savedPopScrollTop = 0;
    pendingDeferredRender = false;
    render();
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sessionMenuOpen) {
    sessionMenuOpen = false;
    savedPopScrollTop = 0;
    pendingDeferredRender = false;
    render();
  }
});

const ro = new ResizeObserver(() => {
  const st = document.getElementById('mc-stage');
  const nextW = st?.clientWidth || Math.max(280, window.innerWidth - 16);
  const nextH = st?.clientHeight || stageHeight;
  if (Math.abs(nextW - stageWidth) >= 8 || Math.abs(nextH - stageHeight) >= 8) {
    stageWidth = nextW;
    stageHeight = nextH;
    if (dag) render();
  }
});
ro.observe(document.documentElement);

app.ontoolinput = () => { errorMsg = ''; notice = ''; };
app.ontoolresult = (res: any) => {
  if (res?.structuredContent?.dag) {
    dag = res.structuredContent.dag as SessionDag;
    if (Array.isArray(res.structuredContent.sessions)) sessions = res.structuredContent.sessions;
    syncTimers();
    render();
  }
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  stageWidth = Math.max(280, window.innerWidth - 16);
  await callAppTool('app_get_session_dag', {});
  syncTimers();
  render();
}

void boot();
