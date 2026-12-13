// MR-1（mr1-transcript）v2 follow-up：生命周期与权威治理——真实临时 JSONL + marker 文件。
// 覆盖：持久 tombstone 跨 dispose/re-get/fresh-module 不复活；marker 在而 JSONL 也在
// （delete 两步间崩溃）→ attach 幂等补完；共享单实例（>32 sink 无淘汰、留存旧引用与
// re-get 同一权威）；disposed 旧引用拒绝一切变更、不能覆盖新生命周期；显式 reset 与
// 普通 attach 的区别。真实 OS 进程级验证在 sessionTranscriptFreshProcess.test.ts。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type { SessionMessage } from '../src/types';

let projectPath = '';
let sessionsDir = '';
const sessionId = 'transcript-lifecycle-session';

function jsonlPath(): string {
  return path.join(sessionsDir, `${sessionId}.jsonl`);
}

function markerPath(): string {
  return `${jsonlPath()}.deleted`;
}

function readLines(): string[] {
  return readFileSync(jsonlPath(), 'utf-8').split('\n').filter(Boolean);
}

function mkMsg(id: string, content: string): SessionMessage {
  return { id, role: 'user', content, createdAt: 1 };
}

beforeEach(() => {
  projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-life-'));
  sessionsDir = path.join(projectPath, '.closure', 'sessions');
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

describe('sessionTranscriptSink — 持久 tombstone（跨 dispose / re-get / fresh module）', () => {
  it('dispose 全部 sink 后 re-get：marker 仍在 → 新实例 attach 即 tombstoned，写入拒绝、文件不复活', async () => {
    const mod1 = await import('../src/agent/sessionTranscriptSink');
    mod1.getSessionTranscriptSink(projectPath, sessionId).appendMessageSync(mkMsg('m1', '删除前'));
    mod1.getSessionTranscriptSink(projectPath, sessionId).deleteTranscriptSync();
    expect(existsSync(jsonlPath())).toBe(false);
    expect(existsSync(markerPath())).toBe(true);

    // 「LRU 淘汰 / dispose」不再抹掉 tombstone——marker 是盘上事实
    mod1.disposeAllSessionTranscriptSinks();
    const mod2 = await import('../src/agent/sessionTranscriptSink');
    const fresh = mod2.getSessionTranscriptSink(projectPath, sessionId);
    expect(fresh.appendMessageSync(mkMsg('ghost', '复活尝试'))).toMatchObject({
      ok: false,
      reason: 'session-deleted',
    });
    expect(existsSync(jsonlPath())).toBe(false);
    expect(fresh.rewriteMessagesSync([mkMsg('r1', '重写复活')])).toMatchObject({
      ok: false,
      reason: 'session-deleted',
    });

    // fresh module（内存态全空）同样从 marker 重建 tombstone
    vi.resetModules();
    const mod3 = await import('../src/agent/sessionTranscriptSink');
    expect(mod3.getSessionTranscriptSink(projectPath, sessionId).hasPendingProtocolResults()).toBe(
      false,
    );
    expect(
      mod3
        .getSessionTranscriptSink(projectPath, sessionId)
        .appendMessageSync(mkMsg('ghost2', '再试')),
    ).toMatchObject({
      ok: false,
      reason: 'session-deleted',
    });
    expect(existsSync(jsonlPath())).toBe(false);
  });

  it('marker 在而 JSONL 也在（delete 两步间崩溃）→ attach 幂等补完 unlink（删除已被授权，决不回头）', async () => {
    const good = JSON.stringify(mkMsg('m1', '历史'));
    writeFileSync(jsonlPath(), `${good}\n`, 'utf-8');
    // 模拟崩溃窗口：marker 已耐久写成、JSONL 尚未 unlink（手写 marker 等价物）
    writeFileSync(
      markerPath(),
      JSON.stringify({ v: 1, sessionId, generation: 1, deletedAt: 't' }),
      'utf-8',
    );

    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    expect(sink.appendMessageSync(mkMsg('x', '写入'))).toMatchObject({
      ok: false,
      reason: 'session-deleted',
    });
    expect(existsSync(jsonlPath())).toBe(false); // 补完 unlink
    expect(existsSync(markerPath())).toBe(true); // marker 保留（删除证据）
  });

  it('显式 reset（createSession 生命周期）≠ 普通 attach：只有 reset 解除 tombstone', async () => {
    const { getSessionTranscriptSink, resetTranscriptSink, disposeAllSessionTranscriptSinks } =
      await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'x'));
    sink.deleteTranscriptSync();

    // 普通 attach（dispose → re-get / fresh module）永远不解除
    disposeAllSessionTranscriptSinks();
    expect(
      getSessionTranscriptSink(projectPath, sessionId).appendMessageSync(mkMsg('y', '普通 attach')),
    ).toMatchObject({
      ok: false,
      reason: 'session-deleted',
    });

    // 显式 reset = 新生命周期：marker 删除、可写
    resetTranscriptSink(projectPath, sessionId);
    expect(
      getSessionTranscriptSink(projectPath, sessionId).appendMessageSync(
        mkMsg('fresh', '新生命周期'),
      ),
    ).toMatchObject({
      ok: true,
      appended: true,
    });
    expect(existsSync(markerPath())).toBe(false);
    expect(readLines().map((line) => JSON.parse(line).id)).toEqual(['fresh']); // 旧历史不复活
  });
});

describe('sessionTranscriptSink — 进程内权威治理（v2 共享单实例，无淘汰）', () => {
  it('同 key 恒同一实例：留存旧引用 + 创建 >32 个其他 sink 后 re-get，仍共享同一权威/状态', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const oldRef = getSessionTranscriptSink(projectPath, sessionId);
    oldRef.appendMessageSync(mkMsg('m1', '共享前'));
    // 远超 v1 的 32-cap——不再有 LRU 淘汰
    for (let i = 0; i < 40; i++) {
      getSessionTranscriptSink(projectPath, `other-session-${i}`).appendMessageSync(
        mkMsg(`o${i}`, '其他会话'),
      );
    }
    const reGot = getSessionTranscriptSink(projectPath, sessionId);
    expect(reGot).toBe(oldRef); // 同一对象：无淘汰、无双权威
    // 留存旧引用注册的 dedupe 状态与 re-get 共享（同一状态对象）
    expect(oldRef.appendMessageSync(mkMsg('m1', '共享前'), { dedupe: true })).toMatchObject({
      ok: true,
      appended: false,
      reason: 'duplicate',
    });
    expect(reGot.appendMessageSync(mkMsg('m1', '共享前'), { dedupe: true })).toMatchObject({
      ok: true,
      appended: false,
      reason: 'duplicate',
    });
    expect(readLines()).toHaveLength(1);
  });

  it('dispose 后的旧引用拒绝一切变更（disposed）；新生命周期由 re-get 的新实例接管', async () => {
    const { getSessionTranscriptSink, disposeSessionTranscriptSink, resetTranscriptSink } =
      await import('../src/agent/sessionTranscriptSink');
    const staleRef = getSessionTranscriptSink(projectPath, sessionId);
    staleRef.appendMessageSync(mkMsg('m1', 'dispose 前'));
    staleRef.deleteTranscriptSync(); // 旧生命周期终结（历史 + marker 在盘）
    expect(existsSync(jsonlPath())).toBe(false);

    disposeSessionTranscriptSink(projectPath, sessionId);
    // 旧引用终结：append / rewrite / delete 全部 disposed 拒绝——不能覆盖任何后续生命周期
    expect(staleRef.appendMessageSync(mkMsg('late', '迟到写入'))).toMatchObject({
      ok: false,
      reason: 'disposed',
    });
    expect(staleRef.rewriteMessagesSync([mkMsg('r', '重写')])).toMatchObject({
      ok: false,
      reason: 'disposed',
    });
    expect(staleRef.deleteTranscriptSync()).toMatchObject({ ok: false, reason: 'disposed' });

    // re-get = 新实例；显式 reset 后新生命周期只属于新权威
    resetTranscriptSink(projectPath, sessionId);
    const fresh = getSessionTranscriptSink(projectPath, sessionId);
    expect(fresh.appendMessageSync(mkMsg('fresh', '新生命周期'))).toMatchObject({
      ok: true,
      appended: true,
    });
    // 旧的 disposed 引用依旧拒绝——不能往新生命周期写任何东西
    expect(staleRef.appendMessageSync(mkMsg('poison', '旧引用投毒'))).toMatchObject({
      ok: false,
      reason: 'disposed',
    });
    expect(readLines().map((line) => JSON.parse(line).id)).toEqual(['fresh']); // 已删旧历史不复活
  });

  it('共享实例跨 delete+reset：旧引用与当前引用是同一权威——无状态分叉，新生命周期内写一致', async () => {
    const { getSessionTranscriptSink, resetTranscriptSink } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const a = getSessionTranscriptSink(projectPath, sessionId);
    a.appendMessageSync(mkMsg('m1', '第一生命周期'));
    a.deleteTranscriptSync();
    expect(a.appendMessageSync(mkMsg('ghost', '复活'))).toMatchObject({
      ok: false,
      reason: 'session-deleted',
    });

    resetTranscriptSink(projectPath, sessionId); // createSession 路径
    const b = getSessionTranscriptSink(projectPath, sessionId);
    expect(b).toBe(a); // 未 dispose 时 re-get 即同一实例——新旧引用同权威
    b.appendMessageSync(mkMsg('n1', '新生命周期-b'));
    a.appendMessageSync(mkMsg('n2', '新生命周期-a')); // 旧引用写的就是同一权威（合法）
    expect(readLines().map((line) => JSON.parse(line).id)).toEqual(['n1', 'n2']);
    // dedupe 状态共享：任一引用登记，另一引用可见
    expect(a.appendMessageSync(mkMsg('n1', '新生命周期-b'), { dedupe: true })).toMatchObject({
      reason: 'duplicate',
    });
  });
});
