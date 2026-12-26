import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  applyLiveRunStates,
  buildSessionDag,
  detectAgentPhase,
  extractCleanUserPrompt,
  parseTerminalProgress,
  resolveRootConversationId,
  shortDisambiguatedPath,
  unwrapToolArgValue,
} from '../src/dag_parser.mjs';
import { extractGoldenTrace } from '../src/distiller.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeFixtureBrain() {
  const brainDir = mkdtempSync(join(tmpdir(), 'mc-brain-'));
  const rootId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const childId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const rootLogs = join(brainDir, rootId, '.system_generated', 'logs');
  const childLogs = join(brainDir, childId, '.system_generated', 'logs');
  mkdirSync(rootLogs, { recursive: true });
  mkdirSync(childLogs, { recursive: true });

  const rootLines = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-19T10:00:00Z', content: '帮我修复构建脚本并跑通测试' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T10:00:01Z',
      model: 'gemini-pro',
      input_tokens: 1000,
      cache_read_tokens: 200,
      output_tokens: 100,
      tool_calls: [{ name: 'read_file', args: { Path: '"/Users/demo/.gemini/config/skills/research-writing-skill/SKILL.md"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T10:00:02Z',
      content: 'Created At: 2026-12-19T10:00:02Z\nCompleted At: 2026-12-19T10:00:03Z\nShowing lines',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T10:00:04Z',
      model: 'gemini-pro',
      input_tokens: 1200,
      cache_read_tokens: 800,
      output_tokens: 80,
      tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Worker"', TypeName: '"DeepCoder"' } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T10:00:05Z',
      content: `Created At: 2026-12-19T10:00:05Z\nCompleted At: 2026-12-19T10:00:06Z\n{"conversationId":"${childId}","logAbsoluteUri":"file://${join(childLogs, 'transcript.jsonl')}"}`,
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-19T10:02:05Z',
      content: `[Message] sender=${childId} content=done`,
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T10:02:06Z',
      model: 'gemini-pro',
      input_tokens: 500,
      cache_read_tokens: 400,
      output_tokens: 50,
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Fail first"' } },
      ],
    },
    {
      step_index: 7,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T10:02:07Z',
      content: 'Created At: 2026-12-19T10:02:07Z\nCompleted At: 2026-12-19T10:02:09Z\nCommand exited with code 1\nError boom',
    },
    {
      step_index: 8,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T10:02:10Z',
      model: 'gemini-pro',
      input_tokens: 600,
      cache_read_tokens: 500,
      output_tokens: 60,
      truncated_fields: ['tool_calls'],
      tool_calls: [{ name: 'write_file', args: { Path: '"/tmp/nonexistent-script.sh"', Content: '"echo <truncated 500 bytes>"' } }],
    },
    {
      step_index: 9,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T10:02:11Z',
      content: 'Created At: 2026-12-19T10:02:12Z\nCompleted At: 2026-12-19T10:02:12Z\nCreated file.',
    },
  ];

  const fullRootLines = rootLines.map((row, idx) =>
    idx === 8
      ? { ...row, truncated_fields: [], tool_calls: [{ name: 'write_file', args: { Path: '"/tmp/nonexistent-script.sh"', Content: '"#!/bin/bash\\necho FULL_CONTENT_OK"' } }] }
      : row
  );

  const childLines = [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-12-19T10:00:05Z', content: `[Message] sender=${rootId} content=start` },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T10:00:10Z',
      model: 'gemini-flash',
      input_tokens: 4000,
      cache_read_tokens: 1000,
      output_tokens: 500,
      tool_calls: [{ name: 'edit_file', args: { Path: '"/ws/a.js"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T10:00:11Z',
      content: 'Created At: 2026-12-19T10:00:11Z\nCompleted At: 2026-12-19T10:00:12Z\nMade 1 replacement',
    },
  ];

  writeFileSync(join(rootLogs, 'transcript.jsonl'), rootLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(rootLogs, 'transcript_full.jsonl'), fullRootLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(childLogs, 'transcript.jsonl'), childLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  return { brainDir, rootId, childId };
}

test('DAG parser tracks running background terminal jobs and daemon tasks with stdout progress', () => {
  const brainDir = mkdtempSync(join(tmpdir(), 'mc-term-'));
  const rootId = 'cccccccc-3333-4333-8333-333333333333';
  const logsDir = join(brainDir, rootId, '.system_generated', 'logs');
  const stepOutDir = join(brainDir, rootId, '.system_generated', 'steps', '2');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(stepOutDir, { recursive: true });
  writeFileSync(join(stepOutDir, 'output.txt'), 'Starting training...\nEpoch 3/10 - 30% [===       ]\n');

  const lines = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-19T12:00:00Z', content: '启动训练与开发服务器' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T12:00:01Z',
      model: 'gemini-pro',
      input_tokens: 100,
      output_tokens: 20,
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"python train.py"', toolSummary: '"Train model"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T12:00:02Z',
      content: 'Created At: 2026-12-19T12:00:02Z\nCompleted At: 2026-12-19T12:00:04Z\nCommand is still running in the background. Task ID: bg-42',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T12:00:05Z',
      model: 'gemini-pro',
      input_tokens: 100,
      output_tokens: 20,
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm run dev"', toolSummary: '"Dev server"', IsDaemon: 'true' } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T12:00:06Z',
      content: 'Created At: 2026-12-19T12:00:06Z\nCompleted At: 2026-12-19T12:00:07Z\nServer daemon started',
    },
  ];
  writeFileSync(join(logsDir, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  try {
    const dag = buildSessionDag(rootId, brainDir, join(brainDir, 'no-quota'));
    assert.equal(dag.terminalTasks.runningCount, 2);
    assert.equal(dag.terminalTasks.daemonCount, 1);
    const trainTask = dag.terminalTasks.active.find((t) => t.taskId === 'bg-42');
    assert.ok(trainTask);
    assert.equal(trainTask.progressPct, 30);
    assert.equal(trainTask.progressLabel, 'Epoch 3/10');
    assert.ok(dag.agents[0].activeTaskLabel.includes('Epoch 3/10') || dag.agents[0].activeTaskLabel.includes('Dev server'));
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('unwrapToolArgValue & extractCleanUserPrompt strip injected metadata cleanly', () => {
  assert.equal(unwrapToolArgValue('"Layer 0 Investigator"'), 'Layer 0 Investigator');
  assert.deepEqual(unwrapToolArgValue('{"a":1}'), { a: 1 });
  assert.equal(unwrapToolArgValue('"partial\\n<truncated>'), '"partial\\n<truncated>');

  const rawPrompt = '<USER_REQUEST>\n帮我修复构建脚本\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-19\n</ADDITIONAL_METADATA>';
  assert.equal(extractCleanUserPrompt(rawPrompt), '帮我修复构建脚本');
  const fallback = '优化界面 <USER_SETTINGS_CHANGE>changed</USER_SETTINGS_CHANGE> <ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>';
  assert.equal(extractCleanUserPrompt(fallback), '优化界面');

  assert.equal(shortDisambiguatedPath('/tmp/brain/abc/.system_generated/steps/165/output.txt'), '步骤输出缓存 #165');
  assert.equal(shortDisambiguatedPath('/Users/demo/agy-paper-arena/src/ui/styles.css'), 'agy-paper-arena/ui/styles.css');

  const prog = parseTerminalProgress('\x1b[32mEpoch 3/10 - 30% [===       ]\x1b[0m\nloss=0.412');
  assert.equal(prog.progressPct, 30);
  assert.equal(prog.progressLabel, 'Epoch 3/10');
  assert.equal(prog.lastOutputLine, 'loss=0.412');
});

test('DAG parser computes real async subagent duration, token attribution & golden distillation', () => {
  const { brainDir, rootId, childId } = makeFixtureBrain();
  try {
    // 子代理 UUID 自动向上溯源到根会话
    assert.equal(resolveRootConversationId(childId, brainDir), rootId);

    const dag = buildSessionDag(childId, brainDir, join(brainDir, 'no-quota'));
    assert.equal(dag.rootId, rootId);
    assert.equal(dag.summary.agentCount, 2);
    assert.equal(dag.summary.errorCount, 1);
    assert.equal(dag.summary.totalTokens, 3590 + 4500);

    // 验证 invoke_subagent 真实跨度 = 120s（而非 1s 派发耗时）
    const subEv = dag.events.find((e) => e.kind === 'subagent');
    assert.ok(subEv);
    assert.equal(subEv.durationMs, 120_000);
    assert.equal(subEv.childStatus, 'done');

    // 验证蒸馏器：洗掉 exit 1 报错、识别 Skill 依赖、从 transcript_full 回源防截断
    const trace = extractGoldenTrace({ rootId, brainDir, skillName: 'My Test Flow' });
    assert.equal(trace.skillName, 'my-test-flow');
    assert.ok(trace.prunedCount >= 1);
    assert.ok(trace.dependencies.includes('research-writing-skill'));
    const wfStep = trace.steps.find((s) => s.name === 'write_file');
    assert.ok(wfStep);
    assert.equal(wfStep.sourceHint, 'transcript_full');
    assert.equal(wfStep.hasRecoveredContent, true);
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Regression: settled turn (0.5s ago), <uuid>/task-N background receipt, killed/CANCELED subagent converge immediately with zero cross-step output leakage', () => {
  const brainDir = mkdtempSync(join(tmpdir(), 'mc-ghost-'));
  const rootId = 'dddddddd-4444-4444-8444-444444444444';
  const childId = 'eeeeeeee-5555-4555-8555-555555555555';
  const rootLogs = join(brainDir, rootId, '.system_generated', 'logs');
  const childLogs = join(brainDir, childId, '.system_generated', 'logs');
  const unrelatedStepDir = join(brainDir, rootId, '.system_generated', 'steps', '999');
  const taskLogDir = join(brainDir, rootId, '.system_generated', 'tasks');
  mkdirSync(rootLogs, { recursive: true });
  mkdirSync(childLogs, { recursive: true });
  mkdirSync(unrelatedStepDir, { recursive: true });
  mkdirSync(taskLogDir, { recursive: true });

  // 制造一个后续无关步骤 output.txt（例如 search_web 的提示），验证绝不会串台到后台命令
  writeFileSync(join(unrelatedStepDir, 'output.txt'), 'Note: Source URLs are HTTP redirects; check where they resolve if you need the direct link.\n');
  // 真实后台任务原生日志
  writeFileSync(join(taskLogDir, 'task-4.log'), 'Rendering 540 frames...\nDone in 48.3s\n');

  const justNowIso = new Date(Date.now() - 500).toISOString();
  const rootRows = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-19T12:00:00Z', content: '执行渲染并检查子代理' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T12:00:01Z',
      model: 'gemini-pro',
      input_tokens: 100,
      output_tokens: 20,
      tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Killed Auditor"', TypeName: '"research"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T12:00:02Z',
      content: `Created At: 2026-12-19T12:00:02Z\nCompleted At: 2026-12-19T12:00:02Z\n{"conversationId":"${childId}","logAbsoluteUri":"file://${join(childLogs, 'transcript.jsonl')}"}`,
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T12:00:03Z',
      model: 'gemini-pro',
      input_tokens: 100,
      output_tokens: 20,
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"python render.py"', toolSummary: '"Render 4K60 outro"' } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-19T12:00:04Z',
      content: `Created At: 2026-12-19T12:00:04Z\nTool is running as a background task with task id: ${rootId}/task-4\nTask Description: python render.py`,
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-19T12:00:54Z',
      content: `[Message] timestamp=2026-12-19T12:00:54Z sender=${rootId}/task-4 content=Task id "${rootId}/task-4" finished with result:\nDuration: 49s\nCommand exited with code 0.\n\nCommand output:\nDone in 48.3s\n`,
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T12:01:00Z',
      model: 'gemini-pro',
      input_tokens: 80,
      output_tokens: 20,
      tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: JSON.stringify([childId]) } }],
    },
    {
      step_index: 7,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-19T12:01:01Z',
      content: 'Created At: 2026-12-19T12:01:01Z\nCompleted At: 2026-12-19T12:01:01Z\nSuccessfully killed 1 subagent(s)',
    },
    {
      step_index: 8,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: justNowIso,
      model: 'gemini-pro',
      input_tokens: 120,
      output_tokens: 30,
      content: '全部任务已完成。',
    },
  ];
  const childRows = [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-12-19T12:00:02Z', content: `[Message] sender=${rootId} content=audit` },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: '2026-12-19T12:00:59Z', model: 'gemini-flash' },
  ];
  writeFileSync(join(rootLogs, 'transcript.jsonl'), rootRows.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(childLogs, 'transcript.jsonl'), childRows.map((l) => JSON.stringify(l)).join('\n') + '\n');

  try {
    const dag = buildSessionDag(rootId, brainDir, join(brainDir, 'no-quota'));
    assert.equal(dag.terminalTasks.runningCount, 0);
    assert.equal(dag.summary.dominantPhase, 'done');
    assert.ok(dag.agents.every((a) => a.state !== 'running'), 'no agent may remain running after completion');
    assert.equal(dag.agents[0].phase, 'done');
    assert.equal(dag.agents[1].phaseShortLabel, '已终止');
    const bgRec = dag.terminalTasks.recent.find((t) => t.taskId === `${rootId}/task-4`);
    assert.ok(bgRec);
    assert.equal(bgRec.state, 'done');
    assert.equal(bgRec.exitCode, 0);
    assert.equal(bgRec.durationMs, 49_000);
    assert.ok(!bgRec.lastOutputLine.includes('Source URLs'), 'must not leak unrelated step output.txt');
    assert.ok(bgRec.lastOutputLine.includes('Done in 48.3s'));
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('detectAgentPhase accurately distinguishes all 6 active phases and terminal states', () => {
  const now = Date.now();
  const ts = new Date(now - 2_000).toISOString();

  // 1. thinking: 刚收到 USER_INPUT
  assert.equal(detectAgentPhase({ rows: [{ type: 'USER_INPUT', created_at: ts }], lastStepMs: now - 2_000, nowMs: now }).phase, 'thinking');
  // 2. researching: read_file / tavily_search 未返回
  assert.equal(
    detectAgentPhase({
      rows: [{ type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'read_file', args: {} }] }],
      lastStepMs: now - 2_000,
      nowMs: now,
    }).phase,
    'researching'
  );
  // 3. coding: edit_file 未返回
  assert.equal(
    detectAgentPhase({
      rows: [{ type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'edit_file', args: {} }] }],
      lastStepMs: now - 2_000,
      nowMs: now,
    }).phase,
    'coding'
  );
  // 4. terminal: run_command 未返回
  assert.equal(
    detectAgentPhase({
      rows: [{ type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'run_command', args: {} }] }],
      lastStepMs: now - 2_000,
      nowMs: now,
    }).phase,
    'terminal'
  );
  // 5. delegating: 存在运行中子代理
  assert.equal(
    detectAgentPhase({
      rows: [{ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: '等待子代理' }],
      hasRunningChildren: true,
      lastStepMs: now - 2_000,
      nowMs: now,
    }).phase,
    'delegating'
  );
  // 6. waiting_user: ask_question 未返回
  assert.equal(
    detectAgentPhase({
      rows: [{ type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'ask_question', args: {} }] }],
      lastStepMs: now - 2_000,
      nowMs: now,
    }).phase,
    'waiting_user'
  );
  // 7. done: 0.5s 前刚完成纯文本 PLANNER_RESPONSE
  assert.equal(
    detectAgentPhase({
      rows: [{ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', content: '全部完成' }],
      lastStepMs: now - 500,
      nowMs: now,
    }).phase,
    'done'
  );
  // 8. error: 末尾为 ERROR_MESSAGE
  assert.equal(
    detectAgentPhase({
      rows: [{ type: 'ERROR_MESSAGE', status: 'DONE' }],
      lastStepMs: now - 500,
      nowMs: now,
    }).phase,
    'error'
  );
});

test('Regression: 4-level teamwork multi-round send_message wakeup propagates running/delegating upward', () => {
  const brainDir = mkdtempSync(join(tmpdir(), 'mc-teamwork-'));
  const rootId = '11111111-1111-4111-8111-111111111111';
  const l1Id = '22222222-2222-4222-8222-222222222222';
  const l2Id = '33333333-3333-4333-8333-333333333333';
  const engId = '44444444-4444-4444-8444-444444444444';
  const revId = '55555555-5555-4555-8555-555555555555';

  const mkDir = (id) => {
    const dir = join(brainDir, id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const writeRows = (dir, rows) => {
    writeFileSync(join(dir, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();

  const rootDir = mkDir(rootId);
  const l1Dir = mkDir(l1Id);
  const l2Dir = mkDir(l2Id);
  const engDir = mkDir(engId);
  const revDir = mkDir(revId);

  writeRows(rootDir, [
    { step_index: 0, type: 'USER_INPUT', created_at: iso(-600_000), content: '执行 4 层团队协作' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-590_000), model: 'gemini-pro', tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Teamwork Lead"' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-589_000), content: `Created At: ${iso(-589_000)}\nCompleted At: ${iso(-588_000)}\n{"conversationId":"${l1Id}","logAbsoluteUri":"file://${join(l1Dir, 'transcript.jsonl')}"}` },
    // 第 1 轮历史回调
    { step_index: 3, type: 'SYSTEM_MESSAGE', created_at: iso(-300_000), content: `[Message] sender=${l1Id} content=round1 done` },
    // 第 2 轮向下 send_message 唤醒
    { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(-60_000), model: 'gemini-pro', tool_calls: [{ name: 'send_message', args: { Recipient: `"${l1Id}"`, Message: '"round2 go"' } }] },
    { step_index: 5, type: 'GENERIC', status: 'DONE', created_at: iso(-59_000), content: `Created At: ${iso(-59_000)}\nCompleted At: ${iso(-58_000)}\nsent` },
  ]);

  writeRows(l1Dir, [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: iso(-588_000), content: `[Message] sender=${rootId} content=start` },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-580_000), model: 'gemini-pro', tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Project Orchestrator"' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-579_000), content: `Created At: ${iso(-579_000)}\nCompleted At: ${iso(-578_000)}\n{"conversationId":"${l2Id}","logAbsoluteUri":"file://${join(l2Dir, 'transcript.jsonl')}"}` },
    { step_index: 3, type: 'SYSTEM_MESSAGE', created_at: iso(-310_000), content: `[Message] sender=${l2Id} content=round1 done` },
    { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(-301_000), model: 'gemini-pro', tool_calls: [{ name: 'send_message', args: { Recipient: `"${rootId}"`, Message: '"round1 done"' } }] },
    { step_index: 5, type: 'GENERIC', status: 'DONE', created_at: iso(-300_500), content: `Created At: ${iso(-300_500)}\nCompleted At: ${iso(-300_000)}\nsent` },
    { step_index: 6, type: 'SYSTEM_MESSAGE', created_at: iso(-57_000), content: `[Message] sender=${rootId} content=round2 go` },
    { step_index: 7, type: 'PLANNER_RESPONSE', created_at: iso(-55_000), model: 'gemini-pro', tool_calls: [{ name: 'send_message', args: { Recipient: `"${l2Id}"`, Message: '"round2 go"' } }] },
    { step_index: 8, type: 'GENERIC', status: 'DONE', created_at: iso(-54_000), content: `Created At: ${iso(-54_000)}\nCompleted At: ${iso(-53_000)}\nsent` },
  ]);

  writeRows(l2Dir, [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: iso(-578_000), content: `[Message] sender=${l1Id} content=start` },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-570_000), model: 'gemini-pro', tool_calls: [
      { name: 'invoke_subagent', args: { Role: '"UE5 C++ Core Engineer"' } },
      { name: 'invoke_subagent', args: { Role: '"Gate2 Reviewer"' } },
    ] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-569_000), content: `Created At: ${iso(-569_000)}\nCompleted At: ${iso(-568_000)}\n{"conversationId":"${engId}","logAbsoluteUri":"file://${join(engDir, 'transcript.jsonl')}"}` },
    { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: iso(-569_000), content: `Created At: ${iso(-569_000)}\nCompleted At: ${iso(-568_000)}\n{"conversationId":"${revId}","logAbsoluteUri":"file://${join(revDir, 'transcript.jsonl')}"}` },
    { step_index: 4, type: 'SYSTEM_MESSAGE', created_at: iso(-320_000), content: `[Message] sender=${engId} content=round1 done` },
    { step_index: 5, type: 'SYSTEM_MESSAGE', created_at: iso(-315_000), content: `[Message] sender=${revId} content=round1 done` },
    { step_index: 6, type: 'PLANNER_RESPONSE', created_at: iso(-311_000), model: 'gemini-pro', tool_calls: [{ name: 'send_message', args: { Recipient: `"${l1Id}"`, Message: '"round1 done"' } }] },
    { step_index: 7, type: 'GENERIC', status: 'DONE', created_at: iso(-310_500), content: `Created At: ${iso(-310_500)}\nCompleted At: ${iso(-310_000)}\nsent` },
    { step_index: 8, type: 'SYSTEM_MESSAGE', created_at: iso(-52_000), content: `[Message] sender=${l1Id} content=round2 go` },
    { step_index: 9, type: 'PLANNER_RESPONSE', created_at: iso(-50_000), model: 'gemini-pro', tool_calls: [{ name: 'send_message', args: { Recipient: `"${engId}"`, Message: '"implement round2"' } }] },
    { step_index: 10, type: 'GENERIC', status: 'DONE', created_at: iso(-49_000), content: `Created At: ${iso(-49_000)}\nCompleted At: ${iso(-48_000)}\nsent` },
  ]);

  writeRows(engDir, [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: iso(-568_000), content: `[Message] sender=${l2Id} content=start` },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-321_000), model: 'gemini-flash', tool_calls: [{ name: 'send_message', args: { Recipient: `"${l2Id}"`, Message: '"round1 done"' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-320_500), content: `Created At: ${iso(-320_500)}\nCompleted At: ${iso(-320_000)}\nsent` },
    { step_index: 3, type: 'SYSTEM_MESSAGE', created_at: iso(-47_000), content: `[Message] sender=${l2Id} content=implement round2` },
    { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(-10_000), model: 'gemini-flash', tool_calls: [{ name: 'edit_file', args: { Path: '"/ws/Core.cpp"' } }] },
    { step_index: 5, type: 'GENERIC', status: 'RUNNING', created_at: iso(-9_000), content: `Created At: ${iso(-9_000)}\nEditing...` },
  ]);

  writeRows(revDir, [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: iso(-568_000), content: `[Message] sender=${l2Id} content=start` },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-316_000), model: 'gemini-flash', tool_calls: [{ name: 'send_message', args: { Recipient: `"${l2Id}"`, Message: '"round1 done"' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-315_500), content: `Created At: ${iso(-315_500)}\nCompleted At: ${iso(-315_000)}\nsent` },
  ]);

  try {
    const dag = buildSessionDag(rootId, brainDir, join(brainDir, 'no-quota'));
    const byId = new Map(dag.agents.map((a) => [a.id, a]));
    assert.equal(byId.get(engId).state, 'running');
    assert.equal(byId.get(engId).phase, 'coding');
    assert.equal(byId.get(revId).state, 'done');
    assert.equal(byId.get(l2Id).state, 'running');
    assert.equal(byId.get(l2Id).phase, 'delegating');
    assert.ok(byId.get(l2Id).activeTaskLabel.includes('UE5 C++ Core Engineer'));
    assert.equal(byId.get(l1Id).state, 'running');
    assert.equal(byId.get(l1Id).phase, 'delegating');
    assert.equal(byId.get(rootId).state, 'running');
    assert.equal(byId.get(rootId).phase, 'delegating');
    assert.equal(dag.summary.runningAgentCount, 4);
    assert.equal(dag.summary.dominantPhase, 'coding');
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Regression: long-running tool just completed uses Completed At timestamp and stays thinking', () => {
  const brainDir = mkdtempSync(join(tmpdir(), 'mc-completed-at-'));
  const rootId = '66666666-6666-4666-8666-666666666666';
  const dir = join(brainDir, rootId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const rows = [
    { step_index: 0, type: 'USER_INPUT', created_at: iso(-600_000), content: '跑一个耗时任务' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-310_000), model: 'gemini-pro', tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 300"' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-300_000), content: `Created At: ${iso(-300_000)}\nCompleted At: ${iso(-5_000)}\nCommand exited with code 0\nok` },
  ];
  writeFileSync(join(dir, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  try {
    const dag = buildSessionDag(rootId, brainDir, join(brainDir, 'no-quota'));
    assert.equal(dag.agents[0].state, 'running');
    assert.equal(dag.agents[0].phase, 'thinking');
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Regression: newly dispatched placeholder child and reverse directory discovery are mounted', () => {
  const brainDir = mkdtempSync(join(tmpdir(), 'mc-discover-'));
  const rootId = '77777777-7777-4777-8777-777777777777';
  const childA = '88888888-8888-4888-8888-888888888888'; // 无 transcript
  const childB = '99999999-9999-4999-8999-999999999999'; // 仅通过反向 sender=<rootId> 发现
  const rootDir = join(brainDir, rootId, '.system_generated', 'logs');
  const childBDir = join(brainDir, childB, '.system_generated', 'logs');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(childBDir, { recursive: true });

  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  writeFileSync(
    join(rootDir, 'transcript.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', created_at: iso(-30_000), content: '启动两个子代理' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-20_000), model: 'gemini-pro', tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Starting Worker"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-19_000), content: `Created At: ${iso(-19_000)}\nCompleted At: ${iso(-18_000)}\n{"conversationId":"${childA}"}` },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n'
  );
  writeFileSync(
    join(childBDir, 'transcript.jsonl'),
    [
      { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: iso(-15_000), content: `[Message] sender=${rootId} content=swarm task` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-5_000), model: 'gemini-flash', tool_calls: [{ name: 'read_file', args: { Path: '"/ws/a.ts"' } }] },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n'
  );

  try {
    const dag = buildSessionDag(rootId, brainDir, join(brainDir, 'no-quota'));
    const byId = new Map(dag.agents.map((a) => [a.id, a]));
    assert.ok(byId.has(childA), 'placeholder child without transcript must appear');
    assert.equal(byId.get(childA).state, 'running');
    assert.equal(byId.get(childA).role, 'Starting Worker');
    assert.ok(byId.has(childB), 'reverse-discovered child must appear');
    assert.equal(byId.get(childB).state, 'running');
    assert.equal(byId.get(childB).phase, 'researching');
    assert.equal(byId.get(rootId).state, 'running');
    assert.equal(byId.get(rootId).phase, 'delegating');
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Regression: truncated manage_subagents(list) does not falsely terminate active child', () => {
  const brainDir = mkdtempSync(join(tmpdir(), 'mc-trunc-list-'));
  const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const childId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const rootDir = join(brainDir, rootId, '.system_generated', 'logs');
  const childDir = join(brainDir, childId, '.system_generated', 'logs');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(childDir, { recursive: true });

  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  writeFileSync(
    join(rootDir, 'transcript.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', created_at: iso(-60_000), content: '检查存活子代理' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-50_000), model: 'gemini-pro', tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Long Worker"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: iso(-49_000), content: `Created At: ${iso(-49_000)}\nCompleted At: ${iso(-48_000)}\n{"conversationId":"${childId}"}` },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: iso(-20_000), model: 'gemini-pro', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] },
      { step_index: 4, type: 'GENERIC', status: 'DONE', truncated_fields: ['content'], created_at: iso(-19_000), content: `Created At: ${iso(-19_000)}\nCompleted At: ${iso(-18_000)}\nActive subagents: <truncated 500 bytes>` },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n'
  );
  writeFileSync(
    join(childDir, 'transcript.jsonl'),
    [
      { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: iso(-48_000), content: `[Message] sender=${rootId} content=work` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: iso(-10_000), model: 'gemini-flash', tool_calls: [{ name: 'edit_file', args: { Path: '"/ws/x.ts"' } }] },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n'
  );

  try {
    const dag = buildSessionDag(rootId, brainDir, join(brainDir, 'no-quota'));
    const child = dag.agents.find((a) => a.id === childId);
    assert.ok(child);
    assert.equal(child.state, 'running');
    assert.equal(child.phase, 'coding');
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('applyLiveRunStates propagates RUNNING upward through IDLE parents and converges all-IDLE cleanly', () => {
  const mkTree = () => ({
    id: 'root',
    role: 'Root',
    state: 'done',
    phase: 'done',
    phaseLabel: '已完成',
    phaseShortLabel: '完成',
    unresolvedErrorCount: 0,
    terminalTasks: [],
    events: [{ childId: 'l1', childStatus: 'done' }],
    children: [
      {
        id: 'l1',
        role: 'L1 Lead',
        state: 'done',
        phase: 'done',
        phaseLabel: '已完成',
        phaseShortLabel: '完成',
        unresolvedErrorCount: 0,
        terminalTasks: [],
        events: [{ childId: 'l2', childStatus: 'done' }],
        children: [
          {
            id: 'l2',
            role: 'L2 Worker',
            state: 'done',
            phase: 'done',
            phaseLabel: '已完成',
            phaseShortLabel: '完成',
            unresolvedErrorCount: 0,
            terminalTasks: [],
            events: [],
            children: [],
          },
        ],
      },
    ],
  });

  const tree1 = mkTree();
  applyLiveRunStates(
    tree1,
    new Map([
      ['root', 'RUN_STATE_IDLE'],
      ['l1', 'RUN_STATE_IDLE'],
      ['l2', 'RUN_STATE_RUNNING'],
    ])
  );
  assert.equal(tree1.children[0].children[0].state, 'running');
  assert.equal(tree1.children[0].children[0].phase, 'thinking');
  assert.equal(tree1.children[0].state, 'running');
  assert.equal(tree1.children[0].phase, 'delegating');
  assert.ok(tree1.children[0].activeTaskLabel.includes('L2 Worker'));
  assert.equal(tree1.state, 'running');
  assert.equal(tree1.phase, 'delegating');
  assert.equal(tree1.events[0].childStatus, 'running');

  const tree2 = tree1;
  applyLiveRunStates(
    tree2,
    new Map([
      ['root', 'RUN_STATE_IDLE'],
      ['l1', 'RUN_STATE_IDLE'],
      ['l2', 'RUN_STATE_IDLE'],
    ])
  );
  assert.equal(tree2.children[0].children[0].state, 'done');
  assert.equal(tree2.children[0].state, 'done');
  assert.equal(tree2.state, 'done');
  assert.equal(tree2.events[0].childStatus, 'done');
});

test('mission-control MCP server end-to-end smoke test', async () => {
  const { brainDir, rootId } = makeFixtureBrain();
  const dataDir = mkdtempSync(join(tmpdir(), 'mc-data-'));
  const skillsDir = mkdtempSync(join(tmpdir(), 'mc-skills-'));

  const transport = new StdioClientTransport({
    command: 'node',
    args: [join(ROOT, 'dist', 'server.cjs'), `--data-dir=${dataDir}`],
    env: {
      ...process.env,
      MISSION_CONTROL_BRAIN_DIR: brainDir,
      MISSION_CONTROL_GLOBAL_SKILLS_DIR: skillsDir,
      MISSION_CONTROL_CONVERSATION_ID: rootId,
    },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const byName = new Map(tools.tools.map((t) => [t.name, t]));
    assert.ok(byName.has('mission_open'));
    assert.ok(byName.has('mission_save_skill'));
    assert.deepEqual(byName.get('app_extract_golden_trace')._meta?.ui?.visibility, ['app']);
    const entrypoints = byName.get('mission_open')._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.equal(entrypoints.length, 1);
    assert.equal(entrypoints[0].type, 'aux_pane');
    assert.equal(entrypoints[0].hideFloatingComposer, true);
    assert.ok(!entrypoints.some((ep) => ep.type === 'global'), 'must not register left-sidebar global entrypoint');

    const openRes = await client.callTool({ name: 'mission_open', arguments: {} });
    assert.ok(!openRes.isError);
    assert.equal(openRes.structuredContent.dag.summary.agentCount, 2);
    assert.ok(Array.isArray(openRes.structuredContent.dag.groupedTimeline));

    const res = await client.readResource({ uri: 'ui://mission-control/app.html' });
    const html = res.contents[0].text;
    assert.ok(html.includes('Mission Control'));
    assert.ok(html.includes('mc-canvas'));
    assert.ok(html.includes('mc-drawer-shell'));
    assert.ok(html.includes('flex: 1 1 auto'));
    assert.ok(html.includes('data-phase="thinking"'));
    assert.ok(html.includes('mc-shimmer-research'));
    assert.ok(html.includes('mc-shimmer-coding'));
    assert.ok(html.includes('mc-shimmer-terminal'));
    assert.ok(!/<select\b/i.test(html), 'must not use ugly native <select>');
    assert.ok(!/https?:\/\/(?:cdn\.|cdnjs|unpkg|fonts\.googleapis)/i.test(html));

    assert.ok(byName.has('app_get_terminal_output'));
    assert.deepEqual(byName.get('app_get_terminal_output')._meta?.ui?.visibility, ['app']);

    // frontmatter 校验拦截
    const badSave = await client.callTool({
      name: 'mission_save_skill',
      arguments: { skillName: 'bad-skill', markdown: '# No frontmatter here at all, just text.' },
    });
    assert.equal(badSave.isError, true);

    // 正常保存
    const goodSave = await client.callTool({
      name: 'mission_save_skill',
      arguments: {
        skillName: 'demo-skill',
        markdown: '---\nname: demo-skill\ndescription: Demo distilled workflow\n---\n\n# Demo\n1. Run.\n',
        scope: 'global',
      },
    });
    assert.ok(!goodSave.isError);
    const savedText = readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8');
    assert.ok(savedText.includes('name: demo-skill'));
  } finally {
    await client.close();
    rmSync(brainDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(skillsDir, { recursive: true, force: true });
  }
});
