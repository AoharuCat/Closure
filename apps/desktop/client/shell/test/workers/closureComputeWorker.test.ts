import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMainShutdownCoordinator,
  type MainShutdownCoordinatorDeps,
} from '../../main/lifecycle/mainShutdownCoordinator';
import { attachComputeWorkerPort } from '../../main/workers/closureComputeWorker';
import {
  ClosureComputeWorkerClient,
  disposeClosureComputeWorker,
  hasActiveClosureComputeWorker,
  resolveDefaultWorkerEntryPath,
  type UtilityProcessChildLike,
  type UtilityProcessForkFn,
} from '../../main/workers/computeWorkerClient';
import type {
  ComputeWorkerRequestMessage,
  ComputeWorkerResponseMessage,
} from '../../main/workers/computeWorkerProtocol';

function createMockUtilityProcessBridge(options: { dropShutdownAck?: boolean } = {}) {
  const spawnedChildren: Array<{
    child: UtilityProcessChildLike;
    killSpy: ReturnType<typeof vi.fn>;
    crash: (code?: number) => void;
  }> = [];

  const fork: UtilityProcessForkFn = () => {
    const messageListeners: Array<(msg: unknown) => void> = [];
    const exitListeners: Array<(code: number) => void> = [];
    let workerOnMsg: ((msg: ComputeWorkerRequestMessage) => void) | null = null;
    let exited = false;

    const killSpy = vi.fn(() => {
      if (!exited) {
        exited = true;
        for (const fn of exitListeners) fn(1);
      }
      return true;
    });

    attachComputeWorkerPort({
      postMessage: (resp: ComputeWorkerResponseMessage) => {
        if (options.dropShutdownAck && resp.type === 'shutdown-ack') return;
        queueMicrotask(() => {
          for (const fn of messageListeners) fn(resp);
        });
      },
      onMessage: (handler) => {
        workerOnMsg = handler;
      },
      close: () => {
        if (!options.dropShutdownAck && !exited) {
          exited = true;
          queueMicrotask(() => {
            for (const fn of exitListeners) fn(0);
          });
        }
      },
    });

    const child: UtilityProcessChildLike = {
      pid: 40_000 + spawnedChildren.length,
      postMessage: (msg: unknown) => {
        queueMicrotask(() => {
          workerOnMsg?.(msg as ComputeWorkerRequestMessage);
        });
      },
      on: (event: 'message' | 'exit', listener: (arg: any) => void) => {
        if (event === 'message') messageListeners.push(listener);
        else exitListeners.push(listener);
      },
      kill: killSpy,
    };

    const crash = (code = 137) => {
      if (exited) return;
      exited = true;
      for (const fn of exitListeners) fn(code);
    };

    spawnedChildren.push({ child, killSpy, crash });
    return child;
  };

  return { fork, spawnedChildren };
}

describe('ClosureComputeWorker (Wave 24B Lane 5)', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w24b-worker-'));
    mkdirSync(path.join(tmpRoot, 'chapters'), { recursive: true });
    mkdirSync(path.join(tmpRoot, '.closure'), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('executes fs-bfs-search, doc-chunk-stats, and static-prose-lint via Electron utilityProcess.fork() bridge and skips .closure metadata', async () => {
    writeFileSync(
      path.join(tmpRoot, 'chapters', 'ch-001.md'),
      '# 第一章 星图\n\n林砚走进钟楼。“钥匙在哪里？”沈清河说道。\n',
      'utf8',
    );
    writeFileSync(
      path.join(tmpRoot, '.closure', 'secret-ignore.md'),
      '钥匙在哪里 — must be skipped because .closure is excluded',
      'utf8',
    );

    const bridge = createMockUtilityProcessBridge();
    const client = new ClosureComputeWorkerClient({
      transport: 'utility-process',
      utilityProcessFork: bridge.fork,
    });

    try {
      const pong = await client.ping();
      expect(pong).toBeGreaterThan(0);
      expect(bridge.spawnedChildren).toHaveLength(1);
      expect(client.getStats().mode).toBe('utility-process');

      // 1. fs-bfs-search
      const searchRes = await client.fsBfsSearch({
        rootDir: tmpRoot,
        query: '钥匙',
      });
      expect(searchRes.scannedFiles).toBe(1);
      expect(searchRes.matches).toHaveLength(1);
      expect(searchRes.matches[0]!.relPath).toBe('chapters/ch-001.md');
      expect(searchRes.matches[0]!.line).toBe(3);

      // 2. doc-chunk-stats
      const statsRes = await client.docChunkStats({
        text: '# 卷一\n\n## 第一章\n\n“你好世界。”林砚说道。Hello world 2026。',
      });
      expect(statsRes.headings).toHaveLength(2);
      expect(statsRes.cjkCharCount).toBeGreaterThan(10);
      expect(statsRes.latinWordCount).toBe(3);
      expect(statsRes.dialogueCharCount).toBe(5);
      expect(statsRes.dialogueRatio).toBeGreaterThan(0);

      // 3. static-prose-lint (L1-L4 detection)
      const lintSample = [
        '他不由得深吸一口气，空气仿佛凝固了！！！',
        '',
        '他走到窗边。“别过来。”他说道。“站住。”他说道。“听见没。”他说道。',
        '',
        '他转身离去。',
        '',
        '他停下脚步。',
        '',
        '一'.repeat(650),
      ].join('\n');
      const lintRes = await client.staticProseLint({ text: lintSample });
      const levels = new Set(lintRes.issues.map((i) => i.level));
      expect(levels.has('L1')).toBe(true);
      expect(levels.has('L2')).toBe(true);
      expect(levels.has('L3')).toBe(true);
      expect(levels.has('L4')).toBe(true);
      expect(lintRes.overallScore).toBeLessThan(100);
      expect(client.getStats().totalCompleted).toBe(3);
    } finally {
      await client.dispose();
    }

    // Graceful shutdown ack arrived -> no hard kill needed!
    expect(bridge.spawnedChildren[0]!.killSpy).not.toHaveBeenCalled();
    expect(client.isDisposed()).toBe(true);
  });

  it('auto-restarts after unexpected worker crash up to maxRestarts cap and rejects calls beyond cap', async () => {
    const bridge = createMockUtilityProcessBridge();
    const client = new ClosureComputeWorkerClient({
      transport: 'utility-process',
      utilityProcessFork: bridge.fork,
      maxRestarts: 2,
    });

    try {
      await client.ping();
      expect(bridge.spawnedChildren).toHaveLength(1);

      // Crash #1 -> auto-restarts lazily on next task
      bridge.spawnedChildren[0]!.crash(137);
      expect(client.getStats().restartCount).toBe(1);
      const res1 = await client.docChunkStats({ text: '崩溃恢复一。' });
      expect(res1.cjkCharCount).toBe(5);
      expect(bridge.spawnedChildren).toHaveLength(2);

      // Crash #2 -> still within cap (restartCount=2 <= maxRestarts=2)
      bridge.spawnedChildren[1]!.crash(139);
      const res2 = await client.docChunkStats({ text: '崩溃恢复二。' });
      expect(res2.cjkCharCount).toBe(5);
      expect(bridge.spawnedChildren).toHaveLength(3);

      // Crash #3 -> exceeds cap (restartCount=3 > maxRestarts=2)
      bridge.spawnedChildren[2]!.crash(1);
      await expect(client.docChunkStats({ text: '超出上限' })).rejects.toThrow(
        'compute-worker/restart-limit-exceeded:2',
      );
    } finally {
      await client.dispose();
    }
  });

  it('falls back seamlessly to in-process mode under Vitest, honors AbortSignal cancellation, and force-kills hung workers on dispose', async () => {
    const inProcClient = new ClosureComputeWorkerClient({ transport: 'in-process' });
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(
        inProcClient.docChunkStats({ text: '测试取消' }, { signal: controller.signal }),
      ).rejects.toThrow('compute-worker/aborted');
      expect(inProcClient.getStats().totalCancelled).toBe(1);

      const okRes = await inProcClient.docChunkStats({ text: '# 标题\n\n正文内容测试。' });
      expect(okRes.headings).toHaveLength(1);
      expect(inProcClient.getStats().mode).toBe('in-process');
    } finally {
      await inProcClient.dispose();
    }

    // Hung worker (no shutdown-ack) -> force-killed after shutdownGraceMs
    const hungBridge = createMockUtilityProcessBridge({ dropShutdownAck: true });
    const hungClient = new ClosureComputeWorkerClient({
      transport: 'utility-process',
      utilityProcessFork: hungBridge.fork,
      shutdownGraceMs: 40,
    });
    await hungClient.ping();
    await hungClient.dispose(40);
    expect(hungBridge.spawnedChildren[0]!.killSpy).toHaveBeenCalledOnce();
  });

  it('disposes ClosureComputeWorker via MainShutdownCoordinator strictly BEFORE closeAllDbs / closeRegistryDb (normal & failed quit)', async () => {
    const events: string[] = [];
    const coordinatorRef: { current?: ReturnType<typeof createMainShutdownCoordinator> } = {};
    const baseDeps: MainShutdownCoordinatorDeps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      stopObservability: () => {},
      onBeginQuitDrain: () => {},
      sealMineruInstallation: () => {},
      startNativeParseDrain: async () => {},
      startSdkNwmDrain: async () => {},
      retireMineruInstallation: async () => {},
      getMineruMaintenanceFailure: () => undefined,
      startLlamaDrain: async () => {},
      disposeRerankerResourcesIpc: () => {},
      disposeLocalLlamaResourcesIpc: () => {},
      closeH2oResourceService: async () => {},
      closeRerankerResources: async () => {},
      prepareEmbeddingQuit: async () => {},
      closeBrowserResearchHosts: async () => {},
      closeAllDialogueHosts: async () => {},
      disposeAntigravityAcpHostPool: async () => {},
      closeChatGPTAuth: async () => {},
      disposeOpenRouterIpc: () => {},
      cancelOpenRouterSignIn: async () => {},
      stopSyncWatchersAndRuntimes: () => {},
      closeVectorIntegration: async (onBeforeClose) => {
        await onBeforeClose();
      },
      stopGlobalMaterialWatcher: () => {},
      sealGlobalMaterialResources: () => {},
      closeAllGlobalMaterialOwners: async () => {},
      finishEmbeddingQuit: async () => {},
      disposeDerivedIndexBus: async () => {
        events.push('derived-index-bus-disposed');
      },
      disposeComputeWorker: async () => {
        events.push('compute-worker-disposed');
      },
      hasBackupPendingWork: () => false,
      flushBackupsWithBudget: async () => {},
      wasAgyBridgeUsed: () => false,
      disposeAllSessionTranscriptSinks: () => {
        events.push('transcripts-closed');
      },
      closeDurableGatewayOnQuit: () => {
        events.push('durable-gateway-closed');
      },
      closeAllAgentSessionDbs: () => {
        events.push('agent-session-dbs-closed');
      },
      isRegistryDbOpen: () => false,
      purgeShowcaseGlobalSqliteData: () => {},
      clearEphemeralShowcaseProject: () => {},
      closeRegistryDb: () => {
        events.push('close-all-dbs');
      },
      closeDesktopLogs: async () => ({ healthy: true }),
      requestAppQuit: () => {
        coordinatorRef.current!.handleWillQuit({ preventDefault: () => {} });
      },
      exitApp: (code) => {
        events.push(`exit-${code}`);
      },
    };

    const coordinator = createMainShutdownCoordinator(baseDeps);
    coordinatorRef.current = coordinator;
    coordinator.handleWillQuit({ preventDefault: () => {} });
    await vi.waitFor(() => expect(events).toContain('exit-0'));

    expect(events).toContain('compute-worker-disposed');
    expect(events.indexOf('compute-worker-disposed')).toBeLessThan(events.indexOf('close-all-dbs'));
    expect(events.indexOf('compute-worker-disposed')).toBeLessThan(
      events.indexOf('agent-session-dbs-closed'),
    );

    // Failed native shutdown path also drains compute worker BEFORE closing SQLite DBs!
    const failEvents: string[] = [];
    const failCoordinator = createMainShutdownCoordinator({
      ...baseDeps,
      startLlamaDrain: async () => {
        throw new Error('llama-fail');
      },
      disposeComputeWorker: async () => {
        failEvents.push('fail-compute-worker-disposed');
      },
      closeRegistryDb: () => {
        failEvents.push('fail-close-all-dbs');
      },
      exitApp: (code) => {
        failEvents.push(`fail-exit-${code}`);
      },
    });
    failCoordinator.handleWillQuit({ preventDefault: () => {} });
    await vi.waitFor(() => expect(failEvents).toContain('fail-exit-1'));
    expect(failEvents.indexOf('fail-compute-worker-disposed')).toBeLessThan(
      failEvents.indexOf('fail-close-all-dbs'),
    );
  });

  it('never lazy-spawns singleton worker on dispose and resolves dist/main/closureComputeWorker.cjs cleanly', async () => {
    await disposeClosureComputeWorker();
    expect(hasActiveClosureComputeWorker()).toBe(false);
    await disposeClosureComputeWorker();
    expect(hasActiveClosureComputeWorker()).toBe(false);

    // Simulate built dist/main/closureComputeWorker.cjs resolution
    const distMainDir = path.join(tmpRoot, 'dist', 'main');
    mkdirSync(distMainDir, { recursive: true });
    const builtEntry = path.join(distMainDir, 'closureComputeWorker.cjs');
    writeFileSync(builtEntry, '// built worker stub\n', 'utf8');

    expect(resolveDefaultWorkerEntryPath(distMainDir)).toBe(builtEntry);
    expect(resolveDefaultWorkerEntryPath(tmpRoot, tmpRoot)).toBe(builtEntry);
  });
});
