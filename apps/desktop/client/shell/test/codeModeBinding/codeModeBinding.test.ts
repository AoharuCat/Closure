// ── MR-3 × MR-5 M5 P2：CodeMode factory 接线缝实测（test/codeModeBinding）──
//
// 只消费 MR3 已应用的生产装配（dialogueHost.codeMode 可选缝），不经私有
// ToolExecutionApi double：
//   B1 Base 等价：无 codeMode 选项的项目零 closure_codemode schema、轮次照常。
//   B2 安装 ≠ 暴露：tools:[] wire 零工具；toolNames 未知名 typed 拒绝（零 run 行）。
//   B3 端到端：tools 含 code_mode（含 agent-tools 遮蔽探针）→ 真实 registry
//      extension 派发（不经 executeTool 回调）→ 真 Harness/SQLite → 真
//      Worker/WASM → 许可 nested leaf（echo confirmed）+ store ACK；run/audit/
//      store 行落库。
//   B4 决定漂移：args 无对应批准 → 下一 leaf typed 拒（零执行零 occurrence）。
//   B5 会话输入漂移：leaf 运行中 bumpInputRevision('session') → 下一 leaf
//      fail-closed（零新效果）。
//   B6 latch fail-closed：critical latch 期 outer 拒 'latched'（零 run 行）+
//      后续模型 admission 同闩（fail-closed 复合证据）。
//   B7 非重放：同 conversation+callId 重投 → 'run-settled' typed 拒；runs/
//      executions 零新增（不重跑脚本）。
//
// 纪律：vi.mock modelGatewayIpc（piDurable 测试族零 electron 依赖先例）；
// 每 host 独立 projectPath（独立 .orison/runtime/pi-durable.sqlite）；
// 批准/权威写入经 onInstalled 回吐的宿主真实 services/authority（受控注入
// 面——同 supportsNativeModel 缝 idiom；不是自报 DTO 权力）。
import { describe, expect, test, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉 electron/db 单例；mock 掉
// （d2DialogueLanes / seamDialogueHost 同形先例）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => {
  const { mirrorModelMock } = await import('../piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => {
      if (ref.keyId !== 'codemode-binding-key' || ref.modelId !== 'codemode-binding-model')
        throw new Error('binding fixture: undeclared model');
      return {
        ...ref,
        protocol: 'openai-compatible',
        capability: 'text',
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'synthetic-only',
      };
    },
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'codeModeBinding fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'codeModeBinding fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  }));
});

import type {
  PiNativeTurnEvent,
  PiNativeTurnInput,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { ClosurePiAuthority, PiGatewayServices } from '../../main/runtime/piDurable';
import type { CodeModeLocalTool } from '@closure/pi-runtime-host/runtime/codeMode';

const MODEL_KEY_ID = 'codemode-binding-key';
const MODEL_ID = 'codemode-binding-model';
const MODEL_USAGE = { promptTokens: 10, completionTokens: 5, totalTokens: 15 } as const;
const TEST_ACTOR = 'codemode-binding-actor';
// ── 脚本化 gateway 派发（d2DialogueLanes DispatchScript 同形）──
type DispatchHandler = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;
class DispatchScript {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly handlers: DispatchHandler[] = [];
  push(handler: DispatchHandler): void {
    this.handlers.push(handler);
  }
  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const handler = this.handlers.shift();
    if (handler === undefined) {
      throw new Error(
        `codeModeBinding fixture: unexpected gateway dispatch #${this.calls.length} (script exhausted)`,
      );
    }
    return handler(call);
  };
}

function textResponse(text: string): TextGenerationResponse {
  return { model: MODEL_ID, text, finishReason: 'stop', usage: { ...MODEL_USAGE } };
}

function toolResponse(
  toolCalls: { id: string; name: string; arguments: string }[],
): TextGenerationResponse {
  return {
    model: MODEL_ID,
    text: '',
    finishReason: 'tool_use',
    toolCalls,
    usage: { ...MODEL_USAGE },
  };
}

function wireToolNames(call: GatewayDispatchCall): string[] {
  const request = call.payload.request as { tools?: { function?: { name?: string } }[] };
  return (request.tools ?? [])
    .map((tool) => tool.function?.name ?? '')
    .filter((name) => name.length > 0);
}

function toolSpec(id: string): PiNativeToolSpec {
  return {
    id,
    description: `codeModeBinding fixture tool ${id}`,
    parametersJson: {
      type: 'object',
      properties: { note: { type: 'string' } },
      additionalProperties: true,
    },
  };
}

// ── 确定性本地工具（零网络零凭据；执行计数可断言）──

interface CountingTool extends CodeModeLocalTool {
  executions(): number;
}

function echoTool(hook?: (args: Record<string, unknown>) => void): CountingTool {
  let executions = 0;
  return {
    name: 'echo',
    toolId: 'codemode.local.echo',
    manifestRevision: 'local-1',
    description: 'deterministic echo fixture tool',
    async execute(args) {
      hook?.(args as Record<string, unknown>);
      executions += 1;
      return { echoed: args, n: executions };
    },
    executions: () => executions,
  };
}

// ── host/project 夹具 ──

interface InstalledPorts {
  services: PiGatewayServices;
  authority: ClosurePiAuthority;
}

const root = mkdtempSync(join(tmpdir(), 'mr3-codemode-binding-'));
const openedHosts: ClosureDialogueHost[] = [];

interface OpenHostOptions {
  codeMode?: boolean;
  echo?: CountingTool;
  onInstalled?: (installed: InstalledPorts) => void;
}

async function openHost(
  projectPath: string,
  script: DispatchScript,
  options: OpenHostOptions = {},
): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    projectPath,
    actor: TEST_ACTOR,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
    ...(options.codeMode
      ? {
          codeMode: {
            ...(options.echo !== undefined ? { localTools: [options.echo] } : {}),
            onInstalled: options.onInstalled,
          },
        }
      : {}),
  });
  openedHosts.push(host);
  return host;
}

function projectDb(projectPath: string): string {
  return join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
}

function queryAll<T>(projectPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(projectDb(projectPath), { readonly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

/** 已提交 session 映射行 → native conversationId（公开事实，mcpEntry A1 同款）。 */
function readConversationId(projectPath: string, sessionId: string): string {
  const rows = queryAll<{ conversation_id: string | number }>(
    projectPath,
    'SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?',
    projectPath,
    'session',
    sessionId,
  );
  if (rows.length !== 1)
    throw new Error(`codeModeBinding fixture: session map row missing for ${sessionId}`);
  return String(rows[0]!.conversation_id);
}

/** 宿主真实 authority 面签发 session 权威 + echo 工具批准（canonical payload 锚定）。 */
function seedSessionApproval(
  installed: InstalledPorts,
  conversationId: string,
  projectPath: string,
  approvedArgs: unknown[],
): void {
  installed.authority.setAuthority({
    scope: 'session',
    scopeId: conversationId,
    actor: TEST_ACTOR,
    projectPath,
    permissions: ['tool:codemode.local.echo', 'tool:codemode.store', 'tool:codemode.load'],
  });
  approvedArgs.forEach((args, index) => {
    installed.authority.recordDecision({
      decisionId: `cm-bind-dec-${conversationId}-${index}`,
      scope: 'session',
      scopeId: conversationId,
      toolId: 'codemode.local.echo',
      payloadHash: canonicalJsonHash(args as never),
      actor: TEST_ACTOR,
      decision: 'approved',
    });
  });
}

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  events: PiNativeTurnEvent[],
  tools: readonly PiNativeToolSpec[],
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent: 'please run the code mode tool',
    requestId,
    tools,
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
  };
}

beforeAll(() => {
  // root 已在模块加载时创建（mkdtempSync）。
});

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
    // Windows 并行负载 EPERM：尽力清理（rmBestEffort 同款语义）。
  }
});

describe('MR-3 × MR-5 M5 P2 CodeMode factory 接线缝（dialogueHost.codeMode）', () => {
  test('B1 Base 等价：无 codeMode 选项 → 零 closure_codemode schema、轮次照常完成', async () => {
    const projectPath = join(root, 'base');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    script.push(async () => textResponse('base ok'));
    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-base', 'turn:sess-base:u1', events, []),
      async () => {
        throw new Error('codeModeBinding B1: executeTool reached on tools:[] turn');
      },
    );
    expect(result.status).toBe('completed');
    expect(existsSync(projectDb(projectPath))).toBe(true);
    // 缺省不装：closure_codemode schema/表零创建（layer 从未 apply）。
    const tables = queryAll<{ name: string }>(
      projectPath,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'closure_codemode%'",
    );
    expect(tables).toEqual([]);
  }, 60_000);

  test('B2 安装 ≠ 暴露：tools:[] wire 零工具；未知 toolNames typed 拒（零 run 行）', async () => {
    const projectPath = join(root, 'expose');
    const script = new DispatchScript();
    const echo = echoTool();
    const host = await openHost(projectPath, script, { codeMode: true, echo });
    const events: PiNativeTurnEvent[] = [];

    // 不选择：installed extension 不隐式进入模型 wire。
    let noneTools: string[] | undefined;
    script.push(async (call) => {
      noneTools = wireToolNames(call);
      return textResponse('no tools this turn');
    });
    const none = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-expose', 'turn:sess-expose:u1', events, []),
      async () => {
        throw new Error('codeModeBinding B2: executeTool reached on tools:[] turn');
      },
    );
    expect(none.status).toBe('completed');
    expect(noneTools).toEqual([]);
    expect(events.some((event) => event.kind === 'tool')).toBe(false);

    // 选择后模型调用 code_mode，但 toolNames 含未知名 → typed 拒（选择面只收窄）。
    script.push(async () =>
      toolResponse([
        {
          id: 'call-cm-bogus',
          name: 'code_mode',
          arguments: JSON.stringify({ script: 'return 1', toolNames: ['bogus'] }),
        },
      ]),
    );
    script.push(async () => textResponse('bogus selection refused, finalizing'));
    const bogus = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-expose', 'turn:sess-expose:u2', events, [toolSpec('code_mode')]),
      async () => {
        throw new Error('codeModeBinding B2: executeTool reached for registry-resident code_mode');
      },
    );
    expect(bogus.status).toBe('completed'); // 拒绝是工具结果错误，不是轮次崩溃
    // 选择校验先于 beginRun：零 run 行、零 Worker 派发。
    const runs = queryAll<{ run_key: string }>(
      projectPath,
      'SELECT run_key FROM closure_codemode_runs',
    );
    expect(runs).toEqual([]);
    expect(echo.executions()).toBe(0);
  }, 60_000);

  test('B3 端到端：code_mode 经真实 extension → Worker/WASM → 许可 leaf + store ACK 落库', async () => {
    const projectPath = join(root, 'e2e');
    const script = new DispatchScript();
    let installed: InstalledPorts | undefined;
    const echo = echoTool();
    const host = await openHost(projectPath, script, {
      codeMode: true,
      echo,
      onInstalled: (ports) => {
        installed = ports;
      },
    });
    // 注：codeMode 装配在项目 host 首次开工路径发生（registry ensureHost 惰性形
    // 态）——onInstalled 在首个轮次派发前可达，下面在 round-1 handler 内断言。
    const SESSION = 'sess-e2e';

    // 第 1 轮：turn 已开工（映射行已提交）→ 经宿主真实 authority 播种 session
    // 权威 + echo 批准（canonical args 锚定）→ 模型发起 code_mode 调用。
    // input.tools 同时含 'code_mode' 规格 = agent-tools 遮蔽探针（extension 先装，
    // agent-tools 不得同名 last-write-wins 覆盖）。
    let round1Tools: string[] | undefined;
    const cmScript = [
      'const r = await tools.echo({ x: "hello" });',
      'await tools.store_value({ key: "k1", value: "v1" });',
      'const l = await tools.load_value({ key: "k1" });',
      'return JSON.stringify({ r, l });',
    ].join('\n');
    script.push(async (call) => {
      expect(installed).toBeDefined(); // 装配回吐面在首个派发前已发生
      round1Tools = wireToolNames(call);
      const conversationId = readConversationId(projectPath, SESSION);
      seedSessionApproval(installed!, conversationId, projectPath, [{ x: 'hello' }]);
      return toolResponse([
        { id: 'call-cm-1', name: 'code_mode', arguments: JSON.stringify({ script: cmScript }) },
      ]);
    });
    // 第 2 轮：工具结果回 wire → 定稿。
    let finalToolContent = '';
    script.push(async (call) => {
      const messages = call.payload.request.messages as {
        role?: string;
        content?: unknown;
        toolCallId?: string;
      }[];
      const toolMessages = messages.filter((message) => message.role === 'tool');
      finalToolContent = toolMessages.map((message) => String(message.content)).join('\n');
      return textResponse('final after code mode');
    });

    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, SESSION, `turn:${SESSION}:u1`, events, [
        toolSpec('code_mode'),
        toolSpec('write_note'),
      ]),
      async () => {
        throw new Error(
          'codeModeBinding B3: host executeTool reached for registry-resident code_mode',
        );
      },
    );
    expect(result.status).toBe('completed');
    // wire 恰一次 code_mode 注册（extension 提供；agent-tools 未合成同名遮蔽）。
    expect(round1Tools!.filter((name) => name === 'code_mode')).toEqual(['code_mode']);
    expect(round1Tools).toContain('write_note');
    // 真实嵌套 leaf 执行 + store/load ACK（零外部 I/O 的确定性工具）。
    expect(echo.executions()).toBe(1);
    expect(finalToolContent).toContain('hello'); // run 有界输出含 echo 结果
    expect(finalToolContent).toContain('k1'); // store/load 回读事实（version 1）

    // 持久事实：run 行 completed；leaf 审计 echo/store/load 全 confirmed（dispatched）；
    // store 行落库 version 1。
    const conversationId = readConversationId(projectPath, SESSION);
    const runs = queryAll<{
      conversation_id: string;
      call_id: string;
      status: string;
      result_kind: string;
    }>(
      projectPath,
      'SELECT conversation_id, call_id, status, result_kind FROM closure_codemode_runs',
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      conversation_id: conversationId,
      call_id: 'call-cm-1',
      status: 'completed',
      result_kind: 'value',
    });
    const audits = queryAll<{
      name: string;
      leaf_kind: string;
      status: string;
      dispatched: number;
    }>(
      projectPath,
      'SELECT name, leaf_kind, status, dispatched FROM closure_codemode_leaf_audit ORDER BY ordinal',
    );
    expect(audits.map((row) => [row.name, row.status, row.dispatched])).toEqual([
      ['echo', 'confirmed', 1],
      ['store_value', 'confirmed', 1],
      ['load_value', 'confirmed', 1],
    ]);
    const store = queryAll<{ key: string; value_json: string; version: number }>(
      projectPath,
      "SELECT key, value_json, version FROM closure_codemode_store WHERE key = 'k1'",
    );
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ key: 'k1', version: 1 });
    expect(String(store[0]!.value_json)).toContain('v1');

    // B7 非重放：同 conversation + 同 callId 重投 → 'run-settled' typed 拒；零新 run、
    // 零新执行（不重跑脚本、不重放 nested leaf）。
    script.push(async () =>
      toolResponse([
        { id: 'call-cm-1', name: 'code_mode', arguments: JSON.stringify({ script: cmScript }) },
      ]),
    );
    script.push(async () => textResponse('replay refused, finalizing'));
    const replay = await host.ports.runNativeTurn(
      turnInput(projectPath, SESSION, `turn:${SESSION}:u2`, events, [toolSpec('code_mode')]),
      async () => {
        throw new Error('codeModeBinding B7: executeTool reached for registry-resident code_mode');
      },
    );
    expect(replay.status).toBe('completed'); // typed 拒是工具结果错误
    expect(echo.executions()).toBe(1); // 零重放
    const runsAfterReplay = queryAll<{ run_key: string }>(
      projectPath,
      'SELECT run_key FROM closure_codemode_runs',
    );
    expect(runsAfterReplay).toHaveLength(1);
    const auditsAfterReplay = queryAll<{ ordinal: number }>(
      projectPath,
      'SELECT ordinal FROM closure_codemode_leaf_audit',
    );
    expect(auditsAfterReplay).toHaveLength(3);
  }, 120_000);

  test('B4 决定漂移：args 无对应批准 → 下一 leaf typed 拒（零执行零 occurrence）', async () => {
    const projectPath = join(root, 'drift');
    const script = new DispatchScript();
    let installed: InstalledPorts | undefined;
    const echo = echoTool();
    const host = await openHost(projectPath, script, {
      codeMode: true,
      echo,
      onInstalled: (ports) => {
        installed = ports;
      },
    });
    const SESSION = 'sess-drift';

    // 只批准 {x:'one'}；脚本先调已批准 args、再调漂移 args（各自 try/catch）。
    const cmScript = [
      'const out = [];',
      "try { out.push('a:' + JSON.stringify(await tools.echo({ x: 'one' }))); } catch (e) { out.push('a:refused'); }",
      "try { out.push('b:' + JSON.stringify(await tools.echo({ x: 'two' }))); } catch (e) { out.push('b:refused'); }",
      'return out.join("|");',
    ].join('\n');
    script.push(async () => {
      const conversationId = readConversationId(projectPath, SESSION);
      seedSessionApproval(installed!, conversationId, projectPath, [{ x: 'one' }]);
      return toolResponse([
        { id: 'call-cm-drift', name: 'code_mode', arguments: JSON.stringify({ script: cmScript }) },
      ]);
    });
    script.push(async () => textResponse('drift final'));

    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, SESSION, `turn:${SESSION}:u1`, events, [toolSpec('code_mode')]),
      async () => {
        throw new Error('codeModeBinding B4: executeTool reached for registry-resident code_mode');
      },
    );
    expect(result.status).toBe('completed');
    // 第一个 leaf confirmed；漂移 leaf typed 拒——执行计数恰 1（零越权执行）。
    expect(echo.executions()).toBe(1);
    const audits = queryAll<{
      name: string;
      status: string;
      dispatched: number;
      detail_json: string;
    }>(
      projectPath,
      'SELECT name, status, dispatched, detail_json FROM closure_codemode_leaf_audit ORDER BY ordinal',
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ name: 'echo', status: 'confirmed', dispatched: 1 });
    expect(audits[1]).toMatchObject({ name: 'echo', status: 'refused', dispatched: 0 });
    // 零漂移 occurrence：宿主 occurrence 表无第二个 codemode 行（拒绝不落 occurrence）。
    const occurrences = queryAll<{ occurrence_key: string }>(
      projectPath,
      "SELECT occurrence_key FROM closure_pi_occurrences WHERE occurrence_key LIKE 'codemode|%'",
    );
    expect(occurrences).toHaveLength(1);
  }, 90_000);

  test('B5 会话输入漂移：leaf 运行中 bumpInputRevision(session) → 下一 leaf fail-closed', async () => {
    const projectPath = join(root, 'cancel');
    const script = new DispatchScript();
    let installed: InstalledPorts | undefined;
    const conversationRef = { id: '' };
    // 第一次执行时 bump 会话 input revision（当前权威事务面，非脚本自报）。
    const echo = echoTool((_args) => {
      if (conversationRef.id !== '') {
        installed!.authority.bumpInputRevision('session', conversationRef.id);
      }
    });
    const host = await openHost(projectPath, script, {
      codeMode: true,
      echo,
      onInstalled: (ports) => {
        installed = ports;
      },
    });
    const SESSION = 'sess-cancel';

    const cmScript = [
      'const out = [];',
      "try { out.push('a:' + JSON.stringify(await tools.echo({ x: 'same' }))); } catch (e) { out.push('a:refused'); }",
      "try { out.push('b:' + JSON.stringify(await tools.echo({ x: 'same' }))); } catch (e) { out.push('b:refused'); }",
      'return out.join("|");',
    ].join('\n');
    script.push(async () => {
      const conversationId = readConversationId(projectPath, SESSION);
      conversationRef.id = conversationId;
      seedSessionApproval(installed!, conversationId, projectPath, [{ x: 'same' }, { x: 'same' }]);
      return toolResponse([
        {
          id: 'call-cm-cancel',
          name: 'code_mode',
          arguments: JSON.stringify({ script: cmScript }),
        },
      ]);
    });
    script.push(async () => textResponse('cancel final'));

    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, SESSION, `turn:${SESSION}:u1`, events, [toolSpec('code_mode')]),
      async () => {
        throw new Error('codeModeBinding B5: executeTool reached for registry-resident code_mode');
      },
    );
    expect(result.status).toBe('completed');
    // 第一个 leaf 已准入照常结算；bump 后第二个 leaf fail-closed（零新执行）。
    expect(echo.executions()).toBe(1);
    const audits = queryAll<{ name: string; status: string; dispatched: number }>(
      projectPath,
      'SELECT name, status, dispatched FROM closure_codemode_leaf_audit ORDER BY ordinal',
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ name: 'echo', status: 'confirmed', dispatched: 1 });
    expect(audits[1]).toMatchObject({ name: 'echo', dispatched: 0 });
    expect(audits[1]!.status).not.toBe('confirmed'); // typed 拒（refused/conflict 面）
  }, 90_000);

  test('B6 latch fail-closed：critical latch 期 outer 拒（零 run 行）+ 后续 admission 同闩', async () => {
    const projectPath = join(root, 'latch');
    const script = new DispatchScript();
    let installed: InstalledPorts | undefined;
    const echo = echoTool();
    const host = await openHost(projectPath, script, {
      codeMode: true,
      echo,
      onInstalled: (ports) => {
        installed = ports;
      },
    });
    const SESSION = 'sess-latch';

    // 第 1 轮 dispatch 已准入（latch 未闩）→ handler 内闩上 critical latch → 模型
    // 工具调用 code_mode：outer execute 首查 isLatched → refusal 'latched'（零 run
    // 行）；工具错误结果后的下一模型 admission 同闩 fail-closed（D-PORT-03 语义）。
    script.push(async () => {
      installed!.services.latchAdmission('codeModeBinding B6: critical save failure probe');
      return toolResponse([
        {
          id: 'call-cm-latch',
          name: 'code_mode',
          arguments: JSON.stringify({ script: 'return 1' }),
        },
      ]);
    });
    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, SESSION, `turn:${SESSION}:u1`, events, [toolSpec('code_mode')]),
      async () => {
        throw new Error('codeModeBinding B6: executeTool reached for registry-resident code_mode');
      },
    );
    // 复合 fail-closed：outer 拒绝（工具结果错误）+ 后续 admission 被闩 → 轮次不
    // completed（错误/中止面任一；二者都不得产生 run 行或 leaf 执行）。
    expect(result.status).not.toBe('completed');
    expect(echo.executions()).toBe(0);
    const runs = queryAll<{ run_key: string }>(
      projectPath,
      'SELECT run_key FROM closure_codemode_runs',
    );
    expect(runs).toEqual([]);
    const audits = queryAll<{ ordinal: number }>(
      projectPath,
      'SELECT ordinal FROM closure_codemode_leaf_audit',
    );
    expect(audits).toEqual([]);
  }, 90_000);
});
