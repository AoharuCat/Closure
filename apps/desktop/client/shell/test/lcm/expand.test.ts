import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  compactOnce,
  dbPathIn,
  entryRows,
  lcmEdges,
  lcmSummaryNodes,
  makeLcmLayer,
  makeTempDir,
  openLcmFixture,
  rmBestEffort,
  runTurn,
  type CompactOnceResult,
  type LcmFixture,
} from './lcmFixture';
import {
  entryRefKey,
  fuseLcmRrf,
  indexLcmRetrievalItems,
  LCM_RRF_K,
  LcmExpandSourceMissingError,
  partRefKey,
  purgeRevokedRetrievalItems,
  readLcmTokenCalibration,
  revokeLcm,
  searchLcmArchive,
  truncateUtf8Safe,
  type ClosureLcmLayer,
  type LcmExpandLimits,
} from '@closure/pi-runtime-host/runtime/lcm';

// ── MR-4 LCM expand / retrieval 叶测试（L04-expand-half / L09-expand-half / L10）──
//
// 纪律（与 lcmFixture 相同）：摘要生产者永远走真实 stock `conv.compact()`
// （compactOnce）；LCM 派生行只经 `lcm.sync()` 消费 committed provenance。直接
// SQL 仅限两处：①缺源 fail-closed 的负路径设定（DELETE 源 entry）；②真实路径
// 不触达的 entry-part 检索项单元级索引。绝不手写 summary entry / provenance / 边。
//
// 每测试独立 db；finally 内 `rt.close()`。timeMs 用例：expand 内部时钟不可注入，
// 用 Date.now spy 确定性推进使 deadline 判定可达（见用例注释）。

const dir = makeTempDir('lcm-expand-leaf-');
afterAll(() => rmBestEffort(dir));

/** 完整 limits 字面量（层 override 类型要求整形状；实现按部分字段消费）。 */
function limits(overrides: Partial<LcmExpandLimits>): LcmExpandLimits {
  return {
    maxDepth: 8,
    maxItems: 200,
    maxTokens: 128_000,
    maxOutputBytes: 1_000_000,
    timeMs: 5_000,
    ...overrides,
  };
}

interface DagFixture {
  readonly fixture: LcmFixture;
  readonly first: CompactOnceResult;
  readonly lcm: ClosureLcmLayer;
}

interface LeafDag extends DagFixture {
  /** 展开收集的条目数（= 第一层 compaction 的源数）。 */
  readonly collectedCount: number;
}

interface TwoLevelDag extends DagFixture {
  readonly second: CompactOnceResult;
}

function summaryRef(dag: DagFixture): { conversationId: string; entryId: string } {
  return { conversationId: dag.fixture.conversationId, entryId: String(dag.first.summaryEntryId) };
}

interface LeafTexts {
  readonly turnOneResponse?: string;
  readonly turnOneUser?: string;
  readonly turnTwoResponse?: string;
  readonly turnTwoUser?: string;
  readonly summaryText?: string;
}

/** 单层 DAG：两轮对话 + 一次真实 compaction + sync（源 = user1/a1/user2 三个 entry）。 */
async function buildLeafDag(dbName: string, texts: LeafTexts = {}): Promise<LeafDag> {
  const fixture = await openLcmFixture({ dbPath: dbPathIn(dir, dbName), projectPath: dir });
  try {
    await runTurn(
      fixture,
      texts.turnOneResponse ?? '第一轮回答：世界观设定：主角的隐秘身份',
      'r-leaf-1',
      texts.turnOneUser ?? '用户输入：请描述世界观设定',
    );
    await runTurn(
      fixture,
      texts.turnTwoResponse ?? '第二轮回答：情节推进与身世调查',
      'r-leaf-2',
      texts.turnTwoUser ?? '用户输入：继续推进情节',
    );
    const first = await compactOnce(
      fixture,
      texts.summaryText ?? '摘要：世界观与身份线索概括',
      'r-leaf-sum',
    );
    const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
    const synced = await lcm.sync();
    expect(synced.nodesWritten).toBe(1);
    expect(synced.gaps).toBe(0);
    expect(synced.retrievalItemsIndexed).toBe(1);
    return { fixture, first, lcm, collectedCount: first.sourceIds.length };
  } catch (error) {
    await fixture.rt.close();
    throw error;
  }
}

/** 两层 DAG（L04 配方）：turn→compact→turn→compact——第二次源含第一次摘要 entry。 */
async function buildTwoLevelDag(dbName: string): Promise<TwoLevelDag> {
  const fixture = await openLcmFixture({ dbPath: dbPathIn(dir, dbName), projectPath: dir });
  try {
    await runTurn(fixture, '第一层回答：初始设定', 'r-dag-1', '用户输入：初始设定');
    const first = await compactOnce(fixture, '第一层摘要内容：初始设定概括', 'r-dag-sum-1');
    await runTurn(fixture, '第二层回答：情节推进', 'r-dag-2', '用户输入：推进情节');
    const second = await compactOnce(fixture, '第二层摘要内容：覆盖前情与新进展', 'r-dag-sum-2');
    const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
    const synced = await lcm.sync();
    expect(synced.nodesWritten).toBe(2);
    expect(synced.gaps).toBe(0);
    expect(synced.retrievalItemsIndexed).toBe(2);
    return { fixture, first, second, lcm };
  } catch (error) {
    await fixture.rt.close();
    throw error;
  }
}

function zeroOmissions(): Record<string, number> {
  return { depth: 0, items: 0, tokens: 0, bytes: 0, time: 0, abort: 0 };
}

describe('L04-expand-half LCM expand：有界 DAG 展开（AC-01/AC-02）', () => {
  it('两层真实 DAG：按源序展开两级条目，边按身份去重，守卫全绿', async () => {
    const { fixture, first, second, lcm } = await buildTwoLevelDag('dag-two-level.sqlite');
    try {
      // 凝聚层前提：第二次 compaction 的源包含第一次摘要 entry。
      expect(second.sourceIds).toContain(String(first.summaryEntryId));

      // 派生节点：S1 depth 0（叶层），S2 depth 1（凝聚层）。
      const nodes = await lcmSummaryNodes(fixture.rt);
      const s1Node = nodes.find((n) => n.summary_entry_id === String(first.summaryEntryId));
      const s2Node = nodes.find((n) => n.summary_entry_id === String(second.summaryEntryId));
      expect(s1Node?.depth).toBe(0);
      expect(s2Node?.depth).toBe(1);
      expect(s2Node?.gap_reason).toBeNull();

      // 边：child→parent 身份去重（PK 无重复对）；S2 的直接父集按 ordinal = 源序；
      // S2→S1 是 summary 边，其余直接父是 entry 边。
      const edges = await lcmEdges(fixture.rt);
      const pairs = edges.map((e) => `${e.child_entry_id}\u0000${e.parent_entry_id}`);
      expect(new Set(pairs).size).toBe(pairs.length);
      const s2Parents = edges.filter((e) => e.child_entry_id === String(second.summaryEntryId));
      expect(s2Parents.map((e) => e.parent_entry_id)).toEqual(second.sourceIds);
      expect(
        s2Parents.find((e) => e.parent_entry_id === String(first.summaryEntryId))?.parent_kind,
      ).toBe('summary');
      for (const edge of s2Parents) {
        if (edge.parent_entry_id === String(first.summaryEntryId)) continue;
        expect(edge.parent_kind).toBe('entry');
      }

      // 前置：真实路径两层源集不相交（compaction 上下文替换语义——被摘要替换的
      // 源不会重新进入后续 provenance）。
      const expectedOrder = [...second.sourceIds, ...first.sourceIds];
      expect(new Set(expectedOrder).size).toBe(expectedOrder.length);

      // 展开凝聚层 root：BFS 按层、层内按 ordinal（= 源序）。
      const root = {
        conversationId: fixture.conversationId,
        entryId: String(second.summaryEntryId),
      };
      const result = await lcm.expand(root);
      expect(result.root).toEqual(root);
      expect(result.entries.map((e) => e.entryId)).toEqual(expectedOrder);
      // 深度：直接源 depth 1；S1 的源（第二层）depth 2。
      for (const entry of result.entries.slice(0, second.sourceIds.length))
        expect(entry.depth).toBe(1);
      for (const entry of result.entries.slice(second.sourceIds.length))
        expect(entry.depth).toBe(2);
      // visited-set 身份去重：每个源 entry 恰出现一次。
      const ids = result.entries.map((e) => e.entryId);
      expect(new Set(ids).size).toBe(ids.length);
      // 摘要父 entry 自身作为条目出现（kind + envelope 正文可回读）。
      const s1Entry = result.entries.find((e) => e.entryId === String(first.summaryEntryId));
      expect(s1Entry?.kind).toBe('pi.compaction');
      const s1Text = (s1Entry?.parts ?? []).map((p) => p.textExcerpt ?? '').join('');
      expect(s1Text.startsWith('The conversation history before this point was compacted')).toBe(
        true,
      );
      expect(s1Text).toContain('第一层摘要内容');
      // 普通源 entry 的投影带正文 excerpt。特例：compaction 后续 turn 会被 runtime
      // 重新锚定一个 pi.system entry（本轮真实流里进入了第二次 compaction 的源），
      // 其 text part 只有结构投影、无正文——expand 如实出结构不出文本。
      expect(result.entries.some((e) => e.kind === 'pi.system')).toBe(true);
      for (const entry of result.entries) {
        if (entry.entryId === String(first.summaryEntryId)) continue;
        expect(entry.parts.length).toBeGreaterThan(0);
        if (entry.kind === 'pi.system') {
          expect(entry.parts.every((p) => p.textExcerpt === undefined)).toBe(true);
          continue;
        }
        expect(entry.parts.some((p) => (p.textExcerpt ?? '').length > 0)).toBe(true);
      }
      // 守卫全绿。
      expect(result.truncated).toBe(false);
      expect(result.cycleDetected).toBe(false);
      expect(result.omissions).toEqual(zeroOmissions());
      expect(result.tokenEstimate).toBeGreaterThan(0);
      expect(result.byteLength).toBeGreaterThan(0);

      // sync 幂等：重复派生零写。
      const again = await lcm.sync();
      expect(again.scanned).toBe(0);
      expect(again.nodesWritten).toBe(0);

      // 普通 entry 作 root（无出边）：空展开、零 omission。
      const plain = await lcm.expand({
        conversationId: fixture.conversationId,
        entryId: first.sourceIds[0],
      });
      expect(plain.entries).toEqual([]);
      expect(plain.omissions).toEqual(zeroOmissions());
      expect(plain.cycleDetected).toBe(false);
    } finally {
      await fixture.rt.close();
    }
  });

  it('深度帽：maxDepth 0 全略过、maxDepth 1 只出直接源；宿主 expandDepth 预算钳制更大的请求', async () => {
    const { fixture, first, second, lcm } = await buildTwoLevelDag('dag-depth.sqlite');
    try {
      expect(second.sourceIds).toContain(String(first.summaryEntryId));
      const root = {
        conversationId: fixture.conversationId,
        entryId: String(second.summaryEntryId),
      };

      // maxDepth 0：所有直接父（含未走到的摘要父 S1）计入 depth omission；entries 空。
      const zero = await lcm.expand(root, { limits: limits({ maxDepth: 0 }) });
      expect(zero.entries).toEqual([]);
      expect(zero.omissions.depth).toBe(second.sourceIds.length);
      expect(zero.omissions.depth).toBeGreaterThan(0);
      expect(zero.omissions.items).toBe(0);
      expect(zero.truncated).toBe(true); // 修复后：任何 omission（含 depth）都置 truncated

      // maxDepth 1：只出直接源（源序）；下一层（S1 的源）计入 depth omission。
      const one = await lcm.expand(root, { limits: limits({ maxDepth: 1 }) });
      expect(one.entries.map((e) => e.entryId)).toEqual(second.sourceIds);
      for (const entry of one.entries) expect(entry.depth).toBe(1);
      expect(one.omissions.depth).toBe(first.sourceIds.length);
      expect(one.truncated).toBe(true);

      // 宿主预算钳制：expandDepth 0 的层把请求 maxDepth 99 钳到 0（min 语义）。
      const clampedLayer = makeLcmLayer(fixture.rt, fixture.projectPath, { expandDepth: 0 });
      const clamped = await clampedLayer.expand(root, { limits: limits({ maxDepth: 99 }) });
      expect(clamped.entries).toEqual([]);
      expect(clamped.omissions.depth).toBe(second.sourceIds.length);
    } finally {
      await fixture.rt.close();
    }
  });
});

describe('L09-expand-half LCM expand：有界守卫（AC-01/AC-04/AC-05）', () => {
  it('maxItems 1：首个条目完整投影，其余只进 items 聚合计数（entries ≤ maxItems 不变式）', async () => {
    const { fixture, first, second, lcm } = await buildTwoLevelDag('guard-items.sqlite');
    try {
      const collectedCount = first.sourceIds.length + second.sourceIds.length;
      const result = await lcm.expand(
        { conversationId: fixture.conversationId, entryId: String(second.summaryEntryId) },
        { limits: limits({ maxItems: 1 }) },
      );
      // 修复后不变式：entries（含占位）恒 ≤ maxItems——超帽 identity 由聚合计数承载。
      expect(result.entries.length).toBe(1);
      const head = result.entries[0];
      expect(head?.entryId).toBe(second.sourceIds[0]);
      expect(head?.omission).toBeUndefined();
      expect(head?.parts.length).toBeGreaterThan(0);
      expect(result.omissions.items).toBe(collectedCount - 1);
      expect(result.omissions.items).toBeGreaterThan(0);
      expect(result.omissions.tokens).toBe(0);
      expect(result.omissions.bytes).toBe(0);
      expect(result.truncated).toBe(true);
      expect(result.tokenEstimate).toBeGreaterThan(0);
    } finally {
      await fixture.rt.close();
    }
  });

  it('maxTokens 预算：超预算 part 出 tokens omission（无 excerpt、truncated 标记、digest 保留）', async () => {
    const dag = await buildLeafDag('guard-tokens.sqlite');
    try {
      const root = summaryRef(dag);
      const full = await dag.lcm.expand(root);
      const fullParts = new Map(
        full.entries.flatMap((e) =>
          e.parts.map((p) => [`${e.entryId}:${p.messageIndex}:${p.partIndex}`, p] as const),
        ),
      );
      const textPartCount = [...fullParts.values()].filter(
        (p) => (p.textExcerpt ?? '').length > 0,
      ).length;
      expect(textPartCount).toBeGreaterThan(0);

      const capped = await dag.lcm.expand(root, { limits: limits({ maxTokens: 1 }) });
      expect(capped.omissions.tokens).toBe(textPartCount);
      expect(capped.omissions.bytes).toBe(0);
      expect(capped.tokenEstimate).toBe(0);
      expect(capped.byteLength).toBe(0);
      expect(capped.truncated).toBe(true);
      for (const entry of capped.entries) {
        for (const part of entry.parts) {
          const original = fullParts.get(`${entry.entryId}:${part.messageIndex}:${part.partIndex}`);
          if (original === undefined || (original.textExcerpt ?? '').length === 0) continue;
          expect(part.textExcerpt).toBeUndefined();
          expect(part.truncated).toBe(true);
          expect(part.digest).toBe(original.digest);
        }
      }
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('maxOutputBytes 预算：超预算 part 出 bytes omission（token 预算不受牵连）', async () => {
    const dag = await buildLeafDag('guard-bytes.sqlite');
    try {
      const root = summaryRef(dag);
      const full = await dag.lcm.expand(root);
      const textPartCount = full.entries
        .flatMap((e) => e.parts)
        .filter((p) => (p.textExcerpt ?? '').length > 0).length;
      expect(textPartCount).toBeGreaterThan(0);

      const capped = await dag.lcm.expand(root, { limits: limits({ maxOutputBytes: 1 }) });
      expect(capped.omissions.bytes).toBe(textPartCount);
      expect(capped.omissions.tokens).toBe(0);
      expect(capped.byteLength).toBe(0);
      expect(capped.truncated).toBe(true);
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('timeMs 预算：deadline 过期出 time omission；请求超出宿主缺省（5000）被钳回', async () => {
    const dag = await buildLeafDag('guard-time.sqlite');
    try {
      const root = summaryRef(dag);
      // expand 内部时钟（Date.now）不可注入：用 spy 每次调用 +1000ms 确定性推进，
      // 使 timeMs:0 的 deadline 在第一个条目即命中（等价慢机上的真实超时路径）。
      let tick = 1_000_000;
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
        tick += 1_000;
        return tick;
      });
      try {
        const zero = await dag.lcm.expand(root, { limits: limits({ timeMs: 0 }) });
        expect(zero.entries.length).toBe(dag.collectedCount);
        expect(zero.omissions.time).toBe(dag.collectedCount);
        for (const entry of zero.entries) {
          expect(entry.omission).toEqual({ reason: 'time' });
          expect(entry.parts).toEqual([]);
          expect(entry.kind).toBe('unknown');
        }
        expect(zero.truncated).toBe(true);
        expect(zero.tokenEstimate).toBe(0);
        expect(zero.elapsedMs).toBeGreaterThan(0);
      } finally {
        spy.mockRestore();
      }

      // 宿主缺省钳制：请求 timeMs 999_999 → 实效 5000。时钟每次 +10_000ms 时
      // 第一个条目即超实效 deadline——若未钳制则不会出现任何 time omission。
      let fast = 2_000_000;
      const spyFast = vi.spyOn(Date, 'now').mockImplementation(() => {
        fast += 10_000;
        return fast;
      });
      try {
        const clamped = await dag.lcm.expand(root, { limits: limits({ timeMs: 999_999 }) });
        expect(clamped.omissions.time).toBe(dag.collectedCount);
        for (const entry of clamped.entries) expect(entry.omission).toEqual({ reason: 'time' });
      } finally {
        spyFast.mockRestore();
      }
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('abort 信号：预中止 signal 使所有条目以 abort omission 占位', async () => {
    const dag = await buildLeafDag('guard-abort.sqlite');
    try {
      const result = await dag.lcm.expand(summaryRef(dag), { signal: AbortSignal.abort() });
      expect(result.entries.length).toBe(dag.collectedCount);
      expect(result.omissions.abort).toBe(dag.collectedCount);
      expect(result.omissions.time).toBe(0);
      for (const entry of result.entries) {
        expect(entry.omission).toEqual({ reason: 'abort' });
        expect(entry.parts).toEqual([]);
        expect(entry.kind).toBe('unknown');
      }
      expect(result.truncated).toBe(true);
      expect(result.tokenEstimate).toBe(0);
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('中文 UTF-8：excerpt 字节精确；excerptMaxChars 截断按码点不切代理对', async () => {
    const dag = await buildLeafDag('utf8.sqlite', {
      turnOneResponse: '🔥世界观设定：主角的隐秘身份与机密档案',
      turnOneUser: '用户输入：请描述世界观设定的隐秘身份',
      turnTwoResponse: '情节推进：主角开始调查自己的身世之谜',
      turnTwoUser: '用户输入：继续推进情节',
      summaryText: '摘要：世界观与身份线索的概括',
    });
    try {
      const root = summaryRef(dag);
      const full = await dag.lcm.expand(root);
      const texts: string[] = [];
      for (const entry of full.entries) {
        for (const part of entry.parts) {
          if (part.textExcerpt === undefined) continue;
          // 字节精确：UTF-8 往返无损（无孤立代理 / 替换符）。
          expect(Buffer.from(part.textExcerpt, 'utf8').toString('utf8')).toBe(part.textExcerpt);
          expect(part.truncated).toBe(false);
          texts.push(part.textExcerpt);
        }
      }
      const joined = texts.join('\n');
      expect(joined).toContain('世界观设定：主角的隐秘身份与机密档案');
      expect(joined).toContain('用户输入：请描述世界观设定的隐秘身份');
      expect(joined).toContain('用户输入：继续推进情节');
      // keepRecentTokens=0 的 select 保留最后一个 entry：turn-2 的 assistant 回复
      // 是 firstKept（不在源区）——展开不包含它。
      expect(joined).not.toContain('身世之谜');

      const fullParts = new Map(
        full.entries.flatMap((e) =>
          e.parts.map((p) => [`${e.entryId}:${p.messageIndex}:${p.partIndex}`, p] as const),
        ),
      );

      // 截断：code-point 前缀语义；🔥 在首位时 maxChars 1 不会切成孤立高位代理
      // （naive UTF-16 slice 会）。
      for (const maxChars of [1, 5]) {
        const cut = await dag.lcm.expand(root, { excerptMaxChars: maxChars });
        for (const entry of cut.entries) {
          for (const part of entry.parts) {
            const original = fullParts.get(
              `${entry.entryId}:${part.messageIndex}:${part.partIndex}`,
            );
            const originalText = original?.textExcerpt ?? '';
            if (originalText.length === 0) continue;
            expect(part.truncated).toBe(Array.from(originalText).length > maxChars);
            if (part.textExcerpt === undefined) continue;
            expect(part.textExcerpt).toBe(Array.from(originalText).slice(0, maxChars).join(''));
            expect(Buffer.from(part.textExcerpt, 'utf8').toString('utf8')).toBe(part.textExcerpt);
            expect(part.textExcerpt).not.toContain('�');
            expect(Array.from(part.textExcerpt).length).toBeLessThanOrEqual(maxChars);
          }
        }
      }
      // 代理对边界实例：maxChars 1 保留完整的 🔥。
      const single = await dag.lcm.expand(root, { excerptMaxChars: 1 });
      expect(single.entries.flatMap((e) => e.parts).some((p) => p.textExcerpt === '🔥')).toBe(true);

      // truncateUtf8Safe 单元（冻结导出面）：码点语义 + 负值/空串。
      expect(truncateUtf8Safe('🔥世界', 1)).toEqual({ text: '🔥', truncated: true });
      expect(truncateUtf8Safe('abc', 3)).toEqual({ text: 'abc', truncated: false });
      expect(truncateUtf8Safe('abc', 2)).toEqual({ text: 'ab', truncated: true });
      expect(truncateUtf8Safe('abc', -1)).toEqual({ text: '', truncated: true });
      expect(truncateUtf8Safe('', 4)).toEqual({ text: '', truncated: false });
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('缺源 fail-closed：DELETE 源 entry 后 expand 抛 LcmExpandSourceMissingError（typed，不静默跳过）', async () => {
    const dag = await buildLeafDag('missing-source.sqlite');
    try {
      const victim = dag.first.sourceIds[0];
      expect(victim).toBeDefined();
      await dag.fixture.rt.adapter.run('DELETE FROM entries WHERE id = ?', Number(victim));

      const error = await dag.lcm.expand(summaryRef(dag)).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(LcmExpandSourceMissingError);
      const missing = error as LcmExpandSourceMissingError;
      expect(missing.name).toBe('LcmExpandSourceMissingError');
      expect(missing.conversationId).toBe(dag.fixture.conversationId);
      expect(missing.missingEntryIds).toEqual([victim]);
      expect(missing.malformedEntryIds).toEqual([]);
      expect(missing.message).toContain('fail-closed');
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('撤销源：expand 只出 handle（identity 在、digest 清空、正文不泄露）', async () => {
    const dag = await buildLeafDag('revoked-source.sqlite', {
      turnOneResponse: 'SECRET-OMEGA-7 机密锚点材料：不可外泄的设定',
    });
    try {
      const rows = await entryRows(dag.fixture.rt, dag.fixture.conv.id);
      const secretRow = rows.find((r) => r.record.includes('SECRET-OMEGA-7'));
      expect(secretRow).toBeDefined();
      const secretId = String(secretRow!.id);
      expect(dag.first.sourceIds).toContain(secretId);

      const revocation = await dag.lcm.revoke({
        scope: 'entry',
        targetRef: `${dag.fixture.conversationId}:${secretId}`,
        reason: 'test-revocation',
        actor: 'lcm-test',
      });
      expect(revocation.alreadyRevoked).toBe(false);
      expect(revocation.revocationId).toBeDefined();
      // L12：含被撤销材料的摘要检索项一并压制（不只遮 provenance id）。
      expect(revocation.purgedRetrievalItems).toBe(1);

      const result = await dag.lcm.expand(summaryRef(dag));
      const revokedEntry = result.entries.find((e) => e.entryId === secretId);
      expect(revokedEntry).toBeDefined();
      expect(revokedEntry?.revoked).toBe(true);
      expect(revokedEntry?.parts.length ?? 0).toBeGreaterThan(0);
      for (const part of revokedEntry?.parts ?? []) {
        expect(part.textExcerpt).toBeUndefined();
        expect(part.digest).toBe('');
        expect(part.truncated).toBe(false);
      }
      // 撤销文本在结果任何字段都不出现。
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('SECRET-OMEGA-7');
      expect(serialized).not.toContain('机密锚点材料');
      // 非撤销源不受牵连。
      for (const entry of result.entries) {
        if (entry.entryId === secretId) continue;
        expect(entry.revoked).toBe(false);
        expect(entry.parts.some((p) => (p.textExcerpt ?? '').length > 0)).toBe(true);
      }
      expect(result.omissions).toEqual(zeroOmissions());
    } finally {
      await dag.fixture.rt.close();
    }
  });
});

describe('L10 LCM 检索 + token EMA + fact 作用域（AC-04）', () => {
  it('中文跨域检索：作用域隔离不互串、factStatus 原样传播不升级', async () => {
    const fixture = await openLcmFixture({
      dbPath: dbPathIn(dir, 'retrieval-scopes.sqlite'),
      projectPath: dir,
    });
    try {
      await runTurn(
        fixture,
        '归档回答：青冥剑冢的守门人记载',
        'r-ir-1',
        '用户输入：青冥剑冢在哪里',
      );
      const placed = await compactOnce(fixture, '摘要：提及青冥剑冢的位置线索', 'r-ir-sum');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      const synced = await lcm.sync();
      expect(synced.retrievalItemsIndexed).toBe(1);

      // 单元级直索引 entry-part 项（真实路径不触达该 sourceKind）：同一中文词
      // 跨 scope；factStatus fact vs fiction。
      const rows = await entryRows(fixture.rt, fixture.conv.id);
      const anchor = rows[0];
      expect(anchor).toBeDefined();
      await fixture.rt.adapter.transactionSyncQueued((tx) =>
        indexLcmRetrievalItems(
          tx,
          [
            {
              projectPath: fixture.projectPath,
              conversationId: fixture.conversationId,
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: String(anchor!.id),
              messageIndex: 0,
              partIndex: 0,
              role: 'user',
              factStatus: 'fact',
              text: '研究素材：青冥剑冢的地理坐标事实记录',
            },
            {
              projectPath: fixture.projectPath,
              conversationId: fixture.conversationId,
              scope: 'research-evidence',
              sourceKind: 'entry-part',
              entryId: String(anchor!.id),
              messageIndex: 0,
              partIndex: 1,
              role: 'assistant',
              factStatus: 'fiction',
              text: '虚构素材：青冥剑冢的同人演绎桥段',
            },
          ],
          Date.now(),
        ),
      );

      // archive 域：summary（unclassified）+ archive entry-part（fact）命中；
      // research 域同词不串入。
      const archive = await lcm.search('青冥剑冢', { scopes: ['conversation-archive'], limit: 10 });
      expect(archive.results.length).toBe(2);
      for (const r of archive.results) {
        expect(r.scope).toBe('conversation-archive');
        expect(r.score).toBeGreaterThan(0);
      }
      expect(
        archive.results.some(
          (r) => r.entryId === String(placed.summaryEntryId) && r.factStatus === 'unclassified',
        ),
      ).toBe(true);
      expect(
        archive.results.some((r) => r.entryId === String(anchor!.id) && r.factStatus === 'fact'),
      ).toBe(true);
      expect(archive.results.every((r) => r.factStatus !== 'fiction')).toBe(true);
      expect(JSON.stringify(archive.results)).not.toContain('同人演绎桥段');
      expect(archive.reranked).toBe(false);

      // research 域：只有 fiction 项；archive 文本不串入。
      const research = await lcm.search('青冥剑冢', { scopes: ['research-evidence'], limit: 10 });
      expect(research.results.length).toBe(1);
      expect(research.results[0]?.scope).toBe('research-evidence');
      expect(research.results[0]?.factStatus).toBe('fiction');
      expect(research.results[0]?.entryId).toBe(String(anchor!.id));
      expect(JSON.stringify(research.results)).not.toContain('守门人记载');

      // 缺省 scopes = archive + research 两域并查；limit 生效。
      const both = await lcm.search('青冥剑冢');
      expect(new Set(both.results.map((r) => r.scope))).toEqual(
        new Set(['conversation-archive', 'research-evidence']),
      );
      const limited = await lcm.search('青冥剑冢', { scopes: ['conversation-archive'], limit: 1 });
      expect(limited.results.length).toBe(1);
    } finally {
      await fixture.rt.close();
    }
  });

  it('撤销条目：检索项清除——文本与 entryId 均不回包', async () => {
    const fixture = await openLcmFixture({
      dbPath: dbPathIn(dir, 'retrieval-revoke.sqlite'),
      projectPath: dir,
    });
    try {
      await runTurn(fixture, '普通回答，无检索关键词冲突', 'r-rr-1');
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync(); // 零 compaction：仅幂等建 schema
      const rows = await entryRows(fixture.rt, fixture.conv.id);
      expect(rows.length).toBe(2);
      const target = rows[0];
      const keeper = rows[1];
      await fixture.rt.adapter.transactionSyncQueued((tx) =>
        indexLcmRetrievalItems(
          tx,
          [
            {
              projectPath: fixture.projectPath,
              conversationId: fixture.conversationId,
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: String(target.id),
              role: 'user',
              factStatus: 'fact',
              text: '撤销目标：幽泉秘境的入口坐标',
            },
            {
              projectPath: fixture.projectPath,
              conversationId: fixture.conversationId,
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: String(keeper.id),
              role: 'assistant',
              factStatus: 'inference',
              text: '保留目标：幽泉秘境的历史沿革',
            },
          ],
          Date.now(),
        ),
      );

      const before = await lcm.search('幽泉秘境', { scopes: ['conversation-archive'], limit: 10 });
      expect(before.results.length).toBe(2);

      const revokeResult = await lcm.revoke({
        scope: 'entry',
        targetRef: `${fixture.conversationId}:${target.id}`,
        reason: 'right-to-erasure-test',
        actor: 'lcm-test',
      });
      expect(revokeResult.purgedRetrievalItems).toBe(1);

      const after = await lcm.search('幽泉秘境', { scopes: ['conversation-archive'], limit: 10 });
      expect(after.results.length).toBe(1);
      expect(after.results[0]?.entryId).toBe(String(keeper.id));
      expect(after.results[0]?.factStatus).toBe('inference');
      expect(after.results.every((r) => r.entryId !== String(target.id))).toBe(true);
      expect(JSON.stringify(after)).not.toContain('入口坐标');
    } finally {
      await fixture.rt.close();
    }
  });

  it('searchLcmArchive suppresses summary retrieval items transitively via DAG source revocation even before purge', async () => {
    const dag = await buildLeafDag('retrieval-summary-transitive.sqlite', {
      turnOneResponse: '源消息机密：黑曜石星门密钥',
      summaryText: '摘要正文复述：黑曜石星门密钥位置',
    });
    try {
      const before = await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        searchLcmArchive(tx, {
          projectPath: dag.fixture.projectPath,
          query: '黑曜石星门',
          scopes: ['conversation-archive'],
          limit: 10,
        }),
      );
      expect(before.results.length).toBe(1);
      expect(before.results[0]?.sourceKind).toBe('summary');

      // Insert revocation directly WITHOUT running purgeRevokedRetrievalItems to prove searchLcmArchive itself enforces transitive summary suppression!
      await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        revokeLcm(
          tx,
          {
            scope: 'entry',
            targetRef: entryRefKey({
              conversationId: dag.fixture.conversationId,
              entryId: dag.first.sourceIds[0]!,
            }),
            reason: 'direct-source-revoke',
            actor: 'lcm-test',
          },
          Date.now(),
        ),
      );

      const after = await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        searchLcmArchive(tx, {
          projectPath: dag.fixture.projectPath,
          query: '黑曜石星门',
          scopes: ['conversation-archive'],
          limit: 10,
        }),
      );
      expect(after.results).toEqual([]);
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('part-scope revocation enforces exact (messageIndex, partIndex) isolation across expand, search, and purge without affecting sibling parts', async () => {
    const dag = await buildLeafDag('part-level-revoke.sqlite', {
      turnOneResponse: 'SECRET_PART_ALPHA 机密部件正文',
    });
    try {
      const rows = await entryRows(dag.fixture.rt, dag.fixture.conv.id);
      const secretRow = rows.find((r) => r.record.includes('SECRET_PART_ALPHA'));
      expect(secretRow).toBeDefined();
      const targetEntryId = String(secretRow!.id);

      // Index two sibling parts under the same entry: (0, 0) will be revoked, (0, 1) must survive!
      await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        indexLcmRetrievalItems(
          tx,
          [
            {
              projectPath: dag.fixture.projectPath,
              conversationId: dag.fixture.conversationId,
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: targetEntryId,
              messageIndex: 0,
              partIndex: 0,
              role: 'assistant',
              factStatus: 'fact',
              text: '云海灯塔密档：被撤销部件零号',
            },
            {
              projectPath: dag.fixture.projectPath,
              conversationId: dag.fixture.conversationId,
              scope: 'conversation-archive',
              sourceKind: 'entry-part',
              entryId: targetEntryId,
              messageIndex: 0,
              partIndex: 1,
              role: 'assistant',
              factStatus: 'fact',
              text: '云海灯塔密档：保留部件一号',
            },
          ],
          Date.now(),
        ),
      );

      // Step 1: Insert part revocation directly (before purge) -> searchLcmArchive must filter ONLY part (0,0)
      const partTarget = partRefKey({
        conversationId: dag.fixture.conversationId,
        entryId: targetEntryId,
        messageIndex: 0,
        partIndex: 0,
      });
      await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        revokeLcm(
          tx,
          { scope: 'part', targetRef: partTarget, reason: 'part-only-revoke', actor: 'lcm-test' },
          Date.now(),
        ),
      );

      const prePurgeSearch = await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        searchLcmArchive(tx, {
          projectPath: dag.fixture.projectPath,
          query: '云海灯塔密档',
          scopes: ['conversation-archive'],
          limit: 10,
        }),
      );
      expect(prePurgeSearch.results.length).toBe(1);
      expect(prePurgeSearch.results[0]?.partIndex).toBe(1);
      expect(JSON.stringify(prePurgeSearch)).not.toContain('被撤销部件零号');

      // Step 2: expandLcmSummary suppresses ONLY part (0,0) (digest cleared, no textExcerpt, revoked: true)
      const expanded = await dag.lcm.expand(summaryRef(dag));
      const targetExpanded = expanded.entries.find((e) => e.entryId === targetEntryId);
      expect(targetExpanded).toBeDefined();
      expect(targetExpanded?.revoked).toBe(false);
      const revokedPart = targetExpanded?.parts.find(
        (p) => p.messageIndex === 0 && p.partIndex === 0,
      );
      expect(revokedPart).toBeDefined();
      expect(revokedPart?.revoked).toBe(true);
      expect(revokedPart?.digest).toBe('');
      expect(revokedPart?.textExcerpt).toBeUndefined();
      expect(JSON.stringify(expanded)).not.toContain('SECRET_PART_ALPHA');

      // Step 3: purgeRevokedRetrievalItems removes part (0,0) + suppressed summary (2 items) while keeping sibling part (0,1)
      const purged = await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        purgeRevokedRetrievalItems(tx, dag.fixture.projectPath),
      );
      expect(purged).toBe(2);
      const remaining = await dag.fixture.rt.adapter.transactionSyncQueued((tx) =>
        tx.allSync<{ source_kind: string; part_index: number | null }>(
          'SELECT source_kind, part_index FROM closure_lcm_retrieval_items WHERE project_path = ?',
          dag.fixture.projectPath,
        ),
      );
      expect(remaining).toEqual([{ source_kind: 'entry-part', part_index: 1 }]);
    } finally {
      await dag.fixture.rt.close();
    }
  });

  it('token EMA 校准：首样本定 ratio、后续 0.8/0.2 混合；非法观测拒绝且不落账', async () => {
    const fixture = await openLcmFixture({
      dbPath: dbPathIn(dir, 'token-ema.sqlite'),
      projectPath: dir,
    });
    try {
      const lcm = makeLcmLayer(fixture.rt, fixture.projectPath);
      await lcm.sync();

      await lcm.observeUsage(1000, 1200);
      let row = await fixture.rt.adapter.transactionSyncQueued((tx) =>
        readLcmTokenCalibration(tx, 'conversation'),
      );
      expect(row?.samples).toBe(1);
      expect(row?.ema_ratio).toBeCloseTo(1.2, 10);

      await lcm.observeUsage(1000, 800);
      row = await fixture.rt.adapter.transactionSyncQueued((tx) =>
        readLcmTokenCalibration(tx, 'conversation'),
      );
      expect(row?.samples).toBe(2);
      expect(row?.ema_ratio).toBeCloseTo(0.8 * 1.2 + 0.2 * 0.8, 10); // = 1.12

      // 自定义 scope 独立成行。
      await lcm.observeUsage(100, 50, 'research');
      const scoped = await fixture.rt.adapter.transactionSyncQueued((tx) =>
        readLcmTokenCalibration(tx, 'research'),
      );
      expect(scoped?.samples).toBe(1);
      expect(scoped?.ema_ratio).toBeCloseTo(0.5, 10);

      // 非法观测（estimated<=0 / actual<0）：typed 拒绝。
      await expect(lcm.observeUsage(0, 100)).rejects.toThrow(/invalid observation/);
      await expect(lcm.observeUsage(-5, 100)).rejects.toThrow(/lcm token calibration/);
      await expect(lcm.observeUsage(100, -1)).rejects.toThrow(/invalid observation/);

      // 拒绝的事务回滚：conversation 行保持 2 样本。
      row = await fixture.rt.adapter.transactionSyncQueued((tx) =>
        readLcmTokenCalibration(tx, 'conversation'),
      );
      expect(row?.samples).toBe(2);
    } finally {
      await fixture.rt.close();
    }
  });
});

describe('L10 单元：fuseLcmRrf（k=60 镜像 closureRetrieval）', () => {
  it('双路第一名的融合分高于单路第一名；名次越靠后得分越低', () => {
    expect(LCM_RRF_K).toBe(60);
    const fused = fuseLcmRrf(
      new Map<string, readonly number[]>([
        ['shared', [1, 1]],
        ['lexical-only', [1]],
        ['vector-only', [2]],
      ]),
    );
    expect(fused.get('shared')).toBeCloseTo(2 / (60 + 1), 12);
    expect(fused.get('lexical-only')).toBeCloseTo(1 / (60 + 1), 12);
    expect(fused.get('vector-only')).toBeCloseTo(1 / (60 + 2), 12);
    expect(fused.get('shared')!).toBeGreaterThan(fused.get('lexical-only')!);
    expect(fused.get('lexical-only')!).toBeGreaterThan(fused.get('vector-only')!);
    // 无任何名次的条目得 0 分（不凭空入场）。
    const empty = fuseLcmRrf(new Map([['nowhere', []]]));
    expect(empty.get('nowhere')).toBe(0);
  });
});
