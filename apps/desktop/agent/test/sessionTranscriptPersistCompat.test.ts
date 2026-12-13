import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// MR-1（mr1-transcript）：legacy 路由兼容——session.ts / persistence.ts 公共 API 经
// SessionTranscriptSink 单一权威后行为保持。覆盖：addMessage 同步可见性（fast-path）/
// addMessageAwaited 耐久边界 / flushSessionTranscript / deleteSession 防复活 + 同 id
// 重建（createSession reset）/ truncateSessionFromMessage 重写经 sink / loader 坏行容错不变。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type { SessionMessage } from '../src/types';

let projectPath = '';
let sessionsDir = '';

function jsonlPath(sessionId: string): string {
  return path.join(sessionsDir, `${sessionId}.jsonl`);
}

function readLines(sessionId: string): string[] {
  return readFileSync(jsonlPath(sessionId), 'utf-8').split('\n').filter(Boolean);
}

function mkMsg(id: string, role: SessionMessage['role'], content: string): SessionMessage {
  return { id, role, content, createdAt: 1 };
}

beforeEach(() => {
  projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-compat-'));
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

describe('session/persistence legacy 路由兼容（经 sink 权威）', () => {
  it('addMessage 同步可见：调用返回即落盘（现有测试/调用方的同步读依赖不破）', async () => {
    const { createSession, addMessage } = await import('../src/agent/session');
    const session = createSession({ agentName: 'writer', projectPath });
    addMessage(session.id, mkMsg('m1', 'user', '同步'));
    // 不 await、不让位——立即读盘
    expect(readLines(session.id)).toHaveLength(1);
    addMessage(session.id, mkMsg('m2', 'assistant', '第二条'));
    expect(readLines(session.id)).toHaveLength(2);
    // retention 分类照常（内存语义不变）
    expect(session.messages[0].retention).toBe('critical'); // user → critical
  });

  it('addMessageAwaited：resolve 即 write+fsync 完成；未知会话 sessionFound:false', async () => {
    const { createSession, addMessageAwaited } = await import('../src/agent/session');
    const session = createSession({ agentName: 'writer', projectPath });
    const outcome = await addMessageAwaited(session.id, mkMsg('m1', 'user', 'awaited'));
    expect(outcome).toMatchObject({
      sessionFound: true,
      ok: true,
      appended: true,
      messageId: 'm1',
    });
    expect(readLines(session.id)).toHaveLength(1);
    expect(session.messages).toHaveLength(1);

    const missing = await addMessageAwaited('no-such-session', mkMsg('x', 'user', 'y'));
    expect(missing).toEqual({ sessionFound: false });
  });

  it('flushSessionTranscript：true（会话在）/false（不在）', async () => {
    const { createSession, flushSessionTranscript } = await import('../src/agent/session');
    const session = createSession({ agentName: 'writer', projectPath });
    await expect(flushSessionTranscript(session.id)).resolves.toBe(true);
    await expect(flushSessionTranscript('no-such-session')).resolves.toBe(false);
  });

  it('deleteSession：文件删除 + tombstone；同 id createSession 重建（reset 清 tombstone）', async () => {
    const sessionMod = await import('../src/agent/session');
    const { createSession, addMessage, deleteSession, getSession } = sessionMod;
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const session = createSession({ agentName: 'writer', projectPath });
    addMessage(session.id, mkMsg('m1', 'user', 'x'));

    expect(deleteSession(session.id)).toBe(true);
    expect(getSession(session.id)).toBeUndefined();

    // tombstone：直接对 sink 写被拒，文件不复活
    const rejected = getSessionTranscriptSink(projectPath, session.id).appendMessageSync(
      mkMsg('ghost', 'user', '复活'),
    );
    expect(rejected).toMatchObject({ ok: false, reason: 'session-deleted' });

    // 同 id 显式新建 = 新生命周期，可写
    const reborn = createSession({ id: session.id, agentName: 'writer', projectPath });
    addMessage(reborn.id, mkMsg('fresh', 'user', '新会话'));
    expect(readLines(reborn.id)).toEqual([
      JSON.stringify({
        id: 'fresh',
        role: 'user',
        content: '新会话',
        createdAt: 1,
        retention: 'critical',
      }),
    ]);
  });

  it('truncateSessionFromMessage：原子重写经 sink，保留前缀、后续 append 接续', async () => {
    const { createSession, addMessage, truncateSessionFromMessage, updateStatus } = await import(
      '../src/agent/session'
    );
    const session = createSession({ agentName: 'writer', projectPath });
    addMessage(session.id, mkMsg('m1', 'user', '一'));
    addMessage(session.id, mkMsg('m2', 'user', '二'));
    addMessage(session.id, mkMsg('m3', 'user', '三'));
    updateStatus(session.id, 'idle');

    const result = truncateSessionFromMessage(session.id, 'm2');
    expect(result).toEqual({ ok: true, removed: 2 });
    expect(readLines(session.id).map((line) => JSON.parse(line).id)).toEqual(['m1']);
    // 重写后接续追加（顺序不乱）
    addMessage(session.id, mkMsg('m4', 'user', '四'));
    expect(readLines(session.id).map((line) => JSON.parse(line).id)).toEqual(['m1', 'm4']);
  });

  it('loadMessagesFromFile 坏行容错不变（skip+warn，非 sink 触发点不修复）', async () => {
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const warn = vi
      .spyOn((await import('../src/logger')).logger, 'warn')
      .mockImplementation(() => {});
    const sessionId = 'compat-tolerance';
    writeFileSync(
      jsonlPath(sessionId),
      [
        JSON.stringify(mkMsg('m1', 'user', '好')),
        'BROKEN_MID',
        JSON.stringify(mkMsg('m2', 'user', '尾坏')),
        'null',
      ].join('\n') + '\n',
      'utf-8',
    );
    const messages = loadMessagesFromFile(projectPath, sessionId);
    expect(messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    // 未经 sink 操作：文件原样（中段与尾段坏行都不动）
    expect(readLines(sessionId)).toHaveLength(4);
    warn.mockRestore();
  });

  it('overwriteMessagesFile（workflow.ts 消费面）签名行为不变：全量重写 + 空表清空', async () => {
    const { overwriteMessagesFile, appendMessageToFile } = await import('../src/agent/persistence');
    const sessionId = 'compat-rewrite';
    appendMessageToFile(projectPath, sessionId, mkMsg('m1', 'user', '旧'));
    overwriteMessagesFile(projectPath, sessionId, [mkMsg('k1', 'user', '保留')]);
    expect(readLines(sessionId)).toEqual([JSON.stringify(mkMsg('k1', 'user', '保留'))]);
    overwriteMessagesFile(projectPath, sessionId, []);
    expect(readFileSync(jsonlPath(sessionId), 'utf-8')).toBe('');
  });
});
