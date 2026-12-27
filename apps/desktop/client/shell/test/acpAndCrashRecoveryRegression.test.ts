import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityAcpMcpHttp } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpHttp';
import { normalizeAcpToolCallTitle } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import {
  attachWindowCloseGuard,
  type CloseGuardIpcChannel,
  type CloseGuardIpcLike,
} from '../main/lifecycle/mainShutdownCoordinator';
import { createMacosLifecycleController } from '../main/platform/macosLifecycle';
import {
  createTrayManager,
  type TrayInstanceLike,
  type TrayWindowLike,
} from '../main/platform/trayManager';

const endpoints: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (endpoints.length) await endpoints.pop()!.close();
});

async function createMcpRpc(tools: Parameters<typeof createAntigravityAcpMcpHttp>[0]['tools']) {
  const endpoint = await createAntigravityAcpMcpHttp({
    tools,
    token: randomUUID(),
    dispatch: vi.fn(async () => ({ ok: true as const, output: 'OK' })),
    onError: vi.fn(),
    assertCurrent: vi.fn(async () => {}),
  });
  endpoints.push(endpoint);
  let seq = 0;
  return async (method: string, params: unknown = {}) => {
    const res = await fetch(endpoint.serverUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        ...endpoint.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    const dataLine = body.startsWith('{')
      ? body
      : body
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .at(-1)!
          .slice(5);
    return JSON.parse(dataLine);
  };
}

function createMockCloseGuardEnv(options?: { deferDestroyOnClose?: boolean }) {
  let destroyed = false;
  let visible = true;
  let crashed = false;
  let frameDestroyed = false;
  const sentChannels: string[] = [];
  const winBus = new EventEmitter();
  const wcBus = new EventEmitter();
  const ipcBus = new EventEmitter();

  const mainFrame = { isDestroyed: () => frameDestroyed };
  const webContents = {
    mainFrame,
    isDestroyed: () => destroyed,
    isCrashed: () => crashed,
    isLoading: () => false,
    send: vi.fn((ch: string) => void sentChannels.push(ch)),
    on: (ev: 'render-process-gone', fn: (...args: unknown[]) => void) => void wcBus.on(ev, fn),
  };

  const win: TrayWindowLike = {
    webContents,
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => false,
    show: vi.fn(() => {
      visible = true;
      winBus.emit('show');
    }),
    hide: vi.fn(() => {
      visible = false;
      winBus.emit('hide');
    }),
    focus: vi.fn(),
    setSkipTaskbar: vi.fn(),
    close: vi.fn(() => {
      let prevented = false;
      winBus.emit('close', { preventDefault: () => void (prevented = true) });
      if (!prevented && !options?.deferDestroyOnClose) {
        destroyed = true;
        winBus.emit('closed');
      }
    }),
    // biome-ignore lint/suspicious/noExplicitAny: matches TrayWindowLike multi-overload event listener signature
    on: (ev: string, fn: (...args: any[]) => void) => void winBus.on(ev, fn),
    // biome-ignore lint/suspicious/noExplicitAny: matches TrayWindowLike multi-overload event listener signature
    removeListener: (ev: string, fn: (...args: any[]) => void) => void winBus.off(ev, fn),
  };

  const ipc: CloseGuardIpcLike = {
    on: (ch: CloseGuardIpcChannel, fn) => void ipcBus.on(ch, fn),
    removeListener: (ch: CloseGuardIpcChannel, fn) => void ipcBus.off(ch, fn),
  };

  return {
    win,
    ipc,
    sentChannels,
    setCrashed: (v: boolean) => void (crashed = v),
    setMainFrameDestroyed: (v: boolean) => void (frameDestroyed = v),
    emitRenderProcessGone: (details?: { reason?: string; exitCode?: number }) =>
      wcBus.emit('render-process-gone', {}, details),
    emitCloseConfirmed: () =>
      ipcBus.emit('app:close-confirmed', { sender: webContents, senderFrame: mainFrame }),
  };
}

describe('P0-2 ACP wire budget & title normalization regression', () => {
  it('keeps story-planner and asset-architect full tool catalogs strictly under 46,000 UTF-8 wire bytes (including _meta) with all write tools intact', async () => {
    const { registerBuiltinTools } = await import('../../../agent/src/tool/builtin');
    const { registry } = await import('../../../agent/src/tool/registry');
    const { toolInputJsonSchema } = await import('../../../agent/src/tool/jsonSchema');
    const { STORY_PLANNER_ALLOWED_TOOLS } = await import(
      '../../../agent/src/tool/dispatch-planners'
    );
    const { ASSET_ARCHITECT_ALLOWED_TOOLS } = await import(
      '../../../agent/src/tool/dispatch-asset-architect'
    );
    registry.__clearForTest();
    registerBuiltinTools();
    const byId = new Map(registry.all().map((t) => [t.id, t]));

    const cases = [
      {
        label: 'story-planner',
        allow: STORY_PLANNER_ALLOWED_TOOLS,
        requiredWriteTools: ['outline_update', 'scene_graph_update'],
      },
      {
        label: 'asset-architect',
        allow: ASSET_ARCHITECT_ALLOWED_TOOLS,
        requiredWriteTools: [
          'asset_cards_update',
          'setting_md_update',
          'relationship_graph_update',
          'growth_curve_update',
          'world_table_define',
          'world_table_mutate',
        ],
      },
    ];

    for (const tc of cases) {
      const face = tc.allow
        .map((id) => byId.get(id))
        .filter((t): t is NonNullable<typeof t> => Boolean(t))
        .map((t) => ({
          name: t.id,
          description: t.description,
          inputSchema: toolInputJsonSchema(t.parameters) as Record<string, unknown>,
        }));
      const rpc = await createMcpRpc(face);
      const listed = (await rpc('tools/list')).result.tools as Array<Record<string, unknown>>;
      const listedNames = new Set(listed.map((t) => String(t.name)));
      for (const writeTool of tc.requiredWriteTools) {
        expect(listedNames.has(writeTool), `${tc.label} missing write tool ${writeTool}`).toBe(
          true,
        );
      }
      const wireBytesWithMeta = Buffer.byteLength(JSON.stringify(listed), 'utf8');
      expect(wireBytesWithMeta, `${tc.label} wire bytes (${wireBytesWithMeta})`).toBeLessThan(
        46_000,
      );
      expect(
        listed.every(
          (t) => (t._meta as Record<string, unknown>)?.['antigravity/alwaysLoad'] === true,
        ),
      ).toBe(true);
    }
  });

  it('normalizes ACP MCP tool call titles by stripping Run mcp_novel_writing_<hash>_ wrapper', () => {
    const cases: Array<[unknown, string | undefined]> = [
      ['Run mcp_novel_writing_9228f59e_genre_contract_update', 'genre_contract_update'],
      ['mcp_novel_writing_deadbeef_outline_update', 'outline_update'],
      ['Call mcp_novel-writing_abcdef12_recall_story (x)', 'recall_story'],
      ['genre_contract_update', 'genre_contract_update'],
      ['   ', undefined],
      [undefined, undefined],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeAcpToolCallTitle(input)).toBe(expected);
    }
  });
});

describe('BUG-004 crash recovery & window close guard regression', () => {
  it('auto-reloads on non-clean render-process-gone up to 2 times within window and closes gracefully when exhausted', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const reload = vi.fn();
    const onReloadScheduled = vi.fn();
    const onReloadExhausted = vi.fn();
    const env = createMockCloseGuardEnv();

    attachWindowCloseGuard(env.win, env.ipc, {
      crashRecovery: {
        maxReloads: 2,
        windowMs: 60_000,
        reloadDelayMs: 100,
        now: () => nowMs,
        reload,
        onReloadScheduled,
        onReloadExhausted,
      },
    });

    env.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    expect(onReloadScheduled).toHaveBeenLastCalledWith({
      attempt: 1,
      reason: 'crashed',
      exitCode: 1,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).toHaveBeenCalledTimes(1);

    nowMs += 10_000;
    env.emitRenderProcessGone({ reason: 'oom', exitCode: 2 });
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(env.win.isDestroyed()).toBe(false);

    nowMs += 10_000;
    env.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    expect(onReloadExhausted).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.win.isDestroyed()).toBe(true);
  });

  it('skips wc.send on close when mainFrame is already destroyed', () => {
    const env = createMockCloseGuardEnv();
    env.setMainFrameDestroyed(true);
    attachWindowCloseGuard(env.win, env.ipc);

    env.win.close();
    expect(env.sentChannels).toEqual([]);
    expect(env.win.isDestroyed()).toBe(true);
  });

  it('never schedules or invokes reload once forceClose is active', async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const onRenderProcessGone = vi.fn(() => true);
    const onReloadScheduled = vi.fn();
    const onReloadExhausted = vi.fn();
    const env = createMockCloseGuardEnv({ deferDestroyOnClose: true });

    attachWindowCloseGuard(env.win, env.ipc, {
      onRenderProcessGone,
      crashRecovery: { reloadDelayMs: 100, reload, onReloadScheduled, onReloadExhausted },
    });

    env.win.close();
    env.emitCloseConfirmed();
    env.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    await vi.advanceTimersByTimeAsync(200);
    expect(onRenderProcessGone).not.toHaveBeenCalled();
    expect(onReloadScheduled).not.toHaveBeenCalled();
    expect(onReloadExhausted).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    const env2 = createMockCloseGuardEnv({ deferDestroyOnClose: true });
    attachWindowCloseGuard(env2.win, env2.ipc, { crashRecovery: { reloadDelayMs: 100, reload } });
    env2.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    env2.setCrashed(true);
    env2.win.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(reload).not.toHaveBeenCalled();
  });

  it('never schedules or invokes reload when isShuttingDown() is true', async () => {
    vi.useFakeTimers();
    let shuttingDown = true;
    const reload = vi.fn();
    const onReloadScheduled = vi.fn();
    const attach = (env: ReturnType<typeof createMockCloseGuardEnv>) =>
      attachWindowCloseGuard(env.win, env.ipc, {
        crashRecovery: {
          reloadDelayMs: 100,
          isShuttingDown: () => shuttingDown,
          reload,
          onReloadScheduled,
        },
      });

    const env = createMockCloseGuardEnv();
    attach(env);
    env.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    await vi.advanceTimersByTimeAsync(200);
    expect(onReloadScheduled).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    const env2 = createMockCloseGuardEnv();
    shuttingDown = false;
    attach(env2);
    env2.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    expect(onReloadScheduled).toHaveBeenCalledOnce();
    shuttingDown = true;
    await vi.advanceTimersByTimeAsync(150);
    expect(reload).not.toHaveBeenCalled();
  });

  it('bypasses minimize-to-tray via trayManager.requestExplicitQuit when crash reloads are exhausted', async () => {
    vi.useFakeTimers();
    const env = createMockCloseGuardEnv();
    const fakeTray: TrayInstanceLike = {
      setToolTip: vi.fn(),
      setContextMenu: vi.fn(),
      on: vi.fn(),
      destroy: vi.fn(),
      isDestroyed: () => false,
    };
    let quitStarted = false;
    const requestAppQuit = vi.fn(() => {
      quitStarted = true;
      if (!env.win.isDestroyed()) env.win.close();
    });
    const macosLifecycle = createMacosLifecycleController();
    const trayManager = createTrayManager({
      platform: 'win32',
      getMainWindow: () => env.win,
      isShutdownStarted: () => quitStarted,
      isMacosQuitting: () => macosLifecycle.isQuitting(),
      onExplicitQuitRequested: () => macosLifecycle.markBeforeQuit(),
      requestAppQuit,
      readPreferences: () => ({
        locale: 'zh-CN',
        closeBehavior: 'minimize-to-tray',
        showTrayIcon: true,
      }),
      fileExists: () => true,
      createTray: () => fakeTray,
      menuApi: { buildFromTemplate: (t) => t },
    });
    expect(trayManager.initialize()).toBe(true);

    const reloadRenderer = vi.fn();
    const logger = { warn: vi.fn(), error: vi.fn() };
    attachWindowCloseGuard(trayManager.wrapWindowForCloseGuard(env.win), env.ipc, {
      logger,
      mainShell: {
        trayManager,
        macosLifecycle,
        hasActiveDecon: () => false,
        isShuttingDown: () => quitStarted,
        reloadRenderer,
        requestAppQuit,
      },
    });

    env.win.close();
    expect(env.win.hide).toHaveBeenCalledTimes(1);
    expect(env.win.isDestroyed()).toBe(false);
    env.win.show?.();

    env.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    await vi.advanceTimersByTimeAsync(150);
    env.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    await vi.advanceTimersByTimeAsync(150);
    expect(reloadRenderer).toHaveBeenCalledTimes(2);

    env.emitRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    await vi.advanceTimersByTimeAsync(0);

    expect(trayManager.isExplicitQuitRequested()).toBe(true);
    expect(requestAppQuit).toHaveBeenCalledOnce();
    expect(env.win.hide).toHaveBeenCalledTimes(1);
    expect(env.win.isDestroyed()).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'renderer-crash-reload-exhausted', attempt: 2 }),
      expect.any(String),
    );
  });
});
