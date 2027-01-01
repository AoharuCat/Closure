// ── MR-3 D3 MCP entry 集成（M2 提案接缝 C/D 实测：既有配置 → 官方 service →
//    真实 native registry/gateway 派发）──
//
// 覆盖面（D3 mcp-entry bounded checks；service 级深水区归 M2 49/49，不重复）：
//   C1 registry 装配：ensureDialogueHost 打开即装载 <project>/.orison/mcp.json
//      （缺文件项目 = 无 service、零行为变化）。
//   D1 IPC 面：默认惰性注册；6 通道经真实 handler 映射
//      到同一 per-project host（与 native turn 同实例）；DTO 投影不漏 schema。
//   E1 显式选择/不选择：tools:[] = 模型 wire 零工具；tools=[providerSafeName] =
//      wire 恰该工具（installed extension 不隐式进入）。
//   A1 确认决定：宿主签发绑定 native conversationId（authority 由 executeTurn
//      播撒——未播撒/未知 hostId typed 拒）；canonical params → payloadHash。
//   X1 端到端：模型发起 MCP 工具调用 → 预签决定 → extension → 真实 stdio
//      server 派发 → 工具结果回 wire；未批准参数零派发（fail closed）。
//   O1 生命周期：disconnect → 状态/manifests 撤销；host close → 重开重装载。
//   G1/G2 MCP-E01 边界闸：renderer projectPath 在 host 构造前过 pathGuard——
//      allowed roots 外 typed 拒（零 SQLite/配置 IO）；.orison junction /
//      mcp.json symlink 逃逸在读取目标前 typed 拒；已授权合法项目不受影响。
//
// 刻意自含 fixture（stdioEntryServer.mjs；不 import MR-2 test/mcpBinding）：
// 跨 owner 测试不耦合。真实 stdio 子进程 + 真实 durable SQLite（每用例独立
// tmp project）；零真实凭据/付费模型（gateway 经 mock 脚本化派发）。

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

// electron 面：捕获 ipcMain.handle 注册表 + 假窗口广播面（mcpEntryIpc 直证）。
// dialogueHost 图内唯一 electron 拉手是 modelGatewayIpc（下方另 mock 成脚本化
// 派发——host 经 ensureDialogueHost 生产路径构造，无测试 gateway 注入）。
const { handlers, handleCalls, windows, senderProjects } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handleCalls: { count: 0 },
  windows: [] as Array<{ webContents: { send: (channel: string, payload: unknown) => void } }>,
  senderProjects: new Map<number, string>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handleCalls.count += 1;
      handlers.set(channel, fn);
    },
  },
  BrowserWindow: { getAllWindows: () => windows },
}));

vi.mock('@closure/shell-core/core/watchedProjectRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/core/watchedProjectRegistry')>()),
  getSenderWatchedProjectDir: (senderId: number) => senderProjects.get(senderId),
}));

import type {
  McpEntryConnectResult,
  PiNativeToolSpec,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';

// 脚本化模型派发：缺省网关路径（handleGenerateTextStream）整体接管。
const { entryScript } = vi.hoisted(() => {
  type StreamHandler = (payload: unknown) => Promise<TextGenerationResponse>;
  const calls: unknown[] = [];
  const handlers: StreamHandler[] = [];
  return {
    entryScript: {
      calls,
      push: (handler: StreamHandler): void => {
        handlers.push(handler);
      },
      async stream(payload: unknown): Promise<TextGenerationResponse> {
        calls.push(payload);
        const handler = handlers.shift();
        if (handler === undefined)
          throw new Error(`mcpEntry fixture: unexpected gateway dispatch #${calls.length}`);
        return handler(payload);
      },
    },
  };
});

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => {
  const { mirrorModelMock } = await import('../piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => {
      if (ref.keyId !== 'mcr3e-entry-key' || ref.modelId !== 'mcr3e-entry-model')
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
      throw new Error('mcpEntry fixture: nonstream gateway path reached unexpectedly');
    },
    handleGenerateTextStream: (payload: unknown) => entryScript.stream(payload),
  }));
});

import { registerMcpEntryIpc } from '../../main/ipc/mcpEntryIpc';
import {
  closeDialogueHostsForProject,
  ensureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';

// ── fixture 常量与助手 ──

const MODEL_KEY_ID = 'mcr3e-entry-key';
const MODEL_ID = 'mcr3e-entry-model';
const MODEL_USAGE = { promptTokens: 11, completionTokens: 5, totalTokens: 16 } as const;
const SERVER_ID = 'entry-srv';
const OAUTH_SERVER_ID = 'entry-oauth'; // http+oauth，无 loopback 回调 → 连接即 typed 拒
const SESSION = 'sess-entry';
const SENDERS = { projectA: 101, projectB: 102, denied: 103, link: 104, linkFile: 105 } as const;

const fixtureServerPath = join(
  dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  'stdioEntryServer.mjs',
);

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

/** wire 请求上的 function 工具名集合（显式选择/不选择证据）。 */
function wireToolNames(payload: unknown): string[] {
  const request = (payload as { request?: { tools?: { function?: { name?: string } }[] } }).request;
  return (request?.tools ?? [])
    .map((tool) => tool.function?.name ?? '')
    .filter((name) => name.length > 0);
}

/** wire 消息的最小检视投影（role/content/toolCallId）。 */
interface WireInspection {
  readonly role: string;
  readonly content?: unknown;
  readonly toolCallId?: string;
}

function wireMessages(payload: unknown): WireInspection[] {
  const request = (payload as { request?: { messages?: unknown[] } }).request;
  return (request?.messages ?? []).map((message) => message as WireInspection);
}

function toolSpec(id: string): PiNativeToolSpec {
  return {
    id,
    description: `mcpEntry fixture selection ${id}`,
    parametersJson: {
      type: 'object',
      properties: { text: { type: 'string' } },
      additionalProperties: true,
    },
  };
}

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  events: PiNativeTurnEvent[],
  tools: readonly PiNativeToolSpec[],
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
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

/** server 侧收到的物理 tools/call 次数（独立于宿主断言的效应证据）。 */
function serverToolCallCount(lifecycleLog: string): number {
  if (!existsSync(lifecycleLog)) return 0;
  return readFileSync(lifecycleLog, 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { event?: string; method?: string })
    .filter((entry) => entry.event === 'received' && entry.method === 'tools/call').length;
}

/** stdio server 的 v2 servers 条目（mirror 生产 config 形状；ABI136 下须 RUN_AS_NODE）。 */
function stdioEntry(lifecycleLog: string): Record<string, unknown> {
  return {
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [fixtureServerPath, 'echo', '--mr3e-marker=mr3-entry-echo'],
      env: { ELECTRON_RUN_AS_NODE: '1', MR3E_LIFECYCLE_LOG: lifecycleLog },
      protocolMode: 'legacy',
    },
  };
}

/** 永不拨号的 loopback oauth server（oauth-unconfigured 拒绝发生在连接前）。 */
function oauthEntry(): Record<string, unknown> {
  return {
    transport: {
      type: 'http',
      url: 'http://127.0.0.1:9/never-dialed',
      protocolMode: 'auto',
      auth: { mode: 'oauth' },
    },
  };
}

// ── 受控状态 ──

const root = mkdtempSync(join(tmpdir(), 'mr3-mcp-entry-'));
const projectA = join(root, 'project-a'); // 带 .closure/mcp.json
const projectB = join(root, 'project-b'); // 无配置（零行为变化对照）
const projectDenied = join(root, 'project-denied'); // 存在但从未 allowPath（allowed roots 外）
const outsideCfgDir = join(root, 'outside-cfg'); // 逃逸目标目录（不在任何 project 内）
const projectLink = join(root, 'project-link'); // 已 allowPath；.orison = junction → outsideCfgDir
const projectLinkFile = join(root, 'project-link-file'); // 已 allowPath；.orison 真目录 + mcp.json 文件 symlink
const lifecycleLog = join(root, 'lifecycle.log');
const originalDialogueEnv = process.env.ORISON_PI_DIALOGUE;

let hostA: ClosureDialogueHost;
let hostB: ClosureDialogueHost;
let echoSafeName: string;
let echoHostId: string;
let conversationId: string;
let turnEvents: PiNativeTurnEvent[] = [];
const hostToolCalls: string[] = [];
/** Windows 非开发者模式可能拒建文件 symlink——建链失败则该子用例环境性跳过。 */
let fileSymlinkCreated = false;

/** 直调捕获的 IPC handler（真实 mcpEntryIpc 映射路径，不含 electron 总线）。 */
function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  return invokeFrom<T>(SENDERS.projectA, channel, ...args);
}

function invokeFrom<T = unknown>(
  senderId: number,
  channel: string,
  ...args: unknown[]
): Promise<T> {
  const fn = handlers.get(channel);
  if (fn === undefined) throw new Error(`mcpEntry test: channel ${channel} not registered`);
  const frame = {};
  return Promise.resolve(
    fn(
      { sender: { id: senderId, mainFrame: frame, isDestroyed: () => false }, senderFrame: frame },
      ...args,
    ),
  ) as Promise<T>;
}

beforeAll(async () => {
  mkdirSync(join(projectA, '.closure'), { recursive: true });
  mkdirSync(join(projectB, '.closure'), { recursive: true });
  saveProject(projectA, createEmptyProjectDocument('MCP A', 'novel'));
  saveProject(projectB, createEmptyProjectDocument('MCP B', 'novel'));
  ensureProject({
    name: 'MCP A',
    type: 'novel',
    localFingerprint: resolve(projectA),
    path: resolve(projectA),
  });
  ensureProject({
    name: 'MCP B',
    type: 'novel',
    localFingerprint: resolve(projectB),
    path: resolve(projectB),
  });
  writeFileSync(
    join(projectA, '.closure', 'mcp.json'),
    JSON.stringify({
      version: 2,
      servers: {
        [SERVER_ID]: stdioEntry(lifecycleLog),
        [OAUTH_SERVER_ID]: oauthEntry(),
      },
    }),
    'utf-8',
  );

  // G1/G2 fixture：allowed roots 外目录 + 逃逸 config 链接（junction 不需要管理员；
  // 文件 symlink 在 Windows 需开发者模式——失败则该子用例环境性跳过）。
  mkdirSync(projectDenied);
  mkdirSync(outsideCfgDir);
  writeFileSync(
    join(outsideCfgDir, 'mcp.json'),
    JSON.stringify({
      version: 2,
      servers: { 'escape-srv': stdioEntry(join(root, 'escape-never-started.log')) },
    }),
    'utf-8',
  );
  mkdirSync(projectLink);
  symlinkSync(
    outsideCfgDir,
    join(projectLink, '.closure'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  mkdirSync(join(projectLinkFile, '.closure'), { recursive: true });
  try {
    symlinkSync(
      join(outsideCfgDir, 'mcp.json'),
      join(projectLinkFile, '.closure', 'mcp.json'),
      'file',
    );
    fileSymlinkCreated = true;
  } catch (err) {
    console.warn(
      'mcpEntry fixture: file symlink unavailable in this environment (skipping mcp.json-symlink subcase)',
      err,
    );
  }

  // MCP-E01 对照组：合法项目经 allowPath 显式授权（mirror 生产 project:watch 前
  // 的 allowPath 流程）——授权目录继续同一 host/官方 service；projectDenied 不授权。
  allowPath(projectA);
  allowPath(projectB);
  allowPath(projectLink);
  if (fileSymlinkCreated) allowPath(projectLinkFile);

  // Fixed live sender registrations are independent of the requested IPC path.
  senderProjects.set(SENDERS.projectA, projectA);
  senderProjects.set(SENDERS.projectB, projectB);
  senderProjects.set(SENDERS.denied, projectDenied);
  senderProjects.set(SENDERS.link, projectLink);
  if (fileSymlinkCreated) senderProjects.set(SENDERS.linkFile, projectLinkFile);

  delete process.env.ORISON_PI_DIALOGUE;
  registerMcpEntryIpc();
}, 30_000);

afterAll(async () => {
  if (originalDialogueEnv === undefined) delete process.env.ORISON_PI_DIALOGUE;
  else process.env.ORISON_PI_DIALOGUE = originalDialogueEnv;
  await closeDialogueHostsForProject(projectA);
  await closeDialogueHostsForProject(projectB);
  closeDb();
  senderProjects.clear();
  // pathGuard allowedRoots 是模块级状态——测试授权测试后收回（不泄漏给同进程后续）。
  revokePath(projectA);
  revokePath(projectB);
  revokePath(projectLink);
  if (fileSymlinkCreated) revokePath(projectLinkFile);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* Windows 尽力清理（rmBestEffort 同款语义） */
  }
});

describe('MR-3 D3 MCP entry（接缝 C/D：既有配置 → 官方 service → native 派发）', () => {
  test('native default registers only the two active guarded MCP channels without opening a host', () => {
    expect(handleCalls.count).toBe(2);
    expect(handlers.size).toBe(2);
    expect([...handlers.keys()].sort()).toEqual(['mcp:discover-external-configs', 'mcp:servers']);
  });

  test('G1 MCP-E01 边界闸：allowed roots 外 projectPath 在 host 构造前 typed 拒（零 SQLite/配置 IO）', async () => {
    // projectDenied 存在但从未授权——renderer 传入的基目录不能自我授权。
    await expect(invokeFrom(SENDERS.denied, 'mcp:servers', projectDenied)).rejects.toThrow(
      /Path outside allowed scope/,
    );
    await expect(ensureDialogueHost(projectDenied)).rejects.toThrow(/Path outside allowed scope/);
    // 边界闸在 openClosureDialogueHost 之前：目标目录无 .orison（host 开工会建
    // .orison/runtime/pi-durable.sqlite——缺席 = 零 SQLite 创建的直接证据）。
    expect(existsSync(join(projectDenied, '.closure'))).toBe(false);
  });

  test('G2 MCP-E01 边界闸：.orison junction / mcp.json symlink 逃逸在读取目标前 typed 拒', async () => {
    // projectLink 本身已 allowPath（合法授权项目）——但 .orison 是指向外部目录的
    // junction：基目录授权不等于授权读取逃逸的 config 目标。
    await expect(invokeFrom(SENDERS.link, 'mcp:servers', projectLink)).rejects.toThrow(
      /Path escapes project directory/,
    );
    await expect(ensureDialogueHost(projectLink)).rejects.toThrow(/Path escapes project directory/);
    // 逃逸目标从未被读取/构造：外部 config 目录无 runtime 落点，host 从未打开。
    expect(existsSync(join(outsideCfgDir, 'runtime'))).toBe(false);
    // 逃逸 server 生命周期日志不存在 = 配置内容从未进入 service（零派发面证据）。
    expect(existsSync(join(root, 'escape-never-started.log'))).toBe(false);

    // mcp.json 为文件 symlink 的同型逃逸（Windows 需开发者模式建链——环境不支持
    // 则跳过该子用例；junction 用例已覆盖 realResolve 逃逸拦截）。
    if (fileSymlinkCreated) {
      await expect(invokeFrom(SENDERS.linkFile, 'mcp:servers', projectLinkFile)).rejects.toThrow(
        /Path escapes project directory/,
      );
      expect(existsSync(join(projectLinkFile, '.closure', 'runtime'))).toBe(false);
    }
  });

  test('unregistered, foreign and malformed sender scopes refuse before native host or provider effects', async () => {
    const projectScopedChannels = [...handlers.keys()].filter(
      (ch) => ch !== 'mcp:discover-external-configs',
    );
    for (const channel of projectScopedChannels) {
      await expect(invokeFrom(999, channel, projectA, 'unused')).rejects.toThrow(
        'project-unassociated',
      );
      await expect(invokeFrom(SENDERS.projectB, channel, projectA, 'unused')).rejects.toThrow(
        'project-mismatch',
      );
    }
    for (const scope of [undefined, null, '', 42]) {
      await expect(invoke('mcp:servers', scope)).rejects.toThrow('project-invalid');
    }
    expect(existsSync(join(projectA, '.closure', 'runtime'))).toBe(false);
    expect(existsSync(join(projectB, '.closure', 'runtime'))).toBe(false);
    expect(entryScript.calls).toEqual([]);
    expect(serverToolCallCount(lifecycleLog)).toBe(0);
  });

  test('C1 装载：host 打开即读 <project>/.closure/mcp.json；缺配置项目零 service', async () => {
    const serversA = await invoke<{ serverId: string; connected: boolean }[]>(
      'mcp:servers',
      projectA,
    );
    expect(serversA.map((s) => s.serverId).sort()).toEqual([OAUTH_SERVER_ID, SERVER_ID]);
    expect(serversA.every((s) => s.connected === false)).toBe(true);
    // 同一 host 实例（IPC 与 native turn 共用，无第二执行状态）。
    hostA = await ensureDialogueHost(projectA);
    hostB = await ensureDialogueHost(projectB);
    expect(hostA.mcp.listServers().length).toBe(2);
    expect(hostB.mcp.listServers()).toEqual([]); // 无配置 = 无 service = 空投影
  });

  test('D1 connect：DTO 投影（无 schema 泄漏）+ extension 冻结名；oauth 缺 loopback 配置 typed 拒', async () => {
    const connected = await hostA.mcp.connectServer(SERVER_ID);
    expect(connected).toMatchObject({
      extensionName: `closure.mcp.${SERVER_ID}`,
      diff: { added: 1, updated: 0, removed: 0 },
    });
    expect(connected.entries.length).toBe(1);
    const entry = connected.entries[0]!;
    expect(entry.hostId.startsWith(`mcp:${SERVER_ID}:`)).toBe(true);
    expect(entry.providerSafeName.startsWith('entry_echo')).toBe(true);
    echoSafeName = entry.providerSafeName;
    echoHostId = entry.hostId;

    await expect(hostA.mcp.connectServer(OAUTH_SERVER_ID)).rejects.toMatchObject({
      reason: 'oauth-unconfigured',
    });
    const diagnostics = await hostA.mcp.oauthDiagnostics(OAUTH_SERVER_ID);
    expect(diagnostics).toBeUndefined();
  });

  test('E1 显式选择/不选择：tools:[] wire 零工具；tools=[safeName] wire 恰该工具', async () => {
    turnEvents = [];
    entryScript.push(async (payload) => {
      expect(wireToolNames(payload)).toEqual([]); // 不选择：installed extension 不隐式进入
      return textResponse('no tools this turn');
    });
    const none = await hostA.ports.runNativeTurn(
      turnInput(projectA, SESSION, `turn:${SESSION}:u1`, 'q1', turnEvents, []),
      async () => {
        throw new Error('mcpEntry test: executeTool reached on tools:[] turn');
      },
    );
    expect(none.status).toBe('completed');
    expect(serverToolCallCount(lifecycleLog)).toBe(0);

    entryScript.push(async (payload) => {
      expect(wireToolNames(payload)).toEqual([echoSafeName]); // 精确选择恰曝光该工具
      return textResponse('tool offered, not called');
    });
    const selected = await hostA.ports.runNativeTurn(
      turnInput(projectA, SESSION, `turn:${SESSION}:u2`, 'q2', turnEvents, [
        toolSpec(echoSafeName),
      ]),
      async () => {
        throw new Error('mcpEntry test: executeTool reached (model did not call)');
      },
    );
    expect(selected.status).toBe('completed');
    expect(serverToolCallCount(lifecycleLog)).toBe(0);
  }, 60_000);

  test('A1 确认决定：未播撒会话/未知工具 typed 拒；canonical params → 稳定 payloadHash', async () => {
    expect(() =>
      hostA.mcp.approveToolCall({
        sessionId: SESSION,
        hostId: echoHostId,
        params: { text: 'entry-probe' },
      }),
    ).toThrow(expect.objectContaining({ code: 'authority-missing' }));
    expect(() =>
      hostB.mcp.approveToolCall({
        sessionId: SESSION,
        hostId: echoHostId,
        params: {},
      }),
    ).toThrow(/not initialised/);

    const db = new Database(join(projectA, '.closure', 'runtime', 'pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const row = db
        .prepare(
          'SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?',
        )
        .get(projectA, 'session', SESSION) as { conversation_id: string | number } | undefined;
      expect(row).toBeDefined();
      conversationId = String(row!.conversation_id);
    } finally {
      db.close();
    }

    const first = hostA.mcp.approveToolCall({
      sessionId: conversationId,
      hostId: echoHostId,
      params: { text: 'entry-probe' },
    });
    expect(first.decisionId).not.toBe('');
    const second = hostA.mcp.approveToolCall({
      sessionId: conversationId,
      hostId: echoHostId,
      params: { text: 'entry-probe' },
    });
    expect(second.decisionId).not.toBe(first.decisionId);
    expect(second.payloadHash).toBe(first.payloadHash);
    const drifted = hostA.mcp.approveToolCall({
      sessionId: conversationId,
      hostId: echoHostId,
      params: { text: 'other' },
    });
    expect(drifted.payloadHash).not.toBe(first.payloadHash);

    expect(() =>
      hostA.mcp.approveToolCall({
        sessionId: conversationId,
        hostId: `mcp:${SERVER_ID}:bogus`,
        params: {},
      }),
    ).toThrow(expect.objectContaining({ code: 'tool-unregistered' }));
  }, 60_000);

  test('X1 端到端：预签决定 + 模型工具调用 → extension → 真实 stdio 派发 → 结果回 wire', async () => {
    // 模型第 1 轮发起 MCP 工具调用（参数 = 已批准 canonical payload）。
    entryScript.push(async () =>
      toolResponse([
        {
          id: 'call-e2e-1',
          name: echoSafeName,
          arguments: JSON.stringify({ text: 'entry-probe' }),
        },
      ]),
    );
    // 第 2 轮：工具结果在 wire 末位 → 定稿。
    let finalWire: WireInspection[] = [];
    entryScript.push(async (payload) => {
      finalWire = wireMessages(payload);
      return textResponse('final after mcp tool');
    });

    const result = await hostA.ports.runNativeTurn(
      turnInput(projectA, SESSION, `turn:${SESSION}:u3`, 'please echo', turnEvents, [
        toolSpec(echoSafeName),
      ]),
      async (call) => {
        hostToolCalls.push(call.toolName);
        throw new Error('mcpEntry test: host executeTool reached for registry-resident MCP tool');
      },
    );
    expect(result.status).toBe('completed');
    expect(hostToolCalls).toEqual([]); // registry extension 派发，不经 host executeTool 回调

    // 效应身份：恰一次物理 server 派发；结果文本真实回到模型 wire。
    expect(serverToolCallCount(lifecycleLog)).toBe(1);
    const toolMessage = finalWire.filter((message) => message.role === 'tool');
    expect(toolMessage.length).toBe(1);
    expect(toolMessage[0]!.toolCallId).toBe('call-e2e-1');
    expect(String(toolMessage[0]!.content)).toContain('echo:entry-probe');
  }, 120_000);

  test('X2 未批准参数 fail closed：参数漂移零派发（无猜测执行）', async () => {
    const before = serverToolCallCount(lifecycleLog);
    entryScript.push(async () =>
      toolResponse([
        { id: 'call-e2e-2', name: echoSafeName, arguments: JSON.stringify({ text: 'unapproved' }) },
      ]),
    );
    entryScript.push(async () => textResponse('tool rejected, finalizing'));
    const result = await hostA.ports.runNativeTurn(
      turnInput(projectA, SESSION, `turn:${SESSION}:u4`, 'try unapproved args', turnEvents, [
        toolSpec(echoSafeName),
      ]),
      async () => {
        throw new Error('mcpEntry test: executeTool reached on unapproved turn');
      },
    );
    expect(result.status).toBe('completed'); // 拒绝是工具结果错误，不是轮次崩溃
    expect(serverToolCallCount(lifecycleLog)).toBe(before); // server 从未收到该调用
  }, 60_000);

  test('O1 撤销/关闭所有权：disconnect → manifests 撤销（旧决定失效）；host close → 重开重装载', async () => {
    await hostA.mcp.disconnectServer(SERVER_ID, 'entry-test');
    const servers = await invoke<{ serverId: string; connected: boolean }[]>(
      'mcp:servers',
      projectA,
    );
    expect(servers.find((s) => s.serverId === SERVER_ID)?.connected).toBe(false);

    const entriesAfterDisconnect = hostA.mcp.listEntries(SERVER_ID);
    expect(entriesAfterDisconnect).toEqual([]);

    // host 收口（project unwatch 同路径）→ 重开：磁盘配置重装载、server 回到未连接。
    await closeDialogueHostsForProject(projectA);
    const reopened = await invoke<{ serverId: string; connected: boolean }[]>(
      'mcp:servers',
      projectA,
    );
    expect(reopened.map((s) => s.serverId).sort()).toEqual([OAUTH_SERVER_ID, SERVER_ID]);
    expect(reopened.every((s) => s.connected === false)).toBe(true);
    hostA = await ensureDialogueHost(projectA); // 后续 teardown 关闭新实例
  }, 60_000);

  test('revoked sender association cannot reuse an already constructed project host', async () => {
    const before = serverToolCallCount(lifecycleLog);
    const gatewayCalls = entryScript.calls.length;
    senderProjects.delete(SENDERS.projectA);
    try {
      await expect(invoke('mcp:servers', projectA)).rejects.toThrow('project-unassociated');
      expect(serverToolCallCount(lifecycleLog)).toBe(before);
      expect(entryScript.calls.length).toBe(gatewayCalls);
    } finally {
      senderProjects.set(SENDERS.projectA, projectA);
    }
  });
});
