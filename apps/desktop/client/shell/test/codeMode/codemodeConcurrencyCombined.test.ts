import { afterAll, describe, expect, it } from 'vitest';
import { codeModeRunKey, runCodeModeScript } from '@closure/pi-runtime-host/runtime/codeMode';
import type {
  CodeModeLocalTool,
  CodeModeMcpLeaf,
  CodeModeRunResult,
} from '@closure/pi-runtime-host/runtime/codeMode';
import { mcpManifestRevision, recordMcpApproval } from '@closure/pi-runtime-host/mcp/durableBinding';
import { makeRawEnvelope, projectToModelView } from '@closure/pi-runtime-host/mcp/rawEnvelope';
import type { CatalogToolEntry } from '@closure/pi-runtime-host/mcp/catalog';
import type { McpCallOutcome } from '@closure/pi-runtime-host/mcp/callWrapper';
import {
  CODEMODE_TEST_ACTOR,
  CODEMODE_TEST_PROJECT,
  approveToolCall,
  dbPathIn,
  echoTool,
  makeTempDir,
  nextCallId,
  openCodeModeTestDb,
  rmBestEffort,
  seedCodeModeManifests,
  slowEchoTool,
  waitMs,
} from './codeModeFixture';
import type { CodeModeTestDb } from './codeModeFixture';

// ── MR-5 M5 leaf D：合并并发闸（local + external/MCP 同计 maxConcurrent）──
//
// 旧缺陷：tryReserve 只数本地 in-flight——MCP leaf（allocateExternalLeaf）
// 不受 maxConcurrent 约束，多个 MCP 或混合调用可超发。修复后：
// localInFlight + externalInFlight >= maxConcurrent → pre-dispatch 拒绝
// （脚本可见 `codemode limit reached (concurrency): in-flight leaves
// <combined> >= <max>`，audit refused dispatched=0，零 occurrence，零外部 I/O；
// refused occurrence key = `codemode|<runKey>|refused|<n>`）。
//
// 四路直证（真 Worker/WASM + 真 gateway/layer，budgets.maxConcurrent=1）：
// 1. MCP×MCP 重叠（A 挂起持槽 → B 拒）；2. MCP 先持槽 → 本地拒；
// 3. 本地先持槽 → MCP 拒；4. 结算释放后同调用以新 ordinal 重试合法通过。
// 持槽方 A 的 leaf.call 返回由测试稍后 resolve 的 deferred（真在途）；
// 拒绝方 B 故意不播批准——拒绝若未先于 authority 发生会变成
// decision-required 失败而非 concurrency，断言即失败（更强负控）。

const dir = makeTempDir('codemode-conc-combined-');
afterAll(() => rmBestEffort(dir));

// ── 合成 MCP leaf（模式同 codemodeMcpLeaf.test.ts；不跨文件导入）──

const CONCURRENCY_REFUSAL = 'codemode limit reached (concurrency): in-flight leaves 1 >= 1';

function mcpEntry(hostId: string, remoteName: string, fingerprint: string): CatalogToolEntry {
  return {
    hostId,
    remoteName,
    providerSafeName: remoteName,
    description: `synthetic loopback ${remoteName} (transport seam = synthetic call())`,
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    catalogRevision: 3,
    connectionGeneration: 1,
    inputFingerprint: fingerprint,
  };
}

const slowEntry = mcpEntry('mcp:loopback:mcp_slow', 'mcp_slow', 'fp-d1');
const echoMcpEntry = mcpEntry('mcp:loopback:mcp_echo', 'mcp_echo', 'fp-d2');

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

/** 测试侧 deferred leaf：call() 计数 + 挂起在外部闸上（测试稍后放行）。 */
function gatedMcpLeaf(entry: CatalogToolEntry): {
  leaf: CodeModeMcpLeaf;
  release: () => void;
  calls: () => number;
} {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const leaf: CodeModeMcpLeaf = {
    entry,
    call() {
      calls += 1;
      return gate.then(() => okOutcome(entry));
    },
  };
  return { leaf, release, calls: () => calls };
}

/** 即答 leaf（后释放时段的成功 MCP 调用用）。 */
function immediateMcpLeaf(entry: CatalogToolEntry): { leaf: CodeModeMcpLeaf; calls: () => number } {
  let calls = 0;
  const leaf: CodeModeMcpLeaf = {
    entry,
    call() {
      calls += 1;
      return Promise.resolve(okOutcome(entry));
    },
  };
  return { leaf, calls: () => calls };
}

// ── 播种（manifest → 最终权限全量覆写 → 批准最后：setAuthority bump basisEpoch）──

function registerMcpManifests(db: CodeModeTestDb, entries: readonly CatalogToolEntry[]): void {
  for (const entry of entries) {
    db.services.authority.registerToolManifest({
      toolId: entry.hostId,
      revision: mcpManifestRevision(entry.catalogRevision),
      requiresConfirmation: true,
    });
  }
}

function setSessionPermissions(db: CodeModeTestDb, permissions: readonly string[]): void {
  db.services.authority.setAuthority({
    scope: 'session',
    scopeId: db.sessionId,
    actor: CODEMODE_TEST_ACTOR,
    projectPath: CODEMODE_TEST_PROJECT,
    permissions: [...permissions],
  });
}

function approveMcp(db: CodeModeTestDb, hostId: string, params: Record<string, unknown>): void {
  recordMcpApproval(db.services.authority, {
    sessionId: db.sessionId,
    actor: CODEMODE_TEST_ACTOR,
    hostId,
    params,
  });
}

// ── 运行编排 ──

interface RunLeavesOptions {
  readonly mcpLeaves?: readonly CodeModeMcpLeaf[];
  readonly localTools?: readonly CodeModeLocalTool[];
}

function startRun(
  db: CodeModeTestDb,
  script: string,
  options: RunLeavesOptions,
): { runKey: string; done: Promise<CodeModeRunResult> } {
  const callId = nextCallId();
  const runKey = codeModeRunKey(db.sessionId, callId);
  const done = runCodeModeScript({
    services: db.services,
    layer: db.layer,
    authority: db.services.authority,
    conversationId: db.sessionId,
    callId,
    projectPath: CODEMODE_TEST_PROJECT,
    actor: CODEMODE_TEST_ACTOR,
    script,
    scriptVersion: 'leafd-1',
    ...(options.mcpLeaves === undefined ? {} : { mcpLeaves: [...options.mcpLeaves] }),
    ...(options.localTools === undefined ? {} : { localTools: [...options.localTools] }),
    budgets: { maxConcurrent: 1, wallMs: 60_000 },
  });
  return { runKey, done };
}

/** 挂起型运行：轮询就绪条件（审计行实时落库）→ 放行 deferred → await run。 */
async function runGatedRelease(
  db: CodeModeTestDb,
  script: string,
  options: RunLeavesOptions & {
    readonly release: () => void;
    readonly ready: (runKey: string) => boolean;
    readonly readyWhat: string;
  },
): Promise<CodeModeRunResult> {
  const { runKey, done } = startRun(db, script, options);
  try {
    const deadline = Date.now() + 15_000;
    while (!options.ready(runKey)) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${options.readyWhat}`);
      await waitMs(25);
    }
  } catch (error) {
    options.release();
    await done.catch(() => undefined);
    throw error;
  }
  options.release();
  return done;
}

function refusedRowOf(db: CodeModeTestDb, runKey: string) {
  const refused = db.layer.listLeafAudits(runKey).filter((row) => row.status === 'refused');
  expect(refused).toHaveLength(1);
  return refused[0]!;
}

describe('codemode combined concurrency gate: local + MCP in-flight under maxConcurrent=1 (real worker + gateway)', () => {
  it('MCP-only overlap: pending MCP leaf holds the slot; second MCP call refused pre-dispatch with zero external I/O', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'mcp-overlap.sqlite') });
    try {
      registerMcpManifests(db, [slowEntry]);
      setSessionPermissions(db, [`tool:${slowEntry.hostId}`]);
      approveMcp(db, slowEntry.hostId, { q: 'a' }); // B 的 {q:"b"} 故意不批准：拒绝必须先于 authority
      const gated = gatedMcpLeaf(slowEntry);
      const script = [
        'const em = (e) => (e && e.message ? e.message : String(e));',
        'const p1 = tools.mcp_slow({ q: "a" });',
        'let refused = "";',
        'try { await tools.mcp_slow({ q: "b" }); refused = "not-refused"; } catch (e) { refused = em(e); }',
        'const r1 = await p1;',
        'return { refused, okA: r1.ok };',
      ].join('\n');
      const result = await runGatedRelease(db, script, {
        mcpLeaves: [gated.leaf],
        release: gated.release,
        readyWhat: 'B refusal observable while A pending',
        ready: (runKey) =>
          db.layer.listLeafAudits(runKey).some((row) => row.status === 'refused') &&
          gated.calls() >= 1,
      });
      expect(result.status).toBe('completed');
      expect(result.resultKind).toBe('value');
      const value = result.value as { refused: string; okA: boolean };
      expect(value.refused).toContain('concurrency');
      expect(value.refused).toContain(CONCURRENCY_REFUSAL);
      expect(value.okA).toBe(true);
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(2);
      const aRow = audits.find((row) => row.ordinal === 1);
      const bRow = audits.find((row) => row.ordinal === 2);
      expect(aRow?.name).toBe('mcp_slow');
      expect(aRow?.status).toBe('confirmed');
      expect(aRow?.dispatched).toBe(1);
      expect(bRow?.name).toBe('mcp_slow');
      expect(bRow?.status).toBe('refused');
      expect(bRow?.dispatched).toBe(0);
      expect(bRow?.detail_json).toContain('"reason":"concurrency"');
      expect(bRow?.detail_json).toContain('in-flight leaves 1 >= 1');
      // refused occurrence key 形态 + 零原生 occurrence（未 begin）。
      expect(bRow?.occurrence_key).toBe(`codemode|${result.runKey}|refused|${bRow?.ordinal}`);
      expect(db.services.readOccurrence(bRow!.occurrence_key)).toBeUndefined();
      expect(db.services.readOccurrence(aRow!.occurrence_key)?.status).toBe('confirmed');
      // B 未达 leaf.call：外部 I/O 恰一次（A）。
      expect(gated.calls()).toBe(1);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('mixed MCP-first: pending MCP leaf holds the combined slot; local echo refused with zero executions, succeeds after release', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'mixed-mcp-first.sqlite') });
    const echo = echoTool();
    try {
      seedCodeModeManifests(db, [echo]);
      registerMcpManifests(db, [slowEntry]);
      setSessionPermissions(db, [
        `tool:${slowEntry.hostId}`,
        `tool:${echo.toolId}`,
        'tool:codemode.store',
        'tool:codemode.load',
      ]);
      approveToolCall(db, echo.toolId, { x: 2 }); // 被拒的 {x:1} 故意不批准
      approveMcp(db, slowEntry.hostId, { q: 'a' }); // 最后记录（setAuthority bump basisEpoch）
      const gated = gatedMcpLeaf(slowEntry);
      const script = [
        'const em = (e) => (e && e.message ? e.message : String(e));',
        'const p1 = tools.mcp_slow({ q: "a" });',
        'let refused = "";',
        'try { await tools.echo({ x: 1 }); refused = "not-refused"; } catch (e) { refused = em(e); }',
        'const r1 = await p1;',
        'let after = "";',
        'try { const v = await tools.echo({ x: 2 }); after = "ok:" + v.n; } catch (e) { after = "err:" + em(e); }',
        'return { refused, okA: r1.ok, after };',
      ].join('\n');
      const result = await runGatedRelease(db, script, {
        mcpLeaves: [gated.leaf],
        localTools: [echo],
        release: gated.release,
        readyWhat: 'local echo refusal observable while MCP leaf pending',
        ready: (runKey) =>
          db.layer.listLeafAudits(runKey).some((row) => row.status === 'refused') &&
          gated.calls() >= 1,
      });
      expect(result.status).toBe('completed');
      const value = result.value as { refused: string; okA: boolean; after: string };
      expect(value.refused).toContain('concurrency');
      expect(value.refused).toContain(CONCURRENCY_REFUSAL);
      expect(value.okA).toBe(true);
      // 释放后本地调用合法通过（且是 echo 的首次真实执行）。
      expect(value.after).toBe('ok:1');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(3);
      const mcpRow = audits.find((row) => row.ordinal === 1);
      expect(mcpRow?.name).toBe('mcp_slow');
      expect(mcpRow?.status).toBe('confirmed');
      expect(mcpRow?.dispatched).toBe(1);
      const refused = refusedRowOf(db, result.runKey);
      expect(refused.name).toBe('echo');
      expect(refused.ordinal).toBe(2);
      expect(refused.dispatched).toBe(0);
      expect(refused.detail_json).toContain('"reason":"concurrency"');
      expect(refused.occurrence_key).toBe(`codemode|${result.runKey}|refused|${refused.ordinal}`);
      expect(db.services.readOccurrence(refused.occurrence_key)).toBeUndefined();
      const echoRow = audits.find((row) => row.ordinal === 3);
      expect(echoRow?.name).toBe('echo');
      expect(echoRow?.status).toBe('confirmed');
      expect(echoRow?.dispatched).toBe(1);
      // 被拒调用零执行：echo 全程恰执行一次（释放后的那次）。
      expect(echo.executions()).toBe(1);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('mixed local-first: pending local slow_echo holds the slot; MCP call refused with zero call() invocations, succeeds after release', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'mixed-local-first.sqlite') });
    const slow = slowEchoTool(400);
    const mcp = immediateMcpLeaf(echoMcpEntry);
    try {
      seedCodeModeManifests(db, [slow]);
      registerMcpManifests(db, [echoMcpEntry]);
      setSessionPermissions(db, [
        `tool:${echoMcpEntry.hostId}`,
        `tool:${slow.toolId}`,
        'tool:codemode.store',
        'tool:codemode.load',
      ]);
      approveToolCall(db, slow.toolId, { i: 1 });
      approveMcp(db, echoMcpEntry.hostId, { q: 'c' }); // 被拒的 {q:"b"} 故意不批准
      const script = [
        'const em = (e) => (e && e.message ? e.message : String(e));',
        'const a = tools.slow_echo({ i: 1 });',
        'let refused = "";',
        'try { await tools.mcp_echo({ q: "b" }); refused = "not-refused"; } catch (e) { refused = em(e); }',
        'const valA = await a;',
        'let after = "";',
        'try { const v = await tools.mcp_echo({ q: "c" }); after = "ok:" + v.ok; } catch (e) { after = "err:" + em(e); }',
        'return { refused, nA: valA.n, after };',
      ].join('\n');
      const result = await startRun(db, script, { mcpLeaves: [mcp.leaf], localTools: [slow] }).done;
      expect(result.status).toBe('completed');
      const value = result.value as { refused: string; nA: number; after: string };
      expect(value.refused).toContain('concurrency');
      expect(value.refused).toContain(CONCURRENCY_REFUSAL);
      expect(value.nA).toBe(1);
      // 释放后 MCP 调用合法通过并确认。
      expect(value.after).toBe('ok:true');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(3);
      const slowRow = audits.find((row) => row.ordinal === 1);
      expect(slowRow?.name).toBe('slow_echo');
      expect(slowRow?.status).toBe('confirmed');
      expect(slowRow?.dispatched).toBe(1);
      const refused = refusedRowOf(db, result.runKey);
      expect(refused.name).toBe('mcp_echo');
      expect(refused.ordinal).toBe(2);
      expect(refused.dispatched).toBe(0);
      expect(refused.detail_json).toContain('"reason":"concurrency"');
      expect(refused.occurrence_key).toBe(`codemode|${result.runKey}|refused|${refused.ordinal}`);
      expect(db.services.readOccurrence(refused.occurrence_key)).toBeUndefined();
      const mcpRow = audits.find((row) => row.ordinal === 3);
      expect(mcpRow?.name).toBe('mcp_echo');
      expect(mcpRow?.status).toBe('confirmed');
      expect(mcpRow?.dispatched).toBe(1);
      expect(db.services.readOccurrence(mcpRow!.occurrence_key)?.status).toBe('confirmed');
      // 被拒调用零外部 I/O：leaf.call 恰一次（释放后的那次）；本地恰执行一次。
      expect(mcp.calls()).toBe(1);
      expect(slow.executions()).toBe(1);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('release-then-admit: after settlement frees the slot, the refused MCP call retried as a new ordinal passes and confirms', async () => {
    const db = openCodeModeTestDb({ dbPath: dbPathIn(dir, 'release-admit.sqlite') });
    try {
      registerMcpManifests(db, [slowEntry]);
      setSessionPermissions(db, [`tool:${slowEntry.hostId}`]);
      approveMcp(db, slowEntry.hostId, { q: 'a' });
      approveMcp(db, slowEntry.hostId, { q: 'b' }); // 重试会真正到达 authority，须批准
      const gated = gatedMcpLeaf(slowEntry);
      const script = [
        'const em = (e) => (e && e.message ? e.message : String(e));',
        'const p1 = tools.mcp_slow({ q: "a" });',
        'let refused = "";',
        'try { await tools.mcp_slow({ q: "b" }); refused = "not-refused"; } catch (e) { refused = em(e); }',
        'const r1 = await p1;',
        'let retry = "";',
        'try { const v = await tools.mcp_slow({ q: "b" }); retry = "ok:" + v.ok; } catch (e) { retry = "err:" + em(e); }',
        'return { refused, okA: r1.ok, retry };',
      ].join('\n');
      const result = await runGatedRelease(db, script, {
        mcpLeaves: [gated.leaf],
        release: gated.release,
        readyWhat: 'initial refusal observable while first MCP leaf pending',
        ready: (runKey) =>
          db.layer.listLeafAudits(runKey).some((row) => row.status === 'refused') &&
          gated.calls() >= 1,
      });
      expect(result.status).toBe('completed');
      const value = result.value as { refused: string; okA: boolean; retry: string };
      expect(value.refused).toContain(CONCURRENCY_REFUSAL);
      expect(value.okA).toBe(true);
      // 同 args 重试以新 ordinal 合法通过（闸在释放后放行，非永久封锁）。
      expect(value.retry).toBe('ok:true');
      const audits = db.layer.listLeafAudits(result.runKey);
      expect(audits).toHaveLength(3);
      expect(audits.map((row) => `${row.ordinal}:${row.name}:${row.status}`)).toEqual([
        '1:mcp_slow:confirmed',
        '2:mcp_slow:refused',
        '3:mcp_slow:confirmed',
      ]);
      const refused = audits.find((row) => row.ordinal === 2)!;
      expect(refused.dispatched).toBe(0);
      expect(db.services.readOccurrence(refused.occurrence_key)).toBeUndefined();
      const retryRow = audits.find((row) => row.ordinal === 3)!;
      expect(retryRow.dispatched).toBe(1);
      expect(retryRow.occurrence_key).not.toBe(refused.occurrence_key);
      expect(db.services.readOccurrence(retryRow.occurrence_key)?.status).toBe('confirmed');
      expect(gated.calls()).toBe(2); // A + 重试；被拒的首次尝试零外部 I/O
    } finally {
      await db.close();
    }
  }, 60_000);
});
