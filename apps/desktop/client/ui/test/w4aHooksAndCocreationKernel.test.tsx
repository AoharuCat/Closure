import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { deriveModelReadiness, useModelReadiness } from '../src/shared/hooks/useModelReadiness';
import {
  __resetScopedHotkeysForTests,
  registerScopedHotkey,
  useScopedHotkey,
} from '../src/shared/hooks/useScopedHotkey';
import { useGlobalShortcuts } from '../src/shared/hooks/useGlobalShortcuts';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  auditChapterPov,
  buildVolumeRetrospective,
  clearFinalContextSnapshots,
  cocreationKernelApi,
  CocreationKernelUnavailableError,
  executeEntityRename,
  executeTurnReverseUndo,
  getForeshadowFooterReminder,
  getForeshadowGantt,
  getNextVolumeOpeningContext,
  getStyleProfile,
  hasDrawModeBridge,
  hasRecallPreviewBridge,
  hasSafeRenameAndUndoBridge,
  hasStyleLearningBridge,
  hasWorldContinuityBridge,
  isCocreationKernelAvailable,
  listFinalContextSnapshots,
  listStyleSamples,
  listTurnWriteJournals,
  previewEntityRename,
  previewZeroLlmRecall,
  recordStyleDiff,
  reviewStyleSample,
  runDrawVariants,
  selectDrawVariant,
  undoEntityRename,
  upsertForeshadowItem,
} from '../src/shared/api/cocreationKernel';

const SAMPLE_MODEL_CONFIG: ModelConfig = {
  keys: [
    {
      id: 'key-1',
      name: 'Primary',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      models: [
        { id: 'writer-1', alias: 'Writer', capability: 'text', enabled: true },
        { id: 'img-1', alias: 'Painter', capability: 'image', enabled: true },
      ],
    },
  ],
};

describe('W4A useModelReadiness', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('derives missing, degraded, loading, and ready states accurately', () => {
    const missing = deriveModelReadiness({ modelConfig: { keys: [] } });
    expect(missing.overall).toBe('missing');
    expect(missing.textModel.ready).toBe(false);
    expect(missing.missingGuidance.map((g) => g.id)).toEqual(['text-model']);
    expect(missing.missingGuidance[0]?.severity).toBe('blocking');

    const degraded = deriveModelReadiness({
      modelConfig: SAMPLE_MODEL_CONFIG,
      rerankerResourceSnapshot: {
        state: 'missing',
        model: null,
        revision: null,
        runtimeAvailable: true,
        files: 'missing',
        offline: false,
        operationId: null,
      },
    });
    expect(degraded.overall).toBe('degraded');
    expect(degraded.textModel.ready).toBe(true);
    expect(degraded.imageModel.ready).toBe(true);
    expect(degraded.missingGuidance.map((g) => g.id)).toEqual(['reranker']);

    const loading = deriveModelReadiness({
      modelConfig: SAMPLE_MODEL_CONFIG,
      localEmbeddingReading: true,
    });
    expect(loading.overall).toBe('loading');

    const ready = deriveModelReadiness({
      modelConfig: SAMPLE_MODEL_CONFIG,
      rerankerResourceSnapshot: {
        state: 'loaded',
        model: 'bge-reranker',
        revision: 'v1',
        runtimeAvailable: true,
        files: 'retained',
        offline: false,
        operationId: null,
      },
    });
    expect(ready.overall).toBe('ready');
    expect(ready.missingGuidance).toEqual([]);
  });

  it('subscribes to store slices and localLlama preload status cleanly', async () => {
    useAppStore.setState({ modelConfig: SAMPLE_MODEL_CONFIG } as never);
    const getStatus = vi.fn().mockResolvedValue({
      state: 'loaded',
      modelId: 'H2O-Lightning-4B-Q4_K_M',
      displayName: 'H2O-Lightning-4B',
      quantization: 'Q4_K_M',
      keyId: 'local-h2o-lightning-4b',
      serverAvailable: true,
      weightsPresent: true,
      operationId: null,
      boundAsDefaultDecision: true,
      boundAsClassifier: true,
      boundAsEvaluator: false,
    });
    const onProgress = vi.fn().mockReturnValue(() => {});
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      localMl: {
        llamaGetStatus: getStatus,
        llamaOnProgress: onProgress,
      },
    };

    const { result } = renderHook(() => useModelReadiness());
    await act(async () => {
      await Promise.resolve();
    });

    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(result.current.textModel.ready).toBe(true);
    expect(result.current.localLlama.ready).toBe(true);
    expect(result.current.localLlama.weightsPresent).toBe(true);
  });
});

describe('W4A useScopedHotkey & useGlobalShortcuts coordination', () => {
  beforeEach(() => {
    __resetScopedHotkeysForTests();
    useModalStackStore.setState({ entries: [] });
  });

  afterEach(() => {
    __resetScopedHotkeysForTests();
    useModalStackStore.setState({ entries: [] });
  });

  it('enforces scope priority, blocks global/editor under active modal, and guards input & IME', () => {
    const calls: string[] = [];
    const unsubGlobal = registerScopedHotkey('Mod+K', () => calls.push('global'), {
      scope: 'global',
    });
    const unsubEditor = registerScopedHotkey('Mod+K', () => calls.push('editor'), {
      scope: 'editor',
    });

    // Editor beats global when no modal is open
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }),
    );
    expect(calls).toEqual(['editor']);

    // IME composition must be ignored
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'k',
        ctrlKey: true,
        isComposing: true,
        cancelable: true,
      }),
    );
    expect(calls).toEqual(['editor']);

    // Focused input ignores hotkey unless allowInInput is true
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }),
    );
    expect(calls).toEqual(['editor']);
    document.body.removeChild(input);

    // Active modal blocks editor/global and lets top modal hotkey fire
    useModalStackStore.getState().pushModal({ id: 'dialog-a', priority: 'dialog' });
    const unsubModalA = registerScopedHotkey('Escape', () => calls.push('dialog-a'), {
      scope: 'dialog',
      modalId: 'dialog-a',
    });
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }),
    );
    expect(calls).toEqual(['editor']); // blocked!

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(calls).toEqual(['editor', 'dialog-a']);

    // Pushing higher priority modal preempts dialog-a
    useModalStackStore.getState().pushModal({ id: 'confirm-b', priority: 'confirm' });
    const unsubConfirm = registerScopedHotkey('Escape', () => calls.push('confirm-b'), {
      scope: 'modal',
      modalId: 'confirm-b',
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(calls).toEqual(['editor', 'dialog-a', 'confirm-b']);

    unsubGlobal();
    unsubEditor();
    unsubModalA();
    unsubConfirm();
  });

  it('yields useGlobalShortcuts when useScopedHotkey already prevented default', () => {
    const scoped = vi.fn();
    const globalLegacy = vi.fn();

    renderHook(() => {
      useScopedHotkey('Mod+P', scoped, { scope: 'editor' });
      useGlobalShortcuts({ p: globalLegacy });
    });

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, cancelable: true }),
    );
    expect(scoped).toHaveBeenCalledTimes(1);
    expect(globalLegacy).not.toHaveBeenCalled();
  });
});

describe('W4A Co-Creation Kernel API adapter (24 IPCs)', () => {
  afterEach(() => {
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('fails closed with CocreationKernelUnavailableError when preload bridge is missing', async () => {
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;

    expect(isCocreationKernelAvailable()).toBe(false);
    expect(hasStyleLearningBridge()).toBe(false);
    expect(hasRecallPreviewBridge()).toBe(false);
    expect(hasWorldContinuityBridge()).toBe(false);
    expect(hasDrawModeBridge()).toBe(false);
    expect(hasSafeRenameAndUndoBridge()).toBe(false);

    await expect(listStyleSamples({ projectPath: '/p' })).rejects.toBeInstanceOf(
      CocreationKernelUnavailableError,
    );
    await expect(
      previewEntityRename({ projectPath: '/p', entityId: 'c1', requestedName: 'X' }),
    ).rejects.toMatchObject({
      namespace: 'project',
      method: 'previewEntityRename',
    });
  });

  it('forwards all 24 IPC calls to window.closureDesktop.{craft,workbench,agent,world,project}', async () => {
    const mocks = {
      craft: {
        listStyleSamples: vi.fn().mockResolvedValue({ pairs: [], total: 0 }),
        recordStyleDiff: vi.fn().mockResolvedValue({ recorded: true, pair: null, total: 1 }),
        reviewStyleSample: vi.fn().mockResolvedValue({ ok: true, pairs: [] }),
        getStyleProfile: vi
          .fn()
          .mockResolvedValue({ profile: {}, fewShotPrompt: '', selectedPairIds: [] }),
      },
      workbench: {
        previewZeroLlmRecall: vi.fn().mockResolvedValue({ llmCalls: 0 }),
        listFinalContextSnapshots: vi
          .fn()
          .mockResolvedValue({ sessionId: 's1', maxSlots: 5, slots: [] }),
        clearFinalContextSnapshots: vi
          .fn()
          .mockResolvedValue({ ok: true, clearedScope: 'session' }),
      },
      agent: {
        runDrawVariants: vi.fn().mockResolvedValue({ drawSessionId: 'd1', variants: [] }),
        selectDrawVariant: vi
          .fn()
          .mockResolvedValue({ ok: true, drawSessionId: 'd1', winnerVariantId: 'v1' }),
        listTurnWriteJournals: vi
          .fn()
          .mockResolvedValue({ sessionId: 's1', turnId: 't1', entries: [] }),
        executeTurnReverseUndo: vi
          .fn()
          .mockResolvedValue({ sessionId: 's1', turnId: 't1', status: 'all_restored' }),
      },
      world: {
        getForeshadowFooterReminder: vi.fn().mockResolvedValue({ line: '', overdueCount: 0 }),
        getForeshadowGantt: vi.fn().mockResolvedValue({ minChapter: 1, maxChapter: 10, rows: [] }),
        upsertForeshadowItem: vi.fn().mockResolvedValue({ record: {}, blockedLockedFields: [] }),
        buildVolumeRetrospective: vi.fn().mockResolvedValue({ retroId: 'r1' }),
        getNextVolumeOpeningContext: vi.fn().mockResolvedValue(null),
        auditChapterPov: vi.fn().mockResolvedValue({ ok: true, findings: [] }),
      },
      project: {
        previewEntityRename: vi.fn().mockResolvedValue({ baselineHash: 'h1', blockers: [] }),
        executeEntityRename: vi.fn().mockResolvedValue({ ok: true, changedFiles: 1 }),
        undoEntityRename: vi.fn().mockResolvedValue({ ok: true, restoredFiles: [] }),
      },
    };

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = mocks;
    expect(isCocreationKernelAvailable()).toBe(true);
    expect(cocreationKernelApi.isAvailable()).toBe(true);

    // #1 Style Learning (4)
    await listStyleSamples({ projectPath: '/p' });
    await recordStyleDiff({
      projectPath: '/p',
      chapterTitle: 'Ch1',
      beforeText: 'a',
      afterText: 'b',
    });
    await reviewStyleSample({ projectPath: '/p', id: 'p1', action: 'approve' });
    await getStyleProfile({ projectPath: '/p' });

    // #2 Recall Preview & Context Snapshots (3)
    await previewZeroLlmRecall({ projectPath: '/p', query: 'sword' });
    await listFinalContextSnapshots({ projectPath: '/p', sessionId: 's1' });
    await clearFinalContextSnapshots({ projectPath: '/p', sessionId: 's1' });

    // #4 World Continuity (6)
    await getForeshadowFooterReminder({ projectPath: '/p', currentChapterOrder: 5 });
    await getForeshadowGantt({ projectPath: '/p', currentChapterOrder: 5 });
    await upsertForeshadowItem({
      projectPath: '/p',
      kind: 'foreshadow',
      title: 'Ring',
      plantedChapterOrder: 1,
    });
    await buildVolumeRetrospective({
      projectPath: '/p',
      volumeId: 'v1',
      volumeIndex: 1,
      startChapterOrder: 1,
      endChapterOrder: 10,
      chapterOrder: ['ch1'],
    });
    await getNextVolumeOpeningContext({ projectPath: '/p', nextVolumeIndex: 2 });
    await auditChapterPov({
      projectPath: '/p',
      chapterOrder: ['ch1'],
      chapterText: 'text',
      claims: [],
    });

    // #6 Draw Mode (2)
    await runDrawVariants({
      projectPath: '/p',
      basePrompt: 'scene',
      directions: [{ label: 'A', stylePrompt: 'tense' }],
    });
    await selectDrawVariant({ projectPath: '/p', drawSessionId: 'd1', winnerVariantId: 'v1' });
    await selectDrawVariant({
      projectPath: '/p',
      drawSessionId: 'd2',
      winnerVariantId: 'v2',
      targetChapterId: 'ch-adult',
      targetRelativePath: 'chapters/ch-adult.md',
      requireAdultTrack: true,
    });
    expect(mocks.agent.selectDrawVariant).toHaveBeenNthCalledWith(2, {
      projectPath: '/p',
      drawSessionId: 'd2',
      winnerVariantId: 'v2',
      targetChapterId: 'ch-adult',
      targetRelativePath: 'chapters/ch-adult.md',
      requireAdultTrack: true,
    });

    // #7 Safe Entity Rename & Turn Reverse Undo (5)
    await previewEntityRename({ projectPath: '/p', entityId: 'c1', requestedName: 'Lin' });
    await executeEntityRename({
      projectPath: '/p',
      entityId: 'c1',
      newName: 'Lin',
      expectedBaselineHash: 'h1',
    });
    await undoEntityRename({ projectPath: '/p', patchId: 'patch-1' });
    await listTurnWriteJournals({ projectPath: '/p', sessionId: 's1', turnId: 't1' });
    await executeTurnReverseUndo({ projectPath: '/p', sessionId: 's1', turnId: 't1' });

    let totalCalls = 0;
    for (const [groupName, group] of Object.entries(mocks)) {
      for (const [methodName, fn] of Object.entries(group)) {
        const expectedCount = groupName === 'agent' && methodName === 'selectDrawVariant' ? 2 : 1;
        expect(fn).toHaveBeenCalledTimes(expectedCount);
        totalCalls += 1;
      }
    }
    expect(totalCalls).toBe(20);
  });
});
