/**
 * Mission Control 黄金轨迹剪枝与 Skill 蒸馏器
 *
 * 能力：
 * 1. 免像素拖拽：支持按对话轮次（turnNumbers）或代理（agentIds）一键过滤
 * 2. 确定性试错剪枝：自动剔除报错命令、覆盖失败编辑、0 matches 盲搜与纯状态工具
 * 3. 防截断双回源：write_file 脚本优先回源工作区磁盘存活文件，其次按行读 transcript_full.jsonl
 * 4. 100% 自动识别已装 Skill 依赖（匹配 read_file(".../skills/<name>/SKILL.md")）
 * 5. 0-Token 生成合规 SKILL.md 草稿并支持路径参数化（<WORKSPACE_ROOT>）
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { buildSessionDag, readFullTranscriptRow, resolveBrainDir, unwrapToolArgs } from './dag_parser.mjs';

const NOISE_TOOLS = new Set(['update_focus', 'update_steps', 'manage_task', 'schedule', 'list_resources']);
const SKILL_PATH_RE = /\/skills\/([a-zA-Z0-9_-]+)\/SKILL\.md$/;

function slugifySkillName(input) {
  const s = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || 'distilled-workflow';
}

function parameterizeWorkspacePath(rawPath, workspaceRoot) {
  if (!rawPath) return '';
  if (workspaceRoot && rawPath.startsWith(workspaceRoot)) {
    return `<WORKSPACE_ROOT>${rawPath.slice(workspaceRoot.length)}`;
  }
  return rawPath;
}

/**
 * 确定性提取黄金步骤与已装 Skill 依赖。
 */
export function extractGoldenTrace({
  rootId,
  brainDir = resolveBrainDir(),
  turnNumbers = [],
  agentIds = [],
  workspaceRoot = '',
  skillName = '',
}) {
  const dag = buildSessionDag(rootId, brainDir);
  const fullEvents = (dag._fullEvents || []).filter((e) => e.kind !== 'user');

  const turnSet = new Set((turnNumbers || []).map(Number).filter(Number.isFinite));
  const agentSet = new Set((agentIds || []).filter(Boolean));

  const scoped = fullEvents.filter((e) => {
    if (agentSet.size > 0 && !agentSet.has(e.agentId)) return false;
    if (turnSet.size > 0 && e.agentId === dag.rootId && !turnSet.has(e.turn)) return false;
    return true;
  });

  // 自动识别已安装的 Skill 依赖
  const dependencies = new Set();
  for (const e of scoped) {
    if (e.name === 'read_file' && e.filePath) {
      const m = e.filePath.match(SKILL_PATH_RE);
      if (m && m[1]) dependencies.add(m[1]);
    }
  }

  // 统计同一文件最终被编辑/写入的最后一次索引，用于折叠失败前被覆盖的中间编辑
  let prunedCount = 0;
  const kept = [];
  const referencedScripts = [];

  for (let i = 0; i < scoped.length; i++) {
    const e = scoped[i];
    if (NOISE_TOOLS.has(e.name)) {
      prunedCount++;
      continue;
    }
    if (e.isError) {
      prunedCount++;
      continue;
    }
    if (e.zeroMatches) {
      prunedCount++;
      continue;
    }
    // 若紧接着下一步是报错重试且编辑了同一文件，折叠此中间版本
    const nextFailSameFile =
      (e.name === 'edit_file' || e.name === 'write_file') &&
      e.filePath &&
      scoped.slice(i + 1, i + 4).some((later) => later.isError) &&
      scoped.slice(i + 1, i + 6).some((later) => (later.name === 'edit_file' || later.name === 'write_file') && later.filePath === e.filePath);
    if (nextFailSameFile) {
      prunedCount++;
      continue;
    }

    // 防截断双回源：若是 write_file/edit_file，优先检查磁盘真实存活文件
    let sourceHint = 'transcript';
    let scriptRecovered = '';
    if ((e.name === 'write_file' || e.name === 'edit_file') && e.filePath) {
      if (existsSync(e.filePath)) {
        sourceHint = 'disk_live';
        if (!referencedScripts.includes(e.filePath)) {
          referencedScripts.push(e.filePath);
        }
      } else if (e.truncated) {
        const fullRow = readFullTranscriptRow(brainDir, e.agentId, e.lineNo);
        const callObj = fullRow?.tool_calls?.[0];
        if (callObj?.args) {
          const unwrapped = unwrapToolArgs(callObj.args);
          if (typeof unwrapped.Content === 'string') {
            scriptRecovered = unwrapped.Content;
            sourceHint = 'transcript_full';
          }
        }
      }
    }

    const displayPath = parameterizeWorkspacePath(e.filePath, workspaceRoot);
    const label =
      e.name === 'run_command'
        ? `执行命令：${e.summary || e.argsPreview?.CommandLine || ''}`
        : e.name === 'write_file'
          ? `写入文件：${displayPath || e.summary}`
          : e.name === 'edit_file'
            ? `修改文件：${displayPath || e.summary}`
            : e.name === 'read_file'
              ? `读取文件：${displayPath || e.summary}`
              : `${e.name}：${e.summary}`;

    kept.push({
      id: e.id,
      checked: true,
      name: e.name,
      agentRole: e.agentRole,
      turn: e.turn,
      label: label.slice(0, 120),
      filePath: displayPath,
      rawFilePath: e.filePath,
      command: e.name === 'run_command' ? String(e.argsPreview?.CommandLine || '').slice(0, 220) : '',
      sourceHint,
      hasRecoveredContent: Boolean(scriptRecovered),
      durationMs: e.durationMs,
    });
  }

  const finalSkillName = slugifySkillName(skillName || dag.title);
  const draftMarkdown = buildDraftSkillMarkdown({
    skillName: finalSkillName,
    description: `从会话「${dag.title}」蒸馏的可复用工作流（已洗掉 ${prunedCount} 步试错与噪音）。`,
    steps: kept,
    dependencies: [...dependencies],
    workspaceRoot,
  });

  return {
    rootId: dag.rootId,
    skillName: finalSkillName,
    totalScanned: scoped.length,
    prunedCount,
    keptCount: kept.length,
    dependencies: [...dependencies],
    referencedScripts: referencedScripts.map((p) => ({ path: p, name: basename(p) })),
    steps: kept,
    draftMarkdown,
  };
}

export function buildDraftSkillMarkdown({
  skillName,
  description,
  steps,
  dependencies = [],
  workspaceRoot = '',
}) {
  const safeName = slugifySkillName(skillName);
  const selected = (steps || []).filter((s) => s.checked !== false);
  const depBlock =
    dependencies.length > 0
      ? `\n## 依赖已有 Skill\n\n${dependencies.map((d) => `- \`${d}\`（直接复用，勿重复硬编码其内部步骤）`).join('\n')}\n`
      : '';

  const stepLines = selected.map((s, idx) => {
    const cmdLine = s.command ? `\n   \`\`\`bash\n   ${parameterizeWorkspacePath(s.command, workspaceRoot)}\n   \`\`\`` : '';
    const srcTag = s.sourceHint === 'disk_live' ? '（脚本已从磁盘回源）' : s.sourceHint === 'transcript_full' ? '（已从完整日志回源防截断）' : '';
    return `${idx + 1}. **${s.label}**${srcTag}${cmdLine}`;
  });

  return [
    '---',
    `name: ${safeName}`,
    `description: >-`,
    `  ${String(description || '可复用自动化工作流').replace(/\r?\n/g, ' ').trim()}`,
    '---',
    '',
    `# ${safeName}`,
    depBlock.trimEnd(),
    '## 执行步骤',
    '',
    ...(stepLines.length > 0 ? stepLines : ['1. （请在面板勾选至少 1 个黄金步骤）']),
    '',
    '## 参数约定',
    '',
    '- `<WORKSPACE_ROOT>`：目标项目根目录绝对路径。',
    '',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

export function validateSkillFrontmatter(markdown) {
  const text = String(markdown || '').trim();
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) {
    return { valid: false, error: '缺少合规 YAML frontmatter（须以 --- 开头并包含 name 与 description）。' };
  }
  const fm = m[1];
  const hasName = /^name\s*:\s*\S+/m.test(fm);
  const hasDesc = /^description\s*:\s*\S+/m.test(fm);
  if (!hasName || !hasDesc) {
    return { valid: false, error: 'YAML frontmatter 必须同时包含 name 与 description 字段。' };
  }
  return { valid: true, error: '' };
}
