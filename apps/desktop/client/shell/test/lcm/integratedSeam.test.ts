import { afterAll, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { openClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import {
  dbPathIn,
  lcmEdges,
  lcmSummaryNodes,
  makeFauxModels,
  makeTempDir,
  fauxModelRef,
  provenanceRows,
  PRODUCER_SETTINGS,
  rmBestEffort,
  summaryAttempts,
} from './lcmFixture';

// ── MR-4 LCM 集成 seam 验收：真实 factory 应用形态（mr3-d3 applied receipt）──
//
// 对象：openClosurePiDurableRuntime({..., lcm: {projectPath}}) 的实际接线
// （factory.ts :118-121 extraSchema / :162-171 层构造 / :183 beforeCommit
// recordPlacements / :191 commitPlacements / :200 rollback / :262 observeCompact
// / :306 端口 / :316 close 序）。与 provenance.test.ts 的 standalone 逼近
// 互补：这里 **不调 sync() / 不手动 recordPlacements** —— 派生行必须由
// native placement commit 的 beforeCommit 钩子同事务产出。
//
// 覆盖：absent-lcm 零增量（stock 不变）；集成同 commit 派生（含 observeCompact
// 富化的 task_id——standalone 形态下为 NULL 的锚）；失败生产者零派生 +
// 层健康 + close 序；重开幂等（extraSchema 幂等 + integrated/standalone
// 组合幂等）。

const dir = makeTempDir('lcm-integrated-seam-');
afterAll(() => rmBestEffort(dir));

async function openIntegrated(dbName: string, withLcm: boolean): Promise<ClosurePiDurableRuntime> {
  const fm = makeFauxModels();
  return openClosurePiDurableRuntime({
    dbPath: dbPathIn(dir, dbName),
    openMode: 'create',
    ownerId: 'lcm-seam-owner',
    actor: 'lcm-seam-actor',
    models: fm.models,
    settings: { ...PRODUCER_SETTINGS },
    ...(withLcm ? { lcm: { projectPath: dir } } : {}),
  });
}

async function tableExists(rt: ClosurePiDurableRuntime, name: string): Promise<boolean> {
  const row = await rt.adapter.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    name,
  );
  return row !== undefined;
}

describe('M4 integrated seam（factory-applied；mr3-d3 receipt 复验）', () => {
  it('absent lcm option：rt.lcm undefined，closure_lcm_* 表不建（stock 行为零增量）', async () => {
    const rt = await openIntegrated('seam-absent.sqlite', false);
    try {
      expect(rt.lcm).toBeUndefined();
      expect(await tableExists(rt, 'closure_lcm_summary_nodes')).toBe(false);
      expect(await tableExists(rt, 'closure_lcm_summary_edges')).toBe(false);
      // 端口 undefined 不等于运行时残缺：host schema 照常在。
      expect(await tableExists(rt, 'closure_pi_compaction')).toBe(true);
    } finally {
      await rt.close();
    }
  });

  it('lcm option：schema 在 host bootstrap 事务内原子应用；重开前零派生行', async () => {
    const rt = await openIntegrated('seam-integrated.sqlite', true);
    try {
      expect(rt.lcm).toBeDefined();
      // extraSchema 在 host-schema bootstrap 事务内原子应用。
      expect(await tableExists(rt, 'closure_lcm_summary_nodes')).toBe(true);
      expect(await tableExists(rt, 'closure_lcm_summary_edges')).toBe(true);
      expect(await tableExists(rt, 'closure_lcm_ingest_cursor')).toBe(true);
      // 只建表零派生：无 commit 批就无节点（不存在假行/预写行）。
      expect(await lcmSummaryNodes(rt)).toEqual([]);
      expect(await lcmEdges(rt)).toEqual([]);
      // 端口面对空层可用：search 空结果不抛。
      const empty = await rt.lcm!.search('anything');
      expect(empty.results).toEqual([]);
    } finally {
      await rt.close();
    }
  });

  it('真实对话 + conv.compact：beforeCommit 钩子在 native placement commit 内派生节点/边', async () => {
    const fm = makeFauxModels();
    const rt = await openClosurePiDurableRuntime({
      dbPath: dbPathIn(dir, 'seam-produce.sqlite'),
      openMode: 'create',
      ownerId: 'lcm-seam-owner',
      actor: 'lcm-seam-actor',
      models: fm.models,
      settings: { ...PRODUCER_SETTINGS },
      lcm: { projectPath: dir },
    });
    let closed = false;
    try {
      const ctx: Context = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(fm.faux) } });
      const conversationId = String(conv.id);

      const submitTurn = async (requestId: string, content: string): Promise<void> => {
        fm.faux.setResponses([
          fauxAssistantMessage(`turn body ${requestId}`, { responseId: requestId }),
        ]);
        const submission = await conv.submit({ type: 'input', content, requestId }, ctx);
        const settled = await submission.wait(ctx);
        expect(settled.status).toBe('done');
      };
      await submitTurn('gen-1', 'integrated seam first turn');
      await submitTurn('gen-2', 'integrated seam second turn');

      fm.faux.setResponses([
        fauxAssistantMessage('SUMMARY: integrated seam summary', { responseId: 'r-summary' }),
      ]);
      const taskId = await conv.compact(undefined, ctx);
      const settledTask = await rt.harness.waitForTask(taskId, ctx);
      expect(settledTask.state.status).toBe('terminal');
      const outcome = settledTask.state.outcome;
      if (outcome === undefined || outcome.status !== 'completed') {
        throw new Error(
          `compaction outcome: ${outcome === undefined ? 'undefined' : outcome.status}`,
        );
      }

      // 关键断言：不调 sync()/recordPlacements——节点必须已由 beforeCommit 钩子
      // 在 placement 同一 native commit 里派生。
      await vi.waitFor(
        async () => {
          expect((await lcmSummaryNodes(rt)).length).toBe(1);
        },
        { timeout: 10_000 },
      );

      const provenance = (await provenanceRows(rt, conversationId)).at(-1)!;
      const node = (await lcmSummaryNodes(rt))[0]!;
      expect(node.summary_entry_id).toBe(provenance.summary_entry_id);
      expect(node.conversation_id).toBe(conversationId);
      expect(node.attempt_id).toBe(provenance.attempt_id);
      // 集成形态专属锚：beforeCompact observeCompact 富化出 native task_id
      //（standalone sync 路径下此列为 NULL）。
      expect(node.task_id).toBe(String(taskId));
      expect(node.depth).toBe(0);
      expect(node.gap_reason).toBeNull();

      const sourceIds = JSON.parse(provenance.source_entry_ids_json) as string[];
      expect(sourceIds.length).toBeGreaterThanOrEqual(2);
      const edges = await lcmEdges(rt);
      expect(edges.length).toBe(sourceIds.length);
      // ordinal 保源序（edgesOfChild 序）。
      expect(edges.map((e) => Number(e.ordinal))).toEqual(sourceIds.map((_, i) => i));

      // 集成层端口直接可用：expand + assembleView + search。
      const expanded = await rt.lcm!.expand({
        conversationId,
        entryId: String(provenance.summary_entry_id),
      });
      expect(expanded.entries.length).toBe(sourceIds.length);
      expect(expanded.omissions).toEqual({
        depth: 0,
        items: 0,
        tokens: 0,
        bytes: 0,
        time: 0,
        abort: 0,
      });
      const view = await rt.lcm!.assembleView(conversationId);
      expect(view.summary?.text).toContain('integrated seam summary');
      const found = await rt.lcm!.search('integrated seam');
      expect(found.results.length).toBeGreaterThanOrEqual(1);

      // 端口 close 序（factory :316 lcm 在 harness 之后关）：整体 close 不抛。
      await rt.close();
      closed = true;
    } finally {
      if (!closed) await rt.close();
    }
  });

  it('失败生产者：task terminal error → 零 provenance/零 LCM 行；层健康；close 完成', async () => {
    const fm = makeFauxModels();
    const rt = await openClosurePiDurableRuntime({
      dbPath: dbPathIn(dir, 'seam-failed.sqlite'),
      openMode: 'create',
      ownerId: 'lcm-seam-owner',
      actor: 'lcm-seam-actor',
      models: fm.models,
      settings: { ...PRODUCER_SETTINGS },
      lcm: { projectPath: dir },
    });
    try {
      const ctx: Context = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(fm.faux) } });
      fm.faux.setResponses([fauxAssistantMessage('failed producer turn', { responseId: 'gen-1' })]);
      const submission = await conv.submit(
        { type: 'input', content: 'failure path turn', requestId: 'gen-1' },
        ctx,
      );
      expect((await submission.wait(ctx)).status).toBe('done');

      // 两次可重试 error（maxRetries=1 耗尽）→ task terminal error，永不 placement。
      fm.faux.setResponses([
        fauxAssistantMessage('boom one', {
          stopReason: 'error',
          errorMessage: 'faux: upstream 500',
          responseId: 'r-err-1',
        }),
      ]);
      const taskId = await conv.compact(undefined, ctx);
      // 3s 退避窗内补排第二个 error——重试也失败。
      const firstSettled = await vi.waitFor(
        async () => {
          const rows = await summaryAttempts(rt, String(conv.id));
          expect(rows.length).toBeGreaterThanOrEqual(1);
          return rows[0]!;
        },
        { timeout: 10_000 },
      );
      expect(firstSettled.status).toBe('settled');
      fm.faux.appendResponses([
        fauxAssistantMessage('boom two', {
          stopReason: 'error',
          errorMessage: 'faux: upstream 500',
          responseId: 'r-err-2',
        }),
      ]);

      const settledTask = await rt.harness.waitForTask(taskId, ctx);
      expect(settledTask.state.status).toBe('terminal');
      const outcome = settledTask.state.outcome;
      if (outcome === undefined || (outcome.status !== 'failed' && outcome.status !== 'aborted')) {
        throw new Error(
          `expected terminal failure, got: ${outcome === undefined ? 'undefined' : outcome.status}`,
        );
      }

      // 失败 attempt 保留 paid usage（两次物理请求都已入账），但零 placement/零派生。
      const attempts = await summaryAttempts(rt, String(conv.id));
      expect(attempts.length).toBe(2);
      expect(attempts.every((row) => row.usage_json !== null)).toBe(true);
      expect(attempts.every((row) => row.summary_text_sha256 === null)).toBe(true);
      expect((await provenanceRows(rt, String(conv.id))).length).toBe(0);
      expect(await lcmSummaryNodes(rt)).toEqual([]);
      expect(await lcmEdges(rt)).toEqual([]);

      // 层保持健康：sync 扫描零行不抛（无第二 driver——恢复留给下一次真实生产）。
      const synced = await rt.lcm!.sync();
      expect(synced.scanned).toBe(0);
      expect(synced.nodesWritten).toBe(0);
    } finally {
      await rt.close();
    }
  });

  it('重开幂等：extraSchema 重放零重复；已派生节点不因 sync 重扫翻倍', async () => {
    const dbPath = dbPathIn(dir, 'seam-reopen.sqlite');
    const fm = makeFauxModels();
    const first = await openClosurePiDurableRuntime({
      dbPath,
      openMode: 'create',
      ownerId: 'lcm-seam-owner',
      actor: 'lcm-seam-actor',
      models: fm.models,
      settings: { ...PRODUCER_SETTINGS },
      lcm: { projectPath: dir },
    });
    let conversationId = '';
    try {
      const ctx: Context = BACKGROUND_CONTEXT;
      const conv = await first.harness.root(ctx, { agent: { model: fauxModelRef(fm.faux) } });
      conversationId = String(conv.id);
      fm.faux.setResponses([fauxAssistantMessage('reopen turn', { responseId: 'gen-1' })]);
      const submission = await conv.submit(
        { type: 'input', content: 'reopen baseline', requestId: 'gen-1' },
        ctx,
      );
      expect((await submission.wait(ctx)).status).toBe('done');
      fm.faux.setResponses([
        fauxAssistantMessage('SUMMARY: reopen summary', { responseId: 'r-summary' }),
      ]);
      const taskId = await conv.compact(undefined, ctx);
      const settledTask = await first.harness.waitForTask(taskId, ctx);
      expect(settledTask.state.outcome?.status).toBe('completed');
      await vi.waitFor(
        async () => {
          expect((await lcmSummaryNodes(first)).length).toBe(1);
        },
        { timeout: 10_000 },
      );
    } finally {
      await first.close();
    }

    // 同 db 重开（lcm 仍开；openMode 缺省 existing-only）：extraSchema 幂等；
    // committed 节点不重复。
    const fm2 = makeFauxModels();
    const second = await openClosurePiDurableRuntime({
      dbPath,
      ownerId: 'lcm-seam-owner',
      actor: 'lcm-seam-actor',
      models: fm2.models,
      settings: { ...PRODUCER_SETTINGS },
      lcm: { projectPath: dir },
    });
    try {
      expect((await lcmSummaryNodes(second)).length).toBe(1);
      // integrated 派生不推进 standalone cursor——显式 sync 重扫同一 committed
      // 行时走幂等跳过（written===undefined），零重复零重索引。
      const resync = await second.lcm!.sync();
      expect(resync.scanned).toBe(1);
      expect(resync.nodesWritten).toBe(0);
      expect((await lcmSummaryNodes(second)).length).toBe(1);
      const view = await second.lcm!.assembleView(conversationId);
      expect(view.summary?.text).toContain('reopen summary');
    } finally {
      await second.close();
    }
  });
});
