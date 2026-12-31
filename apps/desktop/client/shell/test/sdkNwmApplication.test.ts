import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SDK_NWM_ENGINE_VERSION } from '@closure/shared-contracts/server';
import type {
  SdkNwmCommand,
  SdkNwmOperationResult,
  SdkNwmSettingsCommand,
  SdkNwmRuntimeStatus,
} from '@closure/shared-contracts';
import type { VectorIntegrationOwner } from '../main/db/vectorIntegration';
import type { SdkNwmGenerations } from '../main/graphRag/generation';
import { SdkNwmApplication, type SdkNwmApplicationOptions } from '../main/graphRag/application';
import type { SdkNwmOperationAuthority } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import {
  _resetSdkNwmBackgroundRefreshStateForTests,
  _setSdkNwmPostWriteDebounceMsForTests,
  cancelAllSdkNwmPendingPostWriteRefreshes,
  cancelSdkNwmPendingPostWriteRefresh,
  getSdkNwmBackgroundRefreshDiagnostic,
  handleSdkNwmEmbeddingBecameAdmitted,
  hasPendingSdkNwmPostWriteRefresh,
  isLocalFreeEmbeddingOwner,
  scheduleBestEffortSdkNwmPostWriteRefresh,
  scheduleSdkNwmColdStartIfAbsent,
  type SdkNwmBuildTrigger,
} from '../main/graphRag/applicationProduction';
import { SdkNwmConfiguration } from '@closure/storage-engine/graphRag/configuration';
import { SDK_NWM_EXTRACTION_RECIPE_ID } from '../main/graphRag/nativeAuthorityBasis';
import { runSdkNwmIndexForProject } from '../main/runtime/piDurable/dialogueHostRegistry';

const mockState = vi.hoisted(() => ({
  projectsByPath: new Map<
    string,
    { projectId: string; path: string; deletedAt?: string; identityBackfillPending?: boolean }
  >(),
  generationsByProject: new Map<
    string,
    Array<{
      id: string;
      state: string;
      effect: string;
      payload: { branchId: string; recipes: { extraction: string; embedding: string } };
    }>
  >(),
}));

vi.mock('@closure/storage-engine/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/storage-engine/db')>()),
  closeDb: vi.fn(),
  getDb: () => ({}),
}));
vi.mock('@closure/storage-engine/db/projectRepository', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/storage-engine/db/projectRepository')>();
  return {
    ...actual,
    getProject: (p: string) => mockState.projectsByPath.get(path.resolve(p)),
    getProjectById: (id: string) =>
      [...mockState.projectsByPath.values()].find((r) => r.projectId === id),
  };
});
vi.mock('@closure/storage-engine/graphRag/generationRepository', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/storage-engine/graphRag/generationRepository')>();
  return {
    ...actual,
    listSdkNwmGenerations: (_db: unknown, projectId: string) =>
      mockState.generationsByProject.get(projectId) ?? [],
    listActiveSdkNwmGenerations: (_db: unknown, projectId: string) =>
      (mockState.generationsByProject.get(projectId) ?? []).filter((g) => g.state === 'active'),
  };
});

const roots: string[] = [];
afterEach(() => {
  _resetSdkNwmBackgroundRefreshStateForTests();
  mockState.projectsByPath.clear();
  mockState.generationsByProject.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-sdk-app-'));
  roots.push(root);
  // No pre-configuration required: built-in embedded engine defaults to enabled: true!
  const store = new SdkNwmConfiguration(path.join(root, 'settings.json'));
  const model = {
    provider: {
      descriptor: { model: 'EmbeddingGemma 2', recipeId: 'recipe', dimension: 768 },
      embed: vi.fn(),
    },
    selectionRevision: 'selection',
    assertCurrent: vi.fn(),
  } as unknown as VectorIntegrationOwner;
  let published: VectorIntegrationOwner | undefined = model;
  let nextStartup: Promise<void> | undefined;
  const events: string[] = [];
  const runtimes: Array<{
    options: import('@closure/storage-engine/graphRag/embeddedSqliteRuntime').EmbeddedSqliteGraphRuntimeOptions;
    status: SdkNwmRuntimeStatus;
    start: ReturnType<typeof vi.fn>;
    execute: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  const managers: Array<{
    runtime: Parameters<SdkNwmApplicationOptions['createGenerations']>[0]['runtime'];
    close: ReturnType<typeof vi.fn>;
  }> = [];

  const service = new SdkNwmApplication({
    configuration: store,
    graphsDbPath: path.join(root, 'sdk-nwm', 'graphs.sqlite'),
    onStatusError: vi.fn(),
    publishedEmbeddingOwner: () => published,
    assertProject: (projectId) => {
      if (!['a', 'b'].includes(projectId)) throw new Error('unknown project');
    },
    createRuntime(options) {
      const startup = nextStartup;
      nextStartup = undefined;
      const runtime = {
        options,
        status: { state: 'stopped' } as SdkNwmRuntimeStatus,
        start: vi.fn(async () => {
          await startup;
          runtime.status = {
            state: 'ready',
            sdkVersion: SDK_NWM_ENGINE_VERSION,
            vecAccelerated: true,
          };
        }),
        execute: vi.fn(async (command: SdkNwmCommand, authority: SdkNwmOperationAuthority) => {
          await authority.revalidate();
          authority.assertCurrent();
          return {
            binding: command.binding,
            graphName: 'sdk_nwm_owned',
            chunks: [],
            data: {},
          } as SdkNwmOperationResult;
        }),
        close: vi.fn(async () => {
          events.push(`runtime:${options.config.ownerId}`);
          runtime.status = { state: 'stopped' };
        }),
      };
      runtimes.push(runtime);
      return runtime;
    },
    createGenerations({ projectId, runtime }) {
      const manager = {
        runtime,
        close: vi.fn(async () => {
          events.push(`generations:${projectId}`);
        }),
      };
      managers.push(manager);
      return manager as unknown as SdkNwmGenerations;
    },
  });
  const command = (input: SdkNwmSettingsCommand) => service.command(input, () => {});
  return {
    service,
    command,
    store,
    runtimes,
    managers,
    model,
    events,
    holdNextStartup: (value: Promise<void>) => {
      nextStartup = value;
    },
    publish: (value?: VectorIntegrationOwner) => {
      published = value;
    },
  };
}

describe('App-owned embedded graph runtime lifecycle', () => {
  it('starts enabled out of the box, isolates project runtimes, and auto-enters ready via ensureProjectReady without model probes', async () => {
    const f = fixture();
    expect(f.service.read()).toMatchObject({ schemaVersion: 2, enabled: true });

    await f.service.ensureProjectReady('a');
    expect(f.service.read().projects[0]).toMatchObject({
      projectId: 'a',
      phase: 'ready',
      connection: 'not-checked',
      index: 'scope-required',
    });

    await f.service.withProject('a', async (project) => {
      expect(project.embedding.provider).toBe(f.model.provider);
    });
    await f.service.withProject('b', async () => {});
    expect(f.runtimes).toHaveLength(2);
    expect(f.runtimes.map((runtime) => runtime.options.config.ownerId)).toEqual(['a', 'b']);
    expect(f.runtimes[0]!.options.config.embedding).toEqual({
      modelName: 'EmbeddingGemma 2',
      recipeId: 'recipe',
      dimension: 768,
    });
    expect(f.model.provider.embed).not.toHaveBeenCalled();
    await f.service.close();
    expect(f.events).toEqual(['generations:a', 'generations:b', 'runtime:a', 'runtime:b']);
  });

  it('retains real authority through runtime operations and never supplies a default callback', async () => {
    const f = fixture();
    await f.service.withProject('a', async () => {});
    const callback = vi.fn();
    const revalidate = vi.fn(async () => {});
    const assertCurrent = vi.fn();
    const authority: SdkNwmOperationAuthority = {
      signal: new AbortController().signal,
      callback,
      revalidate,
      assertCurrent,
    };
    const command = {
      method: 'inspect',
      binding: { projectId: 'a', embeddingRecipeId: 'recipe' },
    } as SdkNwmCommand;
    await f.managers[0]!.runtime.execute(command, authority);
    expect(revalidate).toHaveBeenCalled();
    expect(assertCurrent).toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    const actual = f.runtimes[0]!.execute.mock.calls[0]![1] as SdkNwmOperationAuthority;
    const request = { kind: 'llm', prompt: 'real request' } as const;
    const context = { operationId: 'op', callbackId: 'callback', command, signal: actual.signal };
    await actual.callback(request, context);
    expect(callback).toHaveBeenCalledExactlyOnceWith(request, context);
    f.publish(undefined);
    expect(() => actual.assertCurrent()).toThrow('sdk-nwm/embedding-changed');
    await f.service.close();
  });

  it('supports stop/start and disable without restarting an explicitly stopped project', async () => {
    const f = fixture();
    await f.command({ action: 'start', projectId: 'a' });
    expect((await f.command({ action: 'stop', projectId: 'a' })).ok).toBe(true);
    await f.service.ensureProjectReady('a'); // Must respect explicit user stop!
    await expect(f.service.withProject('a', async () => {})).rejects.toThrow(
      'sdk-nwm/runtime-not-started',
    );
    expect(f.runtimes).toHaveLength(1);
    expect((await f.command({ action: 'start', projectId: 'a' })).ok).toBe(true);
    expect(f.runtimes).toHaveLength(2);
    const result = await f.command({
      action: 'set-enabled',
      expectedRevision: f.store.read().revision,
      enabled: false,
    });
    expect(result.ok).toBe(true);
    expect(f.service.read().enabled).toBe(false);
    await expect(f.service.withProject('b', async () => {})).rejects.toThrow('sdk-nwm/disabled');
    await f.service.close();
  });

  it('requires an actually published embedding owner before starting any runtime', async () => {
    const f = fixture();
    f.publish(undefined);
    expect(await f.command({ action: 'start', projectId: 'a' })).toEqual({
      ok: false,
      errorCode: 'embedding-unavailable',
    });
    expect(f.runtimes).toHaveLength(0);
    await f.service.close();
  });

  it('joins a runtime whose startup was still pending when the App closed', async () => {
    const f = fixture();
    const startup = deferred<void>();
    f.holdNextStartup(startup.promise);
    const starting = f.command({ action: 'start', projectId: 'a' });
    await Promise.resolve();
    expect(f.runtimes[0]!.start).toHaveBeenCalledOnce();
    const closing = f.service.close();
    startup.resolve();
    expect(await starting).toEqual({ ok: false, errorCode: 'runtime-start-failed' });
    await closing;
    expect(f.runtimes[0]!.close).toHaveBeenCalledOnce();
    expect(f.service.read().projects[0]!.phase).toBe('stopped');
  });

  it('cancels and joins work before shutdown resolves; reuses the original close promise', async () => {
    const f = fixture();
    const held = deferred<void>();
    const started = deferred<void>();
    const call = f.service.withProject('a', async (project) => {
      project.signal.addEventListener('abort', () => started.resolve(), { once: true });
      started.resolve();
      await held.promise;
    });
    await started.promise;
    let closed = false;
    const close = f.service.close();
    expect(f.service.close()).toBe(close);
    void close.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    held.resolve();
    await expect(call).rejects.toThrow();
    await close;
    expect(f.runtimes[0]!.close).toHaveBeenCalledOnce();
    expect(f.events).toEqual(['generations:a', 'runtime:a']);
  });

  it('retires old embedding runtimes without unloading their model and preserves close failure on retry', async () => {
    const f = fixture();
    await f.command({ action: 'start', projectId: 'a' });
    f.publish(undefined);
    await f.service.embeddingChanged();
    expect(f.service.read().projects[0]!.phase).toBe('stopped');
    expect(f.runtimes[0]!.close).toHaveBeenCalledOnce();
    f.publish(f.model);
    await f.command({ action: 'start', projectId: 'a' });
    f.runtimes[1]!.close.mockRejectedValue(new Error('sensitive internal DB path error'));
    expect(await f.command({ action: 'retry', projectId: 'a' })).toEqual({
      ok: false,
      errorCode: 'shutdown-failed',
    });
    expect(f.runtimes).toHaveLength(2);
    expect(JSON.stringify(f.service.read())).not.toContain('sensitive internal');
    await expect(f.service.close()).rejects.toThrow('sdk-nwm/shutdown-failed');
  });

  it('checks real Main caller eligibility after queued work, before persistent configuration changes', async () => {
    const f = fixture();
    const before = f.store.read();
    const result = await f.service.command(
      { action: 'set-enabled', expectedRevision: before.revision, enabled: false },
      () => {
        throw new Error('sender changed');
      },
    );
    expect(result).toEqual({ ok: false, errorCode: 'operation-failed' });
    expect(f.store.read().revision).toBe(before.revision);
    await f.service.close();
  });

  it('short-circuits 00000 showcase sandbox across ensureProjectReady, command, withProject, background schedulers, and runSdkNwmIndexForProject', async () => {
    _resetSdkNwmBackgroundRefreshStateForTests();
    const f = fixture();
    await f.service.ensureProjectReady('00000');
    expect(f.runtimes).toHaveLength(0);
    expect(f.service.read().projects).toEqual([]);

    expect(await f.command({ action: 'start', projectId: '00000' })).toEqual({
      ok: false,
      errorCode: 'disabled',
    });
    expect(await f.command({ action: 'retry', projectId: '00000' })).toEqual({
      ok: false,
      errorCode: 'disabled',
    });
    expect(f.runtimes).toHaveLength(0);

    await expect(f.service.withProject('00000', async () => 'should-not-run')).rejects.toThrow(
      'showcase-sandbox-readonly',
    );
    expect(f.runtimes).toHaveLength(0);

    const triggerBuild = vi.fn<SdkNwmBuildTrigger>(async () => undefined);
    const showcaseDir = path.resolve('showcase-sandbox', 'magical-girl-rice-shower');
    expect(
      scheduleSdkNwmColdStartIfAbsent({
        projectPath: showcaseDir,
        projectId: '00000',
        reason: 'test-cold-start',
        application: f.service,
        triggerBuild,
      }),
    ).toBe(false);
    scheduleBestEffortSdkNwmPostWriteRefresh({
      projectPath: showcaseDir,
      reason: 'test-post-write',
      application: f.service,
      triggerBuild,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(triggerBuild).not.toHaveBeenCalled();

    await expect(
      runSdkNwmIndexForProject(
        {
          projectPath: showcaseDir,
          projectId: '00000',
          actionId: 'blocked',
          selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
          branchId: 'main',
          recipes: { extraction: 'deterministic-v1', embedding: 'recipe' },
          embedding: {
            provider: f.model.provider,
            selectionRevision: 'selection',
            recipeId: 'recipe',
            modelName: 'EmbeddingGemma 2',
            dimension: 768,
          },
        },
        async () => 'never',
      ),
    ).rejects.toThrow('showcase-sandbox-readonly');

    expect(f.model.provider.embed).not.toHaveBeenCalled();
    await f.service.close();
  });

  it('enforces local-free embedding gate and skips silent auto-build under remote paid embedding', async () => {
    const f = fixture();
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-sdk-gate-'));
    roots.push(projectDir);
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectDir, 'chapters', 'ch_001.md'), '# 第一章\n\n正文内容。', 'utf8');
    mockState.projectsByPath.set(path.resolve(projectDir), {
      projectId: 'a',
      path: path.resolve(projectDir),
    });

    const localExplicitOwner = {
      provider: {
        descriptor: {
          mode: 'local',
          model: 'EmbeddingGemma 2',
          recipeId: 'recipe-local',
          dimension: 768,
        },
        embed: vi.fn(),
      },
      selectionRevision: 'local-rev',
      assertCurrent: vi.fn(),
    } as unknown as VectorIntegrationOwner;
    const remotePaidOwner = {
      provider: {
        descriptor: {
          mode: 'remote',
          model: 'text-embedding-3-small',
          modelRef: { keyId: 'k1', modelId: 'text-embedding-3-small' },
          endpointIdentity: 'a'.repeat(64),
          protocol: 'openai-compatible',
          selectionRevision: 'remote-rev',
          recipeId: 'recipe-remote',
          dimension: 1536,
        },
        embed: vi.fn(),
      },
      selectionRevision: 'remote-rev',
      assertCurrent: vi.fn(),
    } as unknown as VectorIntegrationOwner;

    expect(isLocalFreeEmbeddingOwner(localExplicitOwner)).toBe(true);
    expect(isLocalFreeEmbeddingOwner(f.model)).toBe(true);
    expect(isLocalFreeEmbeddingOwner(remotePaidOwner)).toBe(false);
    expect(isLocalFreeEmbeddingOwner(undefined)).toBe(false);

    const triggerBuild = vi.fn<SdkNwmBuildTrigger>(async () => undefined);
    // Cloud paid embedding MUST skip all silent background triggers.
    expect(
      scheduleSdkNwmColdStartIfAbsent({
        projectPath: projectDir,
        projectId: 'a',
        reason: 'cloud-cold-start',
        application: f.service,
        publishedEmbeddingOwner: () => remotePaidOwner,
        triggerBuild,
      }),
    ).toBe(false);
    scheduleBestEffortSdkNwmPostWriteRefresh({
      projectPath: projectDir,
      reason: 'cloud-post-write',
      debounceMs: 0,
      application: f.service,
      publishedEmbeddingOwner: () => remotePaidOwner,
      triggerBuild,
    });
    const admittedRemote = await handleSdkNwmEmbeddingBecameAdmitted({
      application: f.service,
      projectDirs: [projectDir],
      publishedEmbeddingOwner: () => remotePaidOwner,
      triggerBuild,
    });
    expect(admittedRemote).toEqual([]);
    await new Promise((r) => setTimeout(r, 25));
    expect(triggerBuild).not.toHaveBeenCalled();

    // Switching to local free embedding allows cold-start auto-build immediately.
    expect(
      scheduleSdkNwmColdStartIfAbsent({
        projectPath: projectDir,
        projectId: 'a',
        reason: 'local-cold-start',
        application: f.service,
        publishedEmbeddingOwner: () => localExplicitOwner,
        triggerBuild,
      }),
    ).toBe(true);
    await vi.waitFor(() => {
      expect(triggerBuild).toHaveBeenCalledTimes(1);
    });
    expect(triggerBuild.mock.calls[0]![0]).toMatchObject({
      projectId: 'a',
      projectPath: path.resolve(projectDir),
    });
    await f.service.close();
  });

  it('auto-builds active non-00000 projects when local embedding becomes admitted and catches up stale model recipes', async () => {
    const f = fixture();
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-sdk-admitted-'));
    roots.push(projectDir);
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectDir, 'chapters', 'ch_001.md'), '# 第一章\n\n正文内容。', 'utf8');
    mockState.projectsByPath.set(path.resolve(projectDir), {
      projectId: 'a',
      path: path.resolve(projectDir),
    });

    // Seed an active generation built with an OLD embedding recipe -> must be detected as stale!
    mockState.generationsByProject.set('a', [
      {
        id: 'gen-old',
        state: 'active',
        effect: 'built',
        payload: {
          branchId: 'sdk-nwm-branch:old',
          recipes: { extraction: SDK_NWM_EXTRACTION_RECIPE_ID, embedding: 'old-recipe-v0' },
        },
      },
    ]);

    const showcaseDir = path.resolve('showcase-sandbox', 'magical-girl-rice-shower');
    const triggerBuild = vi.fn<SdkNwmBuildTrigger>(async () => undefined);
    const triggered = await handleSdkNwmEmbeddingBecameAdmitted({
      application: f.service,
      projectDirs: [showcaseDir, projectDir],
      publishedEmbeddingOwner: () => f.model,
      triggerBuild,
    });
    expect(triggered).toEqual(['a']);
    await vi.waitFor(() => {
      expect(triggerBuild).toHaveBeenCalledTimes(1);
    });
    expect(f.service.read().projects.find((p) => p.projectId === 'a')?.phase).toBe('ready');

    // Once active generation matches current extraction + embedding recipe, cold-start skips!
    _resetSdkNwmBackgroundRefreshStateForTests();
    mockState.generationsByProject.set('a', [
      {
        id: 'gen-current',
        state: 'active',
        effect: 'built',
        payload: {
          branchId: 'sdk-nwm-branch:current',
          recipes: { extraction: SDK_NWM_EXTRACTION_RECIPE_ID, embedding: 'recipe' },
        },
      },
    ]);
    expect(
      scheduleSdkNwmColdStartIfAbsent({
        projectPath: projectDir,
        projectId: 'a',
        reason: 'already-current',
        application: f.service,
        publishedEmbeddingOwner: () => f.model,
        triggerBuild,
      }),
    ).toBe(false);
    expect(triggerBuild).toHaveBeenCalledTimes(1);
    await f.service.close();
  });

  it('debounces rapid post-write refreshes, deduplicates in-flight writes, and clears pending timers on cancel/unwatch', async () => {
    const f = fixture();
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-sdk-debounce-'));
    roots.push(projectDir);
    mockState.projectsByPath.set(path.resolve(projectDir), {
      projectId: 'a',
      path: path.resolve(projectDir),
    });

    _setSdkNwmPostWriteDebounceMsForTests(45);
    const firstGate = deferred<void>();
    let buildCalls = 0;
    const triggerBuild = vi.fn(async () => {
      buildCalls += 1;
      if (buildCalls === 1) await firstGate.promise;
    });

    // 4 rapid writes within 45ms debounce window -> coalesced into 1 build.
    for (let i = 1; i <= 4; i++) {
      scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath: projectDir,
        reason: `rapid-save:${i}`,
        application: f.service,
        publishedEmbeddingOwner: () => f.model,
        triggerBuild,
      });
    }
    expect(hasPendingSdkNwmPostWriteRefresh(projectDir)).toBe(true);
    expect(triggerBuild).not.toHaveBeenCalled();

    await vi.waitFor(
      () => {
        expect(triggerBuild).toHaveBeenCalledTimes(1);
      },
      { timeout: 1_000 },
    );
    expect(getSdkNwmBackgroundRefreshDiagnostic(projectDir)?.reason).toBe('rapid-save:4');

    // Writes arriving while first build is in-flight coalesce into a single follow-up build.
    scheduleBestEffortSdkNwmPostWriteRefresh({
      projectPath: projectDir,
      reason: 'in-flight-write:1',
      application: f.service,
      publishedEmbeddingOwner: () => f.model,
      triggerBuild,
    });
    scheduleBestEffortSdkNwmPostWriteRefresh({
      projectPath: projectDir,
      reason: 'in-flight-write:2',
      application: f.service,
      publishedEmbeddingOwner: () => f.model,
      triggerBuild,
    });
    expect(triggerBuild).toHaveBeenCalledTimes(1);
    firstGate.resolve();

    await vi.waitFor(
      () => {
        expect(triggerBuild).toHaveBeenCalledTimes(2);
      },
      { timeout: 1_000 },
    );
    expect(getSdkNwmBackgroundRefreshDiagnostic(projectDir)).toMatchObject({
      state: 'succeeded',
      reason: 'in-flight-write:2',
    });

    // Pending debounce timer is cleanly cancelled on project unwatch / shutdown.
    scheduleBestEffortSdkNwmPostWriteRefresh({
      projectPath: projectDir,
      reason: 'will-be-unwatched',
      debounceMs: 60,
      application: f.service,
      publishedEmbeddingOwner: () => f.model,
      triggerBuild,
    });
    expect(hasPendingSdkNwmPostWriteRefresh(projectDir)).toBe(true);
    cancelSdkNwmPendingPostWriteRefresh(projectDir);
    expect(hasPendingSdkNwmPostWriteRefresh(projectDir)).toBe(false);

    scheduleBestEffortSdkNwmPostWriteRefresh({
      projectPath: projectDir,
      reason: 'will-be-cancelled-all',
      debounceMs: 60,
      application: f.service,
      publishedEmbeddingOwner: () => f.model,
      triggerBuild,
    });
    expect(hasPendingSdkNwmPostWriteRefresh(projectDir)).toBe(true);
    cancelAllSdkNwmPendingPostWriteRefreshes();
    expect(hasPendingSdkNwmPostWriteRefresh(projectDir)).toBe(false);

    await new Promise((r) => setTimeout(r, 90));
    expect(triggerBuild).toHaveBeenCalledTimes(2);
    await f.service.close();
  });
});
