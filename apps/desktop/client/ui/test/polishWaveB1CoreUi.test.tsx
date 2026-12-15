import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as loadYaml } from 'yaml';
import {
  createDefaultWritingRulesConfig,
  type TrashManifest,
  type WritingPreset,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  AgentInputCocreationSlot,
  AgentMessageUndoSlot,
} from '../src/features/cocreation/AgentCocreationSlot';
import * as cocreationBarrel from '../src/features/cocreation';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import { clearCachedWritingRules } from '../src/features/writing-rules/writingRulesApi';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { PhaseDetailPane } from '../src/features/outline/PhaseDetailPane';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';
import {
  SafeDeleteHost,
  unmountSafeDeletePortal,
  useSafeDeleteStore,
} from '../src/features/safe-delete';
import { SettingPage } from '../src/features/setting/SettingPage';
import { translate } from '../src/shared/i18n/useI18n';

vi.mock('../src/features/editor/TiptapEditor', () => ({
  TiptapEditor: ({ content = '' }: { content?: string }) => (
    <textarea aria-label="Mock Tiptap" value={content} readOnly />
  ),
}));

const TEST_HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(TEST_HERE, '../src');
const ALL_10_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'es-ES',
  'fr-FR',
  'de-DE',
  'pt-BR',
  'ru-RU',
] as const;
const NON_ZH_LOCALES = ALL_10_LOCALES.filter((l) => l !== 'zh-CN' && l !== 'zh-TW');
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

declare global {
  interface Window {
    closureDesktop: any;
  }
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset.motion = 'reduced';
  useAppStore.setState({ animationEffects: false } as any);
  clearCachedWritingRules();
  phaseDetailPaneStore.reset();
  useToastStore.setState({ toasts: [] });
  useModalStackStore.setState({ entries: [] });
  useSafeDeleteStore.getState().reset();
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  unmountSafeDeletePortal();
  useSafeDeleteStore.getState().reset();
  vi.restoreAllMocks();
});

describe('Wave B1 [6A] — Retire AgentSteeringBar & ProposalOverlayCard cleanly', () => {
  it('removes dead source files, barrel exports, dead CSS rules, and 10-locale steering/overlay keys while preserving TurnReverseUndoAction', () => {
    expect(existsSync(resolve(UI_SRC, 'features/cocreation/AgentSteeringBar.tsx'))).toBe(false);
    expect(existsSync(resolve(UI_SRC, 'features/cocreation/ProposalOverlayCard.tsx'))).toBe(false);
    expect('AgentSteeringBar' in cocreationBarrel).toBe(false);
    expect('ProposalOverlayCard' in cocreationBarrel).toBe(false);
    expect('TurnReverseUndoAction' in cocreationBarrel).toBe(true);
    expect(typeof AgentMessageUndoSlot).toBe('function');

    const css = readFileSync(resolve(UI_SRC, 'features/cocreation/cocreation.css'), 'utf8');
    expect(css).not.toContain('.cc-steering-bar');
    expect(css).not.toContain('.cc-overlay-card');

    for (const locale of ALL_10_LOCALES) {
      const parsed = loadYaml(
        readFileSync(resolve(UI_SRC, `shared/i18n/${locale}/cocreation.yaml`), 'utf8'),
      ) as { cocreation?: Record<string, unknown> };
      expect(parsed.cocreation?.steering, `${locale} cocreation.steering removed`).toBeUndefined();
      expect(parsed.cocreation?.overlay, `${locale} cocreation.overlay removed`).toBeUndefined();
    }

    const { container } = render(
      <ClosureFluentProvider>
        <AgentInputCocreationSlot projectPath="/book" sessionId="sess-1" running />
      </ClosureFluentProvider>,
    );
    expect(container.querySelector('[data-testid="cocreation-steering-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="cocreation-proposal-overlay-card"]')).toBeNull();
  });
});

describe('Wave B1 [7A-UI] — WritingRulesPage dual_track_hybrid R18 preset & cross-book pack closure', () => {
  it('flushes dual_track_hybrid to disk before saving/deleting R18 personal presets and cross-book packs with zero stale error', async () => {
    const projectPath = 'C:/books/dual-track-book';
    let diskRules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    let diskPresets: WritingPreset[] = [];
    const callOrder: string[] = [];

    const saveWritingRules = vi.fn(async (_p: string, next: typeof diskRules) => {
      callOrder.push(`saveRules:${next.bookDistributionProfile}`);
      diskRules = next;
      return next;
    });
    const listWritingPresets = vi.fn(async () => [...diskPresets]);
    const saveWritingPreset = vi.fn(async (preset: WritingPreset) => {
      callOrder.push(`savePreset:${diskRules.bookDistributionProfile}:${preset.isAdultR18Only}`);
      if (diskRules.bookDistributionProfile === 'public_serialized' && preset.isAdultR18Only) {
        throw new Error('ADULT_RAIL_RESTRICTED');
      }
      diskPresets = [...diskPresets, preset];
      return preset;
    });
    const deleteWritingPreset = vi.fn(async (presetId: string) => {
      callOrder.push(`deletePreset:${diskRules.bookDistributionProfile}`);
      diskPresets = diskPresets.filter((p) => p.presetId !== presetId);
      return { deleted: true };
    });
    const savePack = vi.fn(async (input: Record<string, unknown>) => {
      callOrder.push(`savePack:${diskRules.bookDistributionProfile}:${String(input.ratingScope)}`);
      if (
        diskRules.bookDistributionProfile === 'public_serialized' &&
        input.ratingScope === 'adult_only'
      ) {
        return { ok: false, error: 'adult-restricted' };
      }
      return { ok: true, pack: { packId: 'pack-dt-1', name: input.name } };
    });

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'proj-dt', name: '双轨新作', path: projectPath, type: 'novel' },
      novelChapters: [],
      creativeFields: {},
      projectWritingRulesByPath: {},
    } as any);
    window.closureDesktop = {
      setting: {
        loadWritingRules: vi.fn(async () => diskRules),
        saveWritingRules,
        listWritingPresets,
        saveWritingPreset,
        deleteWritingPreset,
      },
      settings: { savePack },
      fs: { readFile: vi.fn(async () => null) },
    };

    render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );

    // Wait for initial load; in public_serialized R18 suite-11 is hidden from visible suites
    await screen.findByTestId('book-distribution-select');
    expect(screen.queryByTestId('apply-suite-suite-11-r18-taboo-power-tension')).toBeNull();

    // Switch book to dual_track_hybrid (non-crossing, debounced) and apply R18 suite-11
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: 'dual_track_hybrid' },
    });
    const suite11Btn = await screen.findByTestId('apply-suite-suite-11-r18-taboo-power-tension');
    expect(suite11Btn).not.toBeDisabled();
    fireEvent.click(suite11Btn);

    // Immediately click save personal preset before 300ms debounce expires -> flushes rules to disk first!
    const presetInput = screen.getByPlaceholderText(/输入个人预设名称/) as HTMLInputElement;
    fireEvent.change(presetInput, { target: { value: '双轨亲密预设' } });
    fireEvent.click(screen.getByTestId('save-personal-preset-btn'));

    await waitFor(() => {
      expect(screen.getByText('双轨亲密预设')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('personal-preset-error')).toBeNull();
    expect(callOrder[0]).toBe('saveRules:dual_track_hybrid');
    expect(callOrder).toContain('savePreset:dual_track_hybrid:true');

    // Save cross-book pack directly from dual_track_hybrid -> succeeds with adult_only & projectPath
    fireEvent.click(screen.getByTestId('save-cross-book-rules-pack-btn'));
    await waitFor(() => {
      expect(savePack).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'writing_rules',
          ratingScope: 'adult_only',
          projectPath,
        }),
      );
    });
    expect(screen.queryByTestId('personal-preset-error')).toBeNull();

    // Delete saved R18 personal preset cleanly
    fireEvent.click(screen.getByLabelText('删除 双轨亲密预设'));
    await waitFor(() => {
      expect(deleteWritingPreset).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('双轨亲密预设')).toBeNull();
    });
  });

  it('keeps 00000 showcase sandbox readonly banner visible and blocks preset/pack writes', async () => {
    const saveWritingPreset = vi.fn();
    const savePack = vi.fn();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: '00000',
        name: '00000',
        path: 'C:/books/00000',
        type: 'novel',
        isSandboxShowcase: true,
      },
      novelChapters: [],
      creativeFields: {},
      projectWritingRulesByPath: {},
    } as any);
    window.closureDesktop = {
      setting: {
        loadWritingRules: vi.fn(async () =>
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
        ),
        listWritingPresets: vi.fn(async () => []),
        saveWritingPreset,
      },
      settings: { savePack },
      fs: { readFile: vi.fn(async () => null) },
    };

    render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );

    expect(await screen.findByTestId('writing-rules-sandbox-readonly-banner')).toBeInTheDocument();
    const presetInput = screen.getByPlaceholderText(/输入个人预设名称/) as HTMLInputElement;
    fireEvent.change(presetInput, { target: { value: '示范书不可写' } });
    fireEvent.click(screen.getByTestId('save-personal-preset-btn'));
    fireEvent.click(screen.getByTestId('save-cross-book-rules-pack-btn'));
    expect(saveWritingPreset).not.toHaveBeenCalled();
    expect(savePack).not.toHaveBeenCalled();
  });
});

describe('Wave B1 [9A-UI] — Unified outline SafeDelete & TrashRestoreDrawer non-latest warning + Git anchor', () => {
  it('PhaseDetailPane removes direct remove-phase menu and keeps safe-delete-phase; OutlineEditor routes phase & episode deletion through SafeDelete', async () => {
    // Two-step setState avoids projectSubscription resetting creativeFields on path change
    useAppStore.setState({
      currentProject: { projectId: 'proj-9a', name: '9A Demo', path: '/proj-9a', type: 'novel' },
    } as any);
    useAppStore.setState({
      currentProject: { projectId: 'proj-9a', name: '9A Demo', path: '/proj-9a', type: 'novel' },
      projectDocumentHydrated: true,
      resolvedLocale: 'zh-CN',
      creativeFields: {
        outline: { phases: [{ id: 'phase-1', title: '第一卷 潜龙' }] },
        episode_outlines: [
          {
            id: 'ep-1',
            index: 0,
            title: '第一集 启程',
            phase_ref: 'phase-1',
            status: 'planned',
            character_progressions: [],
            emotional_beats: [],
            pacing_beats: [],
            foreshadowing: [],
            payoffs: [],
            dependsOn: [],
          },
        ],
      },
      fieldMetadata: {},
      outlineView: {
        selectedPhaseId: 'phase-1',
        detailOpen: true,
        draftsOpen: { characters: false, arc: false, pacing: false },
        viewMode: 'grid',
      },
      outlineViewHydratedPath: '/proj-9a',
      viewMode: 'grid',
      inspectorTarget: null,
      outlineJumpTarget: null,
    } as any);
    window.closureDesktop = {
      setting: { syncField: vi.fn(async () => undefined) },
      fs: {
        previewDeleteImpact: vi.fn(async () => ({
          target: { kind: 'volume', id: 'phase-1', label: '第一卷 潜龙' },
          basisRevision: 'r1',
          exists: true,
          autoCleanableRefs: [],
          reassignableRefs: [],
          hardNarrativeConflicts: [],
          summaryZh: 'ok',
        })),
        executeSafeDelete: vi.fn(),
      },
    };

    const openSpy = vi.spyOn(useSafeDeleteStore.getState(), 'openSafeDelete');
    const { unmount } = render(
      <ClosureFluentProvider>
        <PhaseDetailPane
          phase={{ id: 'phase-1', title: '第一卷 潜龙' }}
          index={0}
          open
          onExited={vi.fn()}
          onClose={vi.fn()}
          prevTitle={null}
          nextTitle={null}
          onMoveTo={vi.fn()}
          onUpdate={vi.fn()}
          onPolishField={vi.fn()}
          sceneGraph={undefined}
          sceneCount={0}
          episodes={[]}
          turningPoints={[]}
          turningPointAnchors={[]}
          onJumpToScene={vi.fn()}
          onGoStructure={vi.fn()}
          outlineLocked={false}
          episodesLocked={false}
          aiDisabled={false}
          focusTitleRequest={false}
          onTitleFocused={vi.fn()}
          episodeHandlers={{
            onUpdateEpisode: vi.fn(),
            onAddEpisode: vi.fn(),
            onRemoveEpisode: vi.fn(),
            onRefineEpisodes: vi.fn(),
            episodeStructure: { canResolve: () => true, onView: vi.fn() },
            onDiscussEpisode: vi.fn(),
          }}
          t={(k, v) => translate('zh-CN', k, v)}
        />
      </ClosureFluentProvider>,
    );

    fireEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'outlinePage.pane.more') }),
    );
    const safeDeleteItem = await screen.findByRole('menuitem', {
      name: translate('zh-CN', 'overviewSetup.safeDelete_phaseSafeDeleteMenu'),
    });
    expect(safeDeleteItem.getAttribute('data-action')).toBe('safe-delete-phase');
    expect(document.querySelector('[data-action="remove-phase"]')).toBeNull();

    fireEvent.click(safeDeleteItem);
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/proj-9a',
        target: expect.objectContaining({ kind: 'volume', id: 'phase-1' }),
      }),
    );
    unmount();

    // Verify OutlineEditor removes phase & episode via SafeDelete (not raw confirmStore direct delete)
    openSpy.mockClear();
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'outlinePage.rowActionsAria', { title: '第一卷 潜龙' }),
      }),
    );
    fireEvent.click(
      await screen.findByRole('menuitem', { name: translate('zh-CN', 'outline.removePhase') }),
    );
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/proj-9a',
        target: expect.objectContaining({ kind: 'volume', id: 'phase-1' }),
      }),
    );

    // Switch PhaseDetailPane tab to episodes and trigger episode deletion -> unified SafeDelete
    openSpy.mockClear();
    act(() => {
      phaseDetailPaneStore.setTab('episodes');
    });
    fireEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'outline.epContextAria', { title: '第一集 启程' }),
      }),
    );
    fireEvent.click(
      await screen.findByRole('menuitem', { name: translate('zh-CN', 'outline.removeEpisode') }),
    );
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/proj-9a',
        target: expect.objectContaining({ kind: 'episode', id: 'ep-1' }),
      }),
    );
  });

  it('TrashRestoreDrawer badges non-latest entries, pops explicit whole-file overwrite confirmation, and surfaces short pre-restore Git anchor SHA', async () => {
    const entries: Array<TrashManifest & Record<string, unknown>> = [
      {
        version: 1,
        opId: 'op_latest',
        createdAt: '2026-11-26T12:00:00.000Z',
        operationKind: 'safe_delete',
        projectId: 'p1',
        target: { kind: 'chapter', id: 'ch-05', label: '第五章 新章' },
        summaryZh: '最新删除',
        backedUpFiles: [
          { relativePath: 'chapters/ch-05.md', backupFile: '0_ch-05.md', existed: true },
        ],
        backedUpSqliteRows: [],
        removedRefs: [],
        updatedRefs: [],
        isNonLatest: false,
        newerEntriesCount: 0,
        willOverwriteWholeFiles: [],
      },
      {
        version: 1,
        opId: 'op_older',
        createdAt: '2026-11-25T10:00:00.000Z',
        operationKind: 'safe_delete',
        projectId: 'p1',
        target: { kind: 'volume', id: 'vol-1', label: '第一卷 旧归档' },
        summaryZh: '较早历史归档',
        backedUpFiles: [
          { relativePath: 'project.yaml', backupFile: '0_project.yaml', existed: true },
          { relativePath: 'maps/atlas.json', backupFile: '1_atlas.json', existed: true },
        ],
        backedUpSqliteRows: [],
        removedRefs: [],
        updatedRefs: [],
        isNonLatest: true,
        newerEntriesCount: 2,
        willOverwriteWholeFiles: ['project.yaml', 'maps/atlas.json'],
        modifiedAfterArchiveFiles: ['project.yaml'],
      },
    ];

    const listDeleteTrash = vi.fn(async () => ({ entries }));
    const restoreDeleteTrash = vi.fn(async () => ({
      ok: true,
      restored: true,
      opId: 'op_older',
      restoredFiles: ['project.yaml', 'maps/atlas.json'],
      restoredSqliteRows: 3,
      isNonLatest: true,
      newerEntriesCount: 2,
      willOverwriteWholeFiles: ['project.yaml', 'maps/atlas.json'],
      preRestoreGitCommitOid: 'a1b2c3d4e5f678901234567890abcdef12345678',
    }));

    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Demo', path: '/proj-trash', type: 'novel' },
      resolvedLocale: 'zh-CN',
      creativeFields: {},
      novelChapters: [],
      refreshWordCount: vi.fn(async () => undefined),
    } as any);
    window.closureDesktop = {
      fs: { listDeleteTrash, restoreDeleteTrash },
    };

    render(
      <ClosureFluentProvider>
        <SafeDeleteHost />
      </ClosureFluentProvider>,
    );

    await act(async () => {
      useSafeDeleteStore.getState().openTrashDrawer({ projectPath: '/proj-trash' });
    });

    expect(await screen.findByTestId('trash-non-latest-badge-op_older')).toBeInTheDocument();
    expect(screen.getByTestId('trash-non-latest-hint-op_older')).toBeInTheDocument();
    expect(screen.queryByTestId('trash-non-latest-badge-op_latest')).toBeNull();

    // Clicking restore on non-latest pops explicit strong warning dialog before invoking IPC
    fireEvent.click(screen.getByTestId('trash-restore-btn-op_older'));
    const confirmDialog = await screen.findByTestId('trash-non-latest-confirm-dialog');
    expect(confirmDialog).toBeInTheDocument();
    expect(within(confirmDialog).getByTestId('trash-non-latest-newer-count').textContent).toContain(
      '2',
    );
    expect(
      within(confirmDialog).getByTestId('trash-non-latest-modified-count').textContent,
    ).toContain('1');
    const overwriteList = within(confirmDialog).getByTestId('trash-non-latest-overwrite-files');
    expect(overwriteList.textContent).toContain('project.yaml');
    expect(overwriteList.textContent).toContain('maps/atlas.json');
    expect(within(confirmDialog).getByTestId('trash-non-latest-git-safety')).toBeInTheDocument();
    expect(restoreDeleteTrash).not.toHaveBeenCalled();

    // Cancel aborts without restoring
    fireEvent.click(within(confirmDialog).getByTestId('trash-non-latest-cancel-btn'));
    expect(screen.queryByTestId('trash-non-latest-confirm-dialog')).toBeNull();
    expect(restoreDeleteTrash).not.toHaveBeenCalled();

    // Re-open and confirm -> invokes restoreDeleteTrash and shows 7-char pre-restore Git anchor SHA
    fireEvent.click(screen.getByTestId('trash-restore-btn-op_older'));
    const confirmBtn = await screen.findByTestId('trash-non-latest-confirm-btn');
    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    expect(restoreDeleteTrash).toHaveBeenCalledWith({
      projectPath: '/proj-trash',
      opId: 'op_older',
    });
    const successBanner = await screen.findByTestId('trash-restore-success-banner');
    expect(successBanner.textContent).toContain('a1b2c3d');
    expect(screen.getByTestId('trash-restore-git-anchor-badge').textContent).toContain('a1b2c3d');
    expect(
      useToastStore
        .getState()
        .toasts.some((t) => t.level === 'success' && t.message.includes('a1b2c3d')),
    ).toBe(true);
  });

  it('all 10 locales define the 12 new overviewSetup.safeDelete_trash* keys without Chinese leakage in non-Chinese locales', () => {
    const newKeys = [
      'safeDelete_trashNonLatestBadge',
      'safeDelete_trashNonLatestInlineHint',
      'safeDelete_trashNonLatestConfirmTitle',
      'safeDelete_trashNonLatestConfirmLead',
      'safeDelete_trashNonLatestNewerCount',
      'safeDelete_trashNonLatestModifiedAfter',
      'safeDelete_trashNonLatestWholeFilesTitle',
      'safeDelete_trashNonLatestGitSafetyNote',
      'safeDelete_trashNonLatestConfirmBtn',
      'safeDelete_trashRestoreSuccessWithAnchorToast',
      'safeDelete_trashRestoreAnchorWarnNote',
      'safeDelete_trashRestoreGitAnchorBadge',
    ];
    for (const locale of ALL_10_LOCALES) {
      const parsed = loadYaml(
        readFileSync(resolve(UI_SRC, `shared/i18n/${locale}/outline.yaml`), 'utf8'),
      ) as { overviewSetup?: Record<string, string> };
      for (const k of newKeys) {
        const val = parsed.overviewSetup?.[k];
        expect(typeof val, `${locale} overviewSetup.${k}`).toBe('string');
        expect(val!.trim().length, `${locale} overviewSetup.${k} non-empty`).toBeGreaterThan(0);
        if ((NON_ZH_LOCALES as readonly string[]).includes(locale) && locale !== 'ja-JP') {
          expect(CJK_CHAR_RE.test(val!), `${locale} overviewSetup.${k} must not leak Chinese`).toBe(
            false,
          );
        }
      }
    }
  });
});

describe('Wave B1 [10A-UI] — SettingPage all-ages adultOnly hidden banner & stale selection cleanup', () => {
  it('clears hidden adultOnly selectedCardId, renders neutral hidden count banner without leaking card titles/summaries, and hides banner when adult unlocked', async () => {
    const projectPath = 'C:/books/downgraded-book';
    // Two-step setState avoids projectSubscription resetting creativeFields & settingView on path change
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-10a',
        name: '降轨测试书',
        path: projectPath,
        type: 'novel',
      },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-10a',
        name: '降轨测试书',
        path: projectPath,
        type: 'novel',
      },
      projectWritingRulesByPath: {
        'c:/books/downgraded-book': createDefaultWritingRulesConfig({
          bookDistributionProfile: 'public_serialized',
        }),
      },
      creativeFields: {
        asset_cards: [
          {
            id: 'char-public',
            type: 'character',
            name: '林墨',
            summary: '公开主角',
            status: 'active',
          },
          {
            id: 'char-adult-secret',
            type: 'character',
            name: '绝密暗线人物X',
            summary: '机密隐藏摘要Y',
            adultOnly: true,
            status: 'active',
          },
          {
            id: 'org-adult-secret',
            type: 'organization',
            name: '成人专属组织Z',
            summary: '机密组织简介W',
            ratingScope: 'adult_only',
            status: 'active',
          },
        ],
      },
      fieldMetadata: {},
      novelChapters: [],
      locationCardsByProject: {},
      settingView: { selectedCardId: 'char-adult-secret', tab: 'cards', typeFilter: 'all' },
      settingDetailOpenPending: false,
    } as any);
    window.closureDesktop = {
      fs: { readDirectory: vi.fn(async () => []) },
    };

    const { rerender } = render(
      <ClosureFluentProvider>
        <SettingPage />
      </ClosureFluentProvider>,
    );

    // 1. Stale hidden adultOnly selectedCardId is automatically cleared to null
    await waitFor(() => {
      expect(useAppStore.getState().settingView.selectedCardId).toBeNull();
    });

    // 2. Neutral banner displays hidden count = 2 and NEVER leaks hidden card names or summaries
    const banner = await screen.findByTestId('setting-adult-hidden-banner');
    expect(banner.textContent).toContain('2');
    const fullText = document.body.textContent ?? '';
    expect(fullText).toContain('林墨');
    expect(fullText).not.toContain('绝密暗线人物X');
    expect(fullText).not.toContain('机密隐藏摘要Y');
    expect(fullText).not.toContain('成人专属组织Z');
    expect(fullText).not.toContain('机密组织简介W');

    // 3. Switching back to dual_track_hybrid restores adult cards and removes the banner
    await act(async () => {
      useAppStore.setState({
        projectWritingRulesByPath: {
          'c:/books/downgraded-book': createDefaultWritingRulesConfig({
            bookDistributionProfile: 'dual_track_hybrid',
          }),
        },
      } as any);
    });
    rerender(
      <ClosureFluentProvider>
        <SettingPage />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('setting-adult-hidden-banner')).toBeNull();
      expect(screen.getByText('绝密暗线人物X')).toBeInTheDocument();
    });

    // 4. All 10 locales define settingPage.adultHidden.banner with {count}
    for (const locale of ALL_10_LOCALES) {
      const parsed = loadYaml(
        readFileSync(resolve(UI_SRC, `shared/i18n/${locale}/setting.yaml`), 'utf8'),
      ) as { settingPage?: { adultHidden?: { banner?: string } } };
      const val = parsed.settingPage?.adultHidden?.banner;
      expect(typeof val, `${locale} settingPage.adultHidden.banner`).toBe('string');
      expect(val, `${locale} placeholder {count}`).toContain('{count}');
      if ((NON_ZH_LOCALES as readonly string[]).includes(locale) && locale !== 'ja-JP') {
        expect(CJK_CHAR_RE.test(val!), `${locale} must not leak Chinese`).toBe(false);
      }
    }
  });
});
