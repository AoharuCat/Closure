// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { create } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  ModelConfig,
  SkillPackageInfo,
  UserPreferencesConfig,
  VisualAssetRecord,
} from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';
import { saveUsageRetentionDays } from '../src/shared/api/usagePanel';
import {
  createAgentSettingsSlice,
  type AgentSettingsSlice,
} from '../src/shared/store/agentSettingsSlice';
import { buildExportVisualBindings } from '../src/shared/components/ExportDialog';
import { DrawVariantsModal } from '../src/features/cocreation/DrawVariantsModal';
import { AppConfirmDialog } from '../src/shared/components/shells';
import { DeepInquiryWorkbench } from '../src/features/deep-creative/v2/DeepInquiryWorkbench';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeVisualAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-default',
    projectId: '00416',
    sha256: 'c'.repeat(64),
    relativePath: 'assets/images/default.png',
    mimeType: 'image/png',
    byteLength: 4096,
    width: 832,
    height: 1216,
    originKind: 'generated',
    parentAssetId: null,
    derivationKind: 'root',
    recipeId: null,
    stylePackId: null,
    sourceHash: null,
    promptFingerprint: null,
    rail: 'general',
    blurOverride: 'auto',
    metadataSource: 'recipe',
    seed: 1,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  };
}

function makeSkillPackage(name: string, projectPath: string): SkillPackageInfo {
  return {
    name,
    path: `${projectPath}/.closure/skills/${name}`,
    enabled: true,
    skills: [{ name: `${name}-skill`, description: `Skill for ${name}`, enabled: true }],
  };
}

function makeDeepRun(runId: string, projectPath: string): DeepInquiryRunSummary {
  return {
    runId,
    projectPath,
    slug: `20261126-${runId}`,
    mode: 'research',
    title: `推演 ${runId}`,
    rootQuestion: `核心问题 ${runId}`,
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'awaiting-author',
    currentPhase: 'cards',
    dualLoopRound: 1,
    activeSistersCount: 1,
    unreadResults: 0,
    pendingAuthorDecisionCount: 1,
    tokensSettled: 12_000,
    unlimitedCeiling: false,
    softCeilingTokens: 200_000,
    leaseHealth: 'healthy',
    artifactDirRelPath: `research/${runId}`,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_010_000,
  };
}

function makeDeepDetail(run: DeepInquiryRunSummary, optPrefix: string): DeepInquiryDetailResult {
  return {
    ok: true,
    run,
    nodes: [
      {
        nodeId: `${run.runId}-node-1`,
        runId: run.runId,
        kind: 'plan',
        depth: 0,
        status: 'completed',
        title: `节点 ${run.runId}`,
        question: '节点问题',
        coveredByCardIds: [`${run.runId}-card-1`],
        coverageStatus: 'verified',
        updatedAtMs: 1_700_000_010_000,
      },
    ],
    edges: [],
    cards: [
      {
        cardId: `${run.runId}-card-1`,
        runId: run.runId,
        nodeId: `${run.runId}-node-1`,
        sisterId: 'sister-1',
        sisterPersona: '考据师',
        question: '卡片问题',
        status: 'completed',
        summaryExcerpt: `摘要 ${run.runId}`,
        updatedAtMs: 1_700_000_010_000,
      },
      {
        cardId: `${run.runId}-card-2`,
        runId: run.runId,
        nodeId: `${run.runId}-node-2`,
        sisterId: 'sister-2',
        sisterPersona: '博弈师',
        question: '另一节点问题',
        status: 'completed',
        summaryExcerpt: `第二张卡 ${run.runId}`,
        updatedAtMs: 1_700_000_010_000,
      },
    ],
    contradictions: [],
    divergenceOptions: [
      {
        optionId: `${optPrefix}-a`,
        title: `路线 ${optPrefix}-A`,
        summary: '分支说明 A',
        pros: ['稳健'],
        cons: ['节奏慢'],
        recommended: true,
      },
      {
        optionId: `${optPrefix}-b`,
        title: `路线 ${optPrefix}-B`,
        summary: '分支说明 B',
        pros: ['冲突强'],
        cons: ['风险高'],
      },
    ],
    consultations: [],
    steerReceipts: [],
    sources: [],
    applyPlanCandidateCount: 0,
  };
}

const TEST_MODEL_CONFIG: ModelConfig = {
  keys: [
    {
      id: 'k-1',
      name: 'Primary',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
    },
  ],
};

describe('Round 16 [Micro P1 #2 UI] settingsSlice usageRetentionDays & onboarding undefined guard', () => {
  const saveUserPreferences = vi.fn().mockResolvedValue(undefined);
  const loadUserPreferences = vi.fn();

  beforeEach(() => {
    saveUserPreferences.mockClear();
    loadUserPreferences.mockReset();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      settings: {
        saveUserPreferences,
        loadUserPreferences,
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
  });

  it('omits both onboarding and usageRetentionDays before hydration so early setters never clobber disk', () => {
    const store = create<SettingsSlice>()((...args) => createSettingsSlice(...args));
    expect(store.getState().onboarding).toBeUndefined();
    expect(store.getState().usageRetentionDays).toBeUndefined();

    store.getState().setTheme('dark');
    expect(saveUserPreferences).toHaveBeenCalledTimes(1);
    const payload = saveUserPreferences.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.theme).toBe('dark');
    expect(Object.hasOwn(payload, 'onboarding')).toBe(false);
    expect(Object.hasOwn(payload, 'usageRetentionDays')).toBe(false);
  });

  it('hydrates usageRetentionDays and onboarding, clamps out-of-band values, and preserves them across unrelated setters', async () => {
    const store = create<SettingsSlice>()((...args) => createSettingsSlice(...args));
    const hydratedOnboarding = {
      contentVersion: 3,
      status: 'completed' as const,
      sections: { preferences: true },
      whatsNewSeenVersion: 3,
    };
    loadUserPreferences.mockResolvedValueOnce({
      theme: 'dark',
      locale: 'zh-CN',
      usageRetentionDays: 30,
      onboarding: hydratedOnboarding,
      preferencesPresence: 'present',
    } satisfies Partial<UserPreferencesConfig>);

    await store.getState().loadUserPreferences();
    expect(store.getState().usageRetentionDays).toBe(30);
    expect(store.getState().onboarding).toEqual(hydratedOnboarding);

    store.getState().setShowWordCount(false);
    const saved = saveUserPreferences.mock.calls.at(-1)?.[0] as UserPreferencesConfig;
    expect(saved.showWordCount).toBe(false);
    expect(saved.usageRetentionDays).toBe(30);
    expect(saved.onboarding).toEqual(hydratedOnboarding);

    // setUsageRetentionDays clamps and persists; unrelated setters keep the updated value
    store.getState().setUsageRetentionDays(9999);
    expect(store.getState().usageRetentionDays).toBe(730);
    expect(
      (saveUserPreferences.mock.calls.at(-1)?.[0] as UserPreferencesConfig).usageRetentionDays,
    ).toBe(730);

    store.getState().setUsageRetentionDays(2);
    expect(store.getState().usageRetentionDays).toBe(7);
    store.getState().setTheme('light');
    expect(
      (saveUserPreferences.mock.calls.at(-1)?.[0] as UserPreferencesConfig).usageRetentionDays,
    ).toBe(7);

    // Partial hydration without usageRetentionDays/onboarding does not fabricate either own key
    loadUserPreferences.mockResolvedValueOnce({
      theme: 'system',
      locale: 'en-US',
      preferencesPresence: 'present',
    });
    await store.getState().loadUserPreferences();
    expect(store.getState().usageRetentionDays).toBeUndefined();
    expect(store.getState().onboarding).toBeUndefined();
    saveUserPreferences.mockClear();
    store.getState().setSpellCheck(true);
    const partialPayload = saveUserPreferences.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.hasOwn(partialPayload, 'usageRetentionDays')).toBe(false);
    expect(Object.hasOwn(partialPayload, 'onboarding')).toBe(false);
  });

  it('syncs in-memory usageRetentionDays when saveUsageRetentionDays persists 365 without a second IPC, preventing later theme saves from clobbering 365 back to 90', async () => {
    const initialAppState = useAppStore.getState();
    let diskPrefs: UserPreferencesConfig = {
      theme: 'dark',
      locale: 'zh-CN',
      usageRetentionDays: 90,
      preferencesPresence: 'present',
    };
    const loadDisk = vi.fn(async () => ({ ...diskPrefs }));
    const saveDisk = vi.fn(async (next: UserPreferencesConfig) => {
      diskPrefs = { ...next };
    });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      settings: {
        loadUserPreferences: loadDisk,
        saveUserPreferences: saveDisk,
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };

    try {
      useAppStore.setState(initialAppState, true);
      // 1. Cold-start hydration reads 90 from disk
      await useAppStore.getState().loadUserPreferences();
      expect(useAppStore.getState().usageRetentionDays).toBe(90);
      expect(saveDisk).not.toHaveBeenCalled();

      // 2. Same-session retention change via UsageSettingsPage's saveUsageRetentionDays(365)
      const persisted = await saveUsageRetentionDays(365);
      expect(persisted).toBe(365);
      expect(saveDisk).toHaveBeenCalledTimes(1);
      expect(diskPrefs.usageRetentionDays).toBe(365);
      expect(useAppStore.getState().usageRetentionDays).toBe(365);

      // 3. Subsequent unrelated preference save must keep 365 (NEVER clobber back to 90)
      useAppStore.getState().setTheme('light');
      expect(saveDisk).toHaveBeenCalledTimes(2);
      const themePayload = saveDisk.mock.calls[1]?.[0] as UserPreferencesConfig;
      expect(themePayload.theme).toBe('light');
      expect(themePayload.usageRetentionDays).toBe(365);
      expect(diskPrefs.usageRetentionDays).toBe(365);

      // 4. Failed saveUsageRetentionDays must NOT corrupt in-memory 365
      saveDisk.mockRejectedValueOnce(new Error('disk-full'));
      const failed = await saveUsageRetentionDays(14);
      expect(failed).toBeNull();
      expect(useAppStore.getState().usageRetentionDays).toBe(365);

      // 5. syncUsageRetentionDays updates memory cleanly without firing saveUserPreferences IPC
      saveDisk.mockClear();
      useAppStore.getState().syncUsageRetentionDays(180);
      expect(useAppStore.getState().usageRetentionDays).toBe(180);
      expect(saveDisk).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState(initialAppState, true);
    }
  });
});

describe('Round 16 [Micro P1 #4] ExportDialog boundary regex & length-descending illustration matching', () => {
  it('binds ch-10/ch-12/ch-20 and sc-10 accurately in a multi-chapter book without hijacking ch-1/ch-2/sc-1', () => {
    const chapters = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `ch-${idx + 1}`,
        title: `第${idx + 1}章`,
        sortOrder: idx,
        episodeId: `ep-${idx + 1}`,
      })),
      { id: 'ch-1-bonus', title: '第一章番外', sortOrder: 12, episodeId: 'ep-bonus' },
      { id: 'ch-20', title: '第二十章', sortOrder: 13, episodeId: 'ep-20' },
    ];
    const sceneNodes = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `sc-${idx + 1}`,
        episodeId: `ep-${idx + 1}`,
      })),
      { id: 'sc-1-alt', episodeId: 'ep-bonus' },
    ];

    const bindings = buildExportVisualBindings({
      projectPath: 'C:/fixture/r16-export',
      visualAssets: [
        makeVisualAsset({ assetId: 'cg-ch-10-duel', relativePath: 'assets/images/ch-10-duel.png' }),
        makeVisualAsset({
          assetId: 'cg-ch-20-finale',
          relativePath: 'assets/images/ch-20-finale.png',
        }),
        makeVisualAsset({
          assetId: 'cg-ch-1-bonus',
          relativePath: 'assets/images/ch-1-bonus-art.png',
        }),
        makeVisualAsset({
          assetId: 'plate-sc-10',
          relativePath: 'assets/images/sc-10-rooftop.png',
        }),
        makeVisualAsset({
          assetId: 'plate-sc-1-alt',
          relativePath: 'assets/images/sc-1-alt-night.png',
        }),
        makeVisualAsset({
          assetId: 'cg-ch-1-opening',
          relativePath: 'assets/images/ch-1-opening.png',
        }),
        makeVisualAsset({
          assetId: 'plate-sc-1-dawn',
          relativePath: 'assets/images/sc-1-dawn.png',
        }),
      ],
      creativeFields: { scene_graph: { nodes: sceneNodes } },
      novelChapters: chapters,
      selectedChapters: chapters,
      visualProposals: [],
      formatVolumeNumber: (n) => `第${n}卷`,
    }) as {
      chapterIllustrations: Array<{
        chapterId: string;
        sceneId?: string;
        asset: { assetId: string };
      }>;
    };

    const byAsset = new Map(
      bindings.chapterIllustrations.map((item) => [item.asset.assetId, item]),
    );
    expect(byAsset.get('cg-ch-10-duel')).toMatchObject({ chapterId: 'ch-10' });
    expect(byAsset.get('cg-ch-20-finale')).toMatchObject({ chapterId: 'ch-20' });
    expect(byAsset.get('cg-ch-1-bonus')).toMatchObject({ chapterId: 'ch-1-bonus' });
    expect(byAsset.get('plate-sc-10')).toMatchObject({ chapterId: 'ch-10', sceneId: 'sc-10' });
    expect(byAsset.get('plate-sc-1-alt')).toMatchObject({
      chapterId: 'ch-1-bonus',
      sceneId: 'sc-1-alt',
    });
    expect(byAsset.get('cg-ch-1-opening')).toMatchObject({ chapterId: 'ch-1' });
    expect(byAsset.get('plate-sc-1-dawn')).toMatchObject({ chapterId: 'ch-1', sceneId: 'sc-1' });
  });

  it('does not falsely match ch-10-duel.png to ch-1 when ch-10 is excluded from selectedChapters', () => {
    const allChapters = Array.from({ length: 12 }, (_, idx) => ({
      id: `ch-${idx + 1}`,
      title: `第${idx + 1}章`,
      sortOrder: idx,
    }));
    const selectedOnlyFirstNine = allChapters.slice(0, 9);

    const bindings = buildExportVisualBindings({
      projectPath: 'C:/fixture/r16-export',
      visualAssets: [
        makeVisualAsset({ assetId: 'ch-10-duel', relativePath: 'assets/images/ch-10-duel.png' }),
      ],
      creativeFields: {},
      novelChapters: allChapters,
      selectedChapters: selectedOnlyFirstNine,
      visualProposals: [],
      formatVolumeNumber: (n) => `第${n}卷`,
    }) as { chapterIllustrations?: Array<{ chapterId: string }> };

    expect(bindings.chapterIllustrations).toBeUndefined();
  });
});

describe('Round 16 [Micro P2 #6] DrawVariantsModal clears stale session across chapter/path/project switches', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
    useConfirmStore.setState({ current: null } as never);
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      resolvedLocale: 'en-US',
      animationEffects: false,
      modelConfig: TEST_MODEL_CONFIG,
      openFiles: [],
      novelChapters: [
        {
          id: 'ch-1',
          title: 'Chapter 1',
          sortOrder: 0,
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
        {
          id: 'ch-2',
          title: 'Chapter 2',
          sortOrder: 1,
          sections: [{ id: 's2', sortOrder: 0, contentFile: 'chapters/ch-2.md' }],
        },
      ],
    } as never);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
  });

  it('clears previous draw session on targetChapterId reopen, targetRelativePath switch, and projectPath switch, and ignores late commits', async () => {
    const slowSelect = deferred<{
      ok: true;
      winnerVariantId: string;
      charCount: number;
      writtenRelativePath: string;
    }>();
    const runDrawVariantsMock = vi.fn().mockResolvedValue({
      drawSessionId: 'draw-ch1',
      effectiveRatingTrack: 'all_ages',
      baselineHash: 'hash-ch1',
      committed: false,
      variants: [
        {
          variantId: 'var-a',
          label: 'Tension',
          status: 'ok',
          text: 'Chapter 1 candidate text',
          latencyMs: 120,
          metrics: { charCount: 24, dialogueRatio: 0.3, avgSentenceLength: 12 },
        },
      ],
    });
    const selectDrawVariantMock = vi.fn().mockImplementation(() => slowSelect.promise);

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        runDrawVariants: runDrawVariantsMock,
        selectDrawVariant: selectDrawVariantMock,
      },
    };

    const onCommitted = vi.fn();
    const wrap = (props: Parameters<typeof DrawVariantsModal>[0]) => (
      <FluentProvider theme={webLightTheme}>
        <DrawVariantsModal {...props} />
        <AppConfirmDialog />
      </FluentProvider>
    );

    const { rerender } = render(
      wrap({
        open: true,
        onClose: vi.fn(),
        projectPath: '/book-a',
        targetChapterId: 'ch-1',
        onCommitted,
      }),
    );

    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Duel opening' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => expect(screen.getByTestId('draw-variants-grid')).toBeTruthy());

    // Rerendering on the SAME chapter keeps the active session intact
    rerender(
      wrap({
        open: true,
        onClose: vi.fn(),
        projectPath: '/book-a',
        targetChapterId: 'ch-1',
        onCommitted,
      }),
    );
    expect(screen.getByTestId('draw-variants-grid')).toBeTruthy();

    // Start adopting on ch-1 (committingId becomes 'var-a'), then close and reopen on ch-2
    fireEvent.click(screen.getByTestId('draw-adopt-var-a'));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Adopt & Write' }));
    await waitFor(() => expect(selectDrawVariantMock).toHaveBeenCalledTimes(1));

    rerender(
      wrap({
        open: false,
        onClose: vi.fn(),
        projectPath: '/book-a',
        targetChapterId: 'ch-1',
        onCommitted,
      }),
    );
    rerender(
      wrap({
        open: true,
        onClose: vi.fn(),
        projectPath: '/book-a',
        targetChapterId: 'ch-2',
        onCommitted,
      }),
    );

    expect(screen.queryByTestId('draw-variants-grid')).toBeNull();

    // Even if ch-1's slow commit settles after switching to ch-2, stale session & onCommitted must NOT revive
    slowSelect.resolve({
      ok: true,
      winnerVariantId: 'var-a',
      charCount: 24,
      writtenRelativePath: 'chapters/ch-1.md',
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('draw-variants-grid')).toBeNull();
    expect(onCommitted).not.toHaveBeenCalled();

    // Draw on ch-2, then switch projectPath directly while open -> session clears immediately
    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Chapter 2 beat' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => expect(screen.getByTestId('draw-variants-grid')).toBeTruthy());

    rerender(
      wrap({
        open: true,
        onClose: vi.fn(),
        projectPath: '/book-b',
        targetChapterId: 'ch-2',
        onCommitted,
      }),
    );
    expect(screen.queryByTestId('draw-variants-grid')).toBeNull();

    // Draw on explicit targetRelativePath, then change targetRelativePath -> session clears
    rerender(
      wrap({
        open: true,
        onClose: vi.fn(),
        projectPath: '/book-b',
        targetRelativePath: 'chapters/001.md',
        onCommitted,
      }),
    );
    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Rel path beat' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => expect(screen.getByTestId('draw-variants-grid')).toBeTruthy());

    rerender(
      wrap({
        open: true,
        onClose: vi.fn(),
        projectPath: '/book-b',
        targetRelativePath: 'chapters/002.md',
        onCommitted,
      }),
    );
    expect(screen.queryByTestId('draw-variants-grid')).toBeNull();
  });

  it('clears stale session when switching selected chapter in picker mode', async () => {
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        runDrawVariants: vi.fn().mockResolvedValue({
          drawSessionId: 'draw-picker',
          effectiveRatingTrack: 'all_ages',
          baselineHash: 'hash-picker',
          committed: false,
          variants: [
            {
              variantId: 'var-p',
              label: 'Dialogue',
              status: 'ok',
              text: 'Picker candidate',
              latencyMs: 90,
              metrics: { charCount: 16, dialogueRatio: 0.5, avgSentenceLength: 8 },
            },
          ],
        }),
        selectDrawVariant: vi.fn(),
      },
    };

    render(
      <FluentProvider theme={webLightTheme}>
        <DrawVariantsModal open onClose={vi.fn()} projectPath="/book-a" />
      </FluentProvider>,
    );

    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Picker scene' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => expect(screen.getByTestId('draw-variants-grid')).toBeTruthy());

    fireEvent.change(screen.getByTestId('draw-target-chapter-select'), {
      target: { value: 'ch-2' },
    });
    expect(screen.queryByTestId('draw-variants-grid')).toBeNull();
  });
});

describe('Round 16 [Micro P2 #7] DeepInquiryWorkbench clears divergence selection on submit & scope switch', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    useAppStore.setState(initialState, true);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
  });

  it('clears selectedOptionIds on successful submit, preserves on failed submit, and resets selection/note/node on run or project change', async () => {
    const run1 = makeDeepRun('inq-1', '/proj-a');
    const detail1 = makeDeepDetail(run1, 'r1');
    const run2 = makeDeepRun('inq-2', '/proj-a');
    const detail2 = makeDeepDetail(run2, 'r2');

    const submitDecisionMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'temporary-error' })
      .mockResolvedValueOnce({ ok: true, detail: detail1 });

    const mockDeepBridge = {
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [run1, run2] }),
      getRunDetail: vi
        .fn()
        .mockImplementation(async ({ runId }: { runId: string }) =>
          runId === 'inq-2' ? detail2 : detail1,
        ),
      submitDecision: submitDecisionMock,
      markSeen: vi.fn().mockResolvedValue({ ok: true }),
      onEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as DeepInquiryDesktopApi;

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      deepInquiry: mockDeepBridge,
      research: { activityList: vi.fn().mockResolvedValue([]) },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'p-a', name: 'Proj A', path: '/proj-a', type: 'novel' },
    } as never);
    useAppStore.setState({
      diWorkbenchMode: 'inquiry',
      diRuns: [run1, run2],
      diCurrentRunId: 'inq-1',
      diCurrentDetail: detail1,
    } as never);

    render(<DeepInquiryWorkbench onSwitchLegacy={vi.fn()} />);

    // Select a DAG node first so selectedNodeId is populated
    const dagNode = document.querySelector('[data-node-id="inq-1-node-1"]') as HTMLButtonElement;
    expect(dagNode).toBeTruthy();
    fireEvent.click(dagNode);
    // Clicking DAG node switches to Sisters tab and filters by selectedNodeId -> only card-1 tab is visible
    expect(await screen.findByRole('tab', { name: '考据师' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: '博弈师' })).toBeNull();

    // Open Divergence tab, check both options and fill note
    fireEvent.click(screen.getByRole('tab', { name: /路线拍板/ }));
    const checkboxA = screen.getByRole('checkbox', { name: '路线 r1-A' }) as HTMLInputElement;
    const checkboxB = screen.getByRole('checkbox', { name: '路线 r1-B' }) as HTMLInputElement;
    const noteBox = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.click(checkboxA);
    fireEvent.click(checkboxB);
    fireEvent.change(noteBox, { target: { value: '保留两条线的张力' } });
    expect(checkboxA.checked).toBe(true);
    expect(checkboxB.checked).toBe(true);

    // 1. Failed submit must preserve selectedOptionIds & decisionNote for retry
    fireEvent.click(screen.getByTestId('di-submit-divergence-btn'));
    await waitFor(() => expect(submitDecisionMock).toHaveBeenCalledTimes(1));
    expect(checkboxA.checked).toBe(true);
    expect(checkboxB.checked).toBe(true);
    expect(noteBox.value).toBe('保留两条线的张力');

    // 2. Successful submit must clear BOTH selectedOptionIds and decisionNote
    fireEvent.click(screen.getByTestId('di-submit-divergence-btn'));
    await waitFor(() => expect(submitDecisionMock).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(checkboxA.checked).toBe(false);
      expect(checkboxB.checked).toBe(false);
      expect(noteBox.value).toBe('');
    });

    // 3. Re-select an option and note on inq-1, then switch diCurrentRunId -> inq-2
    fireEvent.click(checkboxA);
    fireEvent.change(noteBox, { target: { value: 'inq-1 草稿' } });
    expect(checkboxA.checked).toBe(true);

    act(() => {
      useAppStore.setState({
        diCurrentRunId: 'inq-2',
        diCurrentDetail: detail2,
      } as never);
    });
    fireEvent.click(await screen.findByRole('tab', { name: /路线拍板/ }));

    await waitFor(() => {
      const r2CheckboxA = screen.getByRole('checkbox', { name: '路线 r2-A' }) as HTMLInputElement;
      const r2Note = screen.getByRole('textbox') as HTMLTextAreaElement;
      expect(r2CheckboxA.checked).toBe(false);
      expect(r2Note.value).toBe('');
      expect(screen.getByTestId('di-submit-divergence-btn').textContent).toContain('0');
    });

    // selectedNodeId must also have been cleared so Sisters tab shows both cards of inq-2
    fireEvent.click(screen.getByRole('tab', { name: /专家卡片流/ }));
    expect(await screen.findByRole('tab', { name: '考据师' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '博弈师' })).toBeTruthy();

    // 4. Switching projectPath while keeping a run tab open also clears divergence selection & note
    fireEvent.click(screen.getByRole('tab', { name: /路线拍板/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '路线 r2-A' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '跨项目残留备注' } });
    expect((screen.getByRole('checkbox', { name: '路线 r2-A' }) as HTMLInputElement).checked).toBe(
      true,
    );

    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-b', name: 'Proj B', path: '/proj-b', type: 'novel' },
      } as never);
    });
    // Re-attach detail2 under proj-b only to observe the reset local inputs
    act(() => {
      useAppStore.setState({
        diCurrentRunId: 'inq-2',
        diCurrentDetail: detail2,
      } as never);
    });
    fireEvent.click(await screen.findByRole('tab', { name: /路线拍板/ }));

    await waitFor(() => {
      expect(
        (screen.getByRole('checkbox', { name: '路线 r2-A' }) as HTMLInputElement).checked,
      ).toBe(false);
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    });
  });
});

describe('Round 16 [Cross-Project Boundary] agentSettingsSlice skillPackages reset & race guard', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      currentProject: null,
      addRecentProject: vi.fn(),
      loadBgTasks: vi.fn(),
      loadAgentBgTasks: vi.fn().mockResolvedValue(undefined),
      loadInterruptedWork: vi.fn().mockResolvedValue(undefined),
      dcLoadActivities: vi.fn().mockResolvedValue(undefined),
      diLoadRuns: vi.fn().mockResolvedValue(undefined),
      diLoadReadingSessions: vi.fn().mockResolvedValue(undefined),
      skillPackages: [],
      skillPackagesLoading: false,
      resolvedLocale: 'en-US',
    } as never);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
    vi.restoreAllMocks();
  });

  it('clears skillPackages on project switch/close via registerProjectReset and discards slow stale responses', async () => {
    const projA = {
      projectId: 'p-a',
      name: 'Book A',
      path: 'C:/Projects/PkgA',
      type: 'novel' as const,
    };
    const projB = {
      projectId: 'p-b',
      name: 'Book B',
      path: 'C:/Projects/PkgB',
      type: 'novel' as const,
    };
    const slowA = deferred<SkillPackageInfo[]>();
    const slowB = deferred<SkillPackageInfo[]>();
    const listSkillPackages = vi
      .fn()
      .mockReturnValueOnce(slowA.promise)
      .mockReturnValueOnce(slowB.promise);

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { listSkillPackages, abortAgentRun: vi.fn() },
      project: { loadProjectDocument: vi.fn().mockResolvedValue(null) },
    };

    useAppStore.setState({ currentProject: projA } as never);
    const loadA = useAppStore.getState().loadSkillPackages();
    expect(useAppStore.getState().skillPackagesLoading).toBe(true);

    // Switch project while A is still in flight -> reset runs synchronously
    useAppStore.setState({ currentProject: projB } as never);
    expect(useAppStore.getState().skillPackages).toEqual([]);
    expect(useAppStore.getState().skillPackagesLoading).toBe(false);

    // Start B's load, then resolve stale A -> A is ignored and B stays loading
    const loadB = useAppStore.getState().loadSkillPackages();
    expect(useAppStore.getState().skillPackagesLoading).toBe(true);

    slowA.resolve([makeSkillPackage('stale-pkg-A', projA.path)]);
    await loadA;
    expect(useAppStore.getState().skillPackages).toEqual([]);
    expect(useAppStore.getState().skillPackagesLoading).toBe(true);

    slowB.resolve([makeSkillPackage('fresh-pkg-B', projB.path)]);
    await loadB;
    expect(listSkillPackages).toHaveBeenNthCalledWith(1, projA.path);
    expect(listSkillPackages).toHaveBeenNthCalledWith(2, projB.path);
    expect(useAppStore.getState().skillPackages.map((p) => p.name)).toEqual(['fresh-pkg-B']);
    expect(useAppStore.getState().skillPackagesLoading).toBe(false);

    // Closing project resets skillPackages cleanly
    useAppStore.setState({ currentProject: null } as never);
    expect(useAppStore.getState().skillPackages).toEqual([]);
    expect(useAppStore.getState().skillPackagesLoading).toBe(false);
  });

  it.each(['resolve', 'reject'] as const)(
    'resets skillPackagesLoading without writing stale data when project path changes mid-request without reset (%s)',
    async (outcome) => {
      const pending = deferred<SkillPackageInfo[]>();
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        agent: { listSkillPackages: vi.fn().mockReturnValueOnce(pending.promise) },
      };

      const standalone = createStore<
        AgentSettingsSlice & { currentProject: { path?: string } | null }
      >()((set, get, api) => ({
        currentProject: { path: 'C:/Projects/SoloPkgA' },
        ...createAgentSettingsSlice(set, get, api),
      }));

      const req = standalone.getState().loadSkillPackages();
      expect(standalone.getState().skillPackagesLoading).toBe(true);

      standalone.setState({ currentProject: { path: 'C:/Projects/SoloPkgB' } });
      if (outcome === 'resolve')
        pending.resolve([makeSkillPackage('stale-solo', 'C:/Projects/SoloPkgA')]);
      else pending.reject(new Error('stale-failure'));
      await req;

      expect(standalone.getState().skillPackages).toEqual([]);
      expect(standalone.getState().skillPackagesLoading).toBe(false);
    },
  );
});
