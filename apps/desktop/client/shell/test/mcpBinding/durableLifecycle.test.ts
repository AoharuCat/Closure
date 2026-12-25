// ── MR-2 M2_BINDING：Durable 生命周期绑定（E01/E05/E14 服务面）──
//
// 真实链路：openClosurePiDurableRuntime（真 SQLite/authority/gateway）+
// stdio fixture server（真子进程 JSON-RPC）+ McpProjectService 全编排。
// 验证：connect 登记（catalog/manifest/extension）；每次调用准入闸门
// （authority-missing / decision-required / cancelled / stale-decision 负控）；
// 确认后 confirmed + evidence；occurrence 幂等 reused 零新 I/O；args 漂移
// typed conflict；disconnect/reconnect 失效联动；close 收割。
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { LeafOccurrenceConflictError } from '../../main/runtime/piDurable';
import { McpCatalogError } from '@closure/pi-runtime-host/mcp/catalog';
import type { CatalogToolEntry } from '@closure/pi-runtime-host/mcp/catalog';
import {
  BINDING_ACTOR,
  countServerToolCalls,
  dbPathIn,
  makeService,
  makeTempDir,
  narrowOutcome,
  openBindingRuntime,
  projectMcpJson,
  readLifecycleEvents,
  rmBestEffort,
  stdioServerEntry,
  waitForPidExit,
} from './bindingFixture';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { McpProjectService } from '@closure/pi-runtime-host/mcp/service';

const SERVER_ID = 'echo-srv';
const SESSION = 'sess-lifecycle';

let root: string;
let projectDir: string;
let lifecycleLog: string;
let runtime: ClosurePiDurableRuntime;
let service: McpProjectService;
let echoEntry: CatalogToolEntry;
let childPid: number | undefined;

beforeAll(async () => {
  root = makeTempDir('mr2-bind-lifecycle-');
  projectDir = path.join(root, 'project');
  lifecycleLog = path.join(root, 'lifecycle.log');
  runtime = await openBindingRuntime({ dbPath: dbPathIn(root), projectPath: projectDir });
  const assembled = makeService({
    runtime,
    projectPath: projectDir,
    credentialRootDir: path.join(root, 'creds'),
  });
  service = assembled.service;
  service.loadConfig(
    projectMcpJson({
      [SERVER_ID]: stdioServerEntry({ lifecycleLog }),
    }),
  );
  const connected = await service.connectServer(SERVER_ID);
  echoEntry = connected.entries.find((e) => e.remoteName === 'echo')!;
  childPid = connected.status.childPid;
  expect(echoEntry).toBeDefined();
}, 60_000);

afterAll(async () => {
  try {
    await service.close();
  } catch {
    // close 幂等/尽力而为。
  }
  try {
    await runtime.close();
  } catch {
    // owner lease 释放尽力而为。
  }
  rmBestEffort(root);
});

async function call(args: Record<string, unknown>, occurrenceKey: string) {
  return service.callTool({ sessionId: SESSION, occurrenceKey, hostId: echoEntry.hostId, args });
}

/** 指定 session 的调用（重连后新 session 等场景）。 */
async function callTool(sessionId: string, args: Record<string, unknown>, occurrenceKey: string) {
  return service.callTool({ sessionId, occurrenceKey, hostId: echoEntry.hostId, args });
}

describe('MR-2 M2_BINDING durable lifecycle (stdio → real runtime)', () => {
  test('connect 登记 catalog 条目 + manifest revision + extension（E01）', () => {
    expect(echoEntry.hostId.startsWith(`mcp:${SERVER_ID}:`)).toBe(true);
    expect(echoEntry.catalogRevision).toBeGreaterThanOrEqual(0);
    const status = service.serverStatus(SERVER_ID);
    expect(status?.state).toBe('connected');
    expect(status?.childPid).toBeDefined();
    // 列表里包含完整工具面（unicode 长名工具在内）。
    const names = service.listEntries(SERVER_ID).map((e) => e.remoteName);
    expect(names).toContain('echo');
    expect(names.some((n) => n.startsWith('无schema工具'))).toBe(true);
  });

  test('未建 session authority：调用拒绝 authority-missing，零派发', async () => {
    const bound = await call({ text: 'pre-authority' }, 'occ-no-authority');
    expect(bound.occurrenceStatus).toBe('started');
    expect(bound.refusal?.code).toBe('authority-missing');
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(0);
    expect(runtime.services.readOccurrence('occ-no-authority')).toBeUndefined();
  });

  test('无批准决定：decision-required fail closed，零派发', async () => {
    service.ensureSessionAuthority(SESSION);
    const bound = await call({ text: 'unapproved' }, 'occ-unapproved');
    expect(bound.refusal?.code).toBe('decision-required');
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(0);
    expect(runtime.services.readOccurrence('occ-unapproved')).toBeUndefined();
  });

  test('批准 → confirmed 结算 + mcp-call 证据 + 恰一次服务端派发', async () => {
    const args = { text: 'hello binding' };
    const approval = service.approveToolCall({
      sessionId: SESSION,
      hostId: echoEntry.hostId,
      params: args,
    });
    expect(approval.decisionId).toBeTruthy();
    expect(approval.payloadHash).toBeTruthy();

    const bound = await call(args, 'occ-ok-1');
    expect(bound.occurrenceStatus).toBe('started');
    expect(bound.settlement).toBe('confirmed');
    expect(bound.outcome?.kind).toBe('ok');
    const okOutcome = narrowOutcome(bound.outcome, 'ok');
    // view.text 是显式兼容投影：来源前缀 + 文本 + structured 注记块（不是裸 text）。
    expect(okOutcome.view.text).toContain('echo: hello binding');
    expect(okOutcome.view.ok).toBe(true);

    const row = runtime.services.readOccurrence('occ-ok-1');
    expect(row?.status).toBe('confirmed');
    const stored = JSON.parse(row?.result_json ?? 'null') as { ok?: boolean; text?: string };
    expect(stored.ok).toBe(true);
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(1);
  });

  test('同 occurrenceKey 同参数 → reused 幂等（零新 I/O，无新结算）', async () => {
    const bound = await call({ text: 'hello binding' }, 'occ-ok-1');
    expect(bound.occurrenceStatus).toBe('reused');
    expect(bound.settlement).toBeUndefined();
    expect(bound.outcome).toBeUndefined();
    expect(bound.reusedResult).toBeDefined();
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(1); // 仍是 1
  });

  test('同 occurrenceKey 参数漂移 → typed args-mismatch conflict', async () => {
    // beginLeafOccurrence 契约：完整资格裁决先于去重。漂移参数先取得自己的有效
    // 决定（资格通过），dedupe 才会在同 key 不同参上抛 typed conflict。
    const changed = { text: 'CHANGED' };
    service.approveToolCall({ sessionId: SESSION, hostId: echoEntry.hostId, params: changed });
    await expect(call(changed, 'occ-ok-1')).rejects.toBeInstanceOf(LeafOccurrenceConflictError);
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(1);
  });

  test('新 occurrenceKey + 已批 payload → 决定覆盖 payload，再次 confirmed', async () => {
    const args = { text: 'hello binding' };
    const bound = await call(args, 'occ-ok-2');
    expect(bound.occurrenceStatus).toBe('started');
    expect(bound.settlement).toBe('confirmed');
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(2);
  });

  test('会话取消后：conversation-cancelled 拒绝（零派发）', async () => {
    service.cancelSession(SESSION);
    const bound = await call({ text: 'after-cancel' }, 'occ-cancelled');
    expect(bound.refusal?.code).toBe('conversation-cancelled');
    expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(2);
    expect(runtime.services.readOccurrence('occ-cancelled')).toBeUndefined();
  });

  test('disconnectServer：条目/决定/权限失效，后续调用 unknown-tool fail closed', async () => {
    await service.disconnectServer(SERVER_ID, 'test-explicit');
    expect(service.listEntries(SERVER_ID)).toEqual([]);
    await expect(call({ text: 'post-disconnect' }, 'occ-post-dc')).rejects.toBeInstanceOf(
      McpCatalogError,
    );
  });

  test('重连 → 新 generation，重新确认后可调用（reconnect 不复用旧批准）', async () => {
    const previousGeneration = service.serverStatus(SERVER_ID)?.connectionGeneration ?? 0;
    // disconnect 已把 server 状态整体摘除：重连必须显式 connectServer（配置仍在）。
    await service.connectServer(SERVER_ID);
    // 重连后 catalog 重建：以重连后的条目为准重新解析 echo。
    echoEntry = service.listEntries(SERVER_ID).find((e) => e.remoteName === 'echo')!;
    // 旧 SESSION 已被 cancelSession 永久取消（取消不因重播权限而复活——fail
    // closed 语义）：重连后的调用用新 session。
    const RE_SESSION = 'sess-reconnect';
    service.ensureSessionAuthority(RE_SESSION);
    // 旧批准已在 disconnect 联动中撤销：未重新批准 → decision-required。
    const refused = await callTool(RE_SESSION, { text: 'reconnect-check' }, 'occ-reconnect-1');
    expect(refused.refusal?.code).toBe('decision-required');

    const args = { text: 'reconnected' };
    service.approveToolCall({ sessionId: RE_SESSION, hostId: echoEntry.hostId, params: args });
    const bound = await callTool(RE_SESSION, args, 'occ-reconnect-2');
    expect(bound.settlement).toBe('confirmed');
    const status = service.serverStatus(SERVER_ID);
    expect(status?.state).toBe('connected');
    expect(status?.connectionGeneration).toBeGreaterThan(previousGeneration);
  });

  test('stale-decision 负控：catalog 换版后旧批准不再覆盖（binding 层直证）', () => {
    // service 路径的失效联动必然先撤销决定；stale-decision 的失败闭合在
    // binding 层直证：同一 authority 上重注册升版 manifest → 旧决定失覆盖。
    // （须在 close() 前跑：权限播撒来自当前已连接 server 的 catalog。）
    const authority = runtime.authority;
    const sessionId = 'sess-stale';
    service.ensureSessionAuthority(sessionId);
    const hostId = echoEntry.hostId;
    authority.registerToolManifest({
      toolId: hostId,
      revision: 'cat-1',
      requiresConfirmation: true,
    });
    const params = { text: 'stale probe' };
    const { payloadHash } = service.approveToolCall({ sessionId, hostId, params });
    expect(payloadHash).toBeTruthy();
    // 升版（模拟 catalog 变更）。
    authority.registerToolManifest({
      toolId: hostId,
      revision: 'cat-2',
      requiresConfirmation: true,
    });
    const refused = authority.adjudicateMirror(
      'session',
      sessionId,
      authority.checkForLeaf({
        actor: BINDING_ACTOR,
        toolId: hostId,
        manifestRevision: 'cat-2',
        payloadHash,
      }),
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('stale-decision');
  });

  test('close()：全部撤销 + stdio 子进程收割（E14 项目关闭）', async () => {
    const pid = service.serverStatus(SERVER_ID)?.childPid;
    expect(pid).toBeDefined();
    await service.close();
    expect(service.serverStatus(SERVER_ID)).toBeUndefined();
    expect(service.listServers().every((s) => !s.connected)).toBe(true);
    const exited = await waitForPidExit(pid);
    expect(exited).toBe(true);
  });
});
