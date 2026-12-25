import { createHash } from 'node:crypto';
import { expect, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type { FauxContentBlock } from '@earendil-works/pi-ai';
import { openClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import { openClosureLcmLayer } from '@closure/pi-runtime-host/runtime/lcm';
import type { ClosureLcmLayer, LcmHostBudgets } from '@closure/pi-runtime-host/runtime/lcm';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  rmBestEffort,
} from '../piDurable/piDurableFixture';

// ── MR-4 LCM 测试夹具：真实 native stock compaction 生产者 + LCM 派生层 ──
//
// 纪律：摘要生产者永远是 `conv.compact()`（native CompactionTask：select →
// summarize 物理请求（D-PORT-01 包装，phase='compaction-summary'）→ placement
// write submission → beforeCommit 同事务 correlate）——不做 hand-built 摘要
// entry/wrapper。LCM 层只消费 committed 结果（standalone `sync()` /
// integrated `recordPlacements`）。
//
// 与 test/piDurable/piDurableFixture 的关系：复用其 temp/faux 工具（只读
// 依赖，MR3 所有），但本夹具直接调 openClosurePiDurableRuntime——因为需要
// projectPath 选项（LCM 检索/撤销的 project 作用域锚）+ 生产者 settings。
//
// ⚠ 退避窗：retry.baseDelayMs=3000 时，脚本化失败响应后需在退避窗内补排
// 重试响应（见 nativeCompactionProducer.test.ts 同款确定性窗口手法）。

/** 上游 envelope 常量镜像（pi-durable compaction.ts 私有常量；dist L12-13）。 */
export const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
export const SUMMARY_SUFFIX = '\n</summary>';

/** stock retry 开 + compaction 开（keepRecentTokens 压到 0 使小会话也有 cut）。 */
export const PRODUCER_SETTINGS = {
  retry: { enabled: true, maxRetries: 1, baseDelayMs: 3000 },
  compaction: { enabled: true, keepRecentTokens: 0 },
} as const;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface AttemptRow {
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

export interface ProvenanceRow {
  summary_entry_id: string;
  conversation_id: string;
  first_kept: string;
  reason: string;
  source_entry_ids_json: string;
  source_head: string | null;
  summary_sha256: string;
  attempt_id: string | null;
  committed_at_ms: number;
}

/** root conversation 的结构类型（避免直接 import 上游 Conversation 具体类型）。 */
export type RootConversation = Awaited<ReturnType<ClosurePiDurableRuntime['harness']['root']>>;

export interface LcmFixture {
  readonly rt: ClosurePiDurableRuntime;
  readonly faux: ReturnType<typeof makeFauxModels>['faux'];
  readonly conv: RootConversation;
  readonly conversationId: string;
  readonly projectPath: string;
}

export interface OpenLcmFixtureOptions {
  readonly dbPath: string;
  readonly projectPath: string;
  readonly context?: Context;
}

/** 打开真实 runtime（projectPath 锚 + 生产者 settings）并开一个 root 会话（零轮次）。 */
export async function openLcmFixture(options: OpenLcmFixtureOptions): Promise<LcmFixture> {
  const fm = makeFauxModels();
  const rt = await openClosurePiDurableRuntime({
    dbPath: options.dbPath,
    openMode: 'create',
    ownerId: 'lcm-test-owner',
    actor: 'lcm-test-actor',
    models: fm.models,
    settings: { ...PRODUCER_SETTINGS },
    context: options.context ?? BACKGROUND_CONTEXT,
    projectPath: options.projectPath,
  });
  const ctx = options.context ?? BACKGROUND_CONTEXT;
  const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(fm.faux) } });
  return {
    rt,
    faux: fm.faux,
    conv,
    conversationId: String(conv.id),
    projectPath: options.projectPath,
  };
}

/** standalone LCM 层（零 factory 接线；sync() 自带幂等 schema 起步）。 */
export function makeLcmLayer(
  rt: ClosurePiDurableRuntime,
  projectPath: string,
  budgets?: LcmHostBudgets,
): ClosureLcmLayer {
  return openClosureLcmLayer({
    adapter: rt.adapter,
    projectPath,
    ...(budgets === undefined ? {} : { budgets }),
  });
}

/** 跑一轮脚本化对话（user input → faux assistant 回复，等 submission done）。 */
export async function runTurn(
  fixture: LcmFixture,
  response: string | FauxContentBlock | FauxContentBlock[],
  requestId: string,
  content = 'continue the scene',
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  fixture.faux.setResponses([fauxAssistantMessage(response as never, { responseId: requestId })]);
  const submission = await fixture.conv.submit({ type: 'input', content, requestId }, ctx);
  const settled = await submission.wait(ctx);
  expect(settled.status).toBe('done');
}

export interface CompactOnceResult {
  readonly taskId: string;
  readonly provenance: ProvenanceRow;
  readonly summaryEntryId: number;
  readonly firstKept: string;
  readonly sourceIds: string[];
}

/**
 * 真实 stock compaction 一轮：脚本化摘要响应 → `conv.compact()` → 等 task
 * terminal + placement 同事务 provenance 落库。返回完整 placement 证据。
 */
export async function compactOnce(
  fixture: LcmFixture,
  summaryResponse: string | FauxContentBlock | FauxContentBlock[],
  responseId = 'r-summary',
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<CompactOnceResult> {
  fixture.faux.setResponses([fauxAssistantMessage(summaryResponse as never, { responseId })]);
  const taskId = await fixture.conv.compact(undefined, ctx);
  const settledTask = await fixture.rt.harness.waitForTask(taskId, ctx);
  expect(settledTask.state.status).toBe('terminal');
  const outcome = settledTask.state.outcome;
  if (outcome.status !== 'completed') throw new Error(`compaction task outcome: ${outcome.status}`);

  // placement 同事务 provenance（beforeCommit correlate）。
  await vi.waitFor(
    async () => {
      const row = await fixture.rt.adapter.get(
        'SELECT summary_entry_id FROM closure_pi_compaction WHERE conversation_id = ?',
        fixture.conversationId,
      );
      expect(row).toBeDefined();
    },
    { timeout: 10_000 },
  );
  const provenance = (await provenanceRows(fixture.rt, fixture.conversationId)).at(-1)!;
  const sourceIds = JSON.parse(provenance.source_entry_ids_json) as string[];
  return {
    taskId: String(taskId),
    provenance,
    summaryEntryId: Number(provenance.summary_entry_id),
    firstKept: provenance.first_kept,
    sourceIds,
  };
}

/** 本 conversation 的 compaction-summary 物理 attempt 行（rowid = 物理请求时序）。 */
export async function summaryAttempts(
  rt: ClosurePiDurableRuntime,
  conversationId: string,
): Promise<AttemptRow[]> {
  return rt.adapter.all<AttemptRow>(
    "SELECT attempt_id, conversation_id, task_id, phase, carrier_attempt, first_kept, status, summary_text_sha256, usage_json FROM closure_pi_attempts WHERE phase = 'compaction-summary' AND conversation_id = ? ORDER BY rowid",
    conversationId,
  );
}

/** 本 conversation 的全部 compaction provenance 行（按 committed_at_ms 升序）。 */
export async function provenanceRows(
  rt: ClosurePiDurableRuntime,
  conversationId: string,
): Promise<ProvenanceRow[]> {
  return rt.adapter.all<ProvenanceRow>(
    'SELECT summary_entry_id, conversation_id, first_kept, reason, source_entry_ids_json, source_head, summary_sha256, attempt_id, committed_at_ms FROM closure_pi_compaction WHERE conversation_id = ? ORDER BY committed_at_ms ASC, summary_entry_id ASC',
    conversationId,
  );
}

export interface EntryRecord {
  readonly id: number;
  readonly conversation_id: number;
  readonly record: string;
}

/** conversation 的全部 entries（id 升序 = 提交序）。 */
export async function entryRows(
  rt: ClosurePiDurableRuntime,
  convIdNumber: number,
): Promise<EntryRecord[]> {
  return rt.adapter.all<EntryRecord>(
    'SELECT id, conversation_id, record FROM entries WHERE conversation_id = ? ORDER BY id ASC',
    convIdNumber,
  );
}

/** pi.compaction kind 的 placement entries（id 升序）。 */
export async function compactionEntryRows(
  rt: ClosurePiDurableRuntime,
  convIdNumber: number,
): Promise<EntryRecord[]> {
  return rt.adapter.all<EntryRecord>(
    'SELECT id, conversation_id, record FROM entries WHERE conversation_id = ? AND record LIKE \'%"kind":"pi.compaction"%\' ORDER BY id ASC',
    convIdNumber,
  );
}

/** LCM 摘要节点行（全部 conversation；按 depth/entry 排序）。 */
export async function lcmSummaryNodes(rt: ClosurePiDurableRuntime): Promise<
  readonly {
    summary_entry_id: string;
    conversation_id: string;
    task_id: string | null;
    attempt_id: string | null;
    first_kept: string;
    reason: string;
    depth: number;
    source_entry_ids_json: string;
    part_coverage_json: string;
    source_head: string | null;
    summary_sha256: string;
    inner_sha256: string | null;
    algorithm_id: string;
    committed_at_ms: number;
    indexed_at_ms: number;
    gap_reason: string | null;
  }[]
> {
  return rt.adapter.all(
    'SELECT summary_entry_id, conversation_id, task_id, attempt_id, first_kept, reason, depth, source_entry_ids_json, part_coverage_json, source_head, summary_sha256, inner_sha256, algorithm_id, committed_at_ms, indexed_at_ms, gap_reason FROM closure_lcm_summary_nodes ORDER BY depth ASC, summary_entry_id ASC',
  );
}

/** LCM DAG 边行（child 升序 + ordinal 升序 = 源序）。 */
export async function lcmEdges(rt: ClosurePiDurableRuntime): Promise<
  readonly {
    child_entry_id: string;
    parent_entry_id: string;
    ordinal: number;
    parent_kind: string;
  }[]
> {
  return rt.adapter.all(
    'SELECT child_entry_id, parent_entry_id, ordinal, parent_kind FROM closure_lcm_summary_edges ORDER BY child_entry_id ASC, ordinal ASC',
  );
}

export { dbPathIn, makeTempDir, rmBestEffort, makeFauxModels, fauxModelRef };
