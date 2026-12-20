// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import cytoscape from 'cytoscape';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_OPUS_FREE_SPEC,
  MANUSCRIPT_EXPORT_LIMITS,
  manuscriptExportSnapshotSchema,
  type AssetCard,
  type CharacterAssetCard,
  type ExportVisualPreflightReport,
  type ManuscriptExportSnapshot,
  type SceneGraph,
  type VisualAssetRecord,
  type VisualProductionPlan,
} from '@closure/shared-contracts';
import type { CharacterGraphCharacterChoices } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { CardForm } from '../src/features/setting/CardForm';
import { CharacterGraphPanel } from '../src/features/characterGraph/CharacterGraphPanel';
import {
  isPublicSafeAvatarAsset,
  resolvePolymorphicGraphAvatar,
} from '../src/features/characterGraph/GraphAvatar';
import { mountCytoscape } from '../src/features/characterGraph/engine/cytoscapeAdapter';
import { graphContextKey } from '../src/features/characterGraph/domain/projection';
import type {
  GraphContext,
  GraphLayout,
  GraphNode,
  GraphProducerPort,
  QualifiedGraphResult,
} from '../src/features/characterGraph/domain/types';
import type { GraphNavigationPort } from '../src/features/characterGraph/uiTypes';
import {
  AtlasVisualBackdropStrip,
  humanizeAtlasDirectorHint,
} from '../src/features/atlas/AtlasVisualBackdropStrip';
import { StoryUnitsSection } from '../src/features/outline/StoryUnitsSection';
import { OutlineSandboxView } from '../src/features/outline/OutlineSandboxView';
import { SceneCard } from '../src/features/structure/SceneCard';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
import { SceneVisualDirectorSection } from '../src/features/structure/SceneVisualDirectorSection';
import { WritingReferenceDrawer } from '../src/features/writing/referenceDrawer/WritingReferenceDrawer';
import type { ChapterAlignedReferenceResult } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { ExportDialog, buildEpub3FallbackPackage } from '../src/shared/components/ExportDialog';
import { resetVisualHostHydrationCache } from '../src/shared/hooks/useVisualHostHydration';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const __dir = dirname(fileURLToPath(import.meta.url));
const structureCssRaw = readFileSync(
  resolve(__dir, '../src/features/structure/structure.css'),
  'utf8',
);
const tiptapEditorRaw = readFileSync(
  resolve(__dir, '../src/features/editor/TiptapEditor.tsx'),
  'utf8',
);
const writingPageRaw = readFileSync(
  resolve(__dir, '../src/features/writing/WritingPage.tsx'),
  'utf8',
);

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

const PROJECT_PATH = 'C:/fixture/w9b-hosts';
const PROJECT_ID = '00099';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const initialState = useAppStore.getState();

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function makeVisualAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-default',
    projectId: PROJECT_ID,
    sha256: SHA_A,
    relativePath: 'media/visual/default.png',
    mimeType: 'image/png',
    byteLength: 102400,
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
    seed: 12345,
    deletedAt: null,
    createdAt: '2026-11-20T08:00:00Z',
    updatedAt: '2026-11-20T08:00:00Z',
    ...overrides,
  };
}

function makeDirectorPlan(): VisualProductionPlan {
  return {
    planId: 'plan-w9b-1',
    projectId: PROJECT_ID,
    policy: 'auto_propose',
    cadencePreset: 'balanced_webnovel',
    bookStyleKitLocked: true,
    candidates: [
      {
        candidateId: 'cand-sheet-hero',
        assetClass: 'character_sheet_multi_view',
        subjectKind: 'character',
        subjectId: 'char-hero',
        subjectLabel: '林渊',
        characterTier: 'S',
        score: 96,
        decision: 'propose',
        rationaleZh: 'S 级主角建议补齐定妆三视图，锁定全书面部与服饰锚点',
        evidence: [
          {
            signalKey: 'tier_s',
            deltaScore: 50,
            summaryZh: 'S 级主角无三视图',
            sourceIds: ['char-hero'],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: 1216,
        recommendedHeight: 832,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        spoilerGuardChecked: true,
      },
      {
        candidateId: 'cand-loc-lighting',
        assetClass: 'lighting_variant',
        subjectKind: 'location',
        subjectId: 'loc-harbor',
        subjectLabel: '雾港码头',
        score: 84,
        decision: 'propose',
        rationaleZh: '雾港码头已定稿母背景，可复用底图派生暴雨夜光影变体',
        evidence: [
          {
            signalKey: 'master_reuse',
            deltaScore: 30,
            summaryZh: '母背景可复用',
            sourceIds: ['loc-harbor'],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: 1216,
        recommendedHeight: 832,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        parentMasterBackgroundAssetId: 'asset-loc-harbor-master',
        spoilerGuardChecked: true,
      },
      {
        candidateId: 'cand-vol-cover-1',
        assetClass: 'volume_cover',
        subjectKind: 'volume',
        subjectId: 'phase-1',
        subjectLabel: '第一卷 雾港暗潮',
        score: 90,
        decision: 'propose',
        rationaleZh: '第一卷已进入收束节点，建议制作 832×1216 分卷封',
        evidence: [
          {
            signalKey: 'volume_milestone',
            deltaScore: 40,
            summaryZh: '分卷封节点命中',
            sourceIds: ['phase-1'],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: 832,
        recommendedHeight: 1216,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        coverSpec: {
          width: COVER_OPUS_FREE_SPEC.width,
          height: COVER_OPUS_FREE_SPEC.height,
          opusZeroAnlas: true,
          compositionScheme: 'single_focal_thumbnail_punch',
          titleRenderMode: 'konva_vector_overlay_no_text',
          platforms: [BUILTIN_COVER_PLATFORM_SAFE_AREAS[0]!],
          milestone: 'volume_relay',
        },
        spoilerGuardChecked: true,
      },
      {
        candidateId: 'cand-cg-u1',
        assetClass: 'event_cg',
        eventCgVariant: 'color_cg',
        subjectKind: 'scene',
        subjectId: 'scene-climax',
        subjectLabel: '雨夜决裂',
        score: 92,
        decision: 'propose',
        rationaleZh: '本单元高潮爆发冲突命中彩页事件 CG 阈值，建议制作跨页名场面',
        evidence: [
          {
            signalKey: 'climax_peak',
            deltaScore: 45,
            summaryZh: '高潮节点',
            sourceIds: ['u-1', 'ep-5', 'scene-climax', 'ch-5'],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: 1216,
        recommendedHeight: 832,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        spoilerGuardChecked: true,
      },
      {
        candidateId: 'cand-book-cover',
        assetClass: 'book_cover',
        subjectKind: 'project',
        subjectId: PROJECT_ID,
        subjectLabel: '雾港密档',
        score: 95,
        decision: 'propose',
        rationaleZh: 'Milestone B 首发定版封：建议校验 100px 手机端缩略图安全区',
        evidence: [
          {
            signalKey: 'milestone_b',
            deltaScore: 50,
            summaryZh: '首发封面节点',
            sourceIds: [PROJECT_ID],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: 832,
        recommendedHeight: 1216,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        coverSpec: {
          width: COVER_OPUS_FREE_SPEC.width,
          height: COVER_OPUS_FREE_SPEC.height,
          opusZeroAnlas: true,
          compositionScheme: 'single_focal_thumbnail_punch',
          titleRenderMode: 'konva_vector_overlay_no_text',
          platforms: [BUILTIN_COVER_PLATFORM_SAFE_AREAS[0]!],
          milestone: 'milestone_b_launch_final',
        },
        spoilerGuardChecked: true,
      },
    ],
    executionOrder: [
      'cand-sheet-hero',
      'cand-loc-lighting',
      'cand-vol-cover-1',
      'cand-cg-u1',
      'cand-book-cover',
    ],
    totalEstimatedAnlas: 0,
    opusFreeCandidateCount: 5,
    paidCandidateCount: 0,
    llmTokensConsumed: 0,
    generatedAt: '2026-11-20T09:00:00Z',
  };
}

function makeCharacterCards(): {
  heroS: CharacterAssetCard;
  spyA: CharacterAssetCard;
  passerC: CharacterAssetCard;
} {
  const heroS: CharacterAssetCard = {
    id: 'char-hero',
    type: 'character',
    name: '林渊',
    characterTier: 'S',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    evolutionStages: [
      {
        stageId: 'stage-early',
        label: '雾港学徒期',
        status: 'active',
        visibility: 'public',
        source: 'author',
        phaseOrEpisodeAnchor: { fromEpisodeId: 'ep-1', toEpisodeId: 'ep-4' },
      },
      {
        stageId: 'stage-future',
        label: '执剑统领期',
        status: 'planned',
        visibility: 'public',
        source: 'author',
        phaseOrEpisodeAnchor: { fromEpisodeId: 'ep-9' },
      },
      {
        stageId: 'stage-secret',
        label: '隐藏身世阶段',
        status: 'active',
        visibility: 'author_only',
        source: 'author',
      },
    ],
    masqueradeIdentities: [
      {
        personaId: 'persona-clerk',
        codename: '旧书肆账房',
        layer: 'surface_mundane',
        isolationAnchors: [],
        knownByCharacterIds: ['char-ally'],
        status: 'tightly_hidden',
      },
    ],
  };

  const spyA: CharacterAssetCard = {
    id: 'char-spy',
    type: 'character',
    name: '沈砚',
    characterTier: 'A',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    masqueradeIdentities: [
      {
        personaId: 'persona-silent',
        codename: '哑巴船夫',
        layer: 'mid_alias',
        isolationAnchors: [],
        knownByCharacterIds: [],
        status: 'tightly_hidden',
      },
    ],
  };

  const passerC: CharacterAssetCard = {
    id: 'char-passer',
    type: 'character',
    name: '茶铺小二',
    characterTier: 'C',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
  };

  return { heroS, spyA, passerC };
}

function makeExportSnapshot(): ManuscriptExportSnapshot {
  const body = '---\norder: 0\n---\n# 第1章 雾港来客\n\n纯文本正文内容。';
  const byteLength = new TextEncoder().encode(body).length;
  const work = { namespace: 'project' as const, registryId: PROJECT_ID, workId: 'work-w9b' };
  const proof = {
    relativePath: 'chapters/ch-1.md',
    absolutePath: `${PROJECT_PATH}/chapters/ch-1.md`,
    realPath: `${PROJECT_PATH}/chapters/ch-1.md`,
    byteLength,
    sha256: SHA_A,
    sourceRef: {
      work,
      domain: 'chapter-file' as const,
      sourceId: 'ch-1',
      clock: 'chapter-file-sha' as const,
      revision: SHA_A,
      contentHash: SHA_A,
      locator: { kind: 'chapter-file' as const, key: 'chapters/ch-1.md' },
    },
  };
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000099',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath: PROJECT_PATH,
    realProjectPath: PROJECT_PATH,
    work,
    project: { name: '雾港密档', type: 'novel', version: 2 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${PROJECT_PATH}/project.yaml`,
      realPath: `${PROJECT_PATH}/project.yaml`,
      byteLength: 88,
      sha256: SHA_B,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '2',
        contentHash: SHA_B,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters: [
      {
        id: 'ch-1',
        title: '第1章 雾港来客',
        sortOrder: 0,
        body,
        sections: [
          { id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch-1.md', content: body, proof },
        ],
      },
    ],
    totalManuscriptBytes: byteLength,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: SHA_A,
  });
}

describe('Wave 9B Batch 9B.3 — 7 Host Visual Touchpoints & Red Lines', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetVisualHostHydrationCache();
    useAppStore.setState({
      ...initialState,
      resolvedLocale: 'zh-CN',
      activePage: 'overview',
      currentProject: {
        path: PROJECT_PATH,
        projectId: PROJECT_ID,
        name: '雾港密档',
        type: 'novel',
      },
      visualStudioProjectId: PROJECT_ID,
      visualActiveStudioTab: 'director',
      visualDirectorPolicy: 'auto_propose',
      visualDirectorPlan: makeDirectorPlan(),
      visualAssets: [
        makeVisualAsset({
          assetId: 'asset-char-hero-stage-early',
          relativePath: 'media/visual/char-hero_stage-early.png',
        }),
        makeVisualAsset({
          assetId: 'asset-char-hero-persona-clerk',
          relativePath: 'media/visual/char-hero_persona-clerk.png',
        }),
        makeVisualAsset({
          assetId: 'asset-char-spy-true',
          relativePath: 'media/visual/char-spy_true.png',
        }),
        makeVisualAsset({
          assetId: 'asset-loc-harbor-master',
          relativePath: 'media/visual/loc-harbor_master.png',
          derivationKind: 'root',
        }),
        makeVisualAsset({
          assetId: 'asset-loc-harbor-lighting-rain',
          relativePath: 'media/visual/loc-harbor_lighting_rain.png',
          parentAssetId: 'asset-loc-harbor-master',
          derivationKind: 'lighting_variant',
        }),
        makeVisualAsset({
          assetId: 'asset-scene-climax',
          relativePath: 'media/visual/scene-climax_cg.png',
          width: 1216,
          height: 832,
        }),
      ],
      visualProposals: [],
      visualStylePacks: [],
    });
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('Host 1 (SettingPage / CardForm): C-tier shows optional header avatar only; S-tier shows single-row visual morphology strip + director hint routing to Visual Studio without silent billing', () => {
    const approveAndRunSpy = vi.fn();
    (window as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { operationApproveAndRun: approveAndRunSpy },
    };
    const { heroS, passerC } = makeCharacterCards();

    // C-tier: optional header avatar only, zero morphology strip
    const { container: cContainer, unmount: unmountC } = render(
      <FluentProvider theme={webLightTheme}>
        <CardForm
          card={passerC}
          projectPath={PROJECT_PATH}
          projectId={PROJECT_ID}
          onSave={vi.fn()}
        />
      </FluentProvider>,
    );
    expect(cContainer.querySelector('[data-setting-visual-c-avatar="char-passer"]')).not.toBeNull();
    expect(cContainer.querySelector('[data-setting-visual-strip]')).toBeNull();
    unmountC();

    // S-tier: compact morphology strip + 3-view turnaround button + stage/masquerade anchors + 1-line director hint
    const { container: sContainer } = render(
      <FluentProvider theme={webLightTheme}>
        <CardForm card={heroS} projectPath={PROJECT_PATH} projectId={PROJECT_ID} onSave={vi.fn()} />
      </FluentProvider>,
    );
    expect(sContainer.querySelector('[data-setting-visual-c-avatar]')).toBeNull();
    const strip = sContainer.querySelector(
      '[data-setting-visual-strip="char-hero"]',
    ) as HTMLElement;
    expect(strip).not.toBeNull();
    const sheetBtn = sContainer.querySelector(
      '[data-setting-generate-sheet-btn="char-hero"]',
    ) as HTMLButtonElement;
    expect(sheetBtn).not.toBeNull();
    expect(sheetBtn.textContent).toContain('生成定妆三视图');
    expect(sContainer.querySelector('[data-setting-stage-anchor="stage-early"]')).not.toBeNull();
    expect(
      sContainer.querySelector('[data-setting-masquerade-anchor="persona-clerk"]'),
    ).not.toBeNull();
    const hint = sContainer.querySelector('[data-setting-visual-director-hint="char-hero"]');
    expect(hint?.textContent).toContain('三视图');

    fireEvent.click(sheetBtn);
    expect(useAppStore.getState().activePage).toBe('image_gen');
    expect(useAppStore.getState().visualActiveStudioTab).toBe('composer');
    expect(approveAndRunSpy).not.toHaveBeenCalled();
  });

  it('Host 2 (CharacterGraph): enforces history/belief polymorphic anti-spoiler avatars and exports spoiler-safe character poster pack via visualStudioApi', async () => {
    const { heroS, spyA } = makeCharacterCards();
    const assets = useAppStore.getState().visualAssets;
    const orderedEpisodeIds = ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-9'];

    const heroNode: GraphNode = {
      id: 'node-hero',
      assetCardId: 'char-hero',
      label: '林渊',
      type: 'character',
      aliases: [],
      status: 'available',
      locked: false,
      qualificationKey: 'q1',
    };
    const spyNode: GraphNode = {
      id: 'node-spy',
      assetCardId: 'char-spy',
      label: '沈砚',
      type: 'character',
      aliases: [],
      status: 'available',
      locked: false,
      qualificationKey: 'q1',
    };

    // history mode at ep-3 selects public stage-early and excludes future stage-future / author_only stage-secret
    const historyHero = resolvePolymorphicGraphAvatar({
      projectPath: PROJECT_PATH,
      mode: 'history',
      node: heroNode,
      card: heroS,
      visualAssets: assets,
      asOfEpisodeId: 'ep-3',
      orderedEpisodeIds,
    });
    expect(historyHero.sourceKind).toBe('history_stage');
    expect(historyHero.stageId).toBe('stage-early');
    expect(historyHero.url).toContain('char-hero_stage-early.png');

    // belief mode for uninformed POV shows disguise portrait for heroS (has persona-clerk asset)
    const beliefHeroMasked = resolvePolymorphicGraphAvatar({
      projectPath: PROJECT_PATH,
      mode: 'belief',
      node: heroNode,
      card: heroS,
      visualAssets: assets,
      povCharacterId: 'char-outsider',
    });
    expect(beliefHeroMasked.sourceKind).toBe('belief_disguise');
    expect(beliefHeroMasked.maskedForPov).toBe(true);
    expect(beliefHeroMasked.url).toContain('char-hero_persona-clerk.png');

    // belief mode for uninformed POV strictly suppresses true form when spyA has NO disguise portrait
    const beliefSpySuppressed = resolvePolymorphicGraphAvatar({
      projectPath: PROJECT_PATH,
      mode: 'belief',
      node: spyNode,
      card: spyA,
      visualAssets: assets,
      povCharacterId: 'char-outsider',
    });
    expect(beliefSpySuppressed.sourceKind).toBe('suppressed_spoiler');
    expect(beliefSpySuppressed.maskedForPov).toBe(true);
    expect(beliefSpySuppressed.url).toBeUndefined();

    // CharacterGraphPanel toolbar poster export button calls visualStudioApi.publishExportPoster with spoiler-safe slots
    const publishExportPosterMock = vi.fn(async (input: { slots?: unknown[] }) => ({
      packId: 'pack-1',
      projectId: PROJECT_ID,
      bookTitle: '雾港密档',
      spec: {
        posterKind: 'character_graph',
        format: 'png',
        width: 1920,
        height: 1080,
        includeAvatars: true,
        includeFactionEmblems: true,
        includeDualTrackLegend: false,
        metadataPolicy: 'wipe_all_for_public_release',
        publicOnlyRedaction: true,
      },
      avatarSlots: input.slots ?? [],
      redactedSecretCount: 1,
      generatedAt: '2026-11-20T09:05:00Z',
    }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { publishExportPoster: publishExportPosterMock },
    };

    const beliefContext: GraphContext = {
      projectId: PROJECT_ID,
      mode: 'belief',
      horizonRef: 'h1',
      storyTimeRef: 't1',
      povRef: 'char-outsider',
      sourceRevision: 'src-1',
      projectionRevision: 'proj-1',
      semanticRevision: 1,
    };
    const producer: GraphProducerPort = {
      query: vi.fn(async (req): Promise<QualifiedGraphResult> => {
        const key = graphContextKey(req.context);
        return {
          requestId: req.requestId,
          context: req.context,
          qualification: { kind: 'producer-qualified', contextKey: key },
          scope: { kind: 'local', focusNodeIds: req.focusNodeIds, depth: req.budget.maxDepth },
          completeness: 'complete',
          nodes: [
            { ...heroNode, qualificationKey: key },
            { ...spyNode, qualificationKey: key },
          ],
          edges: [],
          diagnostics: [],
          work: { visitedNodes: 2, examinedEdges: 0, sourceReads: 1 },
        };
      }),
    };
    const navigation: GraphNavigationPort = {
      openCharacter: vi.fn(async () => 'opened' as const),
      openEvidence: vi.fn(async () => 'opened' as const),
    };
    const characterChoices: CharacterGraphCharacterChoices = {
      projectId: PROJECT_ID,
      characters: [
        { nodeId: 'node-hero', card: { id: 'char-hero', name: '林渊', type: 'character' } },
        { nodeId: 'node-spy', card: { id: 'char-spy', name: '沈砚', type: 'character' } },
      ],
      unmappedCharacters: [],
    };
    const layout: GraphLayout = {
      version: 1,
      projectId: PROJECT_ID,
      revision: 1,
      positions: {},
      collapsedNodeIds: [],
      hiddenNodeIds: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <CharacterGraphPanel
          context={beliefContext}
          mediaProjectPath={PROJECT_PATH}
          assetCards={[heroS, spyA]}
          visualAssets={assets}
          povCharacterId="char-outsider"
          options={{
            horizons: [{ value: 'h1', label: 'H1' }],
            times: [{ value: 't1', label: 'T1' }],
            viewpoints: [{ value: 'char-outsider', label: '外人视角' }],
          }}
          initialFocusNodeId="node-hero"
          producer={producer}
          characterChoices={characterChoices}
          navigation={navigation}
          layout={layout}
          engine={(options) => cytoscape({ ...options, headless: true, styleEnabled: false })}
          themeKey="light"
          t={(k) => k}
          onContextChange={async () => {}}
          onRefreshContext={async () => {}}
          newOperationId={() => 'op-1'}
        />
      </FluentProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-avatar-suppressed-spoiler="true"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-avatar-masked="true"]')).not.toBeNull();

    const posterBtn = screen.getByTestId('export-character-poster-btn');
    fireEvent.click(posterBtn);
    await waitFor(() => expect(publishExportPosterMock).toHaveBeenCalledTimes(1));

    const callArg = publishExportPosterMock.mock.calls[0]?.[0] as {
      slots: Array<{
        subjectId: string;
        assetId: string | null;
        avatarMode: string;
        maskedForPov?: boolean;
      }>;
    };
    const spySlot = callArg.slots.find((s) => s.subjectId === 'char-spy');
    expect(spySlot?.avatarMode).toBe('text_only');
    expect(spySlot?.assetId).toBeNull();
    expect(spySlot?.maskedForPov).toBe(true);
    const heroSlot = callArg.slots.find((s) => s.subjectId === 'char-hero');
    expect(heroSlot?.avatarMode).toBe('belief_disguise');
    expect(heroSlot?.maskedForPov).toBe(true);
  });

  it('Host 3 (Atlas): location detail drawer strip displays master_background & lighting_variant previews, reuse hint, and Studio CTA', () => {
    const onOpenVisualStudio = vi.fn();
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <AtlasVisualBackdropStrip
          projectPath={PROJECT_PATH}
          projectId={PROJECT_ID}
          objectId="obj-harbor"
          locationCardId="loc-harbor"
          objectTitle="雾港码头"
          onOpenVisualStudio={onOpenVisualStudio}
        />
      </FluentProvider>,
    );

    expect(container.querySelector('[data-atlas-visual-strip="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-atlas-visual-master="asset-loc-harbor-master"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-atlas-visual-lighting="asset-loc-harbor-lighting-rain"]'),
    ).not.toBeNull();
    const cue = container.querySelector('[data-atlas-visual-director-hint="true"]');
    expect(cue?.textContent).toContain('底图变换光影');

    const cta = container.querySelector(
      '[data-atlas-visual-studio-btn="true"]',
    ) as HTMLButtonElement;
    expect(cta.textContent).toContain('去视觉工坊生成/换光影');
    fireEvent.click(cta);
    expect(onOpenVisualStudio).toHaveBeenCalledTimes(1);
  });

  it('Host 4 (Outline): StoryUnit & Volume header show silent 1-line director micro-prompts with board/dismiss actions while .outline-ep-form keeps strictly 0 buttons', async () => {
    const dismissMock = vi.fn(async () => ({ dismissed: true }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { directorDismissCandidate: dismissMock },
    };

    const { unmount } = render(
      <FluentProvider theme={webLightTheme}>
        <StoryUnitsSection
          phaseId="phase-1"
          units={[{ id: 'u-1', phase_ref: 'phase-1', title: '雨夜黑市', estimated_episodes: 3 }]}
          locked={false}
          isSkeletonMode={false}
          onChangeUnits={vi.fn()}
          t={t}
        />
      </FluentProvider>,
    );

    const unitHint = screen.getByTestId('unit-visual-director-u-1');
    expect(unitHint.textContent).toContain('高潮事件 CG');
    fireEvent.click(screen.getByTestId('unit-visual-director-u-1-open'));
    expect(useAppStore.getState().activePage).toBe('image_gen');
    expect(useAppStore.getState().visualActiveStudioTab).toBe('director');
    unmount();

    const sceneGraph: SceneGraph = { version: 2, nodes: [], edges: [], lines: [] };
    const phase1 = { id: 'phase-1', title: '第一卷 雾港暗潮', estimated_chapters: 10 };
    const { container: sandboxContainer } = render(
      <FluentProvider theme={webLightTheme}>
        <OutlineSandboxView
          phases={[phase1]}
          activePhase={phase1}
          activePhaseIndex={0}
          allStoryUnits={[
            {
              id: 'u-1',
              phase_ref: 'phase-1',
              title: '雨夜黑市',
              estimated_episodes: 3,
              source: 'explicit',
            },
          ]}
          phaseUnits={[
            {
              id: 'u-1',
              phase_ref: 'phase-1',
              title: '雨夜黑市',
              estimated_episodes: 3,
              source: 'explicit',
            },
          ]}
          phaseEpisodes={[
            { id: 'ep-5', index: 4, phase_ref: 'phase-1', story_unit_id: 'u-1', title: '雨夜决裂' },
          ]}
          allEpisodes={[
            { id: 'ep-5', index: 4, phase_ref: 'phase-1', story_unit_id: 'u-1', title: '雨夜决裂' },
          ]}
          episodeCountByPhase={new Map([['phase-1', 1]])}
          sceneGraph={sceneGraph}
          pulseTarget={null}
          activeInspectorUnitId={null}
          activeInspectorEpisodeId={null}
          forceExpandRequest={null}
          outlineLocked={false}
          episodesLocked={false}
          aiDisabled={false}
          canFocusAtlas={false}
          onSelectPhase={vi.fn()}
          onOpenPhaseSettings={vi.fn()}
          onAddPhase={vi.fn()}
          onUpdatePhase={vi.fn()}
          onSwitchToGrid={vi.fn()}
          onFocusAtlasPhase={vi.fn()}
          onFocusAtlasUnitRoute={vi.fn()}
          onAddUnit={vi.fn(() => null)}
          onMoveUnit={vi.fn()}
          onRemoveUnit={vi.fn()}
          onOpenUnitInspector={vi.fn()}
          onJumpStructureUnit={vi.fn()}
          onAddEpisode={vi.fn(() => null)}
          onUpdateEpisode={vi.fn()}
          onRemoveEpisode={vi.fn()}
          onReorderEpisodes={vi.fn()}
          onAssignEpisodesToUnit={vi.fn()}
          onDiscussEpisode={vi.fn()}
          onOpenEpisodeInspector={vi.fn()}
          onJumpStructureEpisode={vi.fn()}
          t={t}
        />
      </FluentProvider>,
    );

    expect(screen.getByTestId('phase-visual-director-phase-1')).toBeTruthy();
    expect(screen.queryByTestId('unit-tactical-panel-u-1')).toBeNull();
    expect(screen.queryByTestId('sandbox-unit-visual-director-u-1')).toBeNull();
    fireEvent.click(screen.getByTestId('unit-tactical-toggle-u-1'));
    expect(screen.getByTestId('sandbox-unit-visual-director-u-1')).toBeTruthy();
    // Red line #3: .outline-ep-form MUST stay strictly 0 <button>
    expect(sandboxContainer.querySelectorAll('.outline-ep-form button')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('phase-visual-director-phase-1-dismiss'));
    await waitFor(() => {
      expect(dismissMock).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        candidateId: 'cand-vol-cover-1',
      });
    });
    expect(screen.queryByTestId('phase-visual-director-phase-1')).toBeNull();
  });

  it('Host 5 (Structure): SceneDetailPane displays adopted scene visual & event CG director suggestion, and SceneCard keeps strict 0px outer-box invariant', () => {
    const sceneGraph: SceneGraph = {
      version: 2,
      lines: [
        { id: 'line-main', name: '主线', displacement: 'none', visibility: { status: 'open' } },
      ],
      nodes: [
        {
          id: 'scene-climax',
          title: '雨夜决裂',
          summary: '码头对峙',
          lineTags: ['line-main'],
          role: 'core-anchor',
          episodeId: 'ep-5',
          storyTime: 5,
          assetRefs: [],
        },
      ],
      edges: [],
    };
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        scene_graph: sceneGraph,
      },
      selectedNodeId: 'scene-climax',
    });

    const { container: cardContainer, unmount: unmountCard } = render(
      <FluentProvider theme={webLightTheme}>
        <SceneCard
          cell={{
            nodeId: 'scene-climax',
            lineId: 'line-main',
            title: '雨夜决裂',
            role: 'core-anchor',
            colStart: 1,
            colEnd: 1,
            subIndex: 0,
          }}
          displacement="none"
          visibility={{ status: 'open' }}
          showDisplacement={false}
          showVisibility={false}
        />
      </FluentProvider>,
    );
    expect(cardContainer.querySelector('[data-scene-visual-badge="adopted"]')).not.toBeNull();
    // Red line #2: strict 0px outer-box invariant verified in structure.css
    const visualBadgeRule = structureCssRaw.match(/\.scene-visual-badge\s*\{([^}]*)\}/);
    expect(visualBadgeRule).not.toBeNull();
    expect(visualBadgeRule![1]).toContain('position: absolute');
    expect(visualBadgeRule![1]).toContain('left: -7px');
    expect(visualBadgeRule![1]).toContain('bottom: -7px');
    expect(structureCssRaw).not.toMatch(/\.scene-card[^{]*\{[^}]*padding-right/);
    unmountCard();

    render(
      <FluentProvider theme={webLightTheme}>
        <SceneDetailPane />
      </FluentProvider>,
    );
    const visualSection = document.querySelector(
      '[data-scene-detail-visual="scene-climax"]',
    ) as HTMLElement;
    expect(visualSection).not.toBeNull();
    expect(
      visualSection.querySelector('[data-scene-detail-adopted-visual="asset-scene-climax"]'),
    ).not.toBeNull();
    expect(
      visualSection.querySelector('[data-scene-detail-director-hint="cand-cg-u1"]'),
    ).not.toBeNull();
  });

  it('Host 6 (Writing): WritingReferenceDrawer displays character/location visual anchors & <=1-line director hint while Writing editor body stays strictly 0 inline images', () => {
    const reference: ChapterAlignedReferenceResult = {
      hasActiveChapter: true,
      chapterInfo: {
        chapterId: 'ch-5',
        mainlineOrdinal: 5,
        timelinePosition: 5,
        displayNumber: '5',
        chapterKind: 'mainline',
        distributionMode: 'public_mainline',
        canonMemoryPolicy: 'public_safe',
      },
      horizonMode: 'pre_chapter_baseline',
      setHorizonMode: vi.fn(),
      maxChapterOrdinal: 5,
      maxTimelinePosition: 5,
      dualTrackSanitizedActive: false,
      fullCanonMergeActive: false,
      inSceneCount: 1,
      alignedCharacters: [
        {
          id: 'char-hero',
          name: '林渊',
          lockMode: 'unlocked',
          inText: true,
          inOutline: true,
          matchedTerms: ['林渊'],
          stateAtHorizon: '潜伏于雾港',
          isSanitizedFromInterlude: false,
          masquerades: [],
        },
      ],
      alignedRelationships: [],
      activeSuppressions: [],
      alignedPropsAndLocations: [
        {
          id: 'loc-harbor',
          name: '雾港码头',
          cardType: 'location',
          inText: true,
          inOutline: false,
          stateSummary: '暴雨封港',
        },
      ],
      pendingPromises: [],
      activeGuardrails: [],
      writingRules: {} as ChapterAlignedReferenceResult['writingRules'],
      chapterOverrides: {},
      pinnedCardIds: [],
      pinnedPromiseIds: [],
      effectiveRulesSummary: {
        bookDistributionProfile: 'public_serialized',
        povMode: 'single_limited',
        cameraDistance: 'close_third',
        eventSpeed: 'balanced',
        endingDiscipline: 'hook',
        fiveStageStyle: {},
      } as ChapterAlignedReferenceResult['effectiveRulesSummary'],
      updateChapterOverrides: vi.fn(async () => {}),
      togglePinnedCard: vi.fn(async () => {}),
      togglePinnedPromise: vi.fn(async () => {}),
      reloadWritingRules: vi.fn(async () => {}),
    };

    render(
      <FluentProvider theme={webLightTheme}>
        <WritingReferenceDrawer
          open
          onClose={vi.fn()}
          reference={reference}
          chapterId="ch-5"
          chapterTitle="第5章 雨夜决裂"
        />
      </FluentProvider>,
    );

    const card = screen.getByTestId('ref-card-visual-anchors');
    expect(
      within(card).getByTestId('writing-ref-character-anchors').querySelector('img'),
    ).not.toBeNull();
    expect(
      within(card).getByTestId('writing-ref-location-anchors').querySelector('img'),
    ).not.toBeNull();
    const hints = card.querySelectorAll('[data-testid="writing-ref-visual-director-hint"]');
    expect(hints).toHaveLength(1);

    // Red line #1: Writing body / TiptapEditor strictly 0 visual-asset inline images
    expect(tiptapEditorRaw).not.toContain('visualAssets');
    expect(tiptapEditorRaw).not.toContain('<img');
    expect(writingPageRaw).not.toContain('WritingVisualAnchorCard');
  });

  it('Host 7 (Overview & ExportDialog): Overview cover anchor routes to Cover Studio; ExportDialog visual preflight warns on missing cover / low-res / unadopted drafts without ever blocking plain-text export', async () => {
    // 7A. OverviewPage cover anchor & Milestone A/B cover director bar
    useAppStore.setState({
      novelChapters: [
        { id: 'ch-1', title: '第1章', sortOrder: 0, status: 'draft', sections: [] },
        { id: 'ch-2', title: '第2章', sortOrder: 1, status: 'draft', sections: [] },
        { id: 'ch-3', title: '第3章', sortOrder: 2, status: 'draft', sections: [] },
      ],
    });
    const { unmount: unmountOverview } = render(
      <FluentProvider theme={webLightTheme}>
        <OverviewPage />
      </FluentProvider>,
    );
    expect(screen.getByTestId('overview-cover-anchor')).toBeTruthy();
    const coverHint = screen.getByTestId('overview-cover-director-hint');
    expect(coverHint.textContent).toContain('首发定版封面');
    fireEvent.click(screen.getByTestId('overview-open-cover-studio-btn'));
    expect(useAppStore.getState().activePage).toBe('image_gen');
    expect(useAppStore.getState().visualActiveStudioTab).toBe('cover');
    unmountOverview();

    // 7B. ExportDialog visual toggle + non-blocking exportVisualPreflight + unobstructed plain-text export
    const preflightReport: ExportVisualPreflightReport = {
      checkedAtMs: Date.now(),
      readyToExport: false,
      hasCover: false,
      coverDimensions: null,
      volumeCoverCoverage: { covered: 0, total: 2 },
      chapterIllustrationCount: 1,
      sceneIllustrationCount: 0,
      characterGalleryCount: 0,
      atlasInsertCount: 0,
      redactedHiddenCount: 1,
      estimatedMediaBytes: 51200,
      issues: [
        {
          code: 'missing_book_cover',
          severity: 'warning',
          subjectKind: 'project',
          subjectId: PROJECT_ID,
          messageZh: '当前作品尚未定稿书封，建议先前往封面工坊生成 832×1216 封面。',
          blocking: true,
        },
        {
          code: 'low_res_cover_recommend_upscale',
          severity: 'warning',
          subjectKind: 'volume',
          subjectId: 'phase-1',
          messageZh: '卷封分辨率偏低，建议先在发布通道超分至 2x。',
          blocking: false,
        },
      ],
    };

    const preflightMock = vi.fn(async () => preflightReport);
    const captureMock = vi.fn(async () => makeExportSnapshot());
    const verifyMock = vi.fn(async () => undefined);
    const createUrlMock = vi.fn(() => 'blob:visual-preflight-test');
    const revokeUrlMock = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const prevCreateUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const prevRevokeUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrlMock });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrlMock });

    (window as { closureDesktop?: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: captureMock,
        assertManuscriptExportSnapshotCurrent: verifyMock,
      },
      visualStudio: { exportVisualPreflight: preflightMock },
    };

    useAppStore.setState({
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      visualProposals: [
        {
          proposalId: 'prop-draft-1',
          projectId: PROJECT_ID,
          operationKind: 'generate',
          engine: 'novelai_v5_full',
          opStatus: 'awaiting_author_approval',
          authorActionId: null,
          sourceOrigin: 'visual_director',
          title: '待采纳高潮 CG 草案',
          targetSubjectKind: 'scene',
          targetSubjectId: 'scene-climax',
          targetSlot: 'event_cg',
          sampleCount: 1,
          maxImages: 4,
          estimatedAnlas: 0,
          stopAnlas: 200,
          opusFreeEligible: true,
          width: 1216,
          height: 832,
          createdAt: '2026-11-20T09:00:00Z',
          updatedAt: '2026-11-20T09:00:00Z',
        },
      ],
    });

    const onClose = vi.fn();
    try {
      render(
        <FluentProvider theme={webLightTheme}>
          <ExportDialog onClose={onClose} />
        </FluentProvider>,
      );

      const visualSwitch = screen.getByTestId('export-include-visuals-switch') as HTMLInputElement;
      expect(visualSwitch.checked).toBe(false);
      fireEvent.click(visualSwitch);

      await waitFor(() => expect(preflightMock).toHaveBeenCalledTimes(1));
      const preflightBox = screen.getByTestId('export-visual-preflight');
      expect(
        preflightBox.querySelector('[data-preflight-issue="missing_book_cover"]'),
      ).not.toBeNull();
      expect(
        preflightBox.querySelector('[data-preflight-issue="low_res_cover_recommend_upscale"]'),
      ).not.toBeNull();
      expect(
        preflightBox.querySelector('[data-preflight-issue="unadopted_draft_proposals"]'),
      ).not.toBeNull();
      expect(screen.getByTestId('export-preflight-nonblocking-note').textContent).toContain(
        '永不阻断',
      );

      // Switch to TXT and verify plain-text export succeeds unobstructed even with preflight warnings
      fireEvent.click(screen.getByRole('radio', { name: 'TXT' }));
      const downloadBtn = screen.getByRole('button', {
        name: translate('zh-CN', 'export.download'),
      });
      expect(downloadBtn).toBeEnabled();
      fireEvent.click(downloadBtn);

      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(captureMock).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        registryId: PROJECT_ID,
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
      if (prevCreateUrl) Object.defineProperty(URL, 'createObjectURL', prevCreateUrl);
      if (prevRevokeUrl) Object.defineProperty(URL, 'revokeObjectURL', prevRevokeUrl);
    }
  });

  it('QA1-04 (CharacterGraph privacy & Cytoscape CORS): filters force_blur/adult_only assets and sets background-image-crossorigin: null', () => {
    const heroNode: GraphNode = {
      id: 'node-hero',
      assetCardId: 'char-hero',
      label: '林渊',
      type: 'character',
      aliases: [],
      status: 'available',
      locked: false,
      qualificationKey: 'q1',
    };
    const blurredStudy = makeVisualAsset({
      assetId: 'asset-char-hero-blurred-study',
      relativePath: 'media/visual/char-hero-blurred-study.png',
      blurOverride: 'force_blur',
    });
    const adultOnly = makeVisualAsset({
      assetId: 'asset-char-hero-adult',
      relativePath: 'media/visual/char-hero-adult.png',
      rail: 'adult_only',
    });
    const cleanPortrait = makeVisualAsset({
      assetId: 'asset-char-hero-portrait',
      relativePath: 'media/visual/char-hero-portrait.png',
      blurOverride: 'auto',
      rail: 'general',
    });

    expect(isPublicSafeAvatarAsset(blurredStudy)).toBe(false);
    expect(isPublicSafeAvatarAsset(adultOnly)).toBe(false);
    expect(isPublicSafeAvatarAsset(cleanPortrait)).toBe(true);

    // Even when force_blur and adult_only precede the clean portrait, clean portrait wins
    const resolved = resolvePolymorphicGraphAvatar({
      projectPath: PROJECT_PATH,
      mode: 'authored',
      node: heroNode,
      visualAssets: [blurredStudy, adultOnly, cleanPortrait],
    });
    expect(resolved.assetId).toBe('asset-char-hero-portrait');
    expect(resolved.url).toContain('char-hero-portrait.png');

    // When ONLY force_blur / adult_only assets exist, stays strictly text_only
    const textOnly = resolvePolymorphicGraphAvatar({
      projectPath: PROJECT_PATH,
      mode: 'authored',
      node: heroNode,
      visualAssets: [blurredStudy, adultOnly],
    });
    expect(textOnly.sourceKind).toBe('text_only');
    expect(textOnly.url).toBeUndefined();

    // Cytoscape adapter explicitly disables CORS on node[avatar = 1] to avoid file:// -> closure-file:// errors
    const capturedOpts: Array<Record<string, unknown>> = [];
    const handle = mountCytoscape(
      (options) => {
        capturedOpts.push(options as unknown as Record<string, unknown>);
        return cytoscape({ ...options, headless: true, styleEnabled: false });
      },
      document.createElement('div'),
      { text: '#111', surface: '#fff', line: '#777', accent: '#222', font: 'sans-serif' },
      { selectNode: vi.fn(), selectEdge: vi.fn(), moveNode: vi.fn() },
    );
    const styles = capturedOpts[0]?.style as Array<{
      selector?: string;
      style?: Record<string, unknown>;
    }>;
    const avatarRule = styles.find((r) => r.selector === 'node[avatar = 1]');
    expect(avatarRule?.style?.['background-image-crossorigin']).toBe('null');
    handle.destroy();
  });

  it('QA1-09 (ExportDialog bindings & genuine EPUB 3 binary ZIP): forwards real cover/asset bindings to preflight and outputs PKZIP binary .epub', async () => {
    const preflightMock = vi.fn(async () => ({
      checkedAtMs: Date.now(),
      readyToExport: true,
      hasCover: true,
      coverDimensions: { width: 832, height: 1216 },
      volumeCoverCoverage: { covered: 0, total: 1 },
      chapterIllustrationCount: 1,
      sceneIllustrationCount: 0,
      characterGalleryCount: 0,
      atlasInsertCount: 0,
      redactedHiddenCount: 0,
      estimatedMediaBytes: 204800,
      issues: [],
    }));
    const captureMock = vi.fn(async () => makeExportSnapshot());
    const verifyMock = vi.fn(async () => undefined);
    const downloadedBlobs: Blob[] = [];
    const createUrlMock = vi.fn((blob: Blob) => {
      downloadedBlobs.push(blob);
      return 'blob:epub-binary-test';
    });
    const revokeUrlMock = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const prevCreateUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const prevRevokeUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrlMock });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrlMock });

    (window as { closureDesktop?: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: captureMock,
        assertManuscriptExportSnapshotCurrent: verifyMock,
      },
      visualStudio: { exportVisualPreflight: preflightMock },
    };

    useAppStore.setState({
      currentProject: {
        path: PROJECT_PATH,
        projectId: PROJECT_ID,
        name: '雾港密档',
        type: 'novel',
        coverImage: `${PROJECT_PATH}/cover.png`,
      },
      novelChapters: [
        { id: 'ch-1', title: '第1章 雾港来客', sortOrder: 0, status: 'draft', sections: [] },
      ],
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        outline: {
          phases: [{ id: 'phase-1', title: '第一卷 雾港暗潮' }],
        },
      },
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
    });

    const onClose = vi.fn();
    try {
      render(
        <FluentProvider theme={webLightTheme}>
          <ExportDialog onClose={onClose} />
        </FluentProvider>,
      );

      // Select EPUB 3 (auto-enables visual export & preflight)
      fireEvent.click(screen.getByRole('radio', { name: 'EPUB 3' }));

      await waitFor(() => expect(preflightMock).toHaveBeenCalled());
      const preflightPayload = preflightMock.mock.calls.at(-1)?.[0] as {
        bindings?: {
          cover?: { relativePath: string };
          chapterIllustrations?: Array<{ asset: { assetId: string } }>;
        };
      };
      expect(preflightPayload?.bindings?.cover?.relativePath).toBe('cover.png');
      expect(preflightPayload?.bindings?.chapterIllustrations?.length ?? 0).toBeGreaterThanOrEqual(
        1,
      );

      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

      expect(downloadedBlobs).toHaveLength(1);
      expect(downloadedBlobs[0]!.type).toBe('application/epub+zip');
      const epubBytes = await new Promise<Uint8Array>((resolveBytes, rejectBytes) => {
        const reader = new FileReader();
        reader.onerror = () => rejectBytes(reader.error);
        reader.onload = () => resolveBytes(new Uint8Array(reader.result as ArrayBuffer));
        reader.readAsArrayBuffer(downloadedBlobs[0]!);
      });
      // Must be genuine PKZIP binary magic PK\x03\x04 — NEVER JSON text
      expect(epubBytes[0]).toBe(0x50);
      expect(epubBytes[1]).toBe(0x4b);
      expect(epubBytes[2]).toBe(0x03);
      expect(epubBytes[3]).toBe(0x04);
      const asciiView = new TextDecoder('latin1').decode(epubBytes);
      expect(asciiView).toContain('mimetypeapplication/epub+zip');
      expect(asciiView).toContain('META-INF/container.xml');
      expect(asciiView).toContain('OEBPS/content.opf');
      expect(asciiView).toContain('OEBPS/nav.xhtml');

      // Direct pure-function check
      const directBytes = buildEpub3FallbackPackage({
        title: '雾港密档',
        chapters: [{ id: 'ch-1', title: '第1章', body: '正文内容' }],
      });
      expect(directBytes.slice(0, 4)).toEqual(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    } finally {
      clickSpy.mockRestore();
      if (prevCreateUrl) Object.defineProperty(URL, 'createObjectURL', prevCreateUrl);
      if (prevRevokeUrl) Object.defineProperty(URL, 'revokeObjectURL', prevRevokeUrl);
    }
  });

  it('QA1-12 (Host polish & cold-start deduped hydration): humanizes Atlas hint with inline dismiss, merges Overview cover banner badges onto 2 lines, and hydrates once per project', async () => {
    expect(
      humanizeAtlasDirectorHint('命中已有母背景（asset-loc-qingyun-master），自动分诊为光影变体'),
    ).toBe('命中已有母背景，自动分诊为光影变体');

    const rawPlan = makeDirectorPlan();
    const withRawIdPlan: VisualProductionPlan = {
      ...rawPlan,
      candidates: rawPlan.candidates.map((c) =>
        c.candidateId === 'cand-loc-lighting'
          ? { ...c, rationaleZh: '命中已有母背景（asset-loc-harbor-master），自动分诊为光影变体' }
          : c,
      ),
    };
    useAppStore.setState({ visualDirectorPlan: withRawIdPlan });

    const { container: atlasContainer, unmount: unmountAtlas } = render(
      <FluentProvider theme={webLightTheme}>
        <AtlasVisualBackdropStrip
          projectPath={PROJECT_PATH}
          projectId={PROJECT_ID}
          objectId="obj-harbor"
          locationCardId="loc-harbor"
          objectTitle="雾港码头"
          onOpenVisualStudio={vi.fn()}
        />
      </FluentProvider>,
    );
    const atlasHint = atlasContainer.querySelector('[data-atlas-visual-director-hint="true"]');
    expect(atlasHint?.textContent).not.toContain('asset-loc-harbor-master');
    expect(atlasHint?.textContent).toContain('底图变换光影');
    // Dismiss button sits inside the same horizontal action row as primary Studio CTA
    const actionRow = atlasContainer.querySelector(
      '[data-atlas-visual-action-row="true"]',
    ) as HTMLElement;
    expect(actionRow.querySelector('[data-atlas-visual-studio-btn="true"]')).not.toBeNull();
    expect(actionRow.querySelector('[data-atlas-visual-dismiss-btn="true"]')).not.toBeNull();
    unmountAtlas();

    // Overview compact 2-line banner groups Milestone badge + 832x1216 Opus pill on line 1
    const { unmount: unmountOv } = render(
      <FluentProvider theme={webLightTheme}>
        <OverviewPage />
      </FluentProvider>,
    );
    const badgeRow = screen.getByTestId('overview-cover-director-badges');
    expect(badgeRow.textContent).toContain('首发定版封面');
    expect(badgeRow.textContent).toContain('832×1216');
    unmountOv();

    // Cold-start deduped visual hydration: two host strips mounting for same project only fetch ONCE; switching project re-fetches ONCE
    resetVisualHostHydrationCache();
    const assetsListMock = vi.fn(async () => ({ assets: [] }));
    const directorGetPlanMock = vi.fn(async (pid: string) => ({
      projectId: pid,
      policy: 'auto_propose',
      cadencePreset: 'balanced_webnovel',
      plan: null,
    }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: {
        assetsList: assetsListMock,
        directorGetPlan: directorGetPlanMock,
      },
    };
    useAppStore.setState({
      currentProject: {
        path: PROJECT_PATH,
        projectId: '00101',
        name: '冷启动项目A',
        type: 'novel',
      },
      visualStudioProjectId: null,
      visualAssets: [],
      visualDirectorPlan: null,
      visualAssetsLoading: false,
      visualDirectorLoading: false,
    });

    const { unmount: unmountHydrateA } = render(
      <FluentProvider theme={webLightTheme}>
        <AtlasVisualBackdropStrip
          projectPath={PROJECT_PATH}
          projectId="00101"
          objectId="obj-1"
          objectTitle="地点A"
          onOpenVisualStudio={vi.fn()}
        />
        <SceneVisualDirectorSection nodeId="scene-1" projectPath={PROJECT_PATH} projectId="00101" />
      </FluentProvider>,
    );
    await waitFor(() => expect(assetsListMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(directorGetPlanMock).toHaveBeenCalledTimes(1));
    unmountHydrateA();

    // Switch project -> resets cache and fetches once for project B
    useAppStore.setState({
      currentProject: {
        path: 'C:/fixture/w9b-project-b',
        projectId: '00102',
        name: '冷启动项目B',
        type: 'novel',
      },
      visualStudioProjectId: null,
      visualAssets: [],
      visualDirectorPlan: null,
    });
    render(
      <FluentProvider theme={webLightTheme}>
        <SceneVisualDirectorSection
          nodeId="scene-2"
          projectPath="C:/fixture/w9b-project-b"
          projectId="00102"
        />
      </FluentProvider>,
    );
    await waitFor(() => expect(assetsListMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(directorGetPlanMock).toHaveBeenCalledTimes(2));
  });
});
