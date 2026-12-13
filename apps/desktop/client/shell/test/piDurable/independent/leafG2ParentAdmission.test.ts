import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 leaf G2 独立验证（GLM5.3 独立上下文）：admission-intake G2 originating-run 准入桥 ──
//
// 独立复验冻结合同（interface-contract.md §5c G2；不修改任何 production 代码；
// 全新独立 fixture，与 d5 族 / leafA / leafB 零文件共享，仅只读参考其 harness 模式）：
//   1. mapped + 活跃父：origin.sessionId 经 session 车道真实建会话（runNativeTurn
//      脚本派发一轮真实提交）后，runNativeOneShot 带 origin → 物理派发发生、
//      无 typed 拒；oneshot map 行持久登记 parent_business_id 谱系。
//   2. mapped + 已取消父：fixture 私库直改 closure_pi_authority.cancelled（镜像生产
//      cancelAuthority SQL；无既有会话取消端口可走真实 API——ports 仅 cancelCardRuns）
//      + 宿主重开（adjudicateMirror 读宿主内存 mirror，直改后必须重开重载）→
//      新族 oneshot 同 origin = typed 拒 turn-parent-cancelled（精确父 conversation
//      id），零物理派发（响应器耗尽态 + dispatch 计数不变双面证明），denied
//      attempt 行落账，谱系登记仍发生（recordMapping 先于准入裁决）。
//   3. unmapped origin：fresh 项目 runNativeOneShot origin.sessionId 指向不存在会话
//      → 正常派发（standalone 保留，无父伪造、无阻断）；raw origin id 如实入谱系。
//   4. 谱系持久化：多 oneshot 族 parent_business_id === origin sessionId；无 origin
//      族 NULL 对照；宿主关闭后行仍在 + 重开后同 id 同载荷 durable replay 零物理
//      派发（recordMapping INSERT OR IGNORE + UPDATE 双语句的终态语义）。
//   5.（加分）child-kind 父同样可桥：origin 指向 child 车道会话 id → 经 'child'
//      kind 第二查询解析其 conversation 为父（活跃 → 正常派发；取消该 child 后
//      新族 oneshot typed 拒 turn-parent-cancelled 精确含 child conversation id）。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——见 d5LegacyMigration / leafB 头注）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（leafB / d2 族同形 mock
// ——piDurable 测试族零 electron 依赖）。本文件不 import 路由模块，两导出 mock 齐备。
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafG2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafG2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type {
  PiNativeChildInput,
  PiNativeOneShotInput,
  PiNativeToolExecute,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '../../../main/runtime/piDurable/modelsGateway';

const KEY_ID = 'leafg2-fixture-key';
const MODEL_ID = 'leafg2-fixture-model';
const SOURCE = 'leafg2-material-generate';
const USAGE_A = { promptTokens: 120, completionTokens: 24, totalTokens: 144 } as const;
const USAGE_B = { promptTokens: 60, completionTokens: 12, totalTokens: 72 } as const;

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafg2-'));
const openedHosts: ClosureDialogueHost[] = [];

async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
  });
  openedHosts.push(host);
  return host;
}

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并发负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器耗尽即响亮拒绝后续派发 ══

type LeafG2Responder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafG2Dispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafG2Responder[] = [];

  reply(
    text: string,
    usage: { promptTokens: number; completionTokens: number; totalTokens: number },
  ): void {
    this.responders.push(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      usage: { ...usage },
    }));
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafG2 fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

// ══ 载荷构造（session / child / oneshot 三车道）══

const noTool: PiNativeToolExecute = async () => {
  // 本 fixture 全部车道 tools 恒 []——此回调结构性不可达（oneshot 车道生产实现
  // 同形 typed 拒；保留响亮失败面防未来扩权）。
  throw new Error('leafG2 fixture: tool execution structurally unreachable (tools is always [])');
};

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: [],
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: new AbortController().signal,
    onEvent: () => undefined,
  };
}

function childInput(
  projectPath: string,
  childSessionId: string,
  parentSessionId: string,
  requestId: string,
): PiNativeChildInput {
  return {
    childSessionId,
    parentSessionId,
    projectPath,
    role: 'leafg2-writer',
    systemPrompt: '叶G2 独立验证 child 系统前缀',
    taskPrompt: '叶G2 独立验证 child 任务提示',
    requestId,
    tools: [],
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: new AbortController().signal,
  };
}

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: 'leafg2-default-key',
    attempt: 1,
    systemPrompt: '叶G2 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

// ══ 只读 DB 观察面（第二连接 plain SELECT / fixture 私库直改；不动 fence）══

function dbPathOf(projectPath: string): string {
  return path.join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
}

function readRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function readMappedConversationId(
  dbPath: string,
  projectPath: string,
  kind: 'session' | 'child',
  businessId: string,
): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?`,
    projectPath,
    kind,
    businessId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

interface OneshotMapRow {
  map_kind: string;
  business_id: string;
  conversation_id: string;
  parent_business_id: string | null;
}

function readOneshotMapRow(
  dbPath: string,
  projectPath: string,
  invocationKey: string,
): OneshotMapRow {
  const rows = readRows<OneshotMapRow>(
    dbPath,
    `SELECT map_kind, business_id, conversation_id, parent_business_id FROM closure_pi_session_map
     WHERE project_path = ? AND map_kind = 'oneshot' AND business_id = ?`,
    projectPath,
    `oneshot:${SOURCE}:${invocationKey}`,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

/**
 * fixture 私库直改：镜像生产 ClosurePiAuthority.cancelAuthority 的取消 SQL（brief
 * 授权的 fixture 私库操作——无既有会话取消端口可走真实 API）。adjudicateMirror 读
 * 宿主内存 mirror → 直改后必须 close + 重开宿主让 mirror 自 DB 重载（调用序依此）。
 * 〔CR-48（§5h.1，2026-10-07）后生产 SQL 另 bump input_revision——对本文件全部
 * 断言（父行 cancelled=1 → oneshot typed 拒）不具材料性，fixture 镜像保持原形状。〕
 */
function cancelConversationAuthority(dbPath: string, conversationId: string): void {
  const db = new Database(dbPath);
  try {
    const result = db
      .prepare(
        `UPDATE closure_pi_authority
         SET cancelled = 1, cancel_generation = cancel_generation + 1, basis_epoch = basis_epoch + 1, updated_at_ms = ?
         WHERE scope = 'conversation' AND scope_id = ?`,
      )
      .run(Date.now(), conversationId);
    expect(result.changes).toBe(1);
  } finally {
    db.close();
  }
}

// ══════════ suite ══════════

describe('MR-3 D5 leaf G2：originating-run 准入桥独立复验（mapped/unmapped origin × 父取消 × 谱系）', () => {
  it('mapped + 活跃父 → 正常派发：session 车道真实建会话后 oneshot 带 origin 物理派发、无 typed 拒；谱系登记', async () => {
    const projectPath = path.join(root, 'leafg2-mapped-active');
    const dispatch = new LeafG2Dispatch();
    dispatch.reply('叶G2 父会话轮答案', USAGE_A);
    dispatch.reply('叶G2 mapped 单发答案', USAGE_B);
    const host = await openHost(projectPath, dispatch.dispatch);

    // session 车道真实建 native 会话：一轮真实提交（脚本派发 #1）+ 父权威行签发。
    const parentTurn = await host.ports.runNativeTurn(
      turnInput(projectPath, 'g2-parent-session', 'turn:g2-parent-session:u1', '叶G2 父会话提问'),
      noTool,
    );
    expect(parentTurn.status).toBe('completed');
    expect(dispatch.calls.length).toBe(1);

    // G2 桥：origin.sessionId 映射到该 session → 活跃父不阻断，物理派发发生（#2）。
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶G2 mapped 单发载荷', {
        invocationKey: 'leafg2-doc-1:rev1',
        origin: { sessionId: 'g2-parent-session', lane: 'dialogue' },
      }),
    );
    expect(dispatch.calls.length).toBe(2);
    expect(result.replayed).toBe(false);
    expect(result.content).toBe('叶G2 mapped 单发答案');
    expect(result.usage).toEqual(USAGE_B);
    expect(result.nativeEntryId).toMatch(/^\d+$/);

    // 场景 4（部分）：oneshot map 行持久登记谱系（recordMapping INSERT+UPDATE 终态）。
    const dbPath = dbPathOf(projectPath);
    const row = readOneshotMapRow(dbPath, projectPath, 'leafg2-doc-1:rev1');
    expect(row.conversation_id).toMatch(/^\d+$/);
    expect(row.parent_business_id).toBe('g2-parent-session');
    // 桥的解析源真实存在，且父 conversation 与 oneshot conversation 是两个会话。
    const parentConversationId = readMappedConversationId(
      dbPath,
      projectPath,
      'session',
      'g2-parent-session',
    );
    expect(row.conversation_id).not.toBe(parentConversationId);
  }, 120_000);

  it('mapped + 已取消父 → typed 拒 turn-parent-cancelled（精确父 id）+ 零物理派发 + denied 台账落账', async () => {
    const projectPath = path.join(root, 'leafg2-mapped-cancelled');
    const dispatch = new LeafG2Dispatch();
    dispatch.reply('叶G2 将被取消的父会话轮答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch);

    const parentTurn = await host.ports.runNativeTurn(
      turnInput(projectPath, 'g2-parent-2', 'turn:g2-parent-2:u1', '叶G2 即将取消的父会话提问'),
      noTool,
    );
    expect(parentTurn.status).toBe('completed');
    expect(dispatch.calls.length).toBe(1);

    // fixture 私库直改取消（镜像生产 cancelAuthority SQL）+ 宿主重开（mirror 重载）。
    const dbPath = dbPathOf(projectPath);
    const parentConversationId = readMappedConversationId(
      dbPath,
      projectPath,
      'session',
      'g2-parent-2',
    );
    await host.close();
    cancelConversationAuthority(dbPath, parentConversationId);
    const reopened = await openHost(projectPath, dispatch.dispatch); // 响应器已耗尽：任何派发响亮失败
    const attemptsBefore = readRows(dbPath, 'SELECT * FROM closure_pi_attempts ORDER BY rowid');

    // 新族 oneshot（fresh invocationKey = 新物理 admission）同 origin → typed 拒；
    // 响应器零消耗 = 零物理派发（guard 在 beginModelAttempt 事务内先于 provider I/O）。
    await expect(
      reopened.ports.runNativeOneShot(
        oneShot(projectPath, '叶G2 取消父之后的单发载荷', {
          invocationKey: 'leafg2-doc-2:rev1',
          origin: { sessionId: 'g2-parent-2', lane: 'dialogue' },
        }),
      ),
    ).rejects.toThrow('turn-parent-conversation-cancelled');
    expect(dispatch.calls.length).toBe(1);

    // Current source qualification refuses before a physical attempt is admitted.
    expect(readRows(dbPath, 'SELECT * FROM closure_pi_attempts ORDER BY rowid')).toEqual(
      attemptsBefore,
    );
    expect(
      readRows(
        dbPath,
        "SELECT scope_id,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        parentConversationId,
      ),
    ).toEqual([{ scope_id: parentConversationId, cancelled: 1 }]);

    // 谱系登记仍发生（recordMapping 先于 executeTurn 准入裁决——被拒族也有锚点行）。
    const row = readOneshotMapRow(dbPath, projectPath, 'leafg2-doc-2:rev1');
    expect(row.parent_business_id).toBe('g2-parent-2');
  }, 120_000);

  it('unmapped origin → standalone 保留：正常派发、无父伪造阻断；raw origin id 如实入谱系', async () => {
    const projectPath = path.join(root, 'leafg2-unmapped');
    const dispatch = new LeafG2Dispatch();
    dispatch.reply('叶G2 standalone 单发答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch);

    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶G2 standalone 单发载荷', {
        invocationKey: 'leafg2-doc-3:rev1',
        origin: { sessionId: 'g2-no-such-session', lane: 'dialogue' },
      }),
    );
    expect(dispatch.calls.length).toBe(1); // 正常物理派发——未映射 origin 不阻断
    expect(result.replayed).toBe(false);
    expect(result.content).toBe('叶G2 standalone 单发答案');

    // 无父伪造：fresh 项目无任何 session/child 映射行（无可解析父，桥未伪造阻断）。
    const dbPath = dbPathOf(projectPath);
    const laneRows = readRows<{ map_kind: string }>(
      dbPath,
      `SELECT map_kind FROM closure_pi_session_map WHERE map_kind IN ('session', 'child')`,
    );
    expect(laneRows).toEqual([]);
    // 谱系如实记 raw origin id（登记 ≠ 伪造父——parentConversationId 解析为 undefined）。
    const row = readOneshotMapRow(dbPath, projectPath, 'leafg2-doc-3:rev1');
    expect(row.parent_business_id).toBe('g2-no-such-session');
  }, 120_000);

  it('谱系持久化：多族 parent_business_id === origin sessionId；无 origin 族 NULL 对照；关宿主后持久 + 重开同 id 零派发重放', async () => {
    const projectPath = path.join(root, 'leafg2-lineage');
    const dispatch = new LeafG2Dispatch();
    dispatch.reply('叶G2 谱系父会话轮答案', USAGE_A);
    dispatch.reply('叶G2 族 k1 单发答案', USAGE_A);
    dispatch.reply('叶G2 族 k2 单发答案', USAGE_B);
    dispatch.reply('叶G2 standalone 对照单发答案', USAGE_A);
    const host = await openHost(projectPath, dispatch.dispatch);

    const parentTurn = await host.ports.runNativeTurn(
      turnInput(
        projectPath,
        'g2-lineage-parent',
        'turn:g2-lineage-parent:u1',
        '叶G2 谱系父会话提问',
      ),
      noTool,
    );
    expect(parentTurn.status).toBe('completed');

    const origin = { sessionId: 'g2-lineage-parent', lane: 'dialogue' } as const;
    const k1 = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶G2 谱系族 k1 载荷', { invocationKey: 'leafg2-doc-4:k1', origin }),
    );
    expect(k1.content).toBe('叶G2 族 k1 单发答案');
    const k2 = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶G2 谱系族 k2 载荷', { invocationKey: 'leafg2-doc-4:k2', origin }),
    );
    expect(k2.content).toBe('叶G2 族 k2 单发答案');
    const standalone = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶G2 无 origin 对照载荷', { invocationKey: 'leafg2-doc-4:k3' }),
    );
    expect(standalone.content).toBe('叶G2 standalone 对照单发答案');
    expect(dispatch.calls.length).toBe(4);

    await host.close();

    // 宿主已关——纯持久事实直查（第二连接）：INSERT OR IGNORE + UPDATE 双语句终态。
    const dbPath = dbPathOf(projectPath);
    const rows = readRows<{ business_id: string; parent_business_id: string | null }>(
      dbPath,
      `SELECT business_id, parent_business_id FROM closure_pi_session_map
         WHERE map_kind = 'oneshot' ORDER BY business_id`,
    );
    expect(rows).toEqual([
      { business_id: `oneshot:${SOURCE}:leafg2-doc-4:k1`, parent_business_id: 'g2-lineage-parent' },
      { business_id: `oneshot:${SOURCE}:leafg2-doc-4:k2`, parent_business_id: 'g2-lineage-parent' },
      { business_id: `oneshot:${SOURCE}:leafg2-doc-4:k3`, parent_business_id: null },
    ]);

    // 重开（响应器已耗尽：任何物理派发响亮失败）——同 id 同载荷 = durable replay。
    const reopened = await openHost(projectPath, dispatch.dispatch);
    const replay = await reopened.ports.runNativeOneShot(
      oneShot(projectPath, '叶G2 谱系族 k1 载荷', { invocationKey: 'leafg2-doc-4:k1', origin }),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.content).toBe('叶G2 族 k1 单发答案');
    expect(replay.nativeEntryId).toBe(k1.nativeEntryId);
    expect(dispatch.calls.length).toBe(4); // 零新物理派发
  }, 120_000);

  it('（加分）child-kind 父同样可桥：origin 指向 child 车道会话 id → 第二 kind 查询解析为父（活跃派发；取消后 typed 拒精确 child id）', async () => {
    const projectPath = path.join(root, 'leafg2-child-bridge');
    const dispatch = new LeafG2Dispatch();
    dispatch.reply('叶G2 child 车道轮答案', USAGE_A);
    dispatch.reply('叶G2 origin=child 单发答案', USAGE_B);
    const host = await openHost(projectPath, dispatch.dispatch);

    // child 车道真实建会话（parentSessionId 未映射——child 车道自身不伪造阻断）。
    const child = await host.ports.runNativeChild(
      childInput(projectPath, 'g2-child-1', 'g2-child-parent-unmapped', 'child:g2-child-1:d1'),
      noTool,
    );
    expect(child.status).toBe('completed');
    if (child.status === 'completed') {
      expect(child.content).toBe('叶G2 child 车道轮答案');
      expect(child.nativeConversationId).toMatch(/^\d+$/);
    }
    expect(dispatch.calls.length).toBe(1);

    // G2 桥第二 kind 查询：origin.sessionId = child 车道 id → 解析其 conversation 为父。
    const shot = await host.ports.runNativeOneShot(
      oneShot(projectPath, '叶G2 origin=child 单发载荷', {
        invocationKey: 'leafg2-doc-5:rev1',
        origin: { sessionId: 'g2-child-1', lane: 'background' },
      }),
    );
    expect(dispatch.calls.length).toBe(2); // 活跃 child 父 → 正常派发
    expect(shot.content).toBe('叶G2 origin=child 单发答案');

    // 取消该 child conversation（fixture 私库直改 + 宿主重开）→ 新族 oneshot typed 拒。
    const dbPath = dbPathOf(projectPath);
    const childConversationId = readMappedConversationId(
      dbPath,
      projectPath,
      'child',
      'g2-child-1',
    );
    await host.close();
    cancelConversationAuthority(dbPath, childConversationId);
    const reopened = await openHost(projectPath, dispatch.dispatch); // 响应器耗尽
    const attemptsBefore = readRows(dbPath, 'SELECT * FROM closure_pi_attempts ORDER BY rowid');
    await expect(
      reopened.ports.runNativeOneShot(
        oneShot(projectPath, '叶G2 取消 child 父之后的单发载荷', {
          invocationKey: 'leafg2-doc-5b:rev1',
          origin: { sessionId: 'g2-child-1', lane: 'background' },
        }),
      ),
    ).rejects.toThrow('turn-parent-conversation-cancelled');
    expect(dispatch.calls.length).toBe(2); // 零新物理派发
    expect(readRows(dbPath, 'SELECT * FROM closure_pi_attempts ORDER BY rowid')).toEqual(
      attemptsBefore,
    );
    expect(
      readRows(
        dbPath,
        "SELECT scope_id,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        childConversationId,
      ),
    ).toEqual([{ scope_id: childConversationId, cancelled: 1 }]);
    // 谱系：两族 oneshot 行 parent_business_id 都指向 child 车道 id。
    expect(readOneshotMapRow(dbPath, projectPath, 'leafg2-doc-5:rev1').parent_business_id).toBe(
      'g2-child-1',
    );
    expect(readOneshotMapRow(dbPath, projectPath, 'leafg2-doc-5b:rev1').parent_business_id).toBe(
      'g2-child-1',
    );
  }, 120_000);
});
