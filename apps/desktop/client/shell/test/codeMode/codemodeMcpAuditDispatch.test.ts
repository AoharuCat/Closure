import { afterAll, describe, expect, it } from 'vitest';
import {
  CodeModeLeafRouter,
  resolveCodeModeBudgets,
  runCodeModeScript,
} from '@closure/pi-runtime-host/runtime/codeMode';
import type { CodeModeMcpLeaf, CodeModeRunResult } from '@closure/pi-runtime-host/runtime/codeMode';
import { mcpManifestRevision, recordMcpApproval } from '@closure/pi-runtime-host/mcp/durableBinding';
import { makeRawEnvelope, projectToModelView } from '@closure/pi-runtime-host/mcp/rawEnvelope';
import type { CatalogToolEntry } from '@closure/pi-runtime-host/mcp/catalog';
import type { McpCallOutcome } from '@closure/pi-runtime-host/mcp/callWrapper';
import {
  CODEMODE_TEST_ACTOR,
  CODEMODE_TEST_PROJECT,
  dbPathIn,
  makeTempDir,
  nextCallId,
  openCodeModeTestDb,
  rmBestEffort,
} from './codeModeFixture';
import type { CodeModeTestDb } from './codeModeFixture';

// ── M5 负控：MCP audit dispatched 事实契约（调用方显式位，router 原样落账）──
//
// settleExternalLeaf 的 outcome.dispatched 是调用方按真实 binding 事实显式
// 给出的位，router 不再从 status 反推（`status !== 'reused'` 推断已删）：
// 同一 failed-no-effect 可来自 begin 拒绝（从未发送）或发送后远端零效果回执
// ——两者不可互相冒充。本文件全链路直证四条 runner 映射 + router 级原样
// 记录（reused 分支 runner 走不到——每次调用 ordinal 必新，故 router 单证）：
//   begin 拒绝 → failed-no-effect dispatched=0（phase=begin，零 occurrence）
//   pre-send-reject → failed-no-effect dispatched=0（outcome 自带 dispatched:false）
//   ok → confirmed dispatched=1（宿主 mcp-call 证据）
//   unknown（发送后）→ unknown dispatched=1（claim 保留，run 不冒称 completed）
//   reused（router 单证）→ dispatched=0（零新派发）+ confirmed 直连 dispatched=1

const dir = makeTempDir('codemode-mcp-audit-dispatch-');
afterAll(() => rmBestEffort(dir));

const HOST_ID = 'mcp:loopback:echo_tool';

/** 合成 catalog 条目（字段按 main/mcp/catalog.ts CatalogToolEntry 合同）。 */
function syntheticEntry(): CatalogToolEntry {
  return {
    hostId: HOST_ID,
    remoteName: 'echo_tool',
    providerSafeName: 'echo_tool',
    description: 'synthetic loopback echo tool (transport seam = synthetic call())',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    catalogRevision: 3,
    connectionGeneration: 1,
    inputFingerprint: 'fp-b1',
  };
}

/** ok outcome：真 makeRawEnvelope + 真 projectToModelView（宿主投影函数，合成输入）。 */
function okOutcome(entry: CatalogToolEntry): McpCallOutcome {
  const envelope = makeRawEnvelope(
    {
      namespace: 'mcp',
      projectPath: CODEMODE_TEST_PROJECT,
      serverId: 'loopback',
      connectionGeneration: entry.connectionGeneration,
      tool: { remoteName: entry.remoteName, hostId: entry.hostId },
      revisions: {
        config: 'cfg-1',
        catalog: entry.catalogRevision,
        schemaInputFingerprint: entry.inputFingerprint,
      },
      receivedAt: Date.now(),
    },
    { content: [{ type: 'text', text: 'loopback echo: hi' }] },
  );
  return {
    kind: 'ok',
    envelope,
    view: projectToModelView(envelope, true),
    validation: { mode: 'no-output-schema' },
    dispatched: true,
  };
}

/** MCP leaf 播种（顺序 load-bearing：manifest → 权限 → 真实 recordMcpApproval 锚定批准最后）。 */
function seedMcpLeaf(
  db: CodeModeTestDb,
  entry: CatalogToolEntry,
  approvedParams: Record<string, unknown>,
): void {
  db.services.authority.registerToolManifest({
    toolId: entry.hostId,
    revision: mcpManifestRevision(entry.catalogRevision),
    requiresConfirmation: true,
  });
  db.services.authority.setAuthority({
    scope: 'session',
    scopeId: db.sessionId,
    actor: CODEMODE_TEST_ACTOR,
    projectPath: CODEMODE_TEST_PROJECT,
    permissions: [`tool:${entry.hostId}`],
  });
  recordMcpApproval(db.services.authority, {
    sessionId: db.sessionId,
    actor: CODEMODE_TEST_ACTOR,
    hostId: entry.hostId,
    params: approvedParams,
  });
}

function runMcp(
  db: CodeModeTestDb,
  script: string,
  leaf: CodeModeMcpLeaf,
): Promise<CodeModeRunResult> {
  return runCodeModeScript({
    services: db.services,
    layer: db.layer,
    authority: db.services.authority,
    conversationId: db.sessionId,
    callId: nextCallId(),
    projectPath: CODEMODE_TEST_PROJECT,
    actor: CODEMODE_TEST_ACTOR,
    script,
    scriptVersion: 'leafe-1',
    mcpLeaves: [leaf],
  });
}

function readOccurrenceColumn<T>(
  db: CodeModeTestDb,
  column: 'claim_json' | 'evidence_json',
  occurrenceKey: string,
): T | null {
  return (
    db.adapter.transactionSync((tx) =>
      tx.getSync<{ value: T | null }>(
        `SELECT ${column} AS value FROM closure_pi_occurrences WHERE occurrence_key = ?`,
        occurrenceKey,
      ),
    )?.value ?? null
  );
}

describe('codemode MCP audit dispatched fact (caller-supplied bit recorded verbatim)', () => {
  it('begin 拒绝（批准锚 {q:"hi"}，脚本调 {q:"other"}）→ failed-no-effect dispatched=0，phase=begin，零 occurrence，call() 零调用', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'begin-refusal.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      let calls = 0;
      const leaf: CodeModeMcpLeaf = {
        entry,
        call: async () => {
          calls += 1;
          return okOutcome(entry);
        },
      };
      const result = await runMcp(
        db,
        'try { await tools.echo_tool({ q: "other" }); return "called"; } catch (e) { return e.message; }',
        leaf,
      );
      // begin 资格裁决先于 dispatch：wrapper 接缝零调用（从未到达外部 I/O）。
      expect(calls).toBe(0);
      expect(result.value).toContain('decision-required');
      expect(result.value).toContain('failed without effect');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('failed-no-effect');
      // 从未发送 → dispatched 列 0；与「发送后远端零效果」不可互相冒充。
      expect(audits[0]!.dispatched).toBe(0);
      expect(audits[0]!.detail_json).toContain('"phase":"begin"');
      // begin 拒绝不建 occurrence：native 面零行。
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)).toBeUndefined();
      // 无泄漏：整 run 仅此一行审计、仅此一终态。
      expect(audits.map((row) => row.status)).toEqual(['failed-no-effect']);
      expect(result.status).toBe('completed');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('pre-send-reject → failed-no-effect dispatched=0（outcome 自带 dispatched:false），occurrence failed-no-effect，脚本见 failed without effect', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'pre-send.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      // cause 合法值 = compile-failed | admission | aborted-before-send（callWrapper 合同）。
      const outcome: McpCallOutcome = {
        kind: 'pre-send-reject',
        cause: 'admission',
        detail: 'owner guard: blocked by policy before send',
        dispatched: false,
      };
      let calls = 0;
      const leaf: CodeModeMcpLeaf = {
        entry,
        call: async () => {
          calls += 1;
          return outcome;
        },
      };
      const result = await runMcp(
        db,
        'try { await tools.echo_tool({ q: "hi" }); return "called"; } catch (e) { return e.message; }',
        leaf,
      );
      expect(result.value).toContain('failed without effect');
      expect(calls).toBe(1); // wrapper 接缝被调用；零派发事实 = outcome.dispatched:false
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('failed-no-effect');
      // runner 直传 outcome 事实（pre-send-reject 自带 false），router 原样落账 0。
      expect(audits[0]!.dispatched).toBe(0);
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe(
        'failed-no-effect',
      );
      expect(readOccurrenceColumn<string>(db, 'claim_json', audits[0]!.occurrence_key)).toContain(
        'pre-send-reject',
      );
      // 无泄漏：仅此一行审计、仅此一终态。
      expect(audits.map((row) => row.status)).toEqual(['failed-no-effect']);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('ok → confirmed dispatched=1，occurrence confirmed 证据 kind mcp-call', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'confirmed.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      const outcome = okOutcome(entry);
      const leaf: CodeModeMcpLeaf = { entry, call: async () => outcome };
      const result = await runMcp(db, 'return await tools.echo_tool({ q: "hi" });', leaf);
      expect(result.status).toBe('completed');
      expect(result.resultKind).toBe('value');
      if (outcome.kind !== 'ok') throw new Error('unreachable: fixture outcome must be ok');
      // 脚本可见值 = 宿主投影 view（封闭键集）。
      expect(result.value).toEqual(outcome.view);
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('confirmed');
      // 已发送并拿到回执 → dispatched 列 1（runner 映射 outcome.kind !== 'pre-send-reject'）。
      expect(audits[0]!.dispatched).toBe(1);
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe('confirmed');
      // confirmed 证据合同：宿主判定的 mcp-call 证据（非远端自证）。
      expect(
        readOccurrenceColumn<string>(db, 'evidence_json', audits[0]!.occurrence_key),
      ).toContain('"kind":"mcp-call"');
      // 无泄漏：仅此一行审计、仅此一终态。
      expect(audits.map((row) => row.status)).toEqual(['confirmed']);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('unknown（发送后 timeout）→ audit unknown dispatched=1，occurrence unknown 保留，standalone run partial', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'unknown.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      const outcome: McpCallOutcome = {
        kind: 'unknown',
        cause: 'timeout',
        detail: 'loopback timed out after send',
        dispatched: true,
      };
      const leaf: CodeModeMcpLeaf = { entry, call: async () => outcome };
      const result = await runMcp(
        db,
        'try { await tools.echo_tool({ q: "hi" }); return "called"; } catch (e) { return e.message; }',
        leaf,
      );
      // unknown leaf 在场 → run 不冒称 completed（partial，绝不改判）。
      expect(result.status).toBe('partial');
      expect(result.value).toContain('outcome unknown');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('unknown');
      // binding 语义：unknown 一律 post-send → runner 显式传 true，router 落账 1。
      expect(audits[0]!.dispatched).toBe(1);
      // unknown claim 保留（native occurrence 停在 unknown）。
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe('unknown');
      expect(result.partial?.unknownLeaves).toHaveLength(1);
      // 无泄漏：仅此一行审计、仅此一终态。
      expect(audits.map((row) => row.status)).toEqual(['unknown']);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('router 级单证：reused settle → dispatched=0 + reused 回包；直连 confirmed settle dispatched=1（同 run 两值原样落账）', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'router-unit.sqlite') });
    try {
      const router = new CodeModeLeafRouter({
        services: db.services,
        layer: db.layer,
        sessionId: db.sessionId,
        runKey: 'rk-leafE-1',
        bindingDigest: 'bd-leafE-1',
        budgets: resolveCodeModeBudgets(),
      });
      // reused 分支 runner 端到端走不到（每次调用 ordinal 必新）；router 面直证：
      // 调用方显式 dispatched:false（reused = 零新派发）→ 列 0，回包 ok+reused。
      const reusedReservation = router.allocateExternalLeaf('tool', 'echo_tool', { q: 'hi' });
      if ('ok' in reusedReservation) throw new Error('unreachable: reserve must succeed');
      const reusedReply = router.settleExternalLeaf(reusedReservation, {
        status: 'reused',
        dispatched: false,
        result: { echo: 'hi' },
        detail: { reusedOccurrence: reusedReservation.occurrenceKey },
      });
      expect(reusedReply.ok).toBe(true);
      if (!reusedReply.ok) throw new Error('unreachable');
      expect(reusedReply.reused).toBe(true);
      expect(reusedReply.value).toEqual({ echo: 'hi' });

      // 同 router 第二 leaf：confirmed 直连 dispatched:true → 列 1——证明 router
      // 对两个值都原样记录调用方位，绝不从 status 反推。
      const confirmedReservation = router.allocateExternalLeaf('tool', 'echo_tool', { q: 'hi' });
      if ('ok' in confirmedReservation) throw new Error('unreachable: reserve must succeed');
      const confirmedReply = router.settleExternalLeaf(confirmedReservation, {
        status: 'confirmed',
        dispatched: true,
        result: { ok: true },
        detail: { outcomeKind: 'ok' },
      });
      expect(confirmedReply.ok).toBe(true);
      if (!confirmedReply.ok) throw new Error('unreachable');
      expect(confirmedReply.reused).toBe(false);

      const audits = db.layer.listLeafAudits('rk-leafE-1');
      expect(audits).toHaveLength(2);
      expect(audits[0]!.name).toBe('echo_tool');
      expect(audits[0]!.status).toBe('reused');
      expect(audits[0]!.dispatched).toBe(0);
      expect(audits[0]!.result_json).toBe('{"echo":"hi"}');
      expect(audits[0]!.detail_json).toContain('reusedOccurrence');
      expect(audits[1]!.status).toBe('confirmed');
      expect(audits[1]!.dispatched).toBe(1);
      // 无泄漏：仅两行，ordinal 连续，终态各就各位。
      expect(audits.map((row) => `${row.ordinal}:${row.status}:${row.dispatched}`)).toEqual([
        '1:reused:0',
        '2:confirmed:1',
      ]);
    } finally {
      await db.close();
    }
  }, 30_000);
});
