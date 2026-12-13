import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// MR-1（mr1-transcript）v2 follow-up：**真实子进程**场景 runner。由
// sessionTranscriptFreshProcess.test.ts 经环境变量驱动（`vitest run` 独立进程）；
// 无环境变量时（正常全量套件）整文件 skip——本文件自身不做业务断言，只执行场景并
// 把结果 JSON 写到 ORISON_TRANSCRIPT_CHILD_RESULT 指定路径（断言全在父侧）。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  OutboxDrainReport,
  TranscriptOutboxEntry,
  TranscriptOutboxSource,
} from '../src/agent/sessionTranscriptSink';

const MODE = process.env.ORISON_TRANSCRIPT_CHILD_MODE ?? '';

describe.skipIf(!MODE)('transcript sink fresh-process child runner', () => {
  it('执行场景并写回结果', async () => {
    const projectPath = process.env.ORISON_TRANSCRIPT_CHILD_PROJECT!;
    const sessionId = process.env.ORISON_TRANSCRIPT_CHILD_SESSION!;
    const resultPath = process.env.ORISON_TRANSCRIPT_CHILD_RESULT!;
    const { getSessionTranscriptSink, setTranscriptOutboxSource } = await import(
      '../src/agent/sessionTranscriptSink'
    );

    const jsonl = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'sessions',
      `${sessionId}.jsonl`,
    );
    const mkEntry = (
      outboxId: string,
      messageId: string,
      content: string,
    ): TranscriptOutboxEntry => ({
      projectPath,
      sessionId,
      outboxId,
      messageId,
      sequence: 1,
      message: { id: messageId, role: 'user', content, createdAt: 1 },
    });

    if (MODE === 'no-resurrect') {
      // 场景：父进程已删除该会话（marker 持久在盘、JSONL 已 unlink）。本进程持有残留
      // pending outbox payload——drain 不得复活已删历史。
      const source: TranscriptOutboxSource = {
        listPending: () =>
          Promise.resolve([mkEntry('ob-child-ghost', 'm-child-ghost', '迟到投递（不应复活）')]),
        acknowledge: () => Promise.resolve(),
      };
      setTranscriptOutboxSource(source);
      const report: OutboxDrainReport = await getSessionTranscriptSink(
        projectPath,
        sessionId,
      ).drainPendingOutbox();
      const result = {
        mode: MODE,
        report,
        jsonlExists: existsSync(jsonl),
        markerExists: existsSync(`${jsonl}.deleted`),
      };
      writeFileSync(resultPath, JSON.stringify(result), 'utf-8');
      expect(existsSync(resultPath)).toBe(true);
      expect(report.sessionId).toBe(sessionId);
      return;
    }

    if (MODE === 'live-drain') {
      // 场景：会话存活（父进程已写 m1）。本进程作为全新进程 drain 迟到 pending——
      // 正常投递 + ack（阳性对照：证明子进程真跑了 sink 逻辑，而非静默空跑）。
      const acks: string[] = [];
      const source: TranscriptOutboxSource = {
        listPending: () =>
          Promise.resolve([mkEntry('ob-child-live', 'm2', '迟到投递（应正常落盘）')]),
        acknowledge: (ack) => {
          acks.push(ack.outboxId);
          return Promise.resolve();
        },
      };
      setTranscriptOutboxSource(source);
      const report = await getSessionTranscriptSink(projectPath, sessionId).drainPendingOutbox();
      const ids = existsSync(jsonl)
        ? readFileSync(jsonl, 'utf-8')
            .split('\n')
            .filter(Boolean)
            .map((line) => (JSON.parse(line) as { id: string }).id)
        : [];
      writeFileSync(resultPath, JSON.stringify({ mode: MODE, report, ids, acks }), 'utf-8');
      expect(existsSync(resultPath)).toBe(true);
      expect(report.sessionId).toBe(sessionId);
      return;
    }

    throw new Error(`unknown child mode: ${MODE}`);
  });
});
