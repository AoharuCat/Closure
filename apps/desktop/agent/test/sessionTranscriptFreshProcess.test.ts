import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// MR-1（mr1-transcript）v2 follow-up：**真实 OS 进程级**验证（不以 fresh-module 冒充）。
// 用 `process.execPath + node_modules/vitest/vitest.mjs run` 起独立 vitest 进程执行
// sessionTranscriptFreshProcessChild.test.ts 场景（环境变量传参），父侧断言结果 JSON：
// 1. no-resurrect：父进程删除会话（持久 marker）→ 新进程持残留 pending outbox payload
//    drain → 不得复活历史（session-deleted、不 ack、JSONL 不复活、marker 仍在）。
// 2. live-drain（阳性对照）：存活会话在新进程 drain 迟到 pending → 正常投递 + ack。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type { SessionMessage } from '../src/types';

/** agent 包根（test/ 的上一级）。 */
const pkgDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const vitestCli = path.join(pkgDir, 'node_modules', 'vitest', 'vitest.mjs');

const CHILD_FILE = 'test/sessionTranscriptFreshProcessChild.test.ts';

interface ChildResult {
  mode: string;
  report: { sessionId: string; status: string; delivered: number; acknowledged: number };
  jsonlExists?: boolean;
  markerExists?: boolean;
  ids?: string[];
  acks?: string[];
}

function runChild(
  mode: 'no-resurrect' | 'live-drain',
  projectPath: string,
  sessionId: string,
  resultPath: string,
): ChildResult {
  const child = spawnSync(process.execPath, [vitestCli, 'run', CHILD_FILE, '--maxWorkers=1'], {
    cwd: pkgDir,
    windowsHide: true,
    encoding: 'utf-8',
    timeout: 110_000,
    env: {
      ...process.env,
      VITEST_MAX_WORKERS: '1',
      CLOSURE_TEST_LANE: 'heavy',
      ORISON_TRANSCRIPT_CHILD_MODE: mode,
      ORISON_TRANSCRIPT_CHILD_PROJECT: projectPath,
      ORISON_TRANSCRIPT_CHILD_SESSION: sessionId,
      ORISON_TRANSCRIPT_CHILD_RESULT: resultPath,
    },
  });
  const tail = (text: string | null): string => (text ?? '').split('\n').slice(-25).join('\n');
  expect(
    child.status === 0 && existsSync(resultPath),
    `child vitest run failed (mode=${mode}, status=${child.status}):\nSTDOUT:\n${tail(child.stdout)}\nSTDERR:\n${tail(child.stderr)}`,
  ).toBe(true);
  return JSON.parse(readFileSync(resultPath, 'utf-8')) as ChildResult;
}

let projectPath = '';
let sessionsDir = '';
const sessionId = 'transcript-fresh-process-session';

function jsonlPath(): string {
  return path.join(sessionsDir, `${sessionId}.jsonl`);
}

function markerPath(): string {
  return `${jsonlPath()}.deleted`;
}

function mkMsg(id: string, content: string): SessionMessage {
  return { id, role: 'user', content, createdAt: 1 };
}

beforeEach(() => {
  projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-transcript-fresh-'));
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

describe('sessionTranscriptSink — 真实新进程（子 vitest run）', () => {
  // 嵌套 vitest 冷启耗时显著——放宽本用例超时（配置默认 30s 不够）。
  it('no-resurrect：会话已删（持久 marker）→ 新进程持残留 pending outbox payload 也不能复活历史', async () => {
    const mod = await import('../src/agent/sessionTranscriptSink');
    const sink = mod.getSessionTranscriptSink(projectPath, sessionId);
    sink.appendMessageSync(mkMsg('m1', '删除前的真实历史'));
    sink.appendMessageSync(mkMsg('m2', '第二条'));
    sink.deleteTranscriptSync();
    expect(existsSync(jsonlPath())).toBe(false);
    expect(existsSync(markerPath())).toBe(true);

    const resultPath = path.join(os.tmpdir(), `orison-tfp-${process.pid}-${Date.now()}.json`);
    const result = runChild('no-resurrect', projectPath, sessionId, resultPath);
    try {
      // 新进程：drain 被持久 tombstone 拒绝——一行不投递、一行不 ack
      expect(result.report).toMatchObject({
        sessionId,
        status: 'session-deleted',
        delivered: 0,
        acknowledged: 0,
      });
      expect(result.jsonlExists).toBe(false); // 子进程亲测：JSONL 未被复活
      expect(result.markerExists).toBe(true); // marker 跨进程仍在
      // 父进程侧复核
      expect(existsSync(jsonlPath())).toBe(false);
      expect(existsSync(markerPath())).toBe(true);
    } finally {
      await rmBestEffort(resultPath);
    }
  }, 180_000);

  it('live-drain（阳性对照）：存活会话在新进程 drain 迟到 pending → 正常投递 + ack（证明子进程真跑）', async () => {
    const mod = await import('../src/agent/sessionTranscriptSink');
    mod.setTranscriptOutboxSource(null);
    mod
      .getSessionTranscriptSink(projectPath, sessionId)
      .appendMessageSync(mkMsg('m1', '父进程已写'));

    const resultPath = path.join(os.tmpdir(), `orison-tfp-${process.pid}-${Date.now()}.json`);
    const result = runChild('live-drain', projectPath, sessionId, resultPath);
    try {
      expect(result.report).toMatchObject({
        sessionId,
        status: 'completed',
        delivered: 1,
        acknowledged: 1,
      });
      expect(result.ids).toEqual(['m1', 'm2']); // 子进程读盘：m1（父写）+ m2（子投递）
      expect(result.acks).toEqual(['ob-child-live']);
      // 父进程侧复核：两行都完整在盘
      const lines = readFileSync(jsonlPath(), 'utf-8').split('\n').filter(Boolean);
      expect(lines.map((line) => JSON.parse(line).id)).toEqual(['m1', 'm2']);
    } finally {
      await rmBestEffort(resultPath);
    }
  }, 180_000);
});
