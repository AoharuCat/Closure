import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// MR-1（mr1-transcript）：outbox source seam v2（project-scoped）——注入式异步 source
// （生产由 shell 从 durable store 装配 + mr1-impl 适配器；此处 source 用测试替身是 seam
// 语义，JSONL 持久侧为真实临时文件，不以内存 mock 冒充恢复验证）。覆盖：
// 投递顺序（sequence）/ ack 仅在完整 append+fsync 之后（ack 携带项目身份）/
// append-before-ack 崩溃窗口重启去重补 ack / 同 id 不同 payload conflict 中止不覆盖 /
// 无 source / 坏行与异域行**中止**（v2：不跳过、不 ack、不越进）/ 同 sessionId 双项目
// 隔离 / 已删会话 drain 不复活。
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type { SessionMessage } from '../src/types';
import type {
  TranscriptOutboxAck,
  TranscriptOutboxEntry,
  TranscriptOutboxScope,
  TranscriptOutboxSource,
} from '../src/agent/sessionTranscriptSink';

let projectPath = '';
let sessionsDir = '';
const sessionId = 'transcript-outbox-session';

function jsonlPathFor(project: string, session: string): string {
  return path.join(project, WORKSPACE_DIRECTORY_NAME, 'sessions', `${session}.jsonl`);
}

function jsonlPath(): string {
  return jsonlPathFor(projectPath, sessionId);
}

function readPersistedIds(project = projectPath, session = sessionId): string[] {
  return readFileSync(jsonlPathFor(project, session), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as SessionMessage).id);
}

function mkMsg(id: string, content: string): SessionMessage {
  return { id, role: 'user', content, createdAt: 1 };
}

/**
 * 内存 outbox source 测试替身——seam 契约 v2 的真实形状（project-scoped list/ack）。
 * 正确形态：listPending 按 (projectPath, sessionId) 过滤行。`overridePending` 模拟
 * scope 泄漏的坏 source（返回异域/异会话行）。
 */
class FakeOutboxSource implements TranscriptOutboxSource {
  readonly rows: TranscriptOutboxEntry[] = [];
  readonly acks: TranscriptOutboxAck[] = [];
  /** ack 时点对 JSONL 内容的快照（证明 ack-after-append 顺序）。 */
  readonly ackTimeFileSnapshots: string[] = [];
  failAckFor = new Set<string>();
  overridePending: TranscriptOutboxEntry[] | null = null;

  listPending(scope: TranscriptOutboxScope): Promise<readonly TranscriptOutboxEntry[]> {
    if (this.overridePending) return Promise.resolve([...this.overridePending]);
    return Promise.resolve(
      this.rows.filter(
        (row) => row.projectPath === scope.projectPath && row.sessionId === scope.sessionId,
      ),
    );
  }

  acknowledge(ack: TranscriptOutboxAck): Promise<void> {
    const file = jsonlPathFor(ack.projectPath, ack.sessionId);
    this.ackTimeFileSnapshots.push(existsSync(file) ? readFileSync(file, 'utf-8') : '');
    if (this.failAckFor.has(ack.outboxId)) {
      return Promise.reject(new Error('simulated ack crash window'));
    }
    this.acks.push(ack);
    const idx = this.rows.findIndex((row) => row.outboxId === ack.outboxId);
    if (idx !== -1) this.rows.splice(idx, 1);
    return Promise.resolve();
  }

  pendingCount(): number {
    return (this.overridePending ?? this.rows).length;
  }
}

function entry(
  outboxId: string,
  messageId: string,
  sequence: number,
  content: string,
  scope: { projectPath?: string; sessionId?: string } = {},
): TranscriptOutboxEntry {
  return {
    projectPath: scope.projectPath ?? projectPath,
    sessionId: scope.sessionId ?? sessionId,
    outboxId,
    messageId,
    sequence,
    message: mkMsg(messageId, content),
  };
}

beforeEach(() => {
  projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-outbox-'));
  sessionsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
});

afterEach(async () => {
  const { setTranscriptOutboxSource, disposeAllSessionTranscriptSinks } = await import(
    '../src/agent/sessionTranscriptSink'
  );
  setTranscriptOutboxSource(null);
  disposeAllSessionTranscriptSinks();
  rmBestEffort(projectPath);
  vi.resetModules();
});

describe('sessionTranscriptSink — outbox drain（v2 project-scoped）', () => {
  it('无注入 source → no-source 报告（不抛、不写）', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    setTranscriptOutboxSource(null);
    const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report).toMatchObject({ status: 'no-source', delivered: 0 });
    expect(existsSync(jsonlPath())).toBe(false);
  });

  it('按 sequence 升序投递；ack 仅在该消息完整行已在盘之后，且携带项目身份', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const source = new FakeOutboxSource();
    source.rows.push(entry('ob2', 'm2', 2, '第二条'), entry('ob1', 'm1', 1, '第一条'));
    setTranscriptOutboxSource(source);

    const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report.status).toBe('completed');
    expect(report.delivered).toBe(2);
    expect(report.acknowledged).toBe(2);
    // 文件按 sequence 序（m1 先 m2 后）
    expect(readPersistedIds()).toEqual(['m1', 'm2']);
    // ack 携带 canonical 项目身份 + 会话身份（source 侧可复核归属）
    expect(source.acks.map((ack) => ack.outboxId)).toEqual(['ob1', 'ob2']);
    for (const ack of source.acks) {
      expect(path.resolve(ack.projectPath)).toBe(path.resolve(projectPath));
      expect(ack.sessionId).toBe(sessionId);
    }
    // ack 时点快照：每次 ack 前该消息行已完整在盘（行以 \n 结尾且可解析）
    expect(source.ackTimeFileSnapshots).toHaveLength(2);
    expect(source.ackTimeFileSnapshots[0].includes('"id":"m1"')).toBe(true);
    expect(source.ackTimeFileSnapshots[0].endsWith('\n')).toBe(true);
    expect(source.ackTimeFileSnapshots[1].includes('"id":"m2"')).toBe(true);
  });

  it('append-before-ack 崩溃窗口：ack 失败 → 消息已耐久留 pending；重启再 drain → 幂等去重 + 补 ack，不重复写行', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const source = new FakeOutboxSource();
    source.rows.push(entry('ob1', 'm1', 1, '崩溃窗口'));
    source.failAckFor.add('ob1');
    setTranscriptOutboxSource(source);
    const sink = getSessionTranscriptSink(projectPath, sessionId);

    const first = await sink.drainPendingOutbox();
    expect(first).toMatchObject({
      status: 'completed',
      delivered: 1,
      acknowledged: 0,
      ackFailures: 1,
    });
    expect(readPersistedIds()).toEqual(['m1']); // 消息已耐久
    expect(source.pendingCount()).toBe(1); // entry 留 pending

    // 「重启」：fresh module sink + 同一 source 残留 pending（重启后 ack 恢复可用）
    vi.resetModules();
    source.failAckFor.clear();
    const reopened = await import('../src/agent/sessionTranscriptSink');
    reopened.setTranscriptOutboxSource(source);
    const second = await reopened
      .getSessionTranscriptSink(projectPath, sessionId)
      .drainPendingOutbox();
    expect(second).toMatchObject({
      status: 'completed',
      delivered: 0,
      duplicates: 1,
      acknowledged: 1,
    });
    expect(readPersistedIds()).toEqual(['m1']); // 不重复写
    expect(source.pendingCount()).toBe(0);
  });

  it('同 messageId 不同 payload → conflict：不覆盖原行、不 ack、中止后续条目', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    // 盘上已有 m1 payload A（legacy 直写路径）
    getSessionTranscriptSink(projectPath, sessionId).appendMessageSync(mkMsg('m1', '原始真相'));
    const source = new FakeOutboxSource();
    source.rows.push(entry('ob1', 'm1', 1, '篡改payload'), entry('ob2', 'm2', 2, '后续条目'));
    setTranscriptOutboxSource(source);

    const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report.status).toBe('conflict');
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]).toMatchObject({ outboxId: 'ob1', messageId: 'm1', sequence: 1 });
    expect(report.stoppedAtSequence).toBe(1);
    // 原行未被覆盖；后续条目未投递；两者均未 ack
    const lines = readFileSync(jsonlPath(), 'utf-8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).content).toBe('原始真相');
    expect(source.acks).toEqual([]);
    expect(source.pendingCount()).toBe(2);
  });

  it('v2：坏行（message 非 SessionMessage 形态）中止本轮——不投递、不 ack、不静默越进后续好条目', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const source = new FakeOutboxSource();
    const bad = entry('ob-bad', 'mbad', 1, 'x');
    (bad as { message: unknown }).message = { noRole: true } as unknown;
    source.rows.push(bad, entry('ob2', 'm2', 2, '好条目'));
    setTranscriptOutboxSource(source);

    const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report.status).toBe('invalid-entry');
    expect(report.invalid).toEqual([
      { outboxId: 'ob-bad', messageId: 'mbad', sequence: 1, reason: 'malformed-entry' },
    ]);
    expect(report.stoppedAtSequence).toBe(1);
    // 好条目未被越进投递；两者均未 ack
    expect(report.delivered).toBe(0);
    expect(existsSync(jsonlPath())).toBe(false);
    expect(source.acks).toEqual([]);
    expect(source.pendingCount()).toBe(2);
  });

  it('v2：异项目行（同 sessionId、另一 project root）→ scope-mismatch 中止，不接收异域历史、不 ack', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const otherProject = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-other-'));
    try {
      const source = new FakeOutboxSource();
      // 坏 source：对 A 项目的 drain 返回了绑定 B 项目的行（同 sessionId 也不行——UUID 约定不是授权边界）
      source.overridePending = [
        entry('ob-foreign', 'm-foreign', 1, '异域行', { projectPath: otherProject }),
        entry('ob-own', 'm-own', 2, '本项目行'),
      ];
      setTranscriptOutboxSource(source);

      const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
      expect(report.status).toBe('invalid-entry');
      expect(report.invalid).toEqual([
        { outboxId: 'ob-foreign', messageId: 'm-foreign', sequence: 1, reason: 'scope-mismatch' },
      ]);
      expect(report.stoppedAtSequence).toBe(1);
      expect(existsSync(jsonlPath())).toBe(false); // 异域历史一行都不落盘
      expect(source.acks).toEqual([]);
    } finally {
      await rmBestEffort(otherProject);
    }
  });

  it('v2：异会话行（sessionId 不匹配）→ scope-mismatch 中止', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const source = new FakeOutboxSource();
    source.overridePending = [
      entry('ob-sess', 'm-sess', 1, '他会话行', { sessionId: 'another-session' }),
    ];
    setTranscriptOutboxSource(source);

    const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report.status).toBe('invalid-entry');
    expect(report.invalid[0]).toMatchObject({ outboxId: 'ob-sess', reason: 'scope-mismatch' });
    expect(report.delivered).toBe(0);
    expect(source.acks).toEqual([]);
  });

  it('v2：sequence 非整数 / 本批重复 sequence → invalid 中止（顺序歧义不投递）', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    // 非整数 sequence
    const source1 = new FakeOutboxSource();
    source1.overridePending = [{ ...entry('ob-f1', 'mf1', 0, 'x'), sequence: 1.5 }];
    setTranscriptOutboxSource(source1);
    const report1 = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report1.status).toBe('invalid-entry');
    expect(report1.invalid).toEqual([
      { outboxId: 'ob-f1', messageId: 'mf1', sequence: 1.5, reason: 'malformed-entry' },
    ]);
    expect(existsSync(jsonlPath())).toBe(false);

    // 本批重复 sequence（顺序歧义）：首个行自身合法已投递，第二处中止——歧义对不静默越进
    const source2 = new FakeOutboxSource();
    source2.overridePending = [entry('ob-d1', 'md1', 1, '一'), entry('ob-d2', 'md2', 1, '二')];
    setTranscriptOutboxSource(source2);
    const report2 = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report2.status).toBe('invalid-entry');
    expect(report2.invalid).toEqual([
      { outboxId: 'ob-d2', messageId: 'md2', sequence: 1, reason: 'duplicate-sequence' },
    ]);
    expect(report2.stoppedAtSequence).toBe(1);
    expect(readPersistedIds()).toEqual(['md1']); // 首个行合法投递；歧义第二行未投递
    expect(source2.acks.map((ack) => ack.outboxId)).toEqual(['ob-d1']); // 只 ack 已投递者
  });

  it('v2：entry.messageId ≠ message.id → id-mismatch 中止', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const source = new FakeOutboxSource();
    // 声称的 messageId 与 payload 实际 id 不一致（幂等键失真）
    source.overridePending = [
      { ...entry('ob-id', 'claimed-id', 1, 'x'), message: mkMsg('actual-id', '实际是另一个 id') },
    ];
    setTranscriptOutboxSource(source);

    const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
    expect(report.status).toBe('invalid-entry');
    expect(report.invalid).toEqual([
      { outboxId: 'ob-id', messageId: 'claimed-id', sequence: 1, reason: 'id-mismatch' },
    ]);
    expect(existsSync(jsonlPath())).toBe(false);
  });

  it('v2：同 sessionId 双项目根隔离——各自 drain 只投各自项目的行，互不可见', async () => {
    const {
      getSessionTranscriptSink,
      setTranscriptOutboxSource,
      disposeAllSessionTranscriptSinks,
    } = await import('../src/agent/sessionTranscriptSink');
    const projectB = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-projb-'));
    try {
      mkdirSync(path.join(projectB, WORKSPACE_DIRECTORY_NAME, 'sessions'), { recursive: true });
      const source = new FakeOutboxSource();
      // 两个项目根下存在**同一个 sessionId**（克隆/导入场景）；行按 projectPath 绑定
      source.rows.push(
        entry('ob-a1', 'ma1', 1, 'A 项目行', { projectPath: projectPath }),
        entry('ob-b1', 'mb1', 1, 'B 项目行', { projectPath: projectB }),
      );
      setTranscriptOutboxSource(source);

      const reportA = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
      expect(reportA).toMatchObject({ status: 'completed', delivered: 1, acknowledged: 1 });
      expect(readPersistedIds(projectPath, sessionId)).toEqual(['ma1']);
      expect(existsSync(jsonlPathFor(projectB, sessionId))).toBe(false); // B 的行没进 A 的文件

      const reportB = await getSessionTranscriptSink(projectB, sessionId).drainPendingOutbox();
      expect(reportB).toMatchObject({ status: 'completed', delivered: 1, acknowledged: 1 });
      expect(readPersistedIds(projectB, sessionId)).toEqual(['mb1']);
      // 各自只 ack 各自的行
      expect(source.acks.map((ack) => ack.outboxId).sort()).toEqual(['ob-a1', 'ob-b1']);
      disposeAllSessionTranscriptSinks();
    } finally {
      await rmBestEffort(projectB);
    }
  });

  it('v2：已删会话（持久 tombstone）drain → session-deleted，pending 行不复活历史、不 ack', async () => {
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', 'user', '删除前的历史'));
    sink.deleteTranscriptSync();
    expect(existsSync(jsonlPath())).toBe(false);
    expect(existsSync(`${jsonlPath()}.deleted`)).toBe(true);

    const source = new FakeOutboxSource();
    source.rows.push(entry('ob-ghost', 'm-ghost', 1, '迟到投递'));
    setTranscriptOutboxSource(source);
    const report = await sink.drainPendingOutbox();
    expect(report).toMatchObject({ status: 'session-deleted', delivered: 0, acknowledged: 0 });
    expect(report.stoppedAtSequence).toBe(1);
    expect(existsSync(jsonlPath())).toBe(false); // 不复活
    expect(source.acks).toEqual([]); // 已删生命周期不 ack 任何行
    expect(source.pendingCount()).toBe(1); // 行留 store（隔离/清理归 store 侧策略）
  });
});
