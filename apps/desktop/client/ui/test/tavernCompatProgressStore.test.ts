import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TavernRoleRoutingMatrix } from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import {
  createDefaultTavernBinding,
  TAVERN_ROLE_ORDER,
} from '../src/features/tavern-compat/tavernCompatConstants';

const PROJECT_PATH = 'C:/books/progress-store-test';
const SHA = 'c'.repeat(64);
const PRESET_ID = 'preset-ny';

const makeHeuristicMatrix = (): TavernRoleRoutingMatrix => ({
  cacheKey: 'cache-ny',
  presetId: PRESET_ID,
  presetSha256: SHA,
  writingRulesSha256: 'd'.repeat(64),
  closurePromptVersion: '1',
  rubricVersion: '1',
  compilerBackend: 'heuristic_fallback',
  compiledAt: '2026-12-25T12:01:00Z',
  relaxedAuditDimensions: [],
  monolithPromptIds: [],
  cells: TAVERN_ROLE_ORDER.map((role) => ({
    role,
    promptId: 'jb_main',
    category: 'collab_framing',
    action: role === 'prose_writer' ? 'overlay' : 'skip',
    conflictLevel: 'low',
    replacesSlots: [],
    conditionTags: [],
    source: 'heuristic',
    reason: 'heuristic:collab_framing_overlay',
  })),
});

describe('tavernCompatStore progress isolation, stale guards & cancel semantics', () => {
  beforeEach(() => {
    __resetTavernCompatStoreForTest();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectOpenEpoch: 1,
      currentProject: { projectId: 'prog-test', name: 'ProgTest', path: PROJECT_PATH } as never,
    });
  });

  afterEach(() => {
    __resetTavernCompatStoreForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('guards compileProgress against foreign presetId, stale runId clears, and backward progress jumps', () => {
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      viewedPresetId: PRESET_ID,
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...createDefaultTavernBinding(), activePresetId: PRESET_ID },
    });

    const store = useTavernCompatStore.getState();
    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-foreign',
      phase: 'matrix',
      presetId: 'other-preset',
      presetSha256: SHA,
      status: 'running',
      completedEntries: 3,
      totalEntries: 10,
      backend: 'decision_model',
    });
    expect(useTavernCompatStore.getState().compileProgress).toBeNull();

    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-2',
      phase: 'matrix',
      presetId: PRESET_ID,
      presetSha256: SHA,
      status: 'running',
      completedEntries: 4,
      totalEntries: 10,
      backend: 'decision_model',
    });
    expect(useTavernCompatStore.getState().compileProgress?.completed).toBe(4);

    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-2',
      phase: 'matrix',
      presetId: PRESET_ID,
      presetSha256: SHA,
      status: 'running',
      completedEntries: 2,
      totalEntries: 10,
      backend: 'decision_model',
    });
    expect(useTavernCompatStore.getState().compileProgress?.completed).toBe(4);

    const revBefore = useTavernCompatStore.getState().smartCompileRevision;
    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-1',
      phase: 'annotations',
      presetId: PRESET_ID,
      presetSha256: SHA,
      status: 'completed',
      completedEntries: 10,
      totalEntries: 10,
      backend: 'heuristic_fallback',
    });
    expect(useTavernCompatStore.getState().compileProgress?.runId).toBe('run-2');
    expect(useTavernCompatStore.getState().smartCompileRevision).toBe(revBefore);

    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-2',
      phase: 'annotations',
      presetId: PRESET_ID,
      presetSha256: SHA,
      status: 'completed',
      completedEntries: 10,
      totalEntries: 10,
      backend: 'decision_model',
    });
    expect(useTavernCompatStore.getState().compileProgress).toBeNull();
    expect(useTavernCompatStore.getState().smartCompileRevision).toBe(revBefore + 1);
  });

  it('marks superseded compileRoutingMatrix calls as stale: true without clobbering activeMatrix', async () => {
    const firstMatrix = makeHeuristicMatrix();
    const secondMatrix = {
      ...firstMatrix,
      compilerBackend: 'decision_model' as const,
      compileStatus: 'decision_full' as const,
    };
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;
    const compileMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    vi.stubGlobal('window', {
      closureDesktop: { settings: { tavernCompileMatrix: compileMock } },
    });

    const p1 = useTavernCompatStore
      .getState()
      .compileRoutingMatrix({ projectPath: PROJECT_PATH, presetId: PRESET_ID });
    expect(useTavernCompatStore.getState().matrixLoading).toBe(true);
    const p2 = useTavernCompatStore
      .getState()
      .compileRoutingMatrix({ projectPath: PROJECT_PATH, presetId: PRESET_ID });

    resolveSecond({ ok: true, matrix: secondMatrix, cached: false, recompiledCount: 1 });
    resolveFirst({ ok: true, matrix: firstMatrix, cached: false, recompiledCount: 1 });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(false);
    expect('stale' in r1 && r1.stale).toBe(true);
    expect(r2.ok).toBe(true);
    expect(useTavernCompatStore.getState().activeMatrix?.compilerBackend).toBe('decision_model');
  });

  it('isolates concurrent dual-track progress by presetId and handles cancel without setting lastError', async () => {
    const presetA = 'preset-all-ages';
    const presetB = 'preset-r18';
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      viewedPresetId: presetA,
      globalBinding: {
        ...createDefaultTavernBinding(),
        tracks: {
          allAges: { activePresetId: presetA },
          r18: { activePresetId: presetB },
        },
      },
    });
    const store = useTavernCompatStore.getState();
    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-a',
      phase: 'matrix',
      presetId: presetA,
      presetSha256: SHA,
      status: 'running',
      completedEntries: 6,
      totalEntries: 10,
      backend: 'decision_model',
    });
    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-b',
      phase: 'matrix',
      presetId: presetB,
      presetSha256: SHA,
      status: 'running',
      completedEntries: 2,
      totalEntries: 20,
      backend: 'decision_model',
    });
    expect(useTavernCompatStore.getState().compileProgress?.presetId).toBe(presetA);
    expect(useTavernCompatStore.getState().compileProgress?.completed).toBe(6);
    expect(useTavernCompatStore.getState().compileProgressByPresetId[presetB]?.completed).toBe(2);

    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-b',
      phase: 'annotations',
      presetId: presetB,
      presetSha256: SHA,
      status: 'completed',
      completedEntries: 20,
      totalEntries: 20,
      backend: 'decision_model',
    });
    expect(useTavernCompatStore.getState().compileProgress?.presetId).toBe(presetA);
    expect(useTavernCompatStore.getState().compileProgressByPresetId[presetB]).toBeUndefined();

    vi.stubGlobal('window', {
      closureDesktop: {
        settings: {
          tavernCompileMatrix: vi.fn(async () => ({
            ok: false,
            code: 'COMPILE_FAILED',
            error: 'tavern-matrix-compile-aborted',
            cancelled: true,
          })),
        },
      },
    });
    const cancelRes = await useTavernCompatStore
      .getState()
      .compileRoutingMatrix({ projectPath: PROJECT_PATH, presetId: presetA });
    expect(cancelRes.ok).toBe(false);
    expect('cancelled' in cancelRes && cancelRes.cancelled).toBe(true);
    expect(useTavernCompatStore.getState().lastError).toBeNull();
    expect(useTavernCompatStore.getState().compileProgressByPresetId[presetA]).toBeUndefined();
  });

  it('merges live matrix_progress updatedEntryId/updatedAnnotation immediately and supports evaluateSingleEntry', async () => {
    const baseMatrix = makeHeuristicMatrix();
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      viewedPresetId: PRESET_ID,
      activeMatrix: baseMatrix,
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...createDefaultTavernBinding(), activePresetId: PRESET_ID },
    });

    const store = useTavernCompatStore.getState();
    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-unified-1',
      phase: 'unified',
      presetId: PRESET_ID,
      presetSha256: SHA,
      status: 'running',
      completedEntries: 1,
      totalEntries: 4,
      backend: 'decision_model',
      updatedEntryId: 'jb_main',
      updatedAnnotation: {
        identifier: 'jb_main',
        functionalCategory: 'prose_style',
        effectiveness: 'effective',
        reason: '语义判定完成。',
        source: 'decision_model',
      },
    } as never);
    expect(
      useTavernCompatStore.getState().activeMatrix?.smartAnnotations?.jb_main?.functionalCategory,
    ).toBe('prose_style');

    // Also buffer live annotations when activeMatrix is still null (brand-new preset first compile).
    useTavernCompatStore.setState({ activeMatrix: null, liveAnnotationsByPresetId: {} });
    store.applyPushEvent({
      type: 'matrix_progress',
      kind: 'matrix_progress',
      runId: 'run-new-preset',
      phase: 'unified',
      presetId: PRESET_ID,
      presetSha256: SHA,
      status: 'running',
      completedEntries: 1,
      totalEntries: 2,
      backend: 'decision_model',
      updatedEntryId: 'first_item',
      updatedAnnotation: {
        identifier: 'first_item',
        functionalCategory: 'craft_plot',
        effectiveness: 'effective',
        reason: '首条流式结果。',
        source: 'decision_model',
      },
    } as never);
    expect(
      useTavernCompatStore.getState().liveAnnotationsByPresetId[PRESET_ID]?.first_item
        ?.functionalCategory,
    ).toBe('craft_plot');
    useTavernCompatStore.setState({ activeMatrix: baseMatrix });

    const updatedMatrix: TavernRoleRoutingMatrix = {
      ...baseMatrix,
      smartAnnotations: {
        ...baseMatrix.smartAnnotations,
        anti_positivity: {
          identifier: 'anti_positivity',
          functionalCategory: 'craft_plot',
          effectiveness: 'effective',
          reason: '单条语义分析完成。',
          source: 'decision_model',
        },
      },
    };
    let resolveCall!: (val: unknown) => void;
    const compileMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveCall = resolve;
        }),
    );
    vi.stubGlobal('window', {
      closureDesktop: { settings: { tavernCompileMatrix: compileMock } },
    });

    const pending = useTavernCompatStore
      .getState()
      .evaluateSingleEntry(PRESET_ID, 'anti_positivity', PROJECT_PATH);
    expect(useTavernCompatStore.getState().evaluatingPromptIds.anti_positivity).toBe(true);
    expect(compileMock).toHaveBeenCalledWith({
      presetId: PRESET_ID,
      targetPromptId: 'anti_positivity',
      projectPath: PROJECT_PATH,
    });
    resolveCall({ ok: true, matrix: updatedMatrix, cached: false, recompiledCount: 1 });
    const ok = await pending;
    expect(ok).toBe(true);
    expect(useTavernCompatStore.getState().evaluatingPromptIds.anti_positivity).toBeUndefined();
    expect(
      useTavernCompatStore.getState().activeMatrix?.smartAnnotations?.anti_positivity?.source,
    ).toBe('decision_model');
  });
});
