import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// MR-1（mr1-transcript）v2 follow-up：写路径耐久性故障注入——vi.mock('node:fs') 包裹
// writeSync（短写 / 写一半抛错）与 ftruncateSync（截断失败）。覆盖：
// short-write 循环写满才算成 / 写一半抛错不返回成功、留下裂尾、下次 append 修复保证据 /
// attach 修复失败（截尾抛错）不标记 attached → 清障后重试成功（裂尾真被修掉而非跳过）。
// 只注入 sink 自身的文件写路径（stdout/stderr fd=1/2 直通）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type { SessionMessage } from '../src/types';

const fsCtl = vi.hoisted(() => ({
  /** 每次 writeSync 消费一个计划项（仅文件 fd）：'short' 写少 5 字节、'throw' 写一半后抛错。 */
  writeSyncPlan: [] as Array<'short' | 'throw'>,
  ftruncateFailures: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeSync: ((
      fd: number,
      buffer: Buffer,
      offset?: number,
      length?: number,
      position?: number | null,
    ) => {
      const mode = fd === 1 || fd === 2 ? undefined : fsCtl.writeSyncPlan.shift();
      const off = offset ?? 0;
      const len = length ?? buffer.length - off;
      if (mode === 'short') {
        // 短写：只写 len-5 字节并如实返回计数（触发 sink 的写满循环）
        const shortLen = Math.max(1, len - 5);
        return actual.writeSync(fd, buffer, off, shortLen, position ?? null);
      }
      if (mode === 'throw') {
        // 写一半后抛错（进程崩溃/IO 故障窗口：留下裂尾，不得返回成功）
        const half = Math.floor(len / 2);
        if (half > 0) actual.writeSync(fd, buffer, off, half, position ?? null);
        throw new Error('injected write failure');
      }
      return actual.writeSync(fd, buffer, off, len, position ?? null);
    }) as typeof import('node:fs').writeSync,
    ftruncateSync: ((fd: number, len?: number) => {
      if (fsCtl.ftruncateFailures > 0) {
        fsCtl.ftruncateFailures--;
        throw new Error('injected ftruncate failure');
      }
      return actual.ftruncateSync(fd, len);
    }) as typeof import('node:fs').ftruncateSync,
  };
});

let projectPath = '';
let sessionsDir = '';
const sessionId = 'transcript-fault-session';

function jsonlPath(): string {
  return path.join(sessionsDir, `${sessionId}.jsonl`);
}

function mkMsg(id: string, content: string): SessionMessage {
  return { id, role: 'user', content, createdAt: 1 };
}

beforeEach(() => {
  projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-fault-'));
  sessionsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  fsCtl.writeSyncPlan = [];
  fsCtl.ftruncateFailures = 0;
});

afterEach(async () => {
  const { disposeAllSessionTranscriptSinks } = await import('../src/agent/sessionTranscriptSink');
  disposeAllSessionTranscriptSinks();
  const { closeDb } = await import('../src/agent/persistence');
  closeDb(projectPath);
  rmBestEffort(projectPath);
  vi.resetModules();
});

describe('sessionTranscriptSink — 写路径故障注入', () => {
  it('short-write：writeSync 短写 → 写满循环补齐，append 成功且行完整（不返回半行成功）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);
    fsCtl.writeSyncPlan = ['short']; // 首次文件写短 5 字节

    const out = sink.appendMessageSync(mkMsg('m1', '短写恢复'));
    expect(out).toMatchObject({ ok: true, appended: true });

    const raw = readFileSync(jsonlPath(), 'utf-8');
    expect(raw.endsWith('\n')).toBe(true);
    const lines = raw.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ id: 'm1', content: '短写恢复' });
  });

  it('写一半抛错：append 不返回成功（异常上抛）、留下裂尾；同实例下次 append 先修复再追加（残片进 sidecar，不黏裂尾）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    const sink = getSessionTranscriptSink(projectPath, sessionId);

    fsCtl.writeSyncPlan = ['throw'];
    expect(() => sink.appendMessageSync(mkMsg('m1', '将被撕裂'))).toThrow('injected write failure');
    // 裂尾在盘（无 \n 结尾），但操作**未**返回成功——调用方知道写失败
    const torn = readFileSync(jsonlPath(), 'utf-8');
    expect(torn.length).toBeGreaterThan(0);
    expect(torn.endsWith('\n')).toBe(false);

    // 清障后同实例重试：疑尾强制重附 → 修复先行（残片原字节进 sidecar），再写完整行；
    // 失败的写未进 dedupe 索引（这不是 duplicate，是新写入）
    fsCtl.writeSyncPlan = [];
    const out = sink.appendMessageSync(mkMsg('m1', '将被撕裂'), { dedupe: true });
    expect(out).toMatchObject({ ok: true, appended: true });
    const raw = readFileSync(jsonlPath(), 'utf-8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(
      raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).id),
    ).toEqual(['m1']);
    expect(readFileSync(path.join(sessionsDir, `${sessionId}.jsonl.corrupt`), 'utf-8')).toBe(torn);

    // 后续追加正常接续
    sink.appendMessageSync(mkMsg('m2', '修复后新行'));
    expect(
      readFileSync(jsonlPath(), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).id),
    ).toEqual(['m1', 'm2']);
  });

  it('attach 修复失败（截尾抛错）→ 不标记 attached；清障后重试修复成功（裂尾真被修掉，非跳过）', async () => {
    const { getSessionTranscriptSink } = await import('../src/agent/sessionTranscriptSink');
    // 预置：完好行 + 无 \n 裂尾（崩溃窗口等价物）
    const good = JSON.stringify(mkMsg('m1', '完好行'));
    const partial = '{"id":"m2","role":"user","content":"裂尾';
    writeFileSync(jsonlPath(), `${good}\n${partial}`, 'utf-8');

    const sink = getSessionTranscriptSink(projectPath, sessionId);
    fsCtl.ftruncateFailures = 2; // 首次 append 与紧随重试各失败一次
    expect(() => sink.appendMessageSync(mkMsg('m3', '第一次'))).toThrow(
      'injected ftruncate failure',
    );
    expect(() => sink.appendMessageSync(mkMsg('m3', '第二次'))).toThrow(
      'injected ftruncate failure',
    );
    // 文件未被截动（修复未完成），sidecar 证据已按次保存
    expect(readFileSync(jsonlPath(), 'utf-8')).toBe(`${good}\n${partial}`);
    expect(existsSync(path.join(sessionsDir, `${sessionId}.jsonl.corrupt`))).toBe(true);
    expect(existsSync(path.join(sessionsDir, `${sessionId}.jsonl.corrupt.2`))).toBe(true);

    // 清障 → 下一次操作重试 attach：修复完成（attached 此前未置位——否则裂尾会被原样保留）
    fsCtl.ftruncateFailures = 0;
    const out = sink.appendMessageSync(mkMsg('m3', '修复后'));
    expect(out).toMatchObject({ ok: true, appended: true });
    const raw = readFileSync(jsonlPath(), 'utf-8');
    expect(
      raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).id),
    ).toEqual(['m1', 'm3']);
    expect(raw.endsWith('\n')).toBe(true);
    // 残片原字节保留在 sidecar（重复保存的字节重复好过丢失）
    expect(readFileSync(path.join(sessionsDir, `${sessionId}.jsonl.corrupt`), 'utf-8')).toBe(
      partial,
    );
  });
});
