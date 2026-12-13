import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

// ── MR-3 D1 R02 producer 轮（post-reboot）：native CompactionTask 端到端产摘要证据 ──
//
// 既有单测（compactionCorrelate.test.ts）证明 wrapper/transaction 层（手动 stage /
// 手动 placement）；本文件证明**真实 stock native producer** 全链路：
// `conv.compact()` → select（beforeCompact 以 HookApi.taskId stage native task 身份）
// → summarize 物理模型请求（经 D-PORT-01 包装，phase='compaction-summary'）→
// stock retry（stopReason error + isRetryable → attempt+1 只重入 summarize，不重跑
// select）→ placement（write submission，requestId `compaction:<taskId>`）→
// beforeCommit 同事务 correlate：provenance 命名**精确产生该摘要的 attempt**。
//
// 关键事实（读自上游 dist，非记忆）：
// - `Conversation.compact(instructions: string | undefined, context)` 创建 conversation
//   owned、非 background 的 `pi.compaction` task（input `{reason:'manual'}`），返回
//   `TaskId<CompactionResult>`（dist/harness/conversation 等价物 harness.js L34-38、
//   compaction.js createCompaction L183-190）。
// - summarize 经 `runtime.models.completeSimple`（compaction.js L129）——D-PORT-01
//   包装的 completeSimple 分支。pi-ai completeSimple 对 error 终止流 **resolve 不
//   throw**（event-stream.js L84-90：error 终止事件 resolve 其 message），因此失败
//   attempt 以 `settled`（带 usage、无 summary hash）入账并释放 staging 绑定；
//   `unknown` 是 streamSimple error-event 路径（modelsAdmission 覆盖）的形态。
//   ⚠ 与派发简报的预期（首 attempt 'unknown'）不同——按真实路径断言并汇报。
// - stock retry 条件：stopReason==='error' && isRetryableAssistantError && enabled
//   && attempt <= maxRetries（compaction.js L134-137）；'faux: upstream 500' 命中
//   pi-ai retry.js 的 '500' 模式。retry 相 sleep `baseDelayMs * 2^(attempt-1)` 后以
//   attempt+1 **重入 summarize**（select 每 task 恰一次）。
// - placement：conversation-owned → `admitSubmission({type:'write', requestId:
//   'compaction:<taskId>'})`，idle 会话同 commit appendEntry（submissions.js
//   L168-175）→ status 'done'；TaskOutcome `{status:'completed', result:{submissionId}}`。
// - envelope 常量镜像（compaction.js L12-13 = compactionCorrelate.test.ts）：
//   placed text = PREFIX + summaryText + SUFFIX；attempts.summary_text_sha256 记
//   归一化 inner（text parts join('\n') 后 trim，compaction.js L275-284）的 hash。

const dir = makeTempDir('pi-durable-native-producer-');
afterAll(() => rmBestEffort(dir));

// 上游 envelope 常量镜像（compaction.ts 私有常量；pi-durable dist L12-13）。
const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

/** stock retry 开 + 手动 compaction 可选（keepRecentTokens 压到 0 使 2-entry 会话也有 cut）。 */
const PRODUCER_SETTINGS = {
  retry: { enabled: true, maxRetries: 1, baseDelayMs: 3000 },
  compaction: { enabled: true, keepRecentTokens: 0 },
} as const;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface AttemptRow {
  attempt_id: string;
  conversation_id: string;
  task_id: string | null;
  phase: string;
  carrier_attempt: number | null;
  first_kept: string | null;
  status: string;
  summary_text_sha256: string | null;
  usage_json: string | null;
}

interface ProvenanceRow {
  summary_entry_id: string;
  conversation_id: string;
  first_kept: string;
  reason: string;
  source_entry_ids_json: string;
  source_head: string | null;
  summary_sha256: string;
  attempt_id: string | null;
}

/** 本 conversation 的 compaction-summary 物理 attempt 行（rowid = 物理请求时序）。 */
async function summaryAttempts(
  rt: ClosurePiDurableRuntime,
  conversationId: string,
): Promise<AttemptRow[]> {
  return rt.adapter.all<AttemptRow>(
    "SELECT attempt_id, conversation_id, task_id, phase, carrier_attempt, first_kept, status, summary_text_sha256, usage_json FROM closure_pi_attempts WHERE phase = 'compaction-summary' AND conversation_id = ? ORDER BY rowid",
    conversationId,
  );
}

/** 开 runtime + 跑一轮脚本化对话（生成 user/assistant 两条 entry，为 compaction 提供源区）。 */
async function openWithOneTurn(dbName: string, genAnswer: string) {
  const fm = makeFauxModels();
  const rt = await openRuntimeFixture({
    dbPath: dbPathIn(dir, dbName),
    models: fm.models,
    settings: { ...PRODUCER_SETTINGS },
  });
  const ctx = BACKGROUND_CONTEXT;
  const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(fm.faux) } });
  scriptAnswer(fm.faux, genAnswer, 'resp-gen-1');
  const submission = await conv.submit(
    { type: 'input', content: 'narrate a short scene', requestId: 'gen-1' },
    ctx,
  );
  const settled = await submission.wait(ctx);
  expect(settled.status).toBe('done');
  return { rt, faux: fm.faux, conv };
}

/** placement 证据提取：native pi.compaction entry + 同事务 provenance 行。 */
async function placementFacts(
  rt: ClosurePiDurableRuntime,
  conversationId: string,
  convIdNumber: number,
): Promise<{
  entryId: number;
  recordHead: string;
  provenance: ProvenanceRow;
}> {
  const entryRow = await rt.adapter.get<{ id: number; record: string }>(
    'SELECT id, record FROM entries WHERE conversation_id = ? AND record LIKE \'%"kind":"pi.compaction"%\'',
    convIdNumber,
  );
  expect(entryRow).toBeDefined();
  const record = JSON.parse(entryRow!.record) as { kind: string; head: number };
  const provenance = await rt.adapter.get<ProvenanceRow>(
    'SELECT * FROM closure_pi_compaction WHERE conversation_id = ?',
    conversationId,
  );
  expect(provenance).toBeDefined();
  return { entryId: entryRow!.id, recordHead: String(record.head), provenance: provenance! };
}

/** staging 覆盖的源 entries + firstKept 锚都必须仍是本 conversation 的真实 entry。 */
async function assertCoverageEntries(
  rt: ClosurePiDurableRuntime,
  convIdNumber: number,
  provenance: ProvenanceRow,
): Promise<string[]> {
  const sourceIds = JSON.parse(provenance.source_entry_ids_json) as string[];
  expect(sourceIds.length).toBeGreaterThan(0);
  for (const sourceId of [...sourceIds, provenance.first_kept]) {
    const found = await rt.adapter.get<{ id: number }>(
      'SELECT id FROM entries WHERE conversation_id = ? AND id = ?',
      convIdNumber,
      Number(sourceId),
    );
    expect(found, `entry ${sourceId} of conversation ${convIdNumber}`).toBeDefined();
  }
  for (const sourceId of sourceIds) {
    // firstKept 是首个保留 entry：被替换的源区严格在其之前（id 单调）。
    expect(Number(sourceId)).toBeLessThan(Number(provenance.first_kept));
  }
  return sourceIds;
}

/** placement write submission：requestId `compaction:<taskId>`，JSON 编码存储。 */
async function placementSubmission(
  rt: ClosurePiDurableRuntime,
  convIdNumber: number,
  taskId: string,
): Promise<{ id: number; status: string }> {
  const subs = await rt.adapter.all<{ id: number; request_id: string | null; status: string }>(
    'SELECT id, request_id, status FROM submissions WHERE conversation_id = ?',
    convIdNumber,
  );
  const wanted = `compaction:${taskId}`;
  const hit = subs.find((row) => row.request_id !== null && row.request_id === wanted);
  expect(hit, `submission with request id ${wanted}`).toBeDefined();
  return { id: hit!.id, status: hit!.status };
}

describe('native CompactionTask producer path (R02 e2e): stock select/summarize/retry/placement with provenance', () => {
  it('retry producer: retryable summarize error re-enters summarize with attempt+1; provenance names the retry attempt', async () => {
    const { rt, faux, conv } = await openWithOneTurn(
      'producer-retry.sqlite',
      'first generated answer',
    );
    const conversationId = String(conv.id);
    try {
      const ctx = BACKGROUND_CONTEXT;

      // 只排第一个（可重试 error）summarize 响应——重试响应在下方确定性的退避窗内补排。
      faux.setResponses([
        fauxAssistantMessage('partial summary output', {
          stopReason: 'error',
          errorMessage: 'faux: upstream 500',
          responseId: 'r-summary-err',
        }),
      ]);

      const taskId = await conv.compact(undefined, ctx);
      const taskIdStr = String(taskId);

      // native task 行本身：pi.compaction、manual（非 background）。tasks.kind 与
      // submissions.request_id 同约定——TEXT 列存 JSON 编码文本值，读回带引号。
      const taskRow = await rt.adapter.get<{ kind: string; status: string; background: number }>(
        'SELECT kind, status, background FROM tasks WHERE id = ?',
        Number(taskId),
      );
      expect(taskRow ? taskRow.kind : undefined).toBe('pi.compaction');
      expect(taskRow?.background).toBe(0);

      // 物理 attempt #1 落账（completeSimple 路径：error-stopped message resolve 不 throw
      // → settled + usage 入账，summaryOutcome 释放 staging 绑定，不带摘要 hash）。
      await vi.waitFor(
        async () => {
          const rows = await summaryAttempts(rt, conversationId);
          expect(rows.length).toBeGreaterThanOrEqual(1);
          expect(rows[0]?.status).toBe('settled');
        },
        { timeout: 10_000 },
      );
      const afterFirst = await summaryAttempts(rt, conversationId);
      expect(afterFirst.length).toBe(1); // 3s 退避窗内绝无第二次物理请求
      const first = afterFirst[0]!;
      expect(first.task_id).toBe(taskIdStr); // carrier.task === beforeCompact HookApi.taskId
      expect(first.carrier_attempt).toBe(1);
      expect(first.summary_text_sha256).toBeNull(); // 未产出摘要：绑定已释放（released）
      expect(first.usage_json).not.toBeNull(); // 物理请求真实发生并计入 usage 账
      const firstKept = String(first.first_kept);

      // 退避窗中段（placement 不可能发生——需成功摘要）：beforeCompact staging 仍
      // pending，携带 native task 身份与同一 firstKept，且未绑定任何 attempt。
      const pending = rt.compaction.pending(conversationId);
      expect(pending.length).toBe(1);
      expect(pending[0]?.taskId).toBe(taskIdStr);
      expect(pending[0]?.firstKept).toBe(firstKept);
      expect(pending[0]?.attemptId).toBeUndefined();

      // stock retry（attempt+1）响应：在 baseDelayMs=3000 退避耗尽前补排（确定性窗口）。
      const retryText = '  SUMMARY: retry attempt produced this summary  ';
      faux.appendResponses([fauxAssistantMessage(retryText, { responseId: 'r-summary-retry' })]);

      const settledTask = await rt.harness.waitForTask(taskId, ctx);
      expect(settledTask.state.status).toBe('terminal');
      const outcome = settledTask.state.outcome;
      if (outcome.status !== 'completed')
        throw new Error(`compaction task outcome: ${outcome.status}`);
      const outcomeSubmissionId = outcome.result.submissionId;
      if (outcomeSubmissionId === undefined)
        throw new Error('conversation-owned compaction outcome missing submissionId');

      // 恰两次物理 summarize attempt，同 task、attempt 1→2、firstKept 不变（select 未重跑）。
      await vi.waitFor(
        async () => {
          expect((await summaryAttempts(rt, conversationId)).length).toBe(2);
        },
        { timeout: 10_000 },
      );
      const attempts = await summaryAttempts(rt, conversationId);
      expect(attempts.map((row) => row.task_id)).toEqual([taskIdStr, taskIdStr]);
      expect(attempts.map((row) => row.carrier_attempt)).toEqual([1, 2]);
      expect(attempts.every((row) => row.first_kept === firstKept)).toBe(true);
      const normalized = retryText.trim(); // 上游 summaryText：text parts join('\n') 后 trim
      expect(attempts[1]?.status).toBe('settled');
      expect(attempts[1]?.summary_text_sha256).toBe(sha256(normalized));
      expect(attempts[1]?.attempt_id).not.toBe(first.attempt_id);

      // placement 已提交：pi.compaction entry + 同事务 provenance。
      await vi.waitFor(
        async () => {
          const row = await rt.adapter.get(
            'SELECT summary_entry_id FROM closure_pi_compaction WHERE conversation_id = ?',
            conversationId,
          );
          expect(row).toBeDefined();
        },
        { timeout: 10_000 },
      );
      const { entryId, recordHead, provenance } = await placementFacts(rt, conversationId, conv.id);
      expect(recordHead).toBe(firstKept);
      expect(provenance.first_kept).toBe(firstKept);
      expect(provenance.reason).toBe('manual');
      expect(provenance.summary_entry_id).toBe(String(entryId));
      // provenance 命名**产生该摘要的第二次 attempt**（非失败的第一次）。
      expect(provenance.attempt_id).toBe(attempts[1]?.attempt_id);
      expect(provenance.summary_sha256).toBe(sha256(SUMMARY_PREFIX + normalized + SUMMARY_SUFFIX));
      await assertCoverageEntries(rt, conv.id, provenance);

      // staging 已消费。
      expect(rt.compaction.pending(conversationId)).toEqual([]);

      // placement write submission：requestId `compaction:<taskId>`、done、与 task outcome 一致。
      const placement = await placementSubmission(rt, conv.id, taskIdStr);
      expect(placement.status).toBe('done');
      expect(placement.id).toBe(Number(outcomeSubmissionId));

      // compaction 后会话仍可用：再跑一轮成功对话。
      scriptAnswer(faux, 'post-compaction answer', 'resp-gen-2');
      const after = await conv.submit(
        { type: 'input', content: 'continue the scene', requestId: 'gen-2' },
        ctx,
      );
      const settledAfter = await after.wait(ctx);
      expect(settledAfter.status).toBe('done');

      // 物理请求账：2 次生成（compaction 前后各一）+ 2 次 summarize（失败 + 重试），无额外调用混入。
      expect(faux.state.callCount).toBe(4);
    } finally {
      await rt.close();
    }
  });

  it('happy producer: single clean summarize attempt settles with hash and is the recorded producer (no retry)', async () => {
    const { rt, faux, conv } = await openWithOneTurn('producer-happy.sqlite', 'happy path answer');
    const conversationId = String(conv.id);
    try {
      const ctx = BACKGROUND_CONTEXT;
      const summaryText = '  SUMMARY: single clean attempt output  ';
      faux.setResponses([fauxAssistantMessage(summaryText, { responseId: 'r-summary-ok' })]);

      const taskId = await conv.compact(undefined, ctx);
      const taskIdStr = String(taskId);

      const settledTask = await rt.harness.waitForTask(taskId, ctx);
      expect(settledTask.state.status).toBe('terminal');
      expect(settledTask.state.outcome.status).toBe('completed');

      // 恰一次物理 summarize attempt（无重试路径端到端锁定）。
      await vi.waitFor(
        async () => {
          const rows = await summaryAttempts(rt, conversationId);
          expect(rows.length).toBe(1);
          expect(rows[0]?.summary_text_sha256).toBe(sha256(summaryText.trim()));
        },
        { timeout: 10_000 },
      );
      const attempts = await summaryAttempts(rt, conversationId);
      const attempt = attempts[0]!;
      expect(attempt.task_id).toBe(taskIdStr);
      expect(attempt.carrier_attempt).toBe(1);
      expect(attempt.status).toBe('settled');

      await vi.waitFor(
        async () => {
          const row = await rt.adapter.get(
            'SELECT summary_entry_id FROM closure_pi_compaction WHERE conversation_id = ?',
            conversationId,
          );
          expect(row).toBeDefined();
        },
        { timeout: 10_000 },
      );
      const { entryId, recordHead, provenance } = await placementFacts(rt, conversationId, conv.id);
      expect(recordHead).toBe(attempt.first_kept);
      expect(provenance.attempt_id).toBe(attempt.attempt_id);
      expect(provenance.first_kept).toBe(attempt.first_kept);
      expect(provenance.reason).toBe('manual');
      expect(provenance.summary_entry_id).toBe(String(entryId));
      expect(provenance.summary_sha256).toBe(
        sha256(SUMMARY_PREFIX + summaryText.trim() + SUMMARY_SUFFIX),
      );
      await assertCoverageEntries(rt, conv.id, provenance);

      expect(rt.compaction.pending(conversationId)).toEqual([]);

      const placement = await placementSubmission(rt, conv.id, taskIdStr);
      expect(placement.status).toBe('done');

      expect(faux.state.callCount).toBe(2); // 1 生成 + 1 摘要，仅此两次物理请求
    } finally {
      await rt.close();
    }
  });
});
