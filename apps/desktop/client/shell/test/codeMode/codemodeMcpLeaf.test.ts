import { afterAll, describe, expect, it } from 'vitest';
import { runCodeModeScript } from '@closure/pi-runtime-host/runtime/codeMode';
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

// ── M5 负控：MCP leaf 经真实 executeMcpToolCall 三明治（codemode 装配）──
//
// transport 级 loopback 是 M2 已记录证据（test/mcpBinding 49/49，真 stdio）；
// 此处的合成 call() 即 loopback 接缝——结算分类学（ok → confirmed / pre-send-
// reject → failed-no-effect / unknown → claim 保留 / 调用抛出 → binding-throw
// unknown / 异 args → I/O 前拒绝）经 runner 的 dispatchMcpLeaf 组合全链路直证：
// runCodeModeScript → CodeModeLeafRouter（ordinal/occurrence/审计）→
// executeMcpToolCall（begin/dispatch/settle 同事务资格）→ 合成 call()。

const dir = makeTempDir('codemode-mcp-leaf-');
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

/** MCP leaf 播种（顺序：manifest 登记 → 权限 → 真实 recordMcpApproval 锚定批准）。 */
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
    scriptVersion: 'mcp-leaf-1',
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

describe('codemode MCP leaf through real executeMcpToolCall (synthetic call() as loopback seam)', () => {
  it('ok outcome → confirmed：脚本拿到宿主投影 view，audit confirmed dispatched=1', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'ok.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      const outcome = okOutcome(entry);
      const leaf: CodeModeMcpLeaf = { entry, call: async () => outcome };
      const result = await runMcp(db, 'return await tools.echo_tool({ q: "hi" });', leaf);
      expect(result.status).toBe('completed');
      expect(result.resultKind).toBe('value');
      if (outcome.kind !== 'ok') throw new Error('unreachable: fixture outcome must be ok');
      // 脚本可见值 = 宿主投影 view（封闭键集 ok/isError/source/text/media/notes）。
      expect(result.value).toEqual(outcome.view);
      expect((result.value as { source: { serverId: string } }).source.serverId).toBe('loopback');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.name).toBe('echo_tool');
      expect(audits[0]!.status).toBe('confirmed');
      expect(audits[0]!.dispatched).toBe(1);
      const occurrence = db.services.readOccurrence(audits[0]!.occurrence_key);
      expect(occurrence?.status).toBe('confirmed');
      // confirmed 证据合同：宿主判定的 mcp-call 证据（非远端自证）。
      expect(
        readOccurrenceColumn<string>(db, 'evidence_json', audits[0]!.occurrence_key),
      ).toContain('"kind":"mcp-call"');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('pre-send-reject → failed-no-effect：脚本见 failed without effect，occurrence claim 记零派发事实', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'pre-send.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      // cause 合法值 = compile-failed | admission | aborted-before-send（callWrapper 合同）。
      const outcome: McpCallOutcome = {
        kind: 'pre-send-reject',
        cause: 'admission',
        detail: 'owner guard: blocked by policy',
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
      // 预发送拒绝：dispatched 列如实记 0（零外部 I/O 事实不再由 detail 单独携带）。
      expect(audits[0]!.dispatched).toBe(0);
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe(
        'failed-no-effect',
      );
      expect(readOccurrenceColumn<string>(db, 'claim_json', audits[0]!.occurrence_key)).toContain(
        'pre-send-reject',
      );
    } finally {
      await db.close();
    }
  }, 30_000);

  it('unknown outcome → claim 保留；同 run 后续成功调用不清除首个 unknown', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'unknown-then-ok.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      let calls = 0;
      const leaf: CodeModeMcpLeaf = {
        entry,
        call: async () => {
          calls += 1;
          return calls === 1
            ? ({
                kind: 'unknown',
                cause: 'timeout',
                detail: 'loopback timed out',
                dispatched: true,
              } satisfies McpCallOutcome)
            : okOutcome(entry);
        },
      };
      const script =
        'let first = "";\n' +
        'try { await tools.echo_tool({ q: "hi" }); } catch (e) { first = e.message; }\n' +
        'const second = await tools.echo_tool({ q: "hi" });\n' +
        'return { first, ok: second.ok };';
      const result = await runMcp(db, script, leaf);
      // unknown leaf 在场 → run 不冒称 completed（partial，绝不改判）。
      expect(result.status).toBe('partial');
      const value = result.value as { first: string; ok: boolean };
      expect(value.first).toContain('outcome unknown');
      expect(value.ok).toBe(true);
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits.map((row) => `${row.ordinal}:${row.name}:${row.status}`)).toEqual([
        '1:echo_tool:unknown',
        '2:echo_tool:confirmed',
      ]);
      // 第二次成功（新 ordinal 新 occurrence）不触碰首个 unknown 事实。
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe('unknown');
      expect(db.services.readOccurrence(audits[1]!.occurrence_key)?.status).toBe('confirmed');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('call() 抛 AbortError → failExternalLeaf：audit unknown + binding-throw，occurrence 停在 dispatching', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'call-throws.sqlite') });
    try {
      const entry = syntheticEntry();
      seedMcpLeaf(db, entry, { q: 'hi' });
      const leaf: CodeModeMcpLeaf = {
        entry,
        async call() {
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          throw error;
        },
      };
      const result = await runMcp(
        db,
        'try { await tools.echo_tool({ q: "hi" }); return "called"; } catch (e) { return e.message; }',
        leaf,
      );
      expect(result.value).toContain('mcp binding failed');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.status).toBe('unknown');
      expect(audits[0]!.dispatched).toBe(1);
      expect(audits[0]!.detail_json).toContain('binding-throw');
      // occurrence 未结算（dispatching 留待 late/对账面）——不改判未执行。
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)?.status).toBe('dispatching');
      expect(result.status).toBe('partial');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('异 args 调用：批准绑定 {q:"hi"} → {q:"other"} begin 即拒，call() 零调用零 occurrence', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'wrong-args.sqlite') });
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
      // I/O 前拒绝：wrapper 接缝零调用（begin 资格裁决先于 dispatch）。
      expect(calls).toBe(0);
      expect(result.value).toContain('failed without effect');
      expect(result.value).toContain('decision-required');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(1);
      // settleExternalLeaf 的记录形态：failed-no-effect（detail 带 begin 相位与
      // 拒绝码）；dispatched 列如实记 0——begin 拒绝从未到达 call()/外部 I/O，
      // 与「发送后远端零效果」不可互相冒充）。
      expect(audits[0]!.status).toBe('failed-no-effect');
      expect(audits[0]!.dispatched).toBe(0);
      expect(audits[0]!.detail_json).toContain('"phase":"begin"');
      expect(db.services.readOccurrence(audits[0]!.occurrence_key)).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 30_000);
});
