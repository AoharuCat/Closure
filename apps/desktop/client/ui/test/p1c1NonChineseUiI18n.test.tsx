// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_OPUS_FREE_SPEC,
  type CharacterAssetCard,
  type DeleteImpactReport,
  type PreWriteFailedCheck,
  type PreWriteReadinessIpcResult,
  type TrashManifest,
  type VisualAssetRecord,
  type VisualOpportunityCandidate,
  type VisualProductionPlan,
} from '@closure/shared-contracts';
import { SUPPORTED_LOCALES, loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { SceneCard } from '../src/features/structure/SceneCard';
import { SceneVisualDirectorSection } from '../src/features/structure/SceneVisualDirectorSection';
import { OutlineVisualDirectorStrip } from '../src/features/outline/OutlineVisualDirectorStrip';
import {
  PreWriteReadinessModal,
  humanizeValveAuthorHint,
  unmountPreWriteReadinessPortal,
} from '../src/features/outline/PreWriteReadinessModal';
import { usePreWriteReadinessStore } from '../src/features/outline/preWriteReadinessStore';
import {
  formatPreWriteCheckAuthorHint,
  formatPreWriteCheckSummary,
  formatPreWriteResultSummary,
} from '../src/features/outline/preWriteReadinessI18n';
import { SafeDeleteModal } from '../src/features/safe-delete/SafeDeleteModal';
import { TrashRestoreDrawer } from '../src/features/safe-delete/TrashRestoreDrawer';
import { useSafeDeleteStore } from '../src/features/safe-delete/safeDeleteStore';
import {
  buildSafeDeleteTopSummary,
  formatRecommendedSoftAction,
  formatTrashManifestSummary,
} from '../src/features/safe-delete/safeDeleteI18n';
import { VisualDirectorBoard } from '../src/features/editor/visualAssets/studio/VisualDirectorBoard';
import { formatVisualDirectorCandidateRationale } from '../src/features/editor/visualAssets/studio/visualDirectorI18n';
import { WritingVisualAnchorCard } from '../src/features/writing/referenceDrawer/WritingVisualAnchorCard';
import { CharacterTierStudioSection } from '../src/features/setting/CharacterTierStudioSection';
import { formatCharacterTierAnchorLabel } from '../src/features/setting/characterTierI18n';
import { resetVisualHostHydrationCache } from '../src/shared/hooks/useVisualHostHydration';

const CJK_RE = /[\u4e00-\u9fff]/;
const UNRESOLVED_VAR_RE = /\{[a-zA-Z0-9_]+\}/;
const RAW_KEY_PREFIX_RE =
  /\b(?:safeDelete|outlinePage|structure|settingPage|imageStudio|overviewSetup)\./;

const initialStoreState = useAppStore.getState();

function makeT(locale: string) {
  return (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
}

function makeVisualAsset(overrides: Partial<VisualAssetRecord> = {}): VisualAssetRecord {
  return {
    assetId: 'asset-scene-s1',
    projectId: 'proj-i18n',
    sha256: 'a'.repeat(64),
    relativePath: 'media/visual/scene-s1.png',
    mimeType: 'image/png',
    byteLength: 1024,
    width: 1216,
    height: 832,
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
    createdAt: '2026-11-26T00:00:00Z',
    updatedAt: '2026-11-26T00:00:00Z',
    ...overrides,
  };
}

function makeDirectorCandidate(
  overrides: Partial<VisualOpportunityCandidate> = {},
): VisualOpportunityCandidate {
  return {
    candidateId: 'event-cg:ep-5',
    assetClass: 'event_cg',
    eventCgVariant: 'color_cg',
    subjectKind: 'scene',
    subjectId: 'scene-s1',
    subjectLabel: 'Harbor Duel',
    score: 91,
    decision: 'propose',
    rationaleZh: '8 维叙事评分 91 分，推荐产出全彩事件 CG。',
    evidence: [
      {
        signalKey: 'story_unit_or_volume_climax',
        deltaScore: 20,
        summaryZh: '命中叙事结构高潮',
        sourceIds: ['scene-s1', 'u-1', 'ep-5', 'ch-5'],
      },
      {
        signalKey: 'visual_imagery_density',
        deltaScore: 15,
        summaryZh: '强视觉词命中',
        sourceIds: ['scene-s1'],
      },
    ],
    dependsOnCandidateIds: [],
    requiresBookStyleKit: true,
    recommendedWidth: 1216,
    recommendedHeight: 832,
    opusZeroAnlasEligible: true,
    estimatedAnlas: 0,
    spoilerGuardChecked: true,
    ...overrides,
  };
}

function makeDirectorPlan(candidates: VisualOpportunityCandidate[]): VisualProductionPlan {
  return {
    planId: 'plan-i18n',
    projectId: 'proj-i18n',
    policy: 'auto_propose',
    cadencePreset: 'balanced_webnovel',
    bookStyleKitLocked: true,
    candidates,
    executionOrder: candidates.map((c) => c.candidateId),
    totalEstimatedAnlas: 0,
    opusFreeCandidateCount: candidates.length,
    paidCandidateCount: 0,
    llmTokensConsumed: 0,
    generatedAt: '2026-11-26T00:00:00Z',
  };
}

beforeEach(async () => {
  document.documentElement.dataset.motion = 'reduced';
  await Promise.all([loadLocale('en-US'), loadLocale('ja-JP'), loadLocale('de-DE')]);
  resetVisualHostHydrationCache();
  useSafeDeleteStore.getState().reset();
  usePreWriteReadinessStore.getState().reset();
  useAppStore.setState({
    ...initialStoreState,
    resolvedLocale: 'en-US',
    currentProject: {
      projectId: 'proj-i18n',
      name: 'Fog Harbor',
      path: 'C:/Synthetic/FogHarbor',
      type: 'novel',
    },
    creativeFields: {},
    novelChapters: [],
    visualAssets: [],
    visualDirectorPolicy: 'auto_propose',
    visualDirectorPlan: null,
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  unmountPreWriteReadinessPortal();
  useSafeDeleteStore.getState().reset();
  usePreWriteReadinessStore.getState().reset();
  vi.restoreAllMocks();
});

describe('P1C1 non-Chinese UI i18n closure (zero hardcoded Chinese & zero raw *Zh leakage)', () => {
  it('SceneCard localizes adopted & director visual badges and tooltips in en-US and ja-JP', () => {
    const cgCandidate = makeDirectorCandidate();
    useAppStore.setState({
      resolvedLocale: 'en-US',
      creativeFields: {
        scene_graph: {
          version: 2,
          lines: [{ id: 'l1', name: 'Main', displacement: 'none', visibility: { status: 'open' } }],
          nodes: [
            {
              id: 'scene-s1',
              title: 'Harbor Duel',
              summary: 'Showdown',
              lineTags: ['l1'],
              role: 'core-anchor',
              episodeId: 'ep-5',
              storyTime: 1,
              assetRefs: [],
            },
          ],
          edges: [],
        },
      },
      visualAssets: [makeVisualAsset()],
      visualDirectorPlan: makeDirectorPlan([cgCandidate]),
    });

    const { container, rerender } = render(
      <SceneCard
        cell={{
          nodeId: 'scene-s1',
          lineId: 'l1',
          colValue: 1,
          role: 'core-anchor',
          title: 'Harbor Duel',
          subIndex: 0,
        }}
        displacement="none"
        visibility={{ status: 'open' }}
        showDisplacement={false}
        showVisibility={false}
      />,
    );

    const adoptedBadge = container.querySelector(
      '[data-scene-visual-badge="adopted"]',
    ) as HTMLElement;
    expect(adoptedBadge).not.toBeNull();
    expect(adoptedBadge.textContent).toBe('Img');
    expect(adoptedBadge.getAttribute('title')).toBe(
      translate('en-US', 'structure.visualBadge.adoptedTitle'),
    );
    expect(adoptedBadge.getAttribute('title')).not.toMatch(CJK_RE);

    // Without adopted asset -> director suggestion badge shows localized rationale in title (not rationaleZh)
    act(() => {
      useAppStore.setState({ visualAssets: [] });
    });
    rerender(
      <SceneCard
        cell={{
          nodeId: 'scene-s1',
          lineId: 'l1',
          colValue: 1,
          role: 'core-anchor',
          title: 'Harbor Duel',
          subIndex: 0,
        }}
        displacement="none"
        visibility={{ status: 'open' }}
        showDisplacement={false}
        showVisibility={false}
      />,
    );
    const directorBadge = container.querySelector(
      '[data-scene-visual-badge="director"]',
    ) as HTMLElement;
    expect(directorBadge).not.toBeNull();
    expect(directorBadge.textContent).toBe('CG');
    expect(directorBadge.getAttribute('title')).toContain('91/100');
    expect(directorBadge.getAttribute('title')).not.toMatch(CJK_RE);

    // Switch to ja-JP -> adopted badge uses localized Japanese short label
    act(() => {
      useAppStore.setState({ resolvedLocale: 'ja-JP', visualAssets: [makeVisualAsset()] });
    });
    rerender(
      <SceneCard
        cell={{
          nodeId: 'scene-s1',
          lineId: 'l1',
          colValue: 1,
          role: 'core-anchor',
          title: 'Harbor Duel',
          subIndex: 0,
        }}
        displacement="none"
        visibility={{ status: 'open' }}
        showDisplacement={false}
        showVisibility={false}
      />,
    );
    const jaBadge = container.querySelector('[data-scene-visual-badge="adopted"]') as HTMLElement;
    expect(jaBadge.textContent).toBe('図');
    expect(jaBadge.getAttribute('title')).toBe(
      translate('ja-JP', 'structure.visualBadge.adoptedTitle'),
    );
  });

  it('TrashRestoreDrawer localizes entry summaries from structured fields instead of raw entry.summaryZh', async () => {
    const entries: TrashManifest[] = [
      {
        version: 1,
        opId: 'op-rb-1',
        createdAt: '2026-11-26T00:00:00Z',
        operationKind: 'chapter_rollback',
        projectId: 'proj-i18n',
        target: { kind: 'chapter', id: 'ch-3', label: 'Chapter 3 Storm' },
        chapterPolicy: 'rollback_latest_keep_episode',
        summaryZh: '已回滚末章 "Chapter 3 Storm"（策略：rollback_latest_keep_episode）',
        backedUpFiles: [{ relativePath: 'chapters/ch-3.md', trashFileName: '0_ch-3.md' }],
        backedUpSqliteRows: [],
        removedRefs: ['chapters/ch-3.md'],
        updatedRefs: [],
      },
      {
        version: 1,
        opId: 'op-del-2',
        createdAt: '2026-11-26T00:01:00Z',
        operationKind: 'safe_delete',
        projectId: 'proj-i18n',
        target: { kind: 'setting_card', id: 'card-1', label: 'Iron Lantern' },
        summaryZh:
          '影响扫描完成：发现 0 项硬叙事/锁定冲突、0 项可重绑定引用、2 项可自动级联清理引用（共 2 处）。',
        backedUpFiles: [{ relativePath: 'project.yaml', trashFileName: '0_project.yaml' }],
        backedUpSqliteRows: [],
        removedRefs: ['asset_cards.card-1'],
        updatedRefs: ['scene_graph.nodes[0]'],
      },
    ];

    (window as any).closureDesktop = {
      fs: {
        listDeleteTrash: vi.fn(async () => ({ entries })),
        restoreDeleteTrash: vi.fn(),
      },
    };
    useAppStore.setState({ resolvedLocale: 'en-US' });
    useSafeDeleteStore.getState().openTrashDrawer({ projectPath: 'C:/Synthetic/FogHarbor' });

    render(
      <FluentProvider theme={webLightTheme}>
        <TrashRestoreDrawer />
      </FluentProvider>,
    );

    const item1 = await screen.findByTestId('trash-entry-op-rb-1');
    const item2 = await screen.findByTestId('trash-entry-op-del-2');
    const summary1 = item1.querySelector('.safe-delete-trash-item__summary')?.textContent ?? '';
    const summary2 = item2.querySelector('.safe-delete-trash-item__summary')?.textContent ?? '';

    expect(summary1).toContain('Rolled back latest chapter "Chapter 3 Storm"');
    expect(summary1).not.toMatch(CJK_RE);
    expect(summary1).not.toContain('rollback_latest_keep_episode');

    expect(summary2).toContain('Iron Lantern');
    expect(summary2).toContain('1 ref(s) removed');
    expect(summary2).not.toMatch(CJK_RE);

    // Pure formatter check in de-DE
    const deSummary = formatTrashManifestSummary(entries[0]!, 'Kapitel 3', makeT('de-DE'));
    expect(deSummary).toContain('Kapitel 3');
    expect(deSummary).not.toMatch(CJK_RE);
    expect(deSummary).not.toMatch(RAW_KEY_PREFIX_RE);
  });

  it('SafeDeleteModal localizes top summary and recommendedSoftAction in en-US without leaking report.summaryZh', async () => {
    const report: DeleteImpactReport = {
      target: { kind: 'setting_card', id: 'char-aria', label: 'Aria Vance' },
      basisRevision: 'rev-1',
      exists: true,
      autoCleanableRefs: [
        { scope: 'scene_graph', path: 'scene_graph.nodes[0]', summary: 'Scene link' },
      ],
      reassignableRefs: [],
      hardNarrativeConflicts: [],
      recommendedSoftAction: {
        action: 'archive_instead_of_delete',
        summaryZh: '目标设定已在正文/分镜中被引用或处于锁定状态，建议归档为废弃保留历史一致性。',
      },
      summaryZh:
        '影响扫描完成：发现 0 项硬叙事/锁定冲突、0 项可重绑定引用、1 项可自动级联清理引用（共 1 处）。',
    };

    (window as any).closureDesktop = {
      fs: {
        previewDeleteImpact: vi.fn(async () => report),
        executeSafeDelete: vi.fn(),
        rollbackLatestChapter: vi.fn(),
      },
    };
    useAppStore.setState({ resolvedLocale: 'en-US' });
    useSafeDeleteStore.getState().openSafeDelete({
      projectPath: 'C:/Synthetic/FogHarbor',
      target: report.target,
    });

    render(
      <FluentProvider theme={webLightTheme}>
        <SafeDeleteModal />
      </FluentProvider>,
    );

    const topSummary = await screen.findByTestId('safe-delete-top-summary');
    expect(topSummary.textContent).toContain('Impact scan complete:');
    expect(topSummary.textContent).not.toMatch(CJK_RE);

    const softRec = screen.getByTestId('safe-delete-soft-recommendation');
    expect(softRec.textContent).toContain('Archive it as deprecated');
    expect(softRec.textContent).not.toMatch(CJK_RE);

    // Cover exists: false and all 6 soft action codes in en-US and de-DE
    for (const locale of ['en-US', 'de-DE'] as const) {
      const t = makeT(locale);
      const notFound = buildSafeDeleteTopSummary({ ...report, exists: false }, 0, 0, false, t);
      expect(notFound).not.toMatch(CJK_RE);
      expect(notFound).not.toMatch(UNRESOLVED_VAR_RE);
      for (const action of [
        'archive_instead_of_delete',
        'rollback_latest_keep_episode',
        'intermediate_clear_keep_numbering',
        'reassign_episodes_before_remove_volume',
        'abandon_or_pause_promise',
        'supersede_story_decision',
      ]) {
        const text = formatRecommendedSoftAction({ action, summaryZh: '中文兜底' }, t);
        expect(text, `${locale}:${action}`).not.toMatch(CJK_RE);
        expect(text, `${locale}:${action}`).not.toMatch(RAW_KEY_PREFIX_RE);
      }
    }
  });

  it('PreWriteReadinessModal localizes result summary, check summaries, and author hints in en-US and de-DE', () => {
    const autoCheck: PreWriteFailedCheck = {
      domain: 'entity_character_atlas',
      checkId: 'entity.scene_dangling_refs',
      passed: false,
      remediationTrack: 'auto_remediable_by_leader',
      summaryZh: '本章场景存在 2 处悬空设定卡引用（card-a、card-b）。',
      suggestedTools: ['asset_cards_update'],
      details: { danglingRefs: ['card-a', 'card-b'] },
    };
    const authorCheck: PreWriteFailedCheck = {
      domain: 'world_and_system_engine',
      checkId: 'world.previous_chapter_landed',
      passed: false,
      remediationTrack: 'requires_author_input',
      summaryZh: '第 2 章尚无正文且未记录跳章，禁止跨章断层裸写第 3 章。',
      suggestedTools: ['ask_author'],
      authorQuestionHint:
        '准备写第 3 章，但第 2 章尚无落盘正文且未登记跳章，请确认先写第 2 章或明确跳过。',
    };
    const result: PreWriteReadinessIpcResult = {
      passed: false,
      nextAction: 'MIXED_REMEDIATE_AND_ASK',
      checks: [autoCheck, authorCheck],
      failedChecks: [autoCheck, authorCheck],
      autoRemediableChecks: [autoCheck],
      authorInputChecks: [authorCheck],
      summaryZh: '写前总阀门拦截：共 2 项未就绪（Leader 可自动补齐 1 项，需作者拍板 1 项）。',
    };

    useAppStore.setState({ resolvedLocale: 'en-US' });
    act(() => {
      usePreWriteReadinessStore.getState().openValveModal({
        projectPath: 'C:/Synthetic/FogHarbor',
        episode: { id: 'ep-3', index: 2, title: 'Storm Bell' },
        action: 'create',
        result,
      });
    });

    render(
      <FluentProvider theme={webLightTheme}>
        <PreWriteReadinessModal />
      </FluentProvider>,
    );

    const dialog = screen.getByTestId('prewrite-readiness-valve-modal');
    expect(dialog.textContent).toContain('Pre-write readiness blocked: 2 item(s) not ready');
    expect(dialog.textContent).toContain('card-a, card-b');
    expect(dialog.textContent).toContain('Chapter 2 has no saved prose');
    expect(dialog.textContent).not.toMatch(CJK_RE);
    expect(dialog.textContent).not.toMatch(RAW_KEY_PREFIX_RE);

    // Also render IPC-guard checks (`project.document_readable`, `input.valid`, `project.safe_path`) inside PreWriteReadinessModal
    const ipcGuardChecks: PreWriteFailedCheck[] = [
      {
        domain: 'book_foundation',
        checkId: 'project.document_readable',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '项目设定文件缺失或无法解析（project.yaml），无法执行写前总阀门检查。',
        suggestedTools: [],
        authorQuestionHint: '请确认项目目录有效且 project.yaml 可读。',
      },
      {
        domain: 'book_foundation',
        checkId: 'input.valid',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '写前总阀门参数校验失败：projectPath: Required',
        suggestedTools: [],
      },
      {
        domain: 'book_foundation',
        checkId: 'project.safe_path',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '项目路径安全校验失败：Path outside allowed scope: C:/evil',
        suggestedTools: [],
      },
    ];
    act(() => {
      usePreWriteReadinessStore.getState().updateValveResult({
        passed: false,
        nextAction: 'ASK_AUTHOR_ONLY',
        checks: ipcGuardChecks,
        failedChecks: ipcGuardChecks,
        autoRemediableChecks: [],
        authorInputChecks: ipcGuardChecks,
        summaryZh: '项目设定文件缺失或无法解析（project.yaml），无法执行写前总阀门检查。',
      });
    });
    expect(dialog.textContent).toContain('project.yaml');
    expect(dialog.textContent).toContain('failed validation');
    expect(dialog.textContent).toContain('security scope check');
    expect(dialog.textContent).not.toMatch(CJK_RE);
    expect(dialog.textContent).not.toMatch(RAW_KEY_PREFIX_RE);

    // Exhaustive check across all 20 known checkIds (17 valve + 3 IPC guard checks) in en-US and de-DE
    const allChecks: PreWriteFailedCheck[] = [
      {
        domain: 'book_foundation',
        checkId: 'project.document_readable',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '项目设定文件缺失或无法解析（project.yaml），无法执行写前总阀门检查。',
        suggestedTools: [],
        authorQuestionHint: '请确认项目目录有效且 project.yaml 可读。',
      },
      {
        domain: 'book_foundation',
        checkId: 'input.valid',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '写前总阀门参数校验失败：projectPath: Required',
        suggestedTools: [],
      },
      {
        domain: 'book_foundation',
        checkId: 'project.safe_path',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '项目路径安全校验失败：Path outside allowed scope: C:/evil',
        suggestedTools: [],
      },
      {
        domain: 'book_foundation',
        checkId: 'foundation.creative_brief_core',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
      },
      {
        domain: 'book_foundation',
        checkId: 'foundation.protagonist_card',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
      },
      {
        domain: 'book_foundation',
        checkId: 'foundation.writing_rules_initialized',
        passed: false,
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '中文',
        suggestedTools: [],
      },
      {
        domain: 'plot_hierarchy',
        checkId: 'plot.outline_core',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
      },
      {
        domain: 'plot_hierarchy',
        checkId: 'plot.volume_phase_goal',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
      },
      {
        domain: 'plot_hierarchy',
        checkId: 'plot.current_episode_substantive',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
      },
      {
        domain: 'plot_hierarchy',
        checkId: 'plot.episode_scenes',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
      },
      {
        domain: 'plot_hierarchy',
        checkId: 'plot.chapter_brief_goal',
        passed: false,
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '中文',
        suggestedTools: [],
      },
      {
        domain: 'plot_hierarchy',
        checkId: 'plot.outline_mirror_fresh',
        passed: false,
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '中文',
        suggestedTools: [],
      },
      autoCheck,
      {
        domain: 'entity_character_atlas',
        checkId: 'entity.sa_character_completeness',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
        details: {
          missingKeyChars: ['char-1'],
          incompleteCharacters: [{ characterId: 'char-2', missingAnchors: ['voice'] }],
        },
      },
      {
        domain: 'entity_character_atlas',
        checkId: 'entity.atlas_spatial_anchors',
        passed: false,
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '中文',
        suggestedTools: [],
        details: { workspaceInitialized: true, unboundLocations: ['loc-harbor'] },
      },
      {
        domain: 'world_and_system_engine',
        checkId: 'world.system_panel_ready',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: ['world_custom_table_update'],
        authorQuestionHint: '中文提示',
      },
      authorCheck,
      {
        domain: 'world_and_system_engine',
        checkId: 'world.prior_chapters_derived_fresh',
        passed: false,
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '中文',
        suggestedTools: [],
        details: { staleChapters: [1, 2], staleSummaryIds: [], staleWorldIds: [] },
      },
      {
        domain: 'pending_author_decisions',
        checkId: 'decisions.open_story_decisions',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
        details: { openDecisionIds: ['dec-1'] },
      },
      {
        domain: 'pending_author_decisions',
        checkId: 'decisions.pending_workbench_drafts',
        passed: false,
        remediationTrack: 'requires_author_input',
        summaryZh: '中文',
        suggestedTools: [],
        authorQuestionHint: '中文提示',
        details: { pendingDraftIds: ['draft-1'] },
      },
    ];
    for (const locale of ['en-US', 'de-DE'] as const) {
      const t = makeT(locale);
      const passedSummary = formatPreWriteResultSummary(
        { passed: true, summaryZh: '中文' },
        { chapterNumber: 3, totalFailed: 0, autoCount: 0, authorCount: 0 },
        t,
      );
      expect(passedSummary).not.toMatch(CJK_RE);
      for (const check of allChecks) {
        const s = formatPreWriteCheckSummary(
          check,
          { chapterNumber: 3, humanizeFallback: humanizeValveAuthorHint },
          t,
        );
        expect(s, `${locale}:${check.checkId}:summary`).not.toMatch(CJK_RE);
        expect(s, `${locale}:${check.checkId}:summary`).not.toMatch(UNRESOLVED_VAR_RE);
        if (check.authorQuestionHint) {
          const h = formatPreWriteCheckAuthorHint(
            check,
            {
              chapterNumber: 3,
              episodeTitle: 'Storm Bell',
              humanizeFallback: humanizeValveAuthorHint,
            },
            t,
          );
          expect(h, `${locale}:${check.checkId}:hint`).not.toBeNull();
          expect(h!, `${locale}:${check.checkId}:hint`).not.toMatch(CJK_RE);
          expect(h!, `${locale}:${check.checkId}:hint`).not.toMatch(UNRESOLVED_VAR_RE);
        }
      }
    }
  });

  it('VisualDirectorBoard, OutlineVisualDirectorStrip, SceneVisualDirectorSection, and WritingVisualAnchorCard localize rationaleZh in en-US', () => {
    const sheetCandidate = makeDirectorCandidate({
      candidateId: 'char-sheet:char-1',
      assetClass: 'character_sheet_multi_view',
      eventCgVariant: undefined,
      subjectKind: 'character',
      subjectId: 'char-1',
      subjectLabel: 'Aria',
      characterTier: 'S',
      score: 98,
      rationaleZh: 'Tier S 核心主角优先生成定妆三视图。',
      evidence: [
        {
          signalKey: 'tier_s_master_anchor',
          deltaScore: 98,
          summaryZh: '中文',
          sourceIds: ['char-1'],
        },
      ],
    });
    const coverCandidate = makeDirectorCandidate({
      candidateId: 'volume-cover:vol-1',
      assetClass: 'volume_cover',
      eventCgVariant: undefined,
      subjectKind: 'volume',
      subjectId: 'vol-1',
      subjectLabel: 'Volume 1',
      score: 86,
      rationaleZh: '分卷尚无卷封，建议生成系列卷封。',
      evidence: [
        {
          signalKey: 'volume_cover_relay',
          deltaScore: 86,
          summaryZh: '中文',
          sourceIds: ['vol-1'],
        },
      ],
      dependsOnCandidateIds: ['char-sheet:char-1'],
      recommendedWidth: COVER_OPUS_FREE_SPEC.width,
      recommendedHeight: COVER_OPUS_FREE_SPEC.height,
      coverSpec: {
        width: COVER_OPUS_FREE_SPEC.width,
        height: COVER_OPUS_FREE_SPEC.height,
        opusZeroAnlas: true,
        compositionScheme: 'single_focal_thumbnail_punch',
        titleRenderMode: 'konva_vector_overlay_no_text',
        platforms: [BUILTIN_COVER_PLATFORM_SAFE_AREAS[0]!],
        milestone: 'volume_relay',
      },
    });
    const cgCandidate = makeDirectorCandidate();
    const plan = makeDirectorPlan([sheetCandidate, coverCandidate, cgCandidate]);

    useAppStore.setState({
      resolvedLocale: 'en-US',
      visualDirectorPlan: plan,
      visualDirectorPolicy: 'auto_propose',
    });

    const tEn = makeT('en-US');

    // 1. VisualDirectorBoard
    const boardView = render(
      <FluentProvider theme={webLightTheme}>
        <VisualDirectorBoard projectId="proj-i18n" t={tEn} />
      </FluentProvider>,
    );
    const boardCards = screen.getByTestId('vs-director-cards');
    expect(boardCards.textContent).toContain('multi-view turnaround sheet');
    expect(boardCards.textContent).toContain('8-signal narrative score 91/100');
    expect(boardCards.textContent).not.toMatch(CJK_RE);
    boardView.unmount();

    // 2. OutlineVisualDirectorStrip
    const stripView = render(
      <FluentProvider theme={webLightTheme}>
        <OutlineVisualDirectorStrip candidate={coverCandidate} testId="i18n-outline-strip" />
      </FluentProvider>,
    );
    const strip = screen.getByTestId('i18n-outline-strip');
    expect(strip.textContent).toContain('832×1216');
    expect(strip.textContent).not.toMatch(CJK_RE);
    stripView.unmount();

    // 3. SceneVisualDirectorSection
    const sceneView = render(
      <FluentProvider theme={webLightTheme}>
        <SceneVisualDirectorSection
          nodeId="scene-s1"
          episodeId="ep-5"
          sceneTitle="Harbor Duel"
          projectPath="C:/Synthetic/FogHarbor"
          projectId="proj-i18n"
        />
      </FluentProvider>,
    );
    const sceneHint = sceneView.container.querySelector(
      '[data-scene-detail-director-hint="event-cg:ep-5"]',
    );
    expect(sceneHint?.textContent).toContain('8-signal narrative score 91/100');
    expect(sceneHint?.textContent).not.toMatch(CJK_RE);
    sceneView.unmount();

    // 4. WritingVisualAnchorCard
    const writingView = render(
      <FluentProvider theme={webLightTheme}>
        <WritingVisualAnchorCard
          projectPath="C:/Synthetic/FogHarbor"
          projectId="proj-i18n"
          chapterId="ch-5"
          alignedCharacters={[
            {
              id: 'char-1',
              name: 'Aria',
              lockMode: 'unlocked',
              inText: true,
              inOutline: true,
              matchedTerms: ['Aria'],
              stateAtHorizon: 'Ready',
              isSanitizedFromInterlude: false,
              masquerades: [],
            },
          ]}
          alignedPropsAndLocations={[]}
        />
      </FluentProvider>,
    );
    const writingHint = screen.getByTestId('writing-ref-visual-director-hint');
    expect(writingHint.textContent).toContain('8-signal narrative score 91/100');
    expect(writingHint.textContent).not.toMatch(CJK_RE);
    writingView.unmount();

    // 5. Pure formatter check for cooldown / cap / lighting reuse in de-DE
    const lightingReuse = formatVisualDirectorCandidateRationale(
      makeDirectorCandidate({
        assetClass: 'lighting_variant',
        eventCgVariant: undefined,
        parentMasterBackgroundAssetId: 'asset-bg-1',
        evidence: [
          {
            signalKey: 'master_background_img2img_reuse',
            deltaScore: 84,
            summaryZh: '中文',
            sourceIds: [],
          },
        ],
      }),
      makeT('de-DE'),
    );
    expect(lightingReuse).toContain('img2img');
    expect(lightingReuse).not.toMatch(CJK_RE);
  });

  it('CharacterTierStudioSection localizes missing anchor chips in en-US and ja-JP instead of raw issue.labelZh', () => {
    const incompleteS: CharacterAssetCard = {
      id: 'char-s-en',
      type: 'character',
      name: 'Aria',
      status: 'active',
      characterTier: 'S',
      tags: [],
      relationships: [],
      sourceRefs: [],
    };

    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <CharacterTierStudioSection
          card={incompleteS}
          growthCurveRaw={[]}
          cTierExpanded={false}
          onToggleCTierExpanded={vi.fn()}
          onSaveCard={vi.fn()}
          t={makeT('en-US')}
        />
      </FluentProvider>,
    );

    const missingList = container.querySelector(
      '[data-character-tier-missing-list]',
    ) as HTMLElement;
    expect(missingList).not.toBeNull();
    expect(missingList.textContent).toContain('Core desire & OOC bottom-line anchors');
    expect(missingList.textContent).toContain('Dedicated character growth curve');
    expect(missingList.textContent).not.toMatch(CJK_RE);
    expect(missingList.textContent).not.toMatch(RAW_KEY_PREFIX_RE);

    // Verify all 17 (tier, anchorKey) pairs resolve cleanly in en-US and ja-JP
    const pairs: Array<['S' | 'A' | 'B' | 'C', string]> = [
      ['S', 'desire_and_bottomline'],
      ['S', 'persona_and_traits'],
      ['S', 'voice_signature'],
      ['S', 'appearance_signature'],
      ['S', 'abilities_or_backstory'],
      ['S', 'narrative_function'],
      ['S', 'growth_curve'],
      ['A', 'functional_role'],
      ['A', 'core_persona_or_desire'],
      ['A', 'npc_autonomy'],
      ['A', 'distinct_voice_or_visual'],
      ['B', 'functional_role'],
      ['B', 'point_trait'],
      ['B', 'stance_or_purpose'],
      ['C', 'name'],
      ['C', 'functional_identity'],
      ['C', 'one_line_trait_stance'],
    ];
    for (const [tier, anchorKey] of pairs) {
      const enLabel = formatCharacterTierAnchorLabel(tier, anchorKey, '中文兜底', makeT('en-US'));
      expect(enLabel, `en-US:${tier}:${anchorKey}`).not.toMatch(CJK_RE);
      expect(enLabel, `en-US:${tier}:${anchorKey}`).not.toMatch(RAW_KEY_PREFIX_RE);

      const jaLabel = formatCharacterTierAnchorLabel(tier, anchorKey, '中文兜底', makeT('ja-JP'));
      expect(jaLabel, `ja-JP:${tier}:${anchorKey}`).not.toBe('中文兜底');
      expect(jaLabel, `ja-JP:${tier}:${anchorKey}`).not.toMatch(RAW_KEY_PREFIX_RE);
    }
  });

  it('all 10 locales resolve newly added localization keys with zero raw keys or unresolved placeholders', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((loc) => loadLocale(loc)));

    for (const loc of SUPPORTED_LOCALES) {
      const t = makeT(loc);
      const samples = [
        t('structure.visualBadge.adoptedTitle'),
        t('structure.visualBadge.adoptedShort'),
        t('structure.visualBadge.directorTitle'),
        t('structure.visualBadge.directorShort'),
        t('safeDelete.topSummaryNotFound', { kind: 'Chapter', target: 'ch-9' }),
        t('safeDelete.softAction.archive_instead_of_delete'),
        t('safeDelete.trashSummary.chapterRollbackWithPolicy', {
          title: 'Ch 3',
          policy: 'Keep slot',
        }),
        t('outlinePage.readinessValve.resultSummaryBlocked', { total: 2, auto: 1, author: 1 }),
        t('outlinePage.readinessValve.checkSummary.project_document_readable'),
        t('outlinePage.readinessValve.checkSummary.input_valid'),
        t('outlinePage.readinessValve.checkSummary.project_safe_path'),
        t('outlinePage.readinessValve.checkSummary.foundation_creative_brief_core'),
        t('outlinePage.readinessValve.authorHint.project_document_readable'),
        t('outlinePage.readinessValve.authorHint.world_previous_chapter_landed_num', {
          prev: 2,
          current: 3,
        }),
        t('settingPage.characterTier.anchors.desire_and_bottomline'),
        t('imageStudio.workbench.director.rationale.eventCgColorWithSignals', {
          score: 91,
          signals: 'Climax',
          width: 1216,
          height: 832,
        }),
      ];
      for (const sample of samples) {
        expect(sample, `${loc} non-empty`).toBeTruthy();
        expect(sample, `${loc} no raw key`).not.toMatch(RAW_KEY_PREFIX_RE);
        expect(sample, `${loc} no unresolved var`).not.toMatch(UNRESOLVED_VAR_RE);
      }
    }
  });
});
