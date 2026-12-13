import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import { PiStalePlacementError } from '../../main/runtime/piDurable';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
} from './piDurableFixture';

// ── MR-3 D1 R02 origin 轮（post-reboot）：placement 产生者身份链纪律 ──
//
// PiCompactionTracker.correlate（compaction.ts）对每条本批 pi.compaction entry 先从
// native 元数据推导产生 task（findProducingTaskId，同事务读，未提交行可见）：
// - Link S（conversation-owned write submission）：submissions 行 record JSON 的
//   `entry` 指向被放置 entry 且 `requestId` 匹配 `^compaction:(.+)$` → 产生 task =
//   捕获组（上游 submissions.js idle admitSubmission / inbox.js applyBoundary）。
// - Link T（task-owned 直接 append）：tasks 行（kind 列纯文本
//   'pi.compaction'）record JSON `state.outcome.result.entryId` 指向该 entry →
//   产生 task = String(task 行 id)（上游 scheduler.js #commitState 同事务写
//   terminal outcome）。
// - 两链都查不到 → `origin-unidentified` fail-closed。
// 之后只允许产生 task 自己的 staging 被选中（`taskId === producer`）：零保留 →
// `no-staging`；他人 staging 仍在保留窗口（容量逐出形态——stage() 每 conversation
// 最多 3 条、逐出最旧，逐出真实可达）→ `origin-staging-missing`，**绝不借用**同
// firstKept 同文本的他人候选。head/anchor/source/资格校验后，产生者 staging 必须有
// 绑定 attempt（`attempt-unbound`）；精确物理 attempt 查询限定在产生 task 的 attempt
// 行（inner hash = placed text 剥 envelope）：>1 → `summary-ambiguous`；0 或非绑定
// → `summary-mismatch`；恰 1 = 绑定 → provenance 行（attempt_id = 绑定 attempt）+
// afterCommit 消费 staging。拒绝路径：整批 ROLLBACK 零写、staging 保留、
// onCriticalFailure 经 ROLLBACK 后 direct 短事务记 closure_pi_boundary（kind
// 'compaction-placement'，action 'hold'，reason 'stale-placement: …'，detail_json
// 含 typed reason）。
//
// 与 compactionCorrelate.test.ts（producer 轮）互补：那边覆盖 hash 选取 / rebind /
// 竞争覆盖 / head-drift / 资格漂移，这边专测 origin 身份链五个分支。fixture 模式
// 照抄该文件（复制不 import）：placeEntry 在真实 adapter 事务里模拟 Session commit
// 落 entry，beforeCommit（compaction.correlate → authority → facts）同事务执行。

const tempDirs: string[] = [];
function newTempDir(n: number): string {
  const dir = makeTempDir(`pi-origin-${n}-`);
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) rmBestEffort(dir);
});

// 上游 envelope 常量镜像（compaction.ts 私有常量；pi-durable dist L12-13）。
const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

type StaleReason = PiStalePlacementError['detail']['reason'];

/** 期待 placeEntry 整批拒绝（PiStalePlacementError + typed reason），返回错误供深断言。 */
async function expectStaleRejection(
  promise: Promise<unknown>,
  reason: StaleReason,
): Promise<PiStalePlacementError> {
  let thrown: unknown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(PiStalePlacementError);
  const stale = thrown as PiStalePlacementError;
  expect(stale.detail.reason).toBe(reason);
  return stale;
}

async function scalarCount(
  rt: ClosurePiDurableRuntime,
  sql: string,
  ...params: (string | number)[]
): Promise<number> {
  const row = await rt.adapter.get<{ n: number }>(sql, ...params);
  return Number(row?.n);
}

/**
 * 在真实 adapter 事务里模拟一次 Session commit 落一条 entry（模式照抄
 * compactionCorrelate.test.ts placeEntry）：record_ids → entries（commit_seq = 当前
 * next_seq）→ 可选产生者元数据 → 推进 durable_metadata。beforeCommit（correlate）
 * 在同一事务内执行，拒绝即整批 ROLLBACK（含产生者元数据行）。
 *
 * - `submissionTaskId`：Link S——忠实 conversation-owned write submission（上游
 *   submissions.js admitSubmission）：同 commit 建 done submission，record JSON 带
 *   `entry` 与 `requestId: compaction:<taskId>`（request_id 列 JSON 编码存储）。
 * - `taskOutcome.taskId`：Link T——忠实 scheduler.js #commitState：同事务把 terminal
 *   outcome 写进 pi.compaction task 行（kind 列 JSON 编码字符串；record JSON
 *   `state.outcome.result.entryId` 指向被放置 entry）。taskId 须由调用方预分配
 *   （= placement entry id + 1；record_ids 'task' 行；单线程测试内 next_id 只被
 *   本测试推进，读数即事实）。
 */
async function placeEntry(
  rt: ClosurePiDurableRuntime,
  conversationId: number,
  record: unknown,
  opts?: { submissionTaskId?: string; taskOutcome?: { taskId: number } },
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
    if (opts?.submissionTaskId !== undefined) {
      await tx.run("INSERT INTO record_ids (id, record_type) VALUES (?, 'submission')", id + 1);
      await tx.run(
        `INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, 'done', ?)`,
        id + 1,
        conversationId,
        `compaction:${opts.submissionTaskId}`,
        JSON.stringify({
          id: String(id + 1),
          conversationId: String(conversationId),
          requestId: `compaction:${opts.submissionTaskId}`,
          type: 'write',
          status: 'done',
          entry: id,
        }),
      );
      nextId = id + 2;
    }
    if (opts?.taskOutcome !== undefined) {
      const taskRowId = opts.taskOutcome.taskId;
      await tx.run("INSERT INTO record_ids (id, record_type) VALUES (?, 'task')", taskRowId);
      await tx.run(
        `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
         VALUES (?, ?, ?, 'terminal', 0, 0, ?)`,
        taskRowId,
        conversationId,
        'pi.compaction',
        JSON.stringify({
          id: String(taskRowId),
          conversationId: String(conversationId),
          kind: 'pi.compaction',
          state: {
            status: 'terminal',
            outcome: { status: 'completed', result: { entryId: String(id) } },
          },
        }),
      );
      nextId = Math.max(nextId, taskRowId + 1);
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

/** compaction-summary 物理 attempt 行（确定性直插；summary hash = 剥 envelope 的 inner）。 */
async function insertAttemptRow(
  rt: ClosurePiDurableRuntime,
  attemptId: string,
  conversationId: string,
  taskId: string,
  innerSha: string,
): Promise<void> {
  await rt.adapter.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO closure_pi_attempts (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, summary_text_sha256)
       VALUES (?, ?, ?, 'compaction-summary', 'faux', 'faux-model', 'settled', 1, ?)`,
      attemptId,
      conversationId,
      taskId,
      innerSha,
    );
  });
}

/** 开 runtime（独立 temp db）+ root conversation + 一条真实 plain anchor entry。 */
async function openConversationWithAnchor(dir: string): Promise<{
  rt: ClosurePiDurableRuntime;
  conversationId: string;
  convIdNumber: number;
  firstKept: string;
}> {
  const fm = makeFauxModels();
  const rt = await openRuntimeFixture({ dbPath: dbPathIn(dir), models: fm.models });
  const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
    agent: { model: fauxModelRef(fm.faux) },
  });
  const anchorId = await placeEntry(rt, conv.id, { kind: 'pi.message', text: 'anchor' });
  return {
    rt,
    conversationId: String(conv.id),
    convIdNumber: conv.id,
    firstKept: String(anchorId),
  };
}

describe('compaction placement origin identity (R02 origin round)', () => {
  it('capacity-evicted producer staging is never borrowed from a same-text sibling: origin-staging-missing, zero-write, audit row', async () => {
    const { rt, conversationId, convIdNumber, firstKept } = await openConversationWithAnchor(
      newTempDir(1),
    );
    try {
      const firstSource = await placeEntry(rt, convIdNumber, {
        kind: 'pi.message',
        text: 'source-1',
      });
      const entryIds = [String(firstSource), firstKept];

      // 同 firstKept 四个 task 依次 stage：cap 3 逐出最旧 → task-a（最先 stage）被逐出。
      rt.compaction.stage({
        conversationId,
        taskId: 'task-a',
        reason: 'length',
        entryIds,
        firstKept,
        now: 1,
      });
      rt.compaction.stage({
        conversationId,
        taskId: 'task-b',
        reason: 'length',
        entryIds,
        firstKept,
        now: 2,
      });
      rt.compaction.stage({
        conversationId,
        taskId: 'task-c',
        reason: 'manual',
        entryIds,
        firstKept,
        now: 3,
      });
      rt.compaction.stage({
        conversationId,
        taskId: 'task-d',
        reason: 'manual',
        entryIds,
        firstKept,
        now: 4,
      });
      const retained = rt.compaction.pending(conversationId);
      expect(retained.length).toBe(3);
      expect(retained.some((s) => s.taskId === 'task-a')).toBe(false);

      // B 绑定 attempt 且 inner 文本 T（hash H）；A 被逐出前物理上也成功产出过同一
      // 文本 T（其 attempt 行仍记录 hash H——事实保留）。这是借用诱惑的真实形态：
      // 若按 firstKept+hash 全局匹配，B 的 staging 会撞中 A 的 placement。
      const textT =
        'SUMMARY: identical text from evicted producer and retained sibling SUMMARY_END';
      const hashT = sha256(textT);
      await insertAttemptRow(rt, 'att-b', conversationId, 'task-b', hashT);
      await insertAttemptRow(rt, 'att-a', conversationId, 'task-a', hashT);
      rt.compaction.noteSummaryAttempt(conversationId, 'task-b', firstKept, 'att-b');

      const entriesBefore = await scalarCount(
        rt,
        'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
        convIdNumber,
      );
      const submissionsBefore = await scalarCount(
        rt,
        'SELECT COUNT(*) AS n FROM submissions WHERE conversation_id = ?',
        convIdNumber,
      );

      // A 的 placement 携带 A 的 write submission（Link S 识别产生 task = A）与文本
      // T（envelope 包装）：A 的 staging 已被容量逐出，他人候选（B 同 firstKept 同
      // 文本）不得借用 → origin-staging-missing 整批拒绝。
      const stale = await expectStaleRejection(
        placeEntry(rt, convIdNumber, compactionRecord(convIdNumber, firstKept, textT), {
          submissionTaskId: 'task-a',
        }),
        'origin-staging-missing',
      );
      expect(stale.conversationId).toBe(conversationId);
      expect(stale.detail.head).toBe(firstKept);

      // 整批零写：pi.compaction entry 与其 submission 都未落盘、provenance 缺失。
      expect(
        await scalarCount(
          rt,
          'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
          convIdNumber,
        ),
      ).toBe(entriesBefore);
      expect(
        await scalarCount(
          rt,
          'SELECT COUNT(*) AS n FROM submissions WHERE conversation_id = ?',
          convIdNumber,
        ),
      ).toBe(submissionsBefore);
      expect(await scalarCount(rt, 'SELECT COUNT(*) AS n FROM closure_pi_compaction')).toBe(0);

      // 保留窗口原样：B/C/D 仍 pending，B 的绑定不动；typed 拒绝不闩库。
      const after = rt.compaction.pending(conversationId);
      expect(after.length).toBe(3);
      expect(after.find((s) => s.taskId === 'task-b')?.attemptId).toBe('att-b');
      expect(rt.services.isLatched()).toBe(false);

      // boundary 审计行：hold + stale-placement 前缀 + detail_json 含 typed reason。
      const boundary = await rt.adapter.get<{
        action: string;
        reason: string;
        detail_json: string;
      }>(
        "SELECT action, reason, detail_json FROM closure_pi_boundary WHERE conversation_id = ? AND kind = 'compaction-placement'",
        conversationId,
      );
      expect(boundary?.action).toBe('hold');
      expect(boundary?.reason).toMatch(/^stale-placement: /);
      expect(boundary?.reason).toContain('origin-staging-missing');
      expect(boundary?.detail_json).toContain('"origin-staging-missing"');
    } finally {
      await rt.close();
    }
  });

  it('placement with neither a write submission nor a task outcome is origin-unidentified; staging retained', async () => {
    const { rt, conversationId, convIdNumber, firstKept } = await openConversationWithAnchor(
      newTempDir(2),
    );
    try {
      // staging + 绑定的 matching attempt 都在——但 placement 缺产生者元数据（无
      // submission、无 task outcome）→ 不确定来源 fail-closed。
      rt.compaction.stage({
        conversationId,
        taskId: 'task-s',
        reason: 'length',
        entryIds: [firstKept],
        firstKept,
        now: 1,
      });
      const textX = 'SUMMARY: unidentifiable origin output SUMMARY_END';
      await insertAttemptRow(rt, 'att-s', conversationId, 'task-s', sha256(textX));
      rt.compaction.noteSummaryAttempt(conversationId, 'task-s', firstKept, 'att-s');

      const entriesBefore = await scalarCount(
        rt,
        'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
        convIdNumber,
      );
      const stale = await expectStaleRejection(
        placeEntry(rt, convIdNumber, compactionRecord(convIdNumber, firstKept, textX)),
        'origin-unidentified',
      );
      expect(stale.detail.stagedHeads).toEqual([firstKept]);

      // 整批零写 + staging 保留（含绑定）；typed 拒绝不闩库。
      expect(
        await scalarCount(
          rt,
          'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
          convIdNumber,
        ),
      ).toBe(entriesBefore);
      expect(await scalarCount(rt, 'SELECT COUNT(*) AS n FROM closure_pi_compaction')).toBe(0);
      const pending = rt.compaction.pending(conversationId);
      expect(pending.length).toBe(1);
      expect(pending[0]?.attemptId).toBe('att-s');
      expect(rt.services.isLatched()).toBe(false);
    } finally {
      await rt.close();
    }
  });

  it('task-owned direct append (Link T) correlates positively: provenance names the bound attempt, staging consumed, no audit row', async () => {
    const { rt, conversationId, convIdNumber, firstKept } = await openConversationWithAnchor(
      newTempDir(3),
    );
    try {
      // 预分配 placement tx 将取的 id：entry = next_id，task 行 = next_id + 1。
      const meta = await rt.adapter.get<{ next_id: string }>(
        'SELECT next_id FROM durable_metadata WHERE singleton = 1',
      );
      const plannedTaskRowId = Number(meta?.next_id) + 1;
      const producerTaskId = String(plannedTaskRowId);

      rt.compaction.stage({
        conversationId,
        taskId: producerTaskId,
        reason: 'manual',
        entryIds: [firstKept],
        firstKept,
        now: 1,
      });
      const textT = 'SUMMARY: task-owned direct append output SUMMARY_END';
      await insertAttemptRow(rt, 'att-t', conversationId, producerTaskId, sha256(textT));
      rt.compaction.noteSummaryAttempt(conversationId, producerTaskId, firstKept, 'att-t');

      // 无 submission；同事务写 pi.compaction task 行 terminal outcome（entryId 指向
      // 被放置 entry）→ Link T 识别产生 task = String(task 行 id) → 成功关联。
      const entryId = await placeEntry(
        rt,
        convIdNumber,
        compactionRecord(convIdNumber, firstKept, textT),
        {
          taskOutcome: { taskId: plannedTaskRowId },
        },
      );

      const row = await rt.adapter.get<{
        summary_entry_id: string;
        conversation_id: string;
        first_kept: string;
        attempt_id: string | null;
      }>(
        'SELECT summary_entry_id, conversation_id, first_kept, attempt_id FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId),
      );
      expect(row).toBeDefined();
      expect(row?.summary_entry_id).toBe(String(entryId));
      expect(row?.conversation_id).toBe(conversationId);
      expect(row?.first_kept).toBe(firstKept);
      expect(row?.attempt_id).toBe('att-t');

      // staging 已消费（afterCommit splice）；成功路径不记 boundary 审计行。
      expect(rt.compaction.pending(conversationId)).toEqual([]);
      expect(
        await scalarCount(
          rt,
          "SELECT COUNT(*) AS n FROM closure_pi_boundary WHERE conversation_id = ? AND kind = 'compaction-placement'",
          conversationId,
        ),
      ).toBe(0);
    } finally {
      await rt.close();
    }
  });

  it('within-task identical-text attempts are summary-ambiguous: exact producing attempt unprovable, staging stays bound', async () => {
    const { rt, conversationId, convIdNumber, firstKept } = await openConversationWithAnchor(
      newTempDir(4),
    );
    try {
      // 同 task 两个物理 attempt 记录同一文本 hash（重派发后相同文本的确定性形态）：
      // 即使 staging 绑定 att-2，精确产生 attempt 不可证 → fail-closed。
      rt.compaction.stage({
        conversationId,
        taskId: 'task-t',
        reason: 'length',
        entryIds: [firstKept],
        firstKept,
        now: 1,
      });
      const textT = 'SUMMARY: same task produced this identical text twice SUMMARY_END';
      const hashT = sha256(textT);
      await insertAttemptRow(rt, 'att-1', conversationId, 'task-t', hashT);
      await insertAttemptRow(rt, 'att-2', conversationId, 'task-t', hashT);
      rt.compaction.noteSummaryAttempt(conversationId, 'task-t', firstKept, 'att-2');

      const entriesBefore = await scalarCount(
        rt,
        'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
        convIdNumber,
      );
      const stale = await expectStaleRejection(
        placeEntry(rt, convIdNumber, compactionRecord(convIdNumber, firstKept, textT), {
          submissionTaskId: 'task-t',
        }),
        'summary-ambiguous',
      );
      expect(stale.detail.drift).toContain('task-t');

      // 整批零写 + staging 保留且绑定不动（att-2）。
      expect(
        await scalarCount(
          rt,
          'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?',
          convIdNumber,
        ),
      ).toBe(entriesBefore);
      expect(await scalarCount(rt, 'SELECT COUNT(*) AS n FROM closure_pi_compaction')).toBe(0);
      const pending = rt.compaction.pending(conversationId);
      expect(pending.length).toBe(1);
      expect(pending[0]?.attemptId).toBe('att-2');
    } finally {
      await rt.close();
    }
  });

  it('zero retained stagings for the conversation reports no-staging (producer still identified first)', async () => {
    const { rt, conversationId, convIdNumber, firstKept } = await openConversationWithAnchor(
      newTempDir(5),
    );
    try {
      // 完全不 stage：产生 task 经 Link S 识别（task-x），但保留窗口为空 → no-staging
      // （区别于 origin-staging-missing 的「他人 staging 仍在」形态）。
      const stale = await expectStaleRejection(
        placeEntry(
          rt,
          convIdNumber,
          compactionRecord(convIdNumber, firstKept, 'SUMMARY: lost staging window SUMMARY_END'),
          { submissionTaskId: 'task-x' },
        ),
        'no-staging',
      );
      expect(stale.detail.stagedHeads).toEqual([]);
      expect(stale.detail.drift).toContain('task-x'); // 产生 task 已识别——拒绝发生在 staging 选取步

      // 整批零写：pi.compaction entry 未落盘、provenance 缺失。
      expect(
        await scalarCount(
          rt,
          'SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ? AND record LIKE \'%"kind":"pi.compaction"%\'',
          convIdNumber,
        ),
      ).toBe(0);
      expect(await scalarCount(rt, 'SELECT COUNT(*) AS n FROM closure_pi_compaction')).toBe(0);
    } finally {
      await rt.close();
    }
  });
});
