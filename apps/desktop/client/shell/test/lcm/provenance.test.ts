import { afterAll, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import {
  LCM_SUMMARY_ALGORITHM_ID,
  LcmIndexGapError,
  partDigest,
  projectEntry,
  readPartText,
  registerBlobRefs,
} from '@closure/pi-runtime-host/runtime/lcm';
import { openClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import {
  compactOnce,
  compactionEntryRows,
  dbPathIn,
  entryRows,
  fauxModelRef,
  lcmEdges,
  lcmSummaryNodes,
  makeFauxModels,
  makeLcmLayer,
  makeTempDir,
  openLcmFixture,
  PRODUCER_SETTINGS,
  provenanceRows,
  rmBestEffort,
  runTurn,
  sha256,
  SUMMARY_PREFIX,
  SUMMARY_SUFFIX,
  summaryAttempts,
} from './lcmFixture';
import type { LcmFixture } from './lcmFixture';

// ── MR-4 LCM provenance 叶测试：真实 native stock compaction 生产者 → 派生 DAG 事实 ──
//
// 覆盖 case（10-02-mr-lcm-context-dag 验收矩阵）：
// - L01（AC-01/AC-03）不可变 raw 身份：身份 = (conversation, entry, part)，绝不
//   body 相等；节点派生零改原 entry；>16KiB part 只登记 digest-only blob 引用；
//   summary/inner hash、algorithm_id、depth、边 ordinal 保源序。
// - L03（AC-03/AC-05）standalone 生命周期：sync 是唯一驱动（无 timer/queue）；
//   cursor 重放幂等；零资格 coverage 时 stock compact 零物理请求零 provenance。
// - L05（AC-01/AC-05/AC-06）placement 现行源校验：节点镜像 committed provenance；
//   源缺失显式 gap 行（fail-closed 留痕）+ resyncGaps；rebuild 全量重建。
// - L06/L08（AC-05）attempt 记账：clean producer 恰一次物理 attempt 且
//   provenance 命名之；retry producer 首失败 attempt 保留 paid usage 无摘要、
//   provenance 命名产出摘要的重试 attempt。
// - L07（AC-05）同事务 placement 语义（standalone 逼近）：recordPlacements 随
//   调用方事务回滚零发布；已 sync 的 provenance 幂等跳过。
// - L13（AC-01/AC-03/AC-06）legacy 导入：import_key = archive 指纹 + legacyId
//   （绝不 body hash）；重放幂等；零触碰 native entries / closure_pi_compaction。
//
// 纪律：摘要生产者永远是 `conv.compact()`（经 lcmFixture.compactOnce）；直接
// SQL 只用于负路径布置（DELETE 源 entry）。绝不手工 INSERT 摘要 entry /
// provenance 行。每测试独立 db + finally `rt.close()`。

const dir = makeTempDir('lcm-provenance-');
afterAll(() => rmBestEffort(dir));

/** part_coverage_json 的形状（summaryGraph.toCoverageJson 的投影）。 */
interface CoveragePart {
  readonly messageIndex: number;
  readonly role: string;
  readonly kind: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly hasSignature: boolean;
}

interface CoverageEntry {
  readonly entryId: string;
  readonly kind: string;
  readonly isSummarySource: boolean;
  readonly parts: readonly CoveragePart[];
}

interface BlobRefRow {
  readonly blob_id: string;
  readonly conversation_id: string;
  readonly entry_id: string;
  readonly message_index: number;
  readonly part_index: number;
  readonly role: string;
  readonly media_kind: string;
  readonly byte_length: number;
}

async function openCase(dbName: string): Promise<LcmFixture> {
  return openLcmFixture({ dbPath: dbPathIn(dir, dbName), projectPath: dir });
}

function parseCoverage(node: { part_coverage_json: string }): CoverageEntry[] {
  return JSON.parse(node.part_coverage_json) as CoverageEntry[];
}

/** 指定 child 的边（ordinal 升序 = 源序）。 */
async function childEdges(fixture: LcmFixture, childEntryId: string) {
  const all = await lcmEdges(fixture.rt);
  return all
    .filter((edge) => edge.child_entry_id === childEntryId)
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** 节点重建对账指纹（排除 indexed_at_ms——重派生必然刷新，其余字段须逐一致）。 */
function nodeFingerprint(node: {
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
  gap_reason: string | null;
}): string {
  return JSON.stringify([
    node.summary_entry_id,
    node.conversation_id,
    node.task_id,
    node.attempt_id,
    node.first_kept,
    node.reason,
    node.depth,
    node.source_entry_ids_json,
    node.part_coverage_json,
    node.source_head,
    node.summary_sha256,
    node.inner_sha256,
    node.algorithm_id,
    node.committed_at_ms,
    node.gap_reason,
  ]);
}

describe('MR-4 LCM provenance DAG (native stock compaction producer → derived closure_lcm facts)', () => {
  it('L01: equal-body sources keep distinct entry identities; node derivation never mutates entries', async () => {
    const fixture = await openCase('l01-identity.sqlite');
    try {
      // 三轮同 body 回复（user 正文也全同默认值）：entries = u0,a1,u2,a3,u4,a5，
      // 源区 = 前 5 条，a5 是 firstKept——同 body 对全部落在 coverage 内。
      const identicalBody = 'identical body alpha';
      await runTurn(fixture, identicalBody, 'gen-1');
      await runTurn(fixture, identicalBody, 'gen-2');
      await runTurn(fixture, identicalBody, 'gen-3');
      const summaryText = 'identity case summary';
      const c = await compactOnce(fixture, `  ${summaryText}  `);

      const entries = await entryRows(fixture.rt, fixture.conv.id);
      expect(entries.length).toBe(7); // 6 轮内 entry + 1 条 placement 摘要 entry
      expect(c.sourceIds).toEqual(entries.slice(0, 5).map((row) => String(row.id)));
      expect(new Set(c.sourceIds).size).toBe(5); // 同 body 不同 entry：身份互异
      expect(c.firstKept).toBe(String(entries[5]!.id));
      const assistantPair = [entries[1]!, entries[3]!];
      expect(assistantPair[0].id).not.toBe(assistantPair[1].id);

      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        // beforeCompact 观测富化（standalone 缺省 NULL——task_id 非强锚，但接线可用）。
        lcm.observeCompact({
          conversationId: fixture.conversationId,
          taskId: c.taskId,
          reason: 'manual',
          entryIds: c.sourceIds,
          firstKept: c.firstKept,
          now: Date.now(),
        });

        const beforeSync = await entryRows(fixture.rt, fixture.conv.id);
        const result = await lcm.sync();
        expect(result.nodesWritten).toBe(1);
        // 不可变性：派生零改原 entry（record 字节级一致、条数不变）。
        const afterSync = await entryRows(fixture.rt, fixture.conv.id);
        expect(afterSync).toEqual(beforeSync);

        const nodes = await lcmSummaryNodes(fixture.rt);
        expect(nodes.length).toBe(1);
        const node = nodes[0]!;
        expect(node.summary_entry_id).toBe(String(c.summaryEntryId));
        expect(node.gap_reason).toBeNull();
        expect(node.depth).toBe(0); // 源全是普通 entry → leaf
        expect(node.task_id).toBe(c.taskId);
        expect(node.algorithm_id).toBe(LCM_SUMMARY_ALGORITHM_ID);
        expect(node.algorithm_id).toBe('closure-lcm/native-stock-compaction@1');
        expect(node.summary_sha256).toBe(c.provenance.summary_sha256);
        expect(node.summary_sha256).not.toBe(node.inner_sha256);
        expect(node.inner_sha256).toBe(sha256(summaryText));

        // envelope 数学：placed 正文 = PREFIX + trim(inner) + SUFFIX；hash 同源。
        const placed = SUMMARY_PREFIX + summaryText + SUMMARY_SUFFIX;
        const summaryEntries = await compactionEntryRows(fixture.rt, fixture.conv.id);
        expect(summaryEntries.length).toBe(1);
        const placedRecord = JSON.parse(summaryEntries[0]!.record) as {
          model: { content: { type: string; text?: string }[] }[];
        };
        expect(placedRecord.model[0]!.content[0]!.text).toBe(placed);
        expect(node.summary_sha256).toBe(sha256(placed));
        // 上游 attempt 的归一化 inner hash 与剥 envelope 的 inner_sha256 逐字节对齐。
        const attempts = await summaryAttempts(fixture.rt, fixture.conversationId);
        expect(attempts.length).toBe(1);
        expect(attempts[0]!.summary_text_sha256).toBe(node.inner_sha256);

        // part 级覆盖：同 body → 同 digest；身份 = entry id，绝不 body 合并。
        const coverage = parseCoverage(node);
        expect(coverage.map((entry) => entry.entryId)).toEqual(c.sourceIds);
        expect(coverage.every((entry) => entry.isSummarySource)).toBe(false);
        const covByEntry = new Map(coverage.map((entry) => [entry.entryId, entry]));
        const covA1 = covByEntry.get(String(entries[1]!.id));
        const covA3 = covByEntry.get(String(entries[3]!.id));
        expect(covA1?.kind).toBe('pi.assistant');
        expect(covA3?.kind).toBe('pi.assistant');
        expect(covA1?.parts[0]?.digest).toBe(covA3?.parts[0]?.digest);
        expect(covA1?.parts[0]?.digest).toBe(partDigest('assistant', 'text', identicalBody));
        expect(covA1?.entryId).not.toBe(covA3?.entryId);
        const userDigest = partDigest('user', 'text', 'continue the scene');
        const userIds = [entries[0]!, entries[2]!, entries[4]!].map((row) => String(row.id));
        expect(new Set(userIds).size).toBe(3);
        for (const id of userIds) {
          expect(covByEntry.get(id)?.kind).toBe('pi.user');
          expect(covByEntry.get(id)?.parts[0]?.digest).toBe(userDigest);
        }

        // 边保源序：ordinals 0..n-1 与 source_entry_ids_json 顺序一致。
        const edges = await childEdges(fixture, String(c.summaryEntryId));
        expect(edges.map((edge) => edge.ordinal)).toEqual([0, 1, 2, 3, 4]);
        expect(edges.map((edge) => edge.parent_entry_id)).toEqual(c.sourceIds);
        expect(edges.every((edge) => edge.parent_kind === 'entry')).toBe(true);
      } finally {
        await lcm.close();
      }

      // 物理请求账：3 次生成 + 1 次摘要，仅此四次。
      expect(fixture.faux.state.callCount).toBe(4);
    } finally {
      await fixture.rt.close();
    }
  });

  it('L01: oversized part registers a digest-only blob ref; bytes live only in the immutable entry', async () => {
    const fixture = await openCase('l01-blob-ref.sqlite');
    try {
      const bigText = 'x'.repeat(20_000);
      await runTurn(fixture, fauxText(bigText), 'gen-big');
      await runTurn(fixture, 'small follow-up answer', 'gen-small');
      // entries = u0,a1(big),u2,a3 → 源区 [u0,a1,u2]，大 part 落在源区内。
      const c = await compactOnce(fixture, 'blob case summary');
      const entries = await entryRows(fixture.rt, fixture.conv.id);
      expect(entries.length).toBe(5);
      const bigEntry = entries[1]!;
      expect(c.sourceIds).toContain(String(bigEntry.id));

      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        const result = await lcm.sync();
        expect(result.nodesWritten).toBe(1);
        const readRefs = () =>
          fixture.rt.adapter.all<BlobRefRow>(
            'SELECT blob_id, conversation_id, entry_id, message_index, part_index, role, media_kind, byte_length FROM closure_lcm_blob_refs',
          );
        const refs = await readRefs();
        expect(refs.length).toBe(1); // 只有大 part 过 16KiB 阈值
        const ref = refs[0]!;
        expect(ref.conversation_id).toBe(fixture.conversationId);
        expect(ref.entry_id).toBe(String(bigEntry.id));
        expect(ref.message_index).toBe(0);
        expect(ref.part_index).toBe(0);
        expect(ref.role).toBe('assistant');
        expect(ref.media_kind).toBe('text');
        expect(ref.byte_length).toBe(20_000);
        expect(ref.blob_id).toBe(partDigest('assistant', 'text', bigText));

        // digest-only：表结构只有引用定位列，无 body/text/bytes 列。
        const cols = await fixture.rt.adapter.all<{ name: string }>(
          'PRAGMA table_info(closure_lcm_blob_refs)',
        );
        const names = cols.map((col) => col.name).sort();
        expect(names).toEqual(
          [
            'blob_id',
            'byte_length',
            'conversation_id',
            'entry_id',
            'first_seen_ms',
            'media_kind',
            'message_index',
            'part_index',
            'role',
          ].sort(),
        );
        // 字节本体只在不可变 entry record 里（20_000 字符原样可读回）。
        const record = JSON.parse(bigEntry.record) as {
          model: { content: { type: string; text?: string }[] }[];
        };
        expect(record.model[0]!.content[0]!.text).toBe(bigText);

        // 重扫幂等：blob 引用不重复登记。
        await lcm.sync();
        expect((await readRefs()).length).toBe(1);
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L01/L05: multi-level DAG — later compaction consumes the earlier summary entry (depth 1, summary edge); rebuild reconstructs', async () => {
    const fixture = await openCase('l01-dag-depth.sqlite');
    try {
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        await lcm.bootstrap();
        await runTurn(fixture, 'level one turn', 'gen-1');
        const first = await compactOnce(fixture, 'first level summary');
        expect((await lcm.sync()).nodesWritten).toBe(1);
        await runTurn(fixture, 'level two turn', 'gen-2');
        const second = await compactOnce(fixture, 'second level summary');
        expect((await lcm.sync()).nodesWritten).toBe(1);

        const nodes = await lcmSummaryNodes(fixture.rt); // ORDER BY depth ASC
        expect(nodes.length).toBe(2);
        const [leaf, condensed] = nodes;
        expect(leaf?.summary_entry_id).toBe(String(first.summaryEntryId));
        expect(leaf?.depth).toBe(0);
        expect(condensed?.summary_entry_id).toBe(String(second.summaryEntryId));
        expect(condensed?.depth).toBe(1);
        expect(leaf?.inner_sha256).toBe(sha256('first level summary'));
        expect(condensed?.inner_sha256).toBe(sha256('second level summary'));

        // 第二次 provenance 的源区包含第一次 summary entry（condensed 跟随源摘要）。
        expect(second.sourceIds).toContain(String(first.summaryEntryId));
        const secondEdges = await childEdges(fixture, String(second.summaryEntryId));
        expect(secondEdges.map((edge) => edge.ordinal)).toEqual(
          second.sourceIds.map((_, index) => index),
        );
        expect(secondEdges.map((edge) => edge.parent_entry_id)).toEqual(second.sourceIds);
        const summaryEdge = secondEdges.find(
          (edge) => edge.parent_entry_id === String(first.summaryEntryId),
        );
        expect(summaryEdge?.parent_kind).toBe('summary');
        expect(
          secondEdges
            .filter((edge) => edge.parent_entry_id !== String(first.summaryEntryId))
            .every((edge) => edge.parent_kind === 'entry'),
        ).toBe(true);
        const condensedCoverage = parseCoverage(condensed!);
        const summaryCov = condensedCoverage.find(
          (entry) => entry.entryId === String(first.summaryEntryId),
        );
        expect(summaryCov?.kind).toBe('pi.compaction');
        expect(summaryCov?.isSummarySource).toBe(true);

        // AC-06 rebuild：清空派生行后从 committed 事实全量重建（indexed_at_ms 必然刷新）。
        const nodesBefore = await lcmSummaryNodes(fixture.rt);
        const edgesBefore = await lcmEdges(fixture.rt);
        const rebuild = await lcm.maintenance.rebuild();
        expect(rebuild.nodesCleared).toBe(true);
        expect(rebuild.sync.scanned).toBe(2);
        expect(rebuild.sync.nodesWritten).toBe(2);
        expect(rebuild.sync.gaps).toBe(0);
        const nodesAfter = await lcmSummaryNodes(fixture.rt);
        const edgesAfter = await lcmEdges(fixture.rt);
        expect(edgesAfter).toEqual(edgesBefore);
        expect(nodesAfter.map(nodeFingerprint)).toEqual(nodesBefore.map(nodeFingerprint));
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L03: zero eligible coverage — stock compact completes with no summarize attempt and no paid call', async () => {
    const fixture = await openCase('l03-zero-coverage.sqlite');
    try {
      const ctx = BACKGROUND_CONTEXT;
      const callsBefore = fixture.faux.state.callCount;
      const taskId = await fixture.conv.compact(undefined, ctx);
      const settled = await fixture.rt.harness.waitForTask(taskId, ctx);
      expect(settled.state.status).toBe('terminal');
      const outcome = settled.state.outcome;
      expect(outcome?.status).toBe('completed');
      // select 判定无事可压缩：零物理 summarize attempt、零模型调用、零 provenance。
      expect(await summaryAttempts(fixture.rt, fixture.conversationId)).toEqual([]);
      expect(fixture.faux.state.callCount).toBe(callsBefore);
      expect(await provenanceRows(fixture.rt, fixture.conversationId)).toEqual([]);

      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        const result = await lcm.sync();
        expect(result).toEqual({ scanned: 0, nodesWritten: 0, gaps: 0, retrievalItemsIndexed: 0 });
        expect(await lcmSummaryNodes(fixture.rt)).toEqual([]);
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L03: sync is the only driver; cursor replay is an idempotent no-op', async () => {
    const fixture = await openCase('l03-cursor-replay.sqlite');
    try {
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        await lcm.bootstrap();
        await runTurn(fixture, 'cursor lifecycle turn', 'gen-1');
        const c = await compactOnce(fixture, 'cursor lifecycle summary');

        // 无 timer/queue：不调 sync，等多久也不派生。
        expect(await lcmSummaryNodes(fixture.rt)).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(await lcmSummaryNodes(fixture.rt)).toEqual([]);
        expect(await lcmEdges(fixture.rt)).toEqual([]);

        const first = await lcm.sync();
        expect(first).toEqual({ scanned: 1, nodesWritten: 1, gaps: 0, retrievalItemsIndexed: 1 });
        expect((await lcmSummaryNodes(fixture.rt)).length).toBe(1);

        // cursor 重放：再 sync 扫 0、零重复节点/边。
        const second = await lcm.sync();
        expect(second).toEqual({ scanned: 0, nodesWritten: 0, gaps: 0, retrievalItemsIndexed: 0 });
        expect((await lcmSummaryNodes(fixture.rt)).length).toBe(1);
        expect((await lcmEdges(fixture.rt)).length).toBe(c.sourceIds.length);
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L05: derived node mirrors the committed provenance exactly (no stale drift)', async () => {
    const fixture = await openCase('l05-current-source.sqlite');
    try {
      await runTurn(fixture, 'current source turn', 'gen-1');
      const c = await compactOnce(fixture, 'current source summary');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        await lcm.sync();
        const node = (await lcmSummaryNodes(fixture.rt))[0]!;
        expect(node.summary_entry_id).toBe(String(c.summaryEntryId));
        expect(node.first_kept).toBe(c.provenance.first_kept);
        expect(node.first_kept).toBe(c.firstKept);
        expect(node.source_head).toBe(c.provenance.source_head);
        expect(node.source_entry_ids_json).toBe(c.provenance.source_entry_ids_json);
        expect(node.summary_sha256).toBe(c.provenance.summary_sha256);
        expect(node.attempt_id).toBe(c.provenance.attempt_id);
        expect(node.committed_at_ms).toBe(c.provenance.committed_at_ms);
        expect(node.reason).toBe(c.provenance.reason);
        expect(node.reason).toBe('manual');
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L05: deleting a committed source records an explicit gap row; resyncGaps keeps it gapped until sources return', async () => {
    const fixture = await openCase('l05-gap-recording.sqlite');
    try {
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        await lcm.bootstrap();
        await runTurn(fixture, 'gap case turn', 'gen-1');
        const c = await compactOnce(fixture, 'gap case summary');
        // 负路径布置（唯一允许的直接 SQL）：源 entry 从 committed 存储消失。
        const victim = c.sourceIds[c.sourceIds.length - 1]!;
        await fixture.rt.adapter.run('DELETE FROM entries WHERE id = ?', Number(victim));

        const result = await lcm.sync();
        expect(result.scanned).toBe(1);
        expect(result.nodesWritten).toBe(0);
        expect(result.gaps).toBe(1);
        const nodes = await lcmSummaryNodes(fixture.rt);
        expect(nodes.length).toBe(1);
        const gapNode = nodes[0]!;
        expect(gapNode.summary_entry_id).toBe(String(c.summaryEntryId));
        expect(gapNode.gap_reason).toContain('missing');
        expect(gapNode.gap_reason).toContain(victim);
        expect(gapNode.part_coverage_json).toBe('[]');
        expect(gapNode.depth).toBe(0);
        expect(gapNode.inner_sha256).toBeNull();
        expect(gapNode.summary_sha256).toBe(c.provenance.summary_sha256); // 事实字段仍随行
        expect(await lcmEdges(fixture.rt)).toEqual([]); // gap 零边

        // cursor 已越过：普通 sync 不重试 gap（等 resyncGaps）。
        const rescan = await lcm.sync();
        expect(rescan.scanned).toBe(0);

        // 源 entry id 已永久消失：resyncGaps 仍 gapped（不静默丢、不伪造派生）。
        const resync = await lcm.maintenance.resyncGaps();
        expect(resync.scanned).toBe(1);
        expect(resync.nodesWritten).toBe(0);
        expect(resync.gaps).toBe(1);
        const still = (await lcmSummaryNodes(fixture.rt))[0]!;
        expect(still.summary_entry_id).toBe(String(c.summaryEntryId));
        expect(still.gap_reason).not.toBeNull();
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L06/L08: clean producer — exactly one physical summary attempt; provenance and node name that attempt', async () => {
    const fixture = await openCase('l06-clean-producer.sqlite');
    try {
      await runTurn(fixture, 'clean producer turn', 'gen-1');
      const c = await compactOnce(fixture, 'clean single summary');
      const attempts = await summaryAttempts(fixture.rt, fixture.conversationId);
      expect(attempts.length).toBe(1);
      const attempt = attempts[0]!;
      expect(attempt.task_id).toBe(c.taskId);
      expect(attempt.carrier_attempt).toBe(1);
      expect(attempt.status).toBe('settled');
      expect(attempt.usage_json).not.toBeNull(); // 物理请求真实发生并计入 usage 账
      expect(attempt.summary_text_sha256).toBe(sha256('clean single summary'));
      expect(c.provenance.attempt_id).not.toBeNull();
      expect(c.provenance.attempt_id).toBe(attempt.attempt_id); // 永不 null、永不指他行

      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        const result = await lcm.sync();
        expect(result.scanned).toBe(1);
        expect(result.nodesWritten).toBe(1);
        expect(result.gaps).toBe(0);
        const node = (await lcmSummaryNodes(fixture.rt))[0]!;
        expect(node.attempt_id).toBe(attempt.attempt_id);
        expect(node.task_id).toBeNull(); // standalone sync 无 observeCompact——attempt_id 才是强锚
      } finally {
        await lcm.close();
      }

      expect(fixture.faux.state.callCount).toBe(2); // 1 生成 + 1 摘要，仅此两次
    } finally {
      await fixture.rt.close();
    }
  });

  it('L06/L08: retry producer — failed attempt retains paid usage without a summary; provenance names the retry attempt', async () => {
    const fixture = await openCase('l06-retry-producer.sqlite');
    try {
      const ctx = BACKGROUND_CONTEXT;
      await runTurn(fixture, 'retry producer turn', 'gen-1');

      // 只排第一个（可重试 error）summarize 响应——重试响应在 3s 退避窗内补排。
      fixture.faux.setResponses([
        fauxAssistantMessage('partial summary output', {
          stopReason: 'error',
          errorMessage: 'faux: upstream 500',
          responseId: 'r-err',
        }),
      ]);
      const taskId = await fixture.conv.compact(undefined, ctx);
      const taskIdStr = String(taskId);

      await vi.waitFor(
        async () => {
          const rows = await summaryAttempts(fixture.rt, fixture.conversationId);
          expect(rows.length).toBeGreaterThanOrEqual(1);
          expect(rows[0]?.status).toBe('settled');
        },
        { timeout: 10_000 },
      );
      const afterFirst = await summaryAttempts(fixture.rt, fixture.conversationId);
      expect(afterFirst.length).toBe(1); // 3s 退避窗内绝无第二次物理请求
      const first = afterFirst[0]!;
      expect(first.task_id).toBe(taskIdStr);
      expect(first.carrier_attempt).toBe(1);
      expect(first.usage_json).not.toBeNull(); // 失败 attempt 保留 paid usage
      expect(first.summary_text_sha256).toBeNull(); // 无摘要：绑定已释放
      expect(first.first_kept).not.toBeNull();
      const firstKept = first.first_kept!;

      fixture.faux.appendResponses([
        fauxAssistantMessage('  SUMMARY: retry output  ', { responseId: 'r-retry' }),
      ]);
      const settled = await fixture.rt.harness.waitForTask(taskId, ctx);
      expect(settled.state.status).toBe('terminal');
      const outcome = settled.state.outcome;
      if (outcome === undefined || outcome.status !== 'completed') {
        throw new Error(
          `retry producer task outcome: ${outcome === undefined ? 'undefined' : outcome.status}`,
        );
      }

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

      const attempts = await summaryAttempts(fixture.rt, fixture.conversationId);
      expect(attempts.length).toBe(2); // 恰两次物理 summarize
      expect(attempts.map((row) => row.task_id)).toEqual([taskIdStr, taskIdStr]);
      expect(attempts.map((row) => row.carrier_attempt)).toEqual([1, 2]);
      expect(attempts.every((row) => row.first_kept === firstKept)).toBe(true); // select 未重跑
      expect(attempts[1]!.summary_text_sha256).toBe(sha256('SUMMARY: retry output'));
      expect(attempts[1]!.attempt_id).not.toBe(first.attempt_id);

      const provenance = (await provenanceRows(fixture.rt, fixture.conversationId)).at(-1)!;
      expect(provenance.attempt_id).toBe(attempts[1]!.attempt_id); // 命名产出摘要的重试 attempt
      expect(provenance.attempt_id).not.toBe(first.attempt_id);
      expect(provenance.first_kept).toBe(firstKept);

      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        const result = await lcm.sync();
        expect(result.nodesWritten).toBe(1);
        const node = (await lcmSummaryNodes(fixture.rt))[0]!;
        expect(node.attempt_id).toBe(attempts[1]!.attempt_id);
        expect(node.depth).toBe(0);
        expect(node.inner_sha256).toBe(sha256('SUMMARY: retry output'));
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L07: recordPlacements rides the caller transaction — rollback publishes nothing; synced provenance skips', async () => {
    const fixture = await openCase('l07-placement-tx.sqlite');
    try {
      await runTurn(fixture, 'placement semantics turn', 'gen-1');
      const c = await compactOnce(fixture, 'placement semantics summary');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        await lcm.bootstrap();
        expect(await lcmSummaryNodes(fixture.rt)).toEqual([]);

        // 同事务集成路径的 standalone 逼近：手动短事务内派生（此时上一 commit 批
        // 恰是 placement 提交）→ 强制抛错 → 整批回滚，零部分发布。
        await expect(
          fixture.rt.adapter.transactionSyncQueued((tx) => {
            const recording = lcm.recordPlacements(tx, Date.now());
            expect(recording.placedSummaries.length).toBe(1); // 事务内确已写入
            expect(recording.placedSummaries[0]!.summaryEntryId).toBe(String(c.summaryEntryId));
            throw new Error('forced');
          }),
        ).rejects.toThrow('forced');
        expect(await lcmSummaryNodes(fixture.rt)).toEqual([]);
        expect(await lcmEdges(fixture.rt)).toEqual([]);

        // sync 是 standalone 恢复路径：同一 committed 事实派生出节点。
        const synced = await lcm.sync();
        expect(synced.nodesWritten).toBe(1);
        expect((await lcmSummaryNodes(fixture.rt)).length).toBe(1);

        // 已派生 provenance 重放 recordPlacements → 幂等跳过（不重复发布）。
        const replay = await fixture.rt.adapter.transactionSyncQueued((tx) =>
          lcm.recordPlacements(tx, Date.now()),
        );
        expect(replay.placedSummaries).toEqual([]);
        expect((await lcmSummaryNodes(fixture.rt)).length).toBe(1);
        expect((await lcmEdges(fixture.rt)).length).toBe(c.sourceIds.length);
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('L07: recordPlacements fail-closed — 源缺失抛 LcmIndexGapError 整批拒，raw 保留（merge-time 补验）', async () => {
    const fixture = await openCase('l07-gap-throw.sqlite');
    try {
      await runTurn(fixture, 'gap fail-closed turn', 'gen-1');
      await runTurn(fixture, 'gap fail-closed second turn', 'gen-2');
      const c = await compactOnce(fixture, 'gap fail-closed summary');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      try {
        await lcm.bootstrap();
        expect(await lcmSummaryNodes(fixture.rt)).toEqual([]);
        const victim = c.sourceIds[0]!;

        // 同事务内删除一个源 entry → recordPlacements 必须以 typed
        // LcmIndexGapError 拒绝整批（onGap 'throw'，D-PORT-04 同纪律：
        // 派生行绝不半提交）；回滚同时撤销 DELETE——raw/staging 保留。
        await expect(
          fixture.rt.adapter.transactionSyncQueued((tx) => {
            tx.runSync(
              'DELETE FROM entries WHERE conversation_id = ? AND id = ?',
              Number(fixture.conversationId),
              Number(victim),
            );
            lcm.recordPlacements(tx, Date.now());
          }),
        ).rejects.toThrow(LcmIndexGapError);

        // 回滚后：被删源 entry 原样存活（整批拒 = 不吞 raw、不留半写）。
        const survived = await fixture.rt.adapter.get(
          'SELECT id FROM entries WHERE conversation_id = ? AND id = ?',
          Number(fixture.conversationId),
          Number(victim),
        );
        expect(survived).toBeDefined();
        expect(await lcmSummaryNodes(fixture.rt)).toEqual([]);
        expect(await lcmEdges(fixture.rt)).toEqual([]);

        // 事务外重放（源完整）→ 正常派生，证明拒绝只针对带病批。
        const recovered = await fixture.rt.adapter.transactionSyncQueued((tx) =>
          lcm.recordPlacements(tx, Date.now()),
        );
        expect(recovered.placedSummaries.length).toBe(1);
        expect((await lcmSummaryNodes(fixture.rt)).length).toBe(1);
      } finally {
        await lcm.close();
      }
    } finally {
      await fixture.rt.close();
    }
  });

  it('duplicate >=16KiB toolResult blobs in same and cross conversations succeed idempotently in recordPlacements and rebuild', async () => {
    const fm = makeFauxModels();
    const ctx = BACKGROUND_CONTEXT;
    const rt = await openClosurePiDurableRuntime({
      dbPath: dbPathIn(dir, 'l01-duplicate-blob-refs.sqlite'),
      openMode: 'create',
      ownerId: 'lcm-dup-blob-owner',
      actor: 'lcm-dup-blob-actor',
      models: fm.models,
      settings: { ...PRODUCER_SETTINGS },
      context: ctx,
      projectPath: dir,
      lcm: { projectPath: dir },
    });
    try {
      const conv1 = await rt.harness.root(ctx, { agent: { model: fauxModelRef(fm.faux) } });
      const identicalDoc = `skill-doc-anchor:${'A'.repeat(18_000)}`;
      const expectedBlobId = partDigest('toolResult', 'text', identicalDoc);

      const appendOversizedToolResult = async (convId: typeof conv1.id, callId: string) =>
        rt.harness.commit(async (tx) => {
          const entry = await tx.appendEntry(convId, {
            kind: 'pi.tool-result',
            model: [
              {
                role: 'toolResult',
                toolCallId: callId,
                toolName: 'skill_resource_read',
                content: [{ type: 'text', text: identicalDoc }],
                isError: false,
                timestamp: Date.now(),
              },
            ],
          });
          return entry.id;
        }, ctx);

      // Same conversation: two distinct >=16KiB toolResult entries with identical text in one compaction batch.
      fm.faux.setResponses([fauxAssistantMessage('turn-1', { responseId: 'dup-1' })]);
      await (
        await conv1.submit({ type: 'input', content: 'step 1', requestId: 'dup-1' }, ctx)
      ).wait(ctx);
      const dupEntry1 = await appendOversizedToolResult(conv1.id, 'call-dup-1');
      const dupEntry2 = await appendOversizedToolResult(conv1.id, 'call-dup-2');
      fm.faux.setResponses([fauxAssistantMessage('turn-2', { responseId: 'dup-2' })]);
      await (
        await conv1.submit({ type: 'input', content: 'step 2', requestId: 'dup-2' }, ctx)
      ).wait(ctx);

      fm.faux.setResponses([fauxAssistantMessage('summary conv1', { responseId: 'dup-sum-1' })]);
      const task1 = await conv1.compact(undefined, ctx);
      const settled1 = await rt.harness.waitForTask(task1, ctx);
      expect(settled1.state.status).toBe('terminal');
      expect(settled1.state.outcome?.status).toBe('completed');

      await vi.waitFor(
        async () => {
          const nodes = await lcmSummaryNodes(rt);
          expect(nodes.length).toBe(1);
        },
        { timeout: 10_000 },
      );

      // Must NOT latch admission and must register exactly one content-addressed blob ref.
      const latchAfter1 = await rt.adapter.get<{ latched: number; reason: string | null }>(
        'SELECT latched, reason FROM closure_pi_admission_latch WHERE singleton = 1',
      );
      expect(latchAfter1?.latched ?? 0).toBe(0);

      const refs1 = await rt.adapter.all<BlobRefRow>(
        'SELECT blob_id, conversation_id, entry_id, message_index, part_index, role, media_kind, byte_length FROM closure_lcm_blob_refs',
      );
      expect(refs1).toHaveLength(1);
      expect(refs1[0]!.blob_id).toBe(expectedBlobId);

      // Both distinct toolResult entries remain preserved and expandable with original content.
      const node1 = (await lcmSummaryNodes(rt))[0]!;
      expect(node1.gap_reason).toBeNull();
      const covIds1 = parseCoverage(node1).map((entry) => entry.entryId);
      expect(covIds1).toContain(String(dupEntry1));
      expect(covIds1).toContain(String(dupEntry2));
      const expanded1 = await rt.lcm!.expand({
        conversationId: String(conv1.id),
        entryId: node1.summary_entry_id,
      });
      const expandedDup1 = expanded1.entries.find((e) => e.entryId === String(dupEntry1));
      const expandedDup2 = expanded1.entries.find((e) => e.entryId === String(dupEntry2));
      expect(expandedDup1?.parts[0]?.textExcerpt).toContain('skill-doc-anchor:');
      expect(expandedDup2?.parts[0]?.textExcerpt).toContain('skill-doc-anchor:');

      // Cross-conversation: second conversation with the exact same >=16KiB toolResult payload.
      const conv2 = await rt.harness.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: fauxModelRef(fm.faux) } },
        ctx,
      );
      fm.faux.setResponses([fauxAssistantMessage('conv2-turn-1', { responseId: 'dup-c2-1' })]);
      await (
        await conv2.submit({ type: 'input', content: 'c2 step 1', requestId: 'dup-c2-1' }, ctx)
      ).wait(ctx);
      const crossEntry = await appendOversizedToolResult(conv2.id, 'call-dup-cross');
      fm.faux.setResponses([fauxAssistantMessage('conv2-turn-2', { responseId: 'dup-c2-2' })]);
      await (
        await conv2.submit({ type: 'input', content: 'c2 step 2', requestId: 'dup-c2-2' }, ctx)
      ).wait(ctx);

      fm.faux.setResponses([fauxAssistantMessage('summary conv2', { responseId: 'dup-sum-2' })]);
      const task2 = await conv2.compact(undefined, ctx);
      const settled2 = await rt.harness.waitForTask(task2, ctx);
      expect(settled2.state.status).toBe('terminal');
      expect(settled2.state.outcome?.status).toBe('completed');

      await vi.waitFor(
        async () => {
          const nodes = await lcmSummaryNodes(rt);
          expect(nodes.length).toBe(2);
        },
        { timeout: 10_000 },
      );

      const refs2 = await rt.adapter.all<BlobRefRow>(
        'SELECT blob_id, conversation_id, entry_id, message_index, part_index, role, media_kind, byte_length FROM closure_lcm_blob_refs',
      );
      expect(refs2).toHaveLength(1);
      expect(refs2[0]!.blob_id).toBe(expectedBlobId);

      // Full rebuild across both conversations succeeds cleanly without UNIQUE errors.
      const rebuilt = await rt.lcm!.maintenance.rebuild();
      expect(rebuilt.nodesCleared).toBe(true);
      expect(rebuilt.sync.nodesWritten).toBe(2);
      expect(rebuilt.sync.gaps).toBe(0);

      const refsAfterRebuild = await rt.adapter.all<BlobRefRow>(
        'SELECT blob_id, conversation_id, entry_id, message_index, part_index, role, media_kind, byte_length FROM closure_lcm_blob_refs',
      );
      expect(refsAfterRebuild).toHaveLength(1);
      expect(refsAfterRebuild[0]!.blob_id).toBe(expectedBlobId);

      // Direct registerBlobRefs replay returns empty registered array when blob_id already exists.
      const replayRegistered = await rt.adapter.transactionSyncQueued((tx) => {
        const row = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE conversation_id = ? AND id = ?',
          Number(conv2.id),
          Number(crossEntry),
        )!;
        const cov = projectEntry(String(crossEntry), row.record)!;
        return registerBlobRefs(
          tx,
          String(conv2.id),
          [cov],
          16_384,
          (_entryId, mi, pi) => readPartText(row.record, mi, pi),
          Date.now(),
        );
      });
      expect(replayRegistered).toEqual([]);
    } finally {
      await rt.close();
    }
  });
});
