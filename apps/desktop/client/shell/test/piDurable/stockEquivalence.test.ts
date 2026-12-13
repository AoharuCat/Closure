import { afterAll, describe, expect, it } from 'vitest';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai';
import type { Harness as HarnessType } from '@earendil-works/pi-durable';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable';
import {
  NO_RETRY_NO_COMPACTION,
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

// ── MR-3 D1 R-02：seam 未配置时 stock 默认语义保持（patched dist 等价对照）──
//
// 同一份 Closure 锁内 patched pi-durable dist，两条装配路径跑同一脚本化单轮对话：
// - stock：裸 BetterSqliteAdapter + SqliteStorage.open + Harness.open（无 gate/wrapper/
//   domainBoundary/fence——seam 全部未配置）；
// - runtime：openRuntimeFixture（closure kernel extension + D-PORT-01 包装 +
//   domainBoundary hook + fence 全装）。
// 可观察结果一致 = 补丁默认行为与宿主包装对 happy path 非侵入（g1 矩阵 R-02；
// 配置 seam 后的 fail-closed/hold 语义由 modelsAdmission/domainGate/sameCommit 覆盖）。

const dir = makeTempDir('pi-durable-stock-equiv-');
afterAll(() => rmBestEffort(dir));

const EQUIV_ANSWER = 'equivalence answer';

interface StockHarnessHandle {
  readonly harness: HarnessType;
  readonly adapter: BetterSqliteAdapter;
  readonly close: () => Promise<void>;
}

async function openStockHarness(dbPath: string, models: Models): Promise<StockHarnessHandle> {
  const adapter = BetterSqliteAdapter.open(dbPath);
  const storage = await SqliteStorage.open(adapter);
  const harness = await Harness.open(
    storage,
    { models, registry: createRegistry(), settings: { ...NO_RETRY_NO_COMPACTION } },
    BACKGROUND_CONTEXT,
  );
  return {
    harness,
    adapter,
    close: () =>
      harness.close(BACKGROUND_CONTEXT).catch(() => adapter.close().catch(() => undefined)),
  };
}

interface ConversationSummary {
  readonly entryCount: number;
  readonly submissionStatuses: string[];
  readonly submissionRequestIds: (string | null)[];
  readonly assistantTextHits: number;
}

async function summarize(
  adapter: BetterSqliteAdapter,
  conversationId: number,
): Promise<ConversationSummary> {
  const entries = await adapter.all<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id = ?',
    conversationId,
  );
  // 上游 submissions 存 JSON 编码文本值（request_id 读回 '"req-…"'），解码后比较。
  const subs = await adapter.all<{ request_id: string | null; status: string }>(
    'SELECT request_id, status FROM submissions WHERE conversation_id = ?',
    conversationId,
  );
  return {
    entryCount: entries.length,
    submissionStatuses: subs.map((row) => row.status),
    submissionRequestIds: subs.map((row) => row.request_id),
    assistantTextHits: entries.filter((row) => row.record.includes(EQUIV_ANSWER)).length,
  };
}

describe('stock/default equivalence (R-02): unconfigured seams keep stock behavior byte-observable', () => {
  it('same scripted single-turn conversation yields identical observable results on stock and closure-wrapped harnesses', async () => {
    const ctx = BACKGROUND_CONTEXT;

    // stock 侧：seam 全未配置（无 domainBoundary / 无 D-PORT-01 包装 / 无 fence）。
    const stockFaux = makeFauxModels();
    const stock = await openStockHarness(dbPathIn(dir, 'stock.sqlite'), stockFaux.models);
    let stockSummary: ConversationSummary | undefined;
    try {
      const conv = await stock.harness.root(ctx, {
        agent: { model: fauxModelRef(stockFaux.faux) },
      });
      scriptAnswer(stockFaux.faux, EQUIV_ANSWER, 'resp-equiv');
      const submission = await conv.submit(
        { type: 'input', content: 'ping', requestId: 'req-1' },
        ctx,
      );
      await submission.wait(ctx);
      stockSummary = await summarize(stock.adapter, conv.id);
    } finally {
      await stock.close();
    }

    // runtime 侧：closure kernel + 全部 seam 装配。
    const rtFaux = makeFauxModels();
    const rt = await openRuntimeFixture({
      dbPath: dbPathIn(dir, 'runtime.sqlite'),
      models: rtFaux.models,
    });
    let runtimeSummary: ConversationSummary | undefined;
    try {
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(rtFaux.faux) } });
      scriptAnswer(rtFaux.faux, EQUIV_ANSWER, 'resp-equiv');
      const submission = await conv.submit(
        { type: 'input', content: 'ping', requestId: 'req-1' },
        ctx,
      );
      await submission.wait(ctx);
      runtimeSummary = await summarize(rt.adapter, conv.id);
    } finally {
      await rt.close();
    }

    // 可观察结果一致：entries 数、submission 终态/requestId、assistant 原文都在。
    expect(runtimeSummary).toEqual(stockSummary);
    expect(stockSummary?.entryCount).toBeGreaterThan(0);
    expect(stockSummary?.submissionStatuses).toEqual(['done']);
    expect(stockSummary?.assistantTextHits).toBe(1);
    // 模型物理请求各恰一次：closure 包装没有复制/吞掉请求。
    expect(stockFaux.faux.state.callCount).toBe(1);
    expect(rtFaux.faux.state.callCount).toBe(1);
  });

  it('bare stock path never creates closure_pi_* host tables (host facts are factory-path additions)', async () => {
    const faux = makeFauxModels();
    const stock = await openStockHarness(dbPathIn(dir, 'stock-pure.sqlite'), faux.models);
    try {
      const tables = await stock.adapter.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'closure\\_%' ESCAPE '\\'",
      );
      expect(tables).toEqual([]);
    } finally {
      await stock.close();
    }
  });
});
