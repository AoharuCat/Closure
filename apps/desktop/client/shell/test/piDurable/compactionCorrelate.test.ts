import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import { PiStalePlacementError } from '../../main/runtime/piDurable';
import type { PiCompactionStaging } from '../../main/runtime/piDurable';
import {
  carrierMetadata,
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

// ── MR-3 D1 P-04（D-PORT-04 seam 子集 / G1-R02 producer + origin 轮）──
//
// PiCompactionTracker 由 factory 装进真实 beforeCommit；绑定/溯源按产生者身份链闭合：
// - `stage()` 记录 beforeCompact `HookApi.taskId`；`noteSummaryAttempt` 按
//   conversation + taskId + firstKept 绑定——同 conversation 另一 task 的 staging
//   可交错 stage，firstKept-only 绑定会把迟到的异 task attempt 记到他人覆盖上
//   （producer Case 1）。同 task 重派发（stock retry attempt+1 / 崩溃重入）rebind
//   到最新 attempt。
// - **origin 轮（root 复核订正）**：placement 的产生 task 先从 native 元数据识别
//   （Link S：write submission 行 record.entry 指向该 entry 且 requestId 为
//   `compaction:<taskId>`；Link T：task record `state.outcome.result.entryId`），
//   correlate 只在保留窗口中选产生 task 自己的 staging。候选/attempt 自身一致
//   不构成产生者身份——同 firstKept 他人 staging 即使文本 hash 相同也不得借用。
//   容量逐出**真实可达**（stage cap 3 + 逐出最旧）：产生 task staging 不在窗口 →
//   `no-staging`/`origin-staging-missing` 整批拒绝（专项 origin leaf 覆盖，本文件
//   覆盖通用回归面）。
// - 产生者 staging 选中后：head/anchor/source/资格校验对**真实产生者**执行；
//   hash 匹配扫描限定在产生 task 的 attempt 行——跨 task 相同文本**归因产生者**
//   （成功，见 identical-text case）；同 task 多个物理 attempt 记录同一 hash
//   （重派发后相同文本）→ `summary-ambiguous`（精确产生 attempt 不可证，
//   fail-closed）；envelope 不符/0 命中/命中非绑定行 → `summary-mismatch`。
// - placement envelope 忠实复刻上游 compaction.js L357：model[0].content 是
//   parts 数组 `[{type:'text', text: PREFIX + summary + SUFFIX}]`（常量镜像
//   compaction.ts / 上游 dist L12-13）；provenance.summary_sha256 记完整 placed
//   文本 hash，attempt 溯源键是 inner hash。
// - 失败/无摘要 attempt 经 releaseAttempt 解绑 staging（上游 stock retry 的
//   attempt+1 可重新绑定）。
// - 无产生者元数据 / 无 staging / head 漂移 / 资格漂移 → `PiStalePlacementError`
//   **整批回滚**：summary 与 provenance 两半都不提交（零写），源 raw entries 原样
//   未动；staging 保留等待后续批次；拒绝经 ROLLBACK 后的 direct 短事务记 boundary
//   审计行（typed 领域拒绝，不闩库）。anchor/资格校验目标 = 产生者 staging——
//   单 staging 漂移 reason 优先于 attempt-unbound/summary-mismatch。

const dir = makeTempDir('pi-durable-compaction-');
afterAll(() => rmBestEffort(dir));

// 上游 envelope 常量镜像（compaction.ts 私有常量；pi-durable dist L12-13）。
const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function collect(stream: AsyncIterable<object>): Promise<object[]> {
  const events: object[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

interface PlaceEntryOptions {
  /**
   * 同时写入本 entry 的 conversation-owned write submission 行（上游 submissions.js
   * idle admitSubmission / inbox.js applyBoundary 排队放置的忠实形态）：requestId
   * `compaction:<taskId>`、status done、record.entry 指向该 entry——origin 轮
   * placement 产生 task 识别（Link S）的真实 native 元数据面。正控 placement
   * 必带；省略时 correlate 走 origin-unidentified。
   */
  readonly submissionTaskId?: string;
}

/**
 * 在真实 adapter 事务里模拟一次 Session commit 落一条 entry：按上游序写
 * record_ids → entries（commit_seq = 当前 next_seq）→ 推进 durable_metadata；
 * 可选同批写 write submission 行（Link S 元数据）。beforeCommit 钩子
 * （compaction.correlate → authority 播种 → facts.drain）随后在同一事务内
 * 关联 placement。
 */
async function placeEntry(
  rt: ClosurePiDurableRuntime,
  conversationId: number,
  record: unknown,
  options: PlaceEntryOptions = {},
): Promise<number> {
  return rt.adapter.transaction(async (tx) => {
    const meta = await tx.get<{ next_id: string; next_seq: number }>(
      'SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1',
    );
    const id = Number(meta?.next_id);
    const seq = Number(meta?.next_seq);
    await tx.run("INSERT INTO record_ids (id, record_type) VALUES (?, 'entry')", id);
    await tx.run(
      'INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)',
      id,
      conversationId,
      seq,
      JSON.stringify(record),
    );
    let nextId = id + 1;
    if (options.submissionTaskId !== undefined) {
      const requestId = `compaction:${options.submissionTaskId}`;
      const submissionId = id + 1;
      nextId = id + 2;
      await tx.run(
        "INSERT INTO record_ids (id, record_type) VALUES (?, 'submission')",
        submissionId,
      );
      await tx.run(
        `INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, 'done', ?)`,
        submissionId,
        conversationId,
        requestId,
        JSON.stringify({
          id: submissionId,
          conversationId: String(conversationId),
          requestId,
          type: 'write',
          status: 'done',
          entry: id, // record.entry 指向被放置 entry（findProducingTaskId Link S）。
        }),
      );
    }
    await tx.run(
      'UPDATE durable_metadata SET next_id = ?, next_seq = ? WHERE singleton = 1',
      String(nextId),
      seq + 1,
    );
    return id;
  });
}

/** 上游 placement entry 的忠实形态（dist/harness/compaction.js L354-359）。 */
function compactionRecord(conversationId: number, head: string, summaryText: string): unknown {
  return {
    kind: 'pi.compaction',
    conversationId: String(conversationId),
    head,
    model: [
      {
        role: 'user',
        content: [{ type: 'text', text: SUMMARY_PREFIX + summaryText + SUMMARY_SUFFIX }],
        timestamp: 1,
      },
    ],
  };
}

/** 经真实 D-PORT-01 包装路径跑一次成功的 compaction-summary 物理请求（含 attempt 绑定）。 */
async function runSummaryAttempt(
  rt: ClosurePiDurableRuntime,
  faux: ReturnType<typeof makeFauxModels>['faux'],
  conversationId: number,
  task: number,
  firstKept: string,
  responseId: string,
  summaryText: string,
): Promise<void> {
  scriptAnswer(faux, summaryText, responseId);
  const events = await collect(
    rt.models.streamSimple(
      faux.models[0]!,
      { messages: [{ role: 'user', content: 'summarize', timestamp: 1 }] } as never,
      carrierMetadata({
        conversationId,
        task,
        phase: 'compaction-summary',
        firstKept,
        model: { provider: 'faux', modelId: faux.models[0]!.id },
      }),
    ),
  );
  expect(events.some((e) => (e as { type?: string }).type === 'done')).toBe(true);
}

/**
 * 经真实 D-PORT-01 包装路径跑一次失败的 compaction-summary 物理请求：faux 以
 * error-stopped 消息终结流（pi-ai 以 error 终止事件承载失败）→ settleFailure
 * （attempt 记 unknown + releaseAttempt 解绑 staging）。
 */
async function runFailedSummaryAttempt(
  rt: ClosurePiDurableRuntime,
  faux: ReturnType<typeof makeFauxModels>['faux'],
  conversationId: number,
  task: number,
  firstKept: string,
  responseId: string,
): Promise<void> {
  faux.setResponses([
    fauxAssistantMessage('partial summary output', {
      stopReason: 'error',
      errorMessage: 'faux: upstream 500',
      responseId,
    }),
  ]);
  const events = await collect(
    rt.models.streamSimple(
      faux.models[0]!,
      { messages: [{ role: 'user', content: 'summarize', timestamp: 1 }] } as never,
      carrierMetadata({
        conversationId,
        task,
        phase: 'compaction-summary',
        firstKept,
        model: { provider: 'faux', modelId: faux.models[0]!.id },
      }),
    ),
  );
  expect(events.some((e) => (e as { type?: string }).type === 'error')).toBe(true);
}

interface AttemptFactRow {
  attempt_id: string;
  status: string;
  summary_text_sha256: string | null;
}

/** compaction-summary 物理 attempt 行（按插入序；attempt+1 重试排在其后）。 */
async function summaryAttemptRows(rt: ClosurePiDurableRuntime): Promise<AttemptFactRow[]> {
  return rt.adapter.all<AttemptFactRow>(
    "SELECT attempt_id, status, summary_text_sha256 FROM closure_pi_attempts WHERE phase = 'compaction-summary' ORDER BY rowid",
  );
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

describe('compaction provenance correlates in the same batch (D-PORT-04 / G1-I02 / G1-R02 producer+origin)', () => {
  it('matched placement writes provenance with the exact producing attempt of the same task', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'matched.sqlite'),
      models: fm.models,
    });
    try {
      const ctx = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(fm.faux) } });
      const conversationId = String(conv.id);

      // 两条真实 plain entry：id 同时作为 staged source entries 与 firstKept 锚
      // （anchor + source 校验要求 staged 覆盖内的 entry 仍存在于本 conversation）。
      const firstSource = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'source-1' });
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const firstKept = String(anchorId);

      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [String(firstSource), firstKept],
        firstKept,
        now: 1,
      });
      const staged = rt.compaction.pending(conversationId);
      expect(staged.length).toBe(1);
      expect(staged[0]?.qualification).toBeDefined(); // 资格快照已拍（裁决通过）

      // 同 task 物理 attempt 经真实 D-PORT-01 包装路径成功：绑定 staging 并记录 inner hash。
      const summaryText = 'SUMMARY: single task attempt text SUMMARY_END';
      await runSummaryAttempt(rt, fm.faux, conv.id, 7, firstKept, 'r-summary-1', summaryText);
      expect(rt.compaction.pending(conversationId)[0]?.attemptId).toBeDefined();
      const attempts = await summaryAttemptRows(rt);
      expect(attempts.length).toBe(1);
      expect(attempts[0]?.status).toBe('settled');
      expect(attempts[0]?.summary_text_sha256).toBe(sha256(summaryText));

      // placement envelope 忠实复刻上游（PREFIX + inner + SUFFIX）；Link S write
      // submission 行同批写入（origin 识别面）；provenance 的 summary_sha256 是
      // 完整 placed 文本 hash（placement 指纹）。
      const placedFull = SUMMARY_PREFIX + summaryText + SUMMARY_SUFFIX;
      const entryId = await placeEntry(
        rt,
        conv.id,
        compactionRecord(conv.id, firstKept, summaryText),
        {
          submissionTaskId: '7',
        },
      );

      const row = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId),
      );
      expect(row).toBeDefined();
      expect(row?.conversation_id).toBe(conversationId);
      expect(row?.first_kept).toBe(firstKept);
      expect(row?.reason).toBe('length');
      expect(JSON.parse(String(row?.source_entry_ids_json))).toEqual([
        String(firstSource),
        firstKept,
      ]);
      expect(row?.source_head).toBe(firstKept);
      expect(row?.summary_sha256).toBe(sha256(placedFull));
      expect(row?.attempt_id).toBe(attempts[0]?.attempt_id);

      // 已关联：staging 消费（不重复写）。
      expect(rt.compaction.pending(conversationId)).toEqual([]);
    } finally {
      await rt.close();
    }
  });

  it('failed summary attempt releases its staging binding; stock retry attempt rebinds and is the recorded producer', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'retry.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const firstKept = String(anchorId);

      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [firstKept],
        firstKept,
        now: 1,
      });

      // attempt #1 物理失败（error 终止事件）：settleFailure 记 unknown + 解绑。
      await runFailedSummaryAttempt(rt, fm.faux, conv.id, 7, firstKept, 'r-summary-fail');
      expect(rt.compaction.pending(conversationId)[0]?.attemptId).toBeUndefined(); // 绑定已释放
      let attempts = await summaryAttemptRows(rt);
      expect(attempts.length).toBe(1);
      expect(attempts[0]?.status).toBe('unknown');
      expect(attempts[0]?.summary_text_sha256).toBeNull();
      const failed = attempts[0]?.attempt_id;

      // 上游 stock retry（attempt+1，同 task/firstKept）：重新绑定同一 staging 并成功。
      const retryText = 'SUMMARY: retry succeeded SUMMARY_END';
      await runSummaryAttempt(rt, fm.faux, conv.id, 7, firstKept, 'r-summary-retry', retryText);
      attempts = await summaryAttemptRows(rt);
      expect(attempts.length).toBe(2);
      const retry = attempts[1]?.attempt_id;
      expect(retry).not.toBe(failed);
      expect(attempts[1]?.status).toBe('settled');
      expect(attempts[1]?.summary_text_sha256).toBe(sha256(retryText));
      expect(rt.compaction.pending(conversationId)[0]?.attemptId).toBe(retry); // 重绑定到重试 attempt

      const entryId = await placeEntry(
        rt,
        conv.id,
        compactionRecord(conv.id, firstKept, retryText),
        {
          submissionTaskId: '7',
        },
      );
      const row = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId),
      );
      expect(row).toBeDefined();
      // 产生者是重试 attempt（#2），不是失败的 #1（origin：task 7 的 hash 扫描
      // 只命中重试行；失败行 status=unknown 无 hash）。
      expect(row?.attempt_id).toBe(retry);
      expect(row?.attempt_id).not.toBe(failed);
      expect(row?.summary_sha256).toBe(sha256(SUMMARY_PREFIX + retryText + SUMMARY_SUFFIX));
      expect(rt.compaction.pending(conversationId)).toEqual([]);
    } finally {
      await rt.close();
    }
  });

  it('producer case 1 (unit form): delayed foreign-task attempt binds only its own staging; newer competing staging stays unbound', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'task-scoped.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const firstSource = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'source-1' });
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const firstKept = String(anchorId);

      // task 7（task A）先 stage（覆盖 [firstSource, firstKept]）；task 8（task B）
      // 后 stage（同 firstKept 竞争覆盖，source 更短）——模拟 select commit 与
      // summarize 派发之间另一 compaction task 的 select 交错（调度器分相边界）。
      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [String(firstSource), firstKept],
        firstKept,
        now: 1,
      });
      rt.compaction.stage({
        conversationId,
        taskId: '8',
        reason: 'manual',
        entryIds: [firstKept],
        firstKept,
        now: 2,
      });

      // task A 的物理摘要请求**迟到**（在 B stage 之后才派发）：firstKept-only
      // "最新未绑定" 绑定会把它记到 B；task 真值绑定必须只绑 A 自己的 staging。
      const textA = 'SUMMARY: task A delayed output SUMMARY_END';
      await runSummaryAttempt(rt, fm.faux, conv.id, 7, firstKept, 'r-summary-taskA', textA);
      const pendingA = rt.compaction.pending(conversationId);
      expect(pendingA.length).toBe(2);
      const stagingA = pendingA.find((s) => s.taskId === '7');
      const stagingB = pendingA.find((s) => s.taskId === '8');
      expect(stagingA?.attemptId).toBeDefined(); // A 的 attempt 绑 A 的 staging
      expect(stagingB?.attemptId).toBeUndefined(); // B 未被异 task attempt 占用
      const attempts = await summaryAttemptRows(rt);
      const attemptA = attempts[0]?.attempt_id;

      // A 的 placement 携带 A 的文本与 Link S submission（producer=7）：correlate
      // 只选 task 7 自己的 staging——即便 B 的 staging 更新，A 的 coverage/reason
      // 是被记录的事实；B 仍 pending 未绑。
      const entryId = await placeEntry(rt, conv.id, compactionRecord(conv.id, firstKept, textA), {
        submissionTaskId: '7',
      });
      const row = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId),
      );
      expect(row).toBeDefined();
      expect(row?.attempt_id).toBe(attemptA);
      expect(row?.reason).toBe('length'); // A 的 reason
      expect(JSON.parse(String(row?.source_entry_ids_json))).toEqual([
        String(firstSource),
        firstKept,
      ]);

      const remaining = rt.compaction.pending(conversationId);
      expect(remaining.length).toBe(1);
      expect(remaining[0]?.taskId).toBe('8');
      expect(remaining[0]?.attemptId).toBeUndefined();
      expect(remaining[0]?.sourceEntryIds).toEqual([firstKept]);

      // 尾部补充：B 自己的 attempt 之后派发，绑 B 的 staging；B 的 placement
      // submission 指向 task 8（各归各）。
      const textB = 'SUMMARY: task B own output SUMMARY_END';
      await runSummaryAttempt(rt, fm.faux, conv.id, 8, firstKept, 'r-summary-taskB', textB);
      expect(rt.compaction.pending(conversationId)[0]?.attemptId).toBeDefined();
      const entryB = await placeEntry(rt, conv.id, compactionRecord(conv.id, firstKept, textB), {
        submissionTaskId: '8',
      });
      const rowB = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryB),
      );
      expect(rowB?.attempt_id).toBe((await summaryAttemptRows(rt))[1]?.attempt_id);
      expect(rowB?.reason).toBe('manual'); // B 的 reason
      expect(rt.compaction.pending(conversationId)).toEqual([]);
    } finally {
      await rt.close();
    }
  });

  it('producer case 2 (rebind): same-task re-dispatch rebinds to the latest attempt; the earlier attempt text is not attributed to it', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'rebind.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const firstKept = String(anchorId);

      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [firstKept],
        firstKept,
        now: 1,
      });

      // 同 task 前一次物理 attempt 成功产出 textX（settled + hash）；随后同 task
      // 重派发（崩溃后重入 summarize 的形态）产出 textY：rebind 到最新 attempt。
      const textX = 'SUMMARY: earlier redispatch text SUMMARY_END';
      const textY = 'SUMMARY: latest redispatch text SUMMARY_END';
      await runSummaryAttempt(rt, fm.faux, conv.id, 7, firstKept, 'r-rebind-1', textX);
      await runSummaryAttempt(rt, fm.faux, conv.id, 7, firstKept, 'r-rebind-2', textY);
      const attempts = await summaryAttemptRows(rt);
      expect(attempts.length).toBe(2);
      const earlier = attempts[0]?.attempt_id;
      const latest = attempts[1]?.attempt_id;
      expect(rt.compaction.pending(conversationId)[0]?.attemptId).toBe(latest); // rebind 到最新

      // 前一次 textX 的 placement（迟到结果）：不再归因到该 staging——同 task 扫描
      // 命中 earlier 行而非绑定行 → summary-mismatch 整批零写，staging 保留。
      let thrown: unknown;
      try {
        await placeEntry(rt, conv.id, compactionRecord(conv.id, firstKept, textX), {
          submissionTaskId: '7',
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(PiStalePlacementError);
      expect((thrown as PiStalePlacementError).detail.reason).toBe('summary-mismatch');
      expect((thrown as PiStalePlacementError).detail.drift).toContain(earlier!);
      const provenanceAfterX = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM closure_pi_compaction',
      );
      expect(Number(provenanceAfterX?.n)).toBe(0);

      // 最新 textY 的 placement：provenance 归最新 attempt，staging 消费。
      const entryId = await placeEntry(rt, conv.id, compactionRecord(conv.id, firstKept, textY), {
        submissionTaskId: '7',
      });
      const row = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId),
      );
      expect(row?.attempt_id).toBe(latest);
      expect(row?.attempt_id).not.toBe(earlier);
      expect(rt.compaction.pending(conversationId)).toEqual([]);
    } finally {
      await rt.close();
    }
  });

  it('crossed bindings: two stagings with distinct heads place independently, each provenance row names its real producer', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'crossed.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const entryA = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'a' });
      const entryB = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'b' });
      const headA = String(entryA);
      const headB = String(entryB);

      // 两个不同 task/firstKept 的 staging + 各自的产摘要 attempt（文本可区分）。
      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [headA],
        firstKept: headA,
        now: 1,
      });
      const textT1 = 'SUMMARY: coverage A output SUMMARY_END';
      await runSummaryAttempt(rt, fm.faux, conv.id, 7, headA, 'r-crossed-1', textT1);
      rt.compaction.stage({
        conversationId,
        taskId: '8',
        reason: 'manual',
        entryIds: [headB],
        firstKept: headB,
        now: 2,
      });
      const textT2 = 'SUMMARY: coverage B output SUMMARY_END';
      await runSummaryAttempt(rt, fm.faux, conv.id, 8, headB, 'r-crossed-2', textT2);

      const attempts = await summaryAttemptRows(rt);
      const attemptA1 = attempts[0]?.attempt_id;
      const attemptA2 = attempts[1]?.attempt_id;
      expect(attemptA1).not.toBe(attemptA2);

      // 第一次 placement（head A / 文本 T1 / submission 指向 task 7）：两 staging
      // 并存时关联 S1/A1。
      const entryId1 = await placeEntry(rt, conv.id, compactionRecord(conv.id, headA, textT1), {
        submissionTaskId: '7',
      });
      const row1 = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId1),
      );
      expect(row1?.attempt_id).toBe(attemptA1);
      expect(row1?.first_kept).toBe(headA);
      expect(row1?.reason).toBe('length');
      expect(row1?.summary_sha256).toBe(sha256(SUMMARY_PREFIX + textT1 + SUMMARY_SUFFIX));
      // S1 已消费、S2 仍 pending（消费只针对本次选中的产生者 staging）。
      const afterFirst = rt.compaction.pending(conversationId);
      expect(afterFirst.length).toBe(1);
      expect(afterFirst[0]?.firstKept).toBe(headB);

      // 第二次 placement（head B / 文本 T2 / submission 指向 task 8）：关联 S2/A2。
      const entryId2 = await placeEntry(rt, conv.id, compactionRecord(conv.id, headB, textT2), {
        submissionTaskId: '8',
      });
      const row2 = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId2),
      );
      expect(row2?.attempt_id).toBe(attemptA2);
      expect(row2?.first_kept).toBe(headB);
      expect(row2?.reason).toBe('manual');
      expect(row2?.summary_sha256).toBe(sha256(SUMMARY_PREFIX + textT2 + SUMMARY_SUFFIX));
      expect(rt.compaction.pending(conversationId)).toEqual([]);
    } finally {
      await rt.close();
    }
  });

  it('summary-mismatch (bound attempt produced different text) rejects the whole batch zero-write; staging binding preserved', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'mismatch.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const firstKept = String(anchorId);

      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [firstKept],
        firstKept,
        now: 1,
      });
      // 绑定 attempt 实际产出文本 X（attempt 行记录 sha(X)）。
      await runSummaryAttempt(
        rt,
        fm.faux,
        conv.id,
        7,
        firstKept,
        'r-mismatch-1',
        'SUMMARY: actual producer text SUMMARY_END',
      );
      const attempts = await summaryAttemptRows(rt);
      const boundAttempt = attempts[0]?.attempt_id;
      expect(rt.compaction.pending(conversationId)[0]?.attemptId).toBe(boundAttempt);

      // placement envelope 携带文本 Y（≠ X）：产生 task 内 0 命中 →
      // summary-mismatch 整批拒绝。
      let thrown: unknown;
      try {
        await placeEntry(
          rt,
          conv.id,
          compactionRecord(conv.id, firstKept, 'SUMMARY: some other text SUMMARY_END'),
          {
            submissionTaskId: '7',
          },
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(PiStalePlacementError);
      const stale = thrown as PiStalePlacementError;
      expect(stale.detail.reason).toBe('summary-mismatch');
      expect(stale.detail.head).toBe(firstKept);

      // 整批零写：pi.compaction entry 未落盘、provenance 缺失。
      const compactionEntries = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM entries WHERE record LIKE \'%"kind":"pi.compaction"%\'',
      );
      expect(Number(compactionEntries?.n)).toBe(0);
      const provenance = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM closure_pi_compaction',
      );
      expect(Number(provenance?.n)).toBe(0);
      // staging 保留且绑定不动（typed 拒绝不闩库、不消费 staging）。
      const pending = rt.compaction.pending(conversationId);
      expect(pending.length).toBe(1);
      expect(pending[0]?.attemptId).toBe(boundAttempt);
      expect(rt.services.isLatched()).toBe(false);
      const boundary = await rt.adapter.get<{ kind: string; action: string; reason: string }>(
        "SELECT kind, action, reason FROM closure_pi_boundary WHERE kind = 'compaction-placement'",
      );
      expect(boundary?.action).toBe('hold');
      expect(boundary?.reason).toMatch(
        /^stale-placement: stale compaction placement \(summary-mismatch\): /,
      );
    } finally {
      await rt.close();
    }
  });

  it('origin round: cross-task identical summary text attributes to the exact producing task (not ambiguous); other staging retained', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'identical-text.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const firstSource = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'source-1' });
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const firstKept = String(anchorId);

      // 两个同 firstKept、不同 task 的 staging，各自绑定的 attempt 产出**相同**文本
      // （确定性 provider/复用文本场景）：candidate/attempt 自身一致不构成产生者
      // 身份——correlate 先经 Link S 识别产生 task，hash 扫描限定产生者 task 内，
      // 相同文本按产生者归因（不再是跨候选 summary-ambiguous）。
      const sharedText = 'SUMMARY: identical deterministic output SUMMARY_END';
      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [String(firstSource), firstKept],
        firstKept,
        now: 1,
      });
      await runSummaryAttempt(rt, fm.faux, conv.id, 7, firstKept, 'r-ident-1', sharedText);
      rt.compaction.stage({
        conversationId,
        taskId: '8',
        reason: 'manual',
        entryIds: [firstKept],
        firstKept,
        now: 2,
      });
      await runSummaryAttempt(rt, fm.faux, conv.id, 8, firstKept, 'r-ident-2', sharedText);

      const attempts = await summaryAttemptRows(rt);
      expect(attempts.length).toBe(2);
      expect(attempts[0]?.summary_text_sha256).toBe(sha256(sharedText));
      expect(attempts[1]?.summary_text_sha256).toBe(sha256(sharedText));
      const pendingBefore: readonly PiCompactionStaging[] = rt.compaction.pending(conversationId);
      expect(pendingBefore.length).toBe(2);
      expect(new Set(pendingBefore.map((s) => s.attemptId)).size).toBe(2); // 各绑各的 attempt

      // task 7 的 placement（submission → producer 7）：即便 task 8 的 staging 也
      // head 匹配且文本 hash 相同，归因 task 7 的 staging/attempt/coverage。
      const entryId7 = await placeEntry(
        rt,
        conv.id,
        compactionRecord(conv.id, firstKept, sharedText),
        {
          submissionTaskId: '7',
        },
      );
      const row7 = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId7),
      );
      expect(row7).toBeDefined();
      expect(row7?.attempt_id).toBe(attempts[0]?.attempt_id); // task 7 的物理 attempt
      expect(row7?.reason).toBe('length'); // task 7 的 reason
      expect(JSON.parse(String(row7?.source_entry_ids_json))).toEqual([
        String(firstSource),
        firstKept,
      ]);
      expect(row7?.summary_sha256).toBe(sha256(SUMMARY_PREFIX + sharedText + SUMMARY_SUFFIX));

      // task 8 的 staging 仍 pending（绑定不动）——没有被借用/误消费。
      const remaining = rt.compaction.pending(conversationId);
      expect(remaining.length).toBe(1);
      expect(remaining[0]?.taskId).toBe('8');
      expect(remaining[0]?.attemptId).toBe(attempts[1]?.attempt_id);

      // task 8 自己的 placement：同样归因自己的 attempt/coverage。
      const entryId8 = await placeEntry(
        rt,
        conv.id,
        compactionRecord(conv.id, firstKept, sharedText),
        {
          submissionTaskId: '8',
        },
      );
      const row8 = await rt.adapter.get<ProvenanceRow>(
        'SELECT * FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId8),
      );
      expect(row8?.attempt_id).toBe(attempts[1]?.attempt_id);
      expect(row8?.reason).toBe('manual');
      expect(JSON.parse(String(row8?.source_entry_ids_json))).toEqual([firstKept]);
      expect(rt.compaction.pending(conversationId)).toEqual([]);
      expect(rt.services.isLatched()).toBe(false);
    } finally {
      await rt.close();
    }
  });

  it('head drift (stale placement) rejects the whole batch against the real producer: zero-write, raw intact, staging survives, audit row recorded', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'stale.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const entriesBefore = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
        conv.id,
      );

      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [String(anchorId)],
        firstKept: String(anchorId),
        now: 1,
      });

      // head '999' 不匹配产生者（Link S → task 7）staging 的 firstKept →
      // beforeCommit 抛 PiStalePlacementError → 整批回滚（placement 调用本身对
      // 调用方失败）。
      let thrown: unknown;
      try {
        await placeEntry(
          rt,
          conv.id,
          compactionRecord(conv.id, '999', 'SUMMARY: drifted SUMMARY_END'),
          {
            submissionTaskId: '7',
          },
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(PiStalePlacementError);
      const stale = thrown as PiStalePlacementError;
      expect(stale.conversationId).toBe(conversationId);
      expect(stale.detail.head).toBe('999');
      expect(stale.detail.reason).toBe('head-drift');
      expect(stale.detail.drift).toContain('producer task 7'); // head 校验对产生者执行

      // 整批零写：native pi.compaction entry 未落盘、provenance 两半缺失、
      // 源 raw entries 原样未动（count 不变）。
      const compactionEntries = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM entries WHERE record LIKE \'%"kind":"pi.compaction"%\'',
      );
      expect(Number(compactionEntries?.n)).toBe(0);
      const provenance = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM closure_pi_compaction',
      );
      expect(Number(provenance?.n)).toBe(0);
      const entriesAfter = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
        conv.id,
      );
      expect(Number(entriesAfter?.n)).toBe(Number(entriesBefore?.n));

      // typed 领域拒绝：不闩库（admission 仍开放），只经 ROLLBACK 后 direct 短事务
      // 记 boundary 审计行（kind/action/reason + 拒绝时的 summaryEntryId 细节）。
      expect(rt.services.isLatched()).toBe(false);
      const boundary = await rt.adapter.get<{
        conversation_id: string;
        kind: string;
        action: string;
        reason: string;
      }>(
        'SELECT conversation_id, kind, action, reason FROM closure_pi_boundary WHERE detail_json LIKE ?',
        `%"summaryEntryId":"${stale.detail.summaryEntryId}"%`,
      );
      expect(boundary?.conversation_id).toBe(conversationId);
      expect(boundary?.kind).toBe('compaction-placement');
      expect(boundary?.action).toBe('hold');
      expect(boundary?.reason).toMatch(
        /^stale-placement: stale compaction placement \(head-drift\): /,
      );

      // staging 未消费：后续正确 placement 仍可关联。
      expect(rt.compaction.pending(conversationId).length).toBe(1);
    } finally {
      await rt.close();
    }
  });

  it('qualification drift (authority input revision advanced after stage) rejects placement even with no bound attempt; staging survives', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'qualification.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
      const firstKept = String(anchorId);

      // stage 成功：锚仍在、资格快照已拍（actor/actor 行未漂移）。不绑定 attempt
      // （未跑产摘要请求）——验证 origin 识别 + anchor/资格校验在产生者 staging 上
      // 先行：漂移证据优先于 attempt-unbound 报出。
      rt.compaction.stage({
        conversationId,
        taskId: '7',
        reason: 'length',
        entryIds: [firstKept],
        firstKept,
        now: 1,
      });
      const stagedBefore: readonly PiCompactionStaging[] = rt.compaction.pending(conversationId);
      expect(stagedBefore.length).toBe(1);
      expect(stagedBefore[0]?.qualification).toBeDefined();

      // stage 与 placement 之间 authority 输入修订推进：同一资格不再覆盖本 placement。
      rt.authority.bumpInputRevision('conversation', conversationId);

      let thrown: unknown;
      try {
        await placeEntry(
          rt,
          conv.id,
          compactionRecord(conv.id, firstKept, 'SUMMARY: drifted authority SUMMARY_END'),
          {
            submissionTaskId: '7',
          },
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(PiStalePlacementError);
      const stale = thrown as PiStalePlacementError;
      expect(stale.detail.reason).toBe('qualification-drift'); // 而非 attempt-unbound
      expect(stale.detail.drift).toContain('inputRevision');

      // 零写 + staging 保留（资格恢复/重新 stage 前不消费）；typed 拒绝不闩库。
      const compactionEntries = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM entries WHERE record LIKE \'%"kind":"pi.compaction"%\'',
      );
      expect(Number(compactionEntries?.n)).toBe(0);
      const provenance = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM closure_pi_compaction',
      );
      expect(Number(provenance?.n)).toBe(0);
      expect(rt.compaction.pending(conversationId).length).toBe(1);
      expect(rt.services.isLatched()).toBe(false);
    } finally {
      await rt.close();
    }
  });

  it('placement whose producer is identified but has no retained staging is rejected (no-staging), zero-write, audit row recorded', async () => {
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'no-staging.sqlite'),
      models: fm.models,
    });
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const conversationId = String(conv.id);
      // 不 stage：Link S submission 在（产生 task 7 已识别），但该 task 从未 stage /
      // staging 已全部消费或丢失——保留窗口为空 → no-staging（fail-closed，不再按
      // 空表静默放行）。无任何产生者元数据的 origin-unidentified 由 origin 专项
      // leaf（compactionOrigin.test.ts）覆盖。
      let thrown: unknown;
      try {
        await placeEntry(
          rt,
          conv.id,
          compactionRecord(conv.id, '55', 'SUMMARY: lost staging SUMMARY_END'),
          {
            submissionTaskId: '7',
          },
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(PiStalePlacementError);
      const stale = thrown as PiStalePlacementError;
      expect(stale.detail.reason).toBe('no-staging');
      expect(stale.detail.stagedHeads).toEqual([]);

      // 零写：pi.compaction entry 未落盘、provenance 缺失。
      const compactionEntries = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM entries WHERE record LIKE \'%"kind":"pi.compaction"%\'',
      );
      expect(Number(compactionEntries?.n)).toBe(0);
      const provenance = await rt.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM closure_pi_compaction',
      );
      expect(Number(provenance?.n)).toBe(0);
      expect(rt.services.isLatched()).toBe(false);
      const boundary = await rt.adapter.get<{ kind: string; action: string; reason: string }>(
        "SELECT kind, action, reason FROM closure_pi_boundary WHERE kind = 'compaction-placement'",
      );
      expect(boundary?.action).toBe('hold');
      expect(boundary?.reason).toMatch(
        /^stale-placement: stale compaction placement \(no-staging\): /,
      );
    } finally {
      await rt.close();
    }
  });
});
