import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// MR-1（mr1-transcript）：SessionTranscriptSink 核心行为——真实临时 JSONL 文件验证。
// 覆盖：写即耐久 append / 重开重建（fresh module）/ 尾部残片修复与 sidecar 保存 /
// 中段坏行不抹 / messageId 幂等去重与 conflict 拒覆盖 / legacy 同 id 直写兼容 /
// tombstone 防复活 / rewrite 重排与索引重建 / calls-results 配对与终态门 /
// unknown-call 异常观测 / 重开后 pending 重建（late output）。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type { SessionMessage } from '../src/types';

let projectPath = '';
let sessionsDir = '';
const sessionId = 'transcript-sink-session';

function jsonlPath(): string {
  return path.join(sessionsDir, `${sessionId}.jsonl`);
}

function readLines(): string[] {
  return readFileSync(jsonlPath(), 'utf-8').split('\n').filter(Boolean);
}

function mkMsg(
  id: string,
  role: SessionMessage['role'],
  content: string,
  extra?: Partial<SessionMessage>,
): SessionMessage {
  return { id, role, content, createdAt: 12345, ...extra };
}

async function freshModules() {
  // fresh module 实例 = 无任何内存状态的「重开」（文件是唯一持久事实）。真实 OS 进程
  // kill 属集成层 F 系列验收（implement.md），此处不冒充。
  vi.resetModules();
  return { sink: await import('../src/agent/sessionTranscriptSink') };
}

beforeEach(() => {
  projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-sink-'));
  sessionsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
});

afterEach(async () => {
  const { disposeAllSessionTranscriptSinks } = await import('../src/agent/sessionTranscriptSink');
  disposeAllSessionTranscriptSinks();
  const { closeDb } = await import('../src/agent/persistence');
  closeDb(projectPath);
  rmBestEffort(projectPath);
  vi.resetModules();
});

describe('sessionTranscriptSink — append 与重开', () => {
  it('append 后行完整落盘；fresh module 重开读回同一事实（内存 Map 不作为恢复证明）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    const out1 = await sink.appendMessage(mkMsg('m1', 'user', '第一条'));
    const out2 = await sink.appendMessage(mkMsg('m2', 'assistant', '第二条'));
    expect(out1).toMatchObject({ ok: true, appended: true, messageId: 'm1' });
    expect(out2).toMatchObject({ ok: true, appended: true });
    // 行以 \n 结尾（不产新裂尾）
    expect(readFileSync(jsonlPath(), 'utf-8').endsWith('\n')).toBe(true);
    expect(readLines()).toHaveLength(2);

    const reopened = await freshModules();
    const sink2 = reopened.sink.getSessionTranscriptSink(projectPath, sessionId);
    const again = await sink2.appendMessage(mkMsg('m1', 'user', '第一条'), { dedupe: true });
    expect(again).toMatchObject({ ok: true, appended: false, reason: 'duplicate' });
    expect(readLines()).toHaveLength(2);
  });

  it('同步形态 appendMessageSync 调用返回时即已落盘（同步可见性 = legacy 兼容基线）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', '同步可见'));
    // 不 await、不让位——立即同步读文件
    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).content).toBe('同步可见');
  });
});

describe('sessionTranscriptSink — 尾部修复（尾部故障注入）', () => {
  it('尾部无 \\n 的半行残片：残片保存 sidecar、仅截尾部、新行不黏在破 JSON 后', async () => {
    const good = JSON.stringify(mkMsg('m1', 'user', '完好行'));
    const partial = '{"id":"m2","role":"user","content":"半行截断——没写完';
    writeFileSync(jsonlPath(), `${good}\n${partial}`, 'utf-8');

    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    const out = sink.appendMessageSync(mkMsg('m3', 'assistant', '修复后新行'));
    expect(out).toMatchObject({ ok: true, appended: true });

    const raw = readFileSync(jsonlPath(), 'utf-8');
    expect(raw).toBe(`${good}\n${JSON.stringify(mkMsg('m3', 'assistant', '修复后新行'))}\n`);
    // 残片原字节保存
    const sidecar = path.join(sessionsDir, `${sessionId}.jsonl.corrupt`);
    expect(existsSync(sidecar)).toBe(true);
    expect(readFileSync(sidecar, 'utf-8')).toBe(partial);
  });

  it('最后一条完整行 JSON 坏（带 \\n）：整行入 sidecar，前缀保留', async () => {
    const good = JSON.stringify(mkMsg('m1', 'user', '完好行'));
    const corrupt = '{"id":"x","role":"user","content":"bad"'; // 缺右括号 + 有 \n
    writeFileSync(jsonlPath(), `${good}\n${corrupt}\n`, 'utf-8');

    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m2', 'user', '新行'));
    const raw = readFileSync(jsonlPath(), 'utf-8');
    expect(raw.startsWith(`${good}\n`)).toBe(true);
    expect(raw).not.toContain('"bad"');
    expect(readFileSync(path.join(sessionsDir, `${sessionId}.jsonl.corrupt`), 'utf-8')).toBe(
      `${corrupt}\n`,
    );
  });

  it('中段坏行不动（永不抹中段历史）——只在尾部追加', async () => {
    const m1 = JSON.stringify(mkMsg('m1', 'user', '一'));
    const m2 = JSON.stringify(mkMsg('m2', 'user', '二'));
    writeFileSync(jsonlPath(), `${m1}\nBROKEN_NOT_JSON_MIDFILE\n${m2}\n`, 'utf-8');

    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m3', 'user', '三'));
    const raw = readFileSync(jsonlPath(), 'utf-8');
    expect(raw).toContain('BROKEN_NOT_JSON_MIDFILE');
    // 中段坏行不触发 sidecar（仅尾部修复）
    expect(readdirSync(sessionsDir).some((f) => f.includes('.corrupt'))).toBe(false);
  });
});

describe('sessionTranscriptSink — 幂等去重与冲突', () => {
  it('dedupe：同 id 同 payload → duplicate no-op；不重复写行', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    const msg = mkMsg('m1', 'user', '同内容');
    expect(sink.appendMessageSync(msg, { dedupe: true })).toMatchObject({
      ok: true,
      appended: true,
    });
    expect(sink.appendMessageSync(msg, { dedupe: true })).toMatchObject({
      ok: true,
      appended: false,
      reason: 'duplicate',
    });
    expect(readLines()).toHaveLength(1);
  });

  it('dedupe：同 id 不同 payload → conflict，不静默覆盖', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', '原始'), { dedupe: true });
    const out = sink.appendMessageSync(mkMsg('m1', 'user', '篡改'), { dedupe: true });
    expect(out).toMatchObject({ ok: false, reason: 'conflict', messageId: 'm1' });
    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).content).toBe('原始');
  });

  it('键序不同的同 payload 仍判 duplicate（canonical hash 与序列化键序解耦）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', 'x'), { dedupe: true });
    // 手工构造同语义不同键序的行（模拟 store 侧 JSON 重序列化）
    const reordered = JSON.parse(
      JSON.stringify({
        retention: undefined,
        createdAt: 12345,
        content: 'x',
        role: 'user',
        id: 'm1',
      }),
    ) as SessionMessage;
    const out = sink.appendMessageSync(reordered, { dedupe: true });
    expect(out).toMatchObject({ ok: true, appended: false, reason: 'duplicate' });
    expect(readLines()).toHaveLength(1);
  });

  it('legacy 直写不去重——同 id 不同内容合法并存（既有消息 id 重复行为保持）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('dup', 'user', '第一次'));
    sink.appendMessageSync(mkMsg('dup', 'user', '第二次'));
    expect(readLines()).toHaveLength(2);
  });
});

describe('sessionTranscriptSink — tombstone 防复活（v2 持久 marker）', () => {
  it('delete 后写入拒绝、文件不复活、marker 持久化；reset（新建生命周期）后恢复可写且 marker 移除', async () => {
    const { getSessionTranscriptSink, resetTranscriptSink } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', 'x'));
    sink.deleteTranscriptSync();
    expect(existsSync(jsonlPath())).toBe(false);
    // v2：tombstone 持久化到 `<file>.deleted` marker（dispose/重启后 attach 仍执行）
    const markerPath = `${jsonlPath()}.deleted`;
    expect(existsSync(markerPath)).toBe(true);
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
    expect(marker).toMatchObject({ v: 1, sessionId });

    const rejected = sink.appendMessageSync(mkMsg('m2', 'user', '复活尝试'));
    expect(rejected).toMatchObject({ ok: false, reason: 'session-deleted' });
    expect(existsSync(jsonlPath())).toBe(false); // 不复活

    // createSession 语义：显式新生命周期清 tombstone + 删 marker
    resetTranscriptSink(projectPath, sessionId);
    const ok = sink.appendMessageSync(mkMsg('fresh', 'user', '新会话'));
    expect(ok).toMatchObject({ ok: true, appended: true });
    expect(readLines()).toHaveLength(1);
    expect(existsSync(markerPath)).toBe(false);
  });

  it('tombstone 后 rewrite 拒绝（不复活已删会话）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', 'x'));
    sink.deleteTranscriptSync();
    expect(sink.rewriteMessagesSync([mkMsg('r1', 'user', '重写复活')])).toMatchObject({
      ok: false,
      reason: 'session-deleted',
    });
    expect(existsSync(jsonlPath())).toBe(false);
  });
});

describe('sessionTranscriptSink — rewrite 顺序与状态重建', () => {
  it('rewrite 原子替换后 append 接续；索引按新内容重建（dedupe 命中新前缀）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', '一'));
    sink.appendMessageSync(mkMsg('m2', 'user', '二'));
    const kept = mkMsg('m1', 'user', '一');
    expect(sink.rewriteMessagesSync([kept])).toEqual({ ok: true });
    sink.appendMessageSync(mkMsg('m3', 'user', '三'));
    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).id).toBe('m1');
    expect(JSON.parse(lines[1]).id).toBe('m3');
    // 索引已重建：旧 m2 记忆清除，m1 仍在
    expect(sink.appendMessageSync(kept, { dedupe: true })).toMatchObject({
      appended: false,
      reason: 'duplicate',
    });
    expect(sink.appendMessageSync(mkMsg('m2', 'user', '二'), { dedupe: true })).toMatchObject({
      appended: true,
    });
  });

  it('rewrite 空表 → 文件清空（truncate 语义）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', 'x'));
    sink.rewriteMessagesSync([]);
    expect(readFileSync(jsonlPath(), 'utf-8')).toBe('');
  });
});

describe('sessionTranscriptSink — calls/results 配对与终态门', () => {
  const assistant = (): SessionMessage => ({
    id: 'a1',
    role: 'assistant',
    content: '',
    createdAt: 1,
    toolCalls: [
      { id: 'call_c1', name: 'read_file', arguments: '{}' },
      { id: 'call_c2', name: 'write_file', arguments: '{}' },
    ],
  });
  const toolMsg = (callIds: string[]): SessionMessage => ({
    id: `t-${callIds.join('-')}`,
    role: 'tool',
    content: '',
    createdAt: 2,
    toolResults: callIds.map((callId) => ({ toolCallId: callId, toolName: 'x', output: 'ok' })),
  });

  it('assistant toolCalls 登记 pending（sourceMessageId+provider call id）；结果逐个消解；settled 门不提前放行', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    const out = sink.appendMessageSync(assistant());
    expect(out).toMatchObject({ ok: true, appended: true, pendingProtocolResults: 2 });
    expect(
      sink
        .pendingProtocolResults()
        .map((p) => p.toolCallId)
        .sort(),
    ).toEqual(['call_c1', 'call_c2']);
    expect(sink.pendingProtocolResults()[0].sourceMessageId).toBe('a1');

    // 门结构锚：pending 非空 → settled 不放行（有界负断言）
    expect(sink.hasPendingProtocolResults()).toBe(true);
    await expect(sink.waitForProtocolSettled({ timeoutMs: 60 })).resolves.toBe(false);

    sink.appendMessageSync(toolMsg(['call_c1']));
    expect(sink.hasPendingProtocolResults()).toBe(true);
    // 取消/unknown 占位结果结构上照常配对（不承载效果安全证明——见交付注记）
    sink.appendMessageSync({
      ...toolMsg(['call_c2']),
      toolResults: [
        {
          toolCallId: 'call_c2',
          toolName: 'x',
          output: 'outcome-unknown 占位',
          metadata: { outcome: 'unknown' },
        },
      ],
    });
    expect(sink.hasPendingProtocolResults()).toBe(false);
    await expect(sink.waitForProtocolSettled()).resolves.toBe(true);
  });

  it('unknown-call-result 观测为异常但不阻断 append（恢复期乱序不得被写拒绝破坏）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    const out = sink.appendMessageSync(toolMsg(['call_ghost']));
    expect(out).toMatchObject({ ok: true, appended: true });
    expect(sink.pairingAnomalies()).toEqual([
      { kind: 'unknown-call-result', toolCallId: 'call_ghost', toolMessageId: 't-call_ghost' },
    ]);
  });

  it('重开（fresh module）后 pending 从盘重建——late output 补投递消解', async () => {
    const first = await import('../src/agent/sessionTranscriptSink');
    const sinkA = first.getSessionTranscriptSink(projectPath, sessionId);
    sinkA.appendMessageSync(assistant());
    expect(sinkA.hasPendingProtocolResults()).toBe(true);

    const reopened = await freshModules();
    const sinkB = reopened.sink.getSessionTranscriptSink(projectPath, sessionId);
    expect(sinkB.hasPendingProtocolResults()).toBe(true);
    expect(
      sinkB
        .pendingProtocolResults()
        .map((p) => p.toolCallId)
        .sort(),
    ).toEqual(['call_c1', 'call_c2']);
    sinkB.appendMessageSync(toolMsg(['call_c1', 'call_c2']));
    expect(sinkB.hasPendingProtocolResults()).toBe(false);
  });

  it('v2：provider call id 跨轮次复用——第二轮各自登记、各等到自己的结果（门不提前放行也不悬挂）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    const assistantTurn = (id: string): SessionMessage => ({
      id,
      role: 'assistant',
      content: '',
      createdAt: 1,
      toolCalls: [{ id: 'call_shared', name: 'read_file', arguments: '{}' }],
    });
    const toolResult = (id: string): SessionMessage => ({
      id,
      role: 'tool',
      content: '',
      createdAt: 2,
      toolResults: [{ toolCallId: 'call_shared', toolName: 'read_file', output: 'ok' }],
    });

    // 第一轮：call_shared 登记 → 消解 → settled（已完成轮次不悬挂门）
    sink.appendMessageSync(assistantTurn('a1'));
    expect(sink.pendingProtocolResults()).toEqual([
      { toolCallId: 'call_shared', sourceMessageId: 'a1', toolName: 'read_file' },
    ]);
    sink.appendMessageSync(toolResult('t1'));
    expect(sink.hasPendingProtocolResults()).toBe(false);
    await expect(sink.waitForProtocolSettled()).resolves.toBe(true);

    // 第二轮：复用同一 provider call id——必须重新进 pending（sourceMessageId=a2）
    sink.appendMessageSync(assistantTurn('a2'));
    expect(sink.hasPendingProtocolResults()).toBe(true);
    expect(sink.pendingProtocolResults()).toEqual([
      { toolCallId: 'call_shared', sourceMessageId: 'a2', toolName: 'read_file' },
    ]);
    await expect(sink.waitForProtocolSettled({ timeoutMs: 60 })).resolves.toBe(false); // 第二轮真 pending——门不提前放行
    sink.appendMessageSync(toolResult('t2'));
    expect(sink.hasPendingProtocolResults()).toBe(false);
    await expect(sink.waitForProtocolSettled()).resolves.toBe(true);
    // id 复用本身不是异常
    expect(sink.pairingAnomalies()).toEqual([]);

    // 两轮全部消解后的迟到结果 → result-reflow（不复活 pending）
    sink.appendMessageSync(toolResult('t3'));
    expect(sink.hasPendingProtocolResults()).toBe(false);
    expect(sink.pairingAnomalies()).toEqual([
      { kind: 'result-reflow', toolCallId: 'call_shared', toolMessageId: 't3' },
    ]);
  });

  it('v2：同一条消息内重复 call id → duplicate-call（登记一次）；不同消息复用不是异常', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    const dupCalls: SessionMessage = {
      id: 'a-dup',
      role: 'assistant',
      content: '',
      createdAt: 1,
      toolCalls: [
        { id: 'call_x', name: 'read_file', arguments: '{}' },
        { id: 'call_x', name: 'write_file', arguments: '{}' },
      ],
    };
    sink.appendMessageSync(dupCalls);
    expect(sink.pendingProtocolResults()).toEqual([
      { toolCallId: 'call_x', sourceMessageId: 'a-dup', toolName: 'read_file' },
    ]);
    expect(sink.pairingAnomalies()).toEqual([
      { kind: 'duplicate-call', toolCallId: 'call_x', sourceMessageId: 'a-dup' },
    ]);
    // 不同消息再次使用同 id：合法（v2 occurrence 语义），不追加异常
    sink.appendMessageSync({
      id: 'a-reuse',
      role: 'assistant',
      content: '',
      createdAt: 3,
      toolCalls: [{ id: 'call_x', name: 'read_file', arguments: '{}' }],
    });
    expect(sink.pairingAnomalies()).toHaveLength(1);
    expect(sink.pendingProtocolResults()).toHaveLength(2);
  });
});
