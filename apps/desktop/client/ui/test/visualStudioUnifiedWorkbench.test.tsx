// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { VisualAssetRecord } from '@closure/shared-contracts';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useVisualStudioStore } from '../src/shared/store/visualStudioStore';
import {
  ImageStudioTagBlockEditor,
  buildActivePromptText,
} from '../src/features/editor/visualAssets/studio/ImageStudioTagBlockEditor';
import { ComposerStudioWorkspace } from '../src/features/editor/visualAssets/studio/ComposerStudioWorkspace';
import { ComposerProDeckDictionary } from '../src/features/editor/visualAssets/studio/ComposerProDeckDictionary';
import { VisualDetailPane } from '../src/features/editor/visualAssets/studio/VisualDetailPane';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import {
  readProjectVisualDraft,
  useVisualStudioDraftStore,
  type ComposerPromptMode,
} from '../src/features/editor/visualAssets/studio/visualStudioDraftStore';

const PROJECT_ID = 'proj-unified-ui';
const PROJECT_PATH = 'C:/Synthetic-Unified/Book';
const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function renderFluent(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

function ControlledTagEditorHarness({
  initialValue,
  initialMode = 'blocks',
  onSnapshot,
}: {
  initialValue: string;
  initialMode?: ComposerPromptMode;
  onSnapshot?: (val: string, disabled: string[]) => void;
}) {
  const [val, setVal] = useState(initialValue);
  const [mode, setMode] = useState<ComposerPromptMode>(initialMode);
  const [disabled, setDisabled] = useState<string[]>([]);
  return (
    <ImageStudioTagBlockEditor
      value={val}
      onChange={(next) => {
        setVal(next);
        onSnapshot?.(next, disabled);
      }}
      mode={mode}
      onModeChange={setMode}
      disabledTagKeys={disabled}
      onDisabledTagKeysChange={(next) => {
        setDisabled(next);
        onSnapshot?.(val, next);
      }}
      t={t}
    />
  );
}

const makeAsset = (overrides: Partial<VisualAssetRecord> = {}): VisualAssetRecord => ({
  assetId: 'asset-hero-1',
  projectId: PROJECT_ID,
  sha256: 'a'.repeat(64),
  relativePath: 'assets/images/hero-1.png',
  mimeType: 'image/png',
  byteLength: 2048,
  width: 832,
  height: 1216,
  originKind: 'generated',
  parentAssetId: null,
  derivationKind: 'root',
  recipeId: null,
  stylePackId: 'pack-book-1',
  sourceHash: null,
  rail: 'general',
  blurOverride: 'auto',
  metadataSource: 'sidecar',
  metadataJson: JSON.stringify({
    prompt: '1girl, silver hair, moonlit pavilion',
    negativePrompt: 'lowres, bad hands',
    steps: 24,
    branchId: 'branch-moon',
  }),
  deletedAt: null,
  createdAt: '2026-11-28T00:00:00.000Z',
  updatedAt: '2026-11-28T00:00:00.000Z',
  ...overrides,
});

describe('Unified Visual Studio Workbench (Plan B + Multi-Tab + AI Co-Edit + Loop)', () => {
  let draftPatchListeners: Array<(event: unknown) => void> = [];
  let syncLiveDraftMock: ReturnType<typeof vi.fn>;
  let codexListMock: ReturnType<typeof vi.fn>;
  let codexSearchMock: ReturnType<typeof vi.fn>;
  let reverseExtractDnaMock: ReturnType<typeof vi.fn>;
  let operationProposeMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    draftPatchListeners = [];
    syncLiveDraftMock = vi.fn(async () => ({ ok: true, tabCount: 1, activeTabId: 'tab-1' }));
    codexListMock = vi.fn(async () => [
      {
        entryId: 'codex-1',
        sourceId: 'src-1',
        sourceLabel: 'Personal Notes',
        title: '冷月古亭夜景配方',
        sectionPath: ['Lighting'],
        kind: 'recipe',
        targetGeneration: 'nai_v5',
        rail: 'general',
        positivePrompt: 'cold moonlight, wet stone courtyard, lantern glow',
        negativePrompt: '',
        tags: ['cold moonlight', 'lantern glow'],
        notesZh: '',
        sourceFile: 'notes.md',
        sourceFormat: 'markdown',
      },
    ]);
    codexSearchMock = vi.fn(async () => []);
    reverseExtractDnaMock = vi.fn(async () => ({
      metadata: {
        isPng: true,
        width: 832,
        height: 1216,
        chunks: [],
        fields: {},
        normalized: null,
        stealth: { found: false },
      },
      rawPrompt: '1girl, silver hair, amber eyes, crimson hanfu',
      negativePrompt: 'lowres',
      groundedTokens: [],
      suggestedPermanentDnaTags: ['silver hair', 'amber eyes', 'crimson hanfu'],
    }));
    operationProposeMock = vi.fn(async (input: Record<string, unknown>) => ({
      proposalId: 'prop-1',
      opStatus: 'awaiting_author_approval',
      estimatedAnlas: Number(input.estimatedAnlas ?? 0),
    }));

    window.closureDesktop = {
      visualStudio: {
        syncLiveDraft: syncLiveDraftMock,
        onDraftPatched: vi.fn((cb: (event: unknown) => void) => {
          draftPatchListeners.push(cb);
          return () => {
            draftPatchListeners = draftPatchListeners.filter((fn) => fn !== cb);
          };
        }),
        codexList: codexListMock,
        codexSearch: codexSearchMock,
        reverseExtractDna: reverseExtractDnaMock,
        operationPropose: operationProposeMock,
        dictionarySearch: vi.fn(async () => ({ tags: [], recipes: [], guides: [] })),
        evolutionGraph: vi.fn(async () => ({
          projectId: PROJECT_ID,
          nodes: [],
          edges: [],
          layout: { nodes: [], edges: [], width: 0, height: 0 },
          branches: [],
        })),
        promptPresetsList: vi.fn(async () => ({
          blocks: [],
          presets: [],
          projectBlocks: [],
          globalBlocks: [],
          projectPresets: [],
          globalPresets: [],
        })),
      },
    } as unknown as typeof window.closureDesktop;

    useVisualStudioDraftStore.getState().reset();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: PROJECT_ID,
        name: '雨夜归客',
        path: PROJECT_PATH,
        type: 'novel',
      } as never,
    } as never);
    useVisualStudioStore.setState({
      visualActiveStudioTab: 'composer',
      visualAssets: [makeAsset()],
      visualStylePacks: [
        {
          packId: 'pack-book-1',
          formatVersion: 1,
          name: '清冷水墨全书锁',
          scope: 'project',
          projectId: PROJECT_ID,
          targetPrimaryEngine: 'hybrid',
          genreTags: ['webnovel'],
          novelAiConfig: {
            defaultModel: 'nai-diffusion-5-full',
            artistString: '0.6::artist:ink_master ::',
            artistWeights: [{ artistId: 'ink_master', weight: 0.6, role: 'primary' }],
            eraAndMediumTags: ['year 2025', 'watercolor (medium)'],
            qualityPrefix: 'very aesthetic, masterpiece',
            negativeGuardUc: 'split screen',
            antiSplitMode: 'anti_split',
            sampler: 'k_euler_ancestral',
            steps: 28,
            cfgScale: 5.5,
            cfgRescale: 0.4,
            decrisper: false,
            vibeEncodings: [],
          },
          naturalLanguageStyleGuide: {
            medium: 'Painterly ink wash',
            lighting: 'Cold silver moonlight',
            palette: 'Indigo and amber',
            brushworkAndTexture: 'Fine linen texture',
            cameraLanguage: 'Cinematic framing',
            avoidances: ['plastic skin'],
          },
          motifCardIds: [],
          previewAssetIds: [],
          lockedForBook: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
      ],
      visualJobs: [],
      visualCompiledResult: null,
      visualDirectorPlan: {
        projectId: PROJECT_ID,
        policy: 'auto_propose',
        cadencePreset: 'balanced_webnovel',
        generatedAt: '2026-11-28T00:00:00.000Z',
        totalEstimatedAnlas: 17,
        executionOrder: ['cand-hero'],
        candidates: [
          {
            candidateId: 'cand-hero',
            assetClass: 'character_portrait',
            subjectKind: 'character',
            subjectId: 'char-lin',
            subjectLabel: '林晚照',
            characterTier: 'S',
            score: 94,
            recommendedWidth: 832,
            recommendedHeight: 1216,
            estimatedAnlas: 17,
            opusZeroAnlasEligible: true,
            rationaleZh: '核心主角竖版立绘',
            dependsOnCandidateIds: [],
          },
        ],
      },
      refreshVisualAssets: vi.fn(async () => undefined),
      refreshVisualStylePacks: vi.fn(async () => undefined),
      refreshVisualOperationQueue: vi.fn(async () => undefined),
      refreshVisualEvolutionGraph: vi.fn(async () => undefined),
      compileVisualStudioPrompt: vi.fn(async () => null),
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('ImageStudioTagBlockEditor supports [按块 | 按文本] sync, comma/paste tokenization, weight +/-, disable toggle, inline edit, keyboard reorder, and preserves Chinese natural language', () => {
    let latestValue = '1girl, silver hair';
    let latestDisabled: string[] = [];

    renderFluent(
      <ControlledTagEditorHarness
        initialValue={latestValue}
        onSnapshot={(v, d) => {
          latestValue = v;
          latestDisabled = d;
        }}
      />,
    );

    expect(screen.getByTestId('vs-tag-block-list')).toBeVisible();
    expect(screen.getByTestId('vs-tag-toggle-0')).toHaveTextContent('1girl');
    expect(screen.getByTestId('vs-tag-toggle-1')).toHaveTextContent('silver hair');

    // Comma / Chinese comma paste tokenization
    const appendInput = screen.getByTestId('vs-tag-block-input') as HTMLInputElement;
    fireEvent.paste(appendInput, {
      clipboardData: { getData: () => 'moonlight，lantern' },
    });
    expect(screen.getByTestId('vs-tag-toggle-2')).toHaveTextContent('moonlight');
    expect(screen.getByTestId('vs-tag-toggle-3')).toHaveTextContent('lantern');

    // Weight increase (+) wraps tag with {} and displays weight badge
    fireEvent.click(screen.getByTestId('vs-tag-weight-inc-1'));
    expect(latestValue).toContain('{silver hair}');
    expect(screen.getByTestId('vs-tag-weight-badge-1')).toBeVisible();

    // Keyboard Alt+ArrowLeft reorders tag block cleanly
    const chips = screen.getAllByTestId('vs-tag-block-chip');
    fireEvent.keyDown(chips[1]!, { key: 'ArrowLeft', altKey: true });
    expect(screen.getByTestId('vs-tag-toggle-0')).toHaveTextContent('silver hair');

    // Click tag toggles disabled state (kept visually muted but excluded from buildActivePromptText)
    fireEvent.click(screen.getByTestId('vs-tag-toggle-0'));
    expect(latestDisabled.length).toBe(1);
    expect(buildActivePromptText(latestValue, latestDisabled)).not.toContain('silver hair');

    // Double-click edits tag inline
    fireEvent.doubleClick(screen.getByTestId('vs-tag-toggle-1'));
    const editInput = screen.getByTestId('vs-tag-edit-input-1') as HTMLInputElement;
    fireEvent.change(editInput, { target: { value: '1boy' } });
    fireEvent.keyDown(editInput, { key: 'Enter' });
    expect(screen.getByTestId('vs-tag-toggle-1')).toHaveTextContent('1boy');

    // Switch to text mode -> enter natural Chinese sentence -> switch back to blocks -> kept intact
    fireEvent.click(screen.getByTestId('vs-prompt-mode-text'));
    const textarea = screen.getByTestId('vs-compose-positive-input') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '雨夜古亭下白衣剑客提灯回望' } });
    fireEvent.click(screen.getByTestId('vs-prompt-mode-blocks'));
    expect(screen.getByTestId('vs-tag-toggle-0')).toHaveTextContent('雨夜古亭下白衣剑客提灯回望');
  });

  it('supports multi-image tabs isolation and real-time AI prompt co-edit with one-click Undo and Dismiss', async () => {
    renderFluent(
      <ComposerStudioWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        previewBeforeSrc={null}
        previewAfterSrc={null}
        onNavigateToEvolution={vi.fn()}
        t={t}
      />,
    );

    // Initially 1 tab; create second tab and verify isolated prompt state
    expect(screen.getByTestId('vs-image-tab-tab-1')).toBeVisible();
    fireEvent.click(screen.getByTestId('vs-image-tab-new-btn'));
    expect(screen.getByTestId('vs-image-tab-tab-2')).toBeVisible();

    // Edit prompt in tab-2 via text mode
    fireEvent.click(screen.getByTestId('vs-prompt-mode-text'));
    fireEvent.change(screen.getByTestId('vs-compose-positive-input'), {
      target: { value: '1boy, black armor, rainstorm' },
    });

    // Switch back to tab-1 -> original default tags intact (switch tab-1 to text mode to inspect raw text)
    fireEvent.click(within(screen.getByTestId('vs-image-tab-tab-1')).getByRole('tab'));
    fireEvent.click(screen.getByTestId('vs-prompt-mode-text'));
    expect((screen.getByTestId('vs-compose-positive-input') as HTMLTextAreaElement).value).toBe(
      '1girl, cowboy shot, depth of field',
    );

    // Emit live AI prompt patch targeting tab-1 -> banner renders -> Undo restores prior prompt
    act(() => {
      for (const listener of draftPatchListeners) {
        listener({
          patchId: 'patch-99',
          projectPath: PROJECT_PATH,
          targetTabId: 'tab-1',
          action: 'patch',
          summary: '补充冷月雨夜光影',
          patch: { addTags: ['cold moonlight', 'rainy night'] },
        });
      }
    });

    expect(await screen.findByTestId('vs-ai-draft-banner')).toHaveTextContent('补充冷月雨夜光影');
    expect(
      (screen.getByTestId('vs-compose-positive-input') as HTMLTextAreaElement).value,
    ).toContain('cold moonlight');

    fireEvent.click(screen.getByTestId('vs-ai-draft-undo-btn'));
    expect(screen.queryByTestId('vs-ai-draft-banner')).toBeNull();
    expect((screen.getByTestId('vs-compose-positive-input') as HTMLTextAreaElement).value).toBe(
      '1girl, cowboy shot, depth of field',
    );
  });

  it('activates Personal Codex tab in dictionary and Reverse Character DNA + Load/Fork loop in VisualDetailPane', async () => {
    const onAppendTag = vi.fn();
    const onLoadIntoComposerTab = vi.fn();
    const onApplyExtractedDna = vi.fn();

    renderFluent(
      <div>
        <ComposerProDeckDictionary onAppendTag={onAppendTag} onReplaceTags={vi.fn()} t={t} />
        <VisualDetailPane
          open
          onClose={vi.fn()}
          projectPath={PROJECT_PATH}
          asset={makeAsset()}
          onLoadIntoComposerTab={onLoadIntoComposerTab}
          onApplyExtractedDna={onApplyExtractedDna}
          t={t}
        />
      </div>,
    );

    // Switch dictionary to Personal Codex tab -> calls codexList & renders item
    fireEvent.click(screen.getByTestId('vs-dict-tab-codex'));
    await waitFor(() => expect(codexListMock).toHaveBeenCalledTimes(1));

    // VisualDetailPane shows saved recipe + Load / Fork buttons
    fireEvent.click(screen.getByTestId('vs-detail-fork-tab-btn'));
    expect(onLoadIntoComposerTab).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: '1girl, silver hair, moonlit pavilion',
        negativePrompt: 'lowres, bad hands',
        parentAssetId: 'asset-hero-1',
        branchId: 'branch-moon',
        openNewTab: true,
      }),
    );

    // Reverse extract DNA -> shows suggested tags -> one-click apply to character DNA slot
    fireEvent.click(screen.getByTestId('vs-detail-reverse-dna-btn'));
    await waitFor(() => expect(reverseExtractDnaMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('vs-detail-reverse-dna-result')).toHaveTextContent(
      'silver hair',
    );
    fireEvent.click(screen.getByTestId('vs-detail-apply-dna-btn'));
    expect(onApplyExtractedDna).toHaveBeenCalledWith([
      'silver hair',
      'amber eyes',
      'crimson hanfu',
    ]);
  });

  it('removes legacy dual-surface toggle, opens Managed Ops Drawer on demand with Esc close, and loads Director candidates into a new composer tab', async () => {
    renderFluent(<ImageStudioEditor />);

    // Zero legacy [手动精修 | 生成图片] dual-surface tabs
    expect(screen.queryByRole('tab', { name: t('imageStudio.operation.manual') })).toBeNull();
    expect(screen.queryByRole('tab', { name: t('imageStudio.operation.title') })).toBeNull();

    // Open Managed Ops Drawer from Params tab & close via Escape
    fireEvent.click(screen.getByTestId('vs-cabin-tab-params'));
    fireEvent.click(screen.getByTestId('vs-open-managed-ops-drawer'));
    expect(await screen.findByTestId('vs-managed-ops-drawer')).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('vs-managed-ops-drawer')).toBeNull());

    // Switch to Visual Director -> click "载入标签卡编辑" -> returns to Compose with new tab populated
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.director') }));
    fireEvent.click(screen.getByTestId('vs-director-load-tab-cand-hero'));
    expect(await screen.findByTestId('vs-compose-workspace')).toBeVisible();
    const draft = readProjectVisualDraft(PROJECT_PATH);
    expect(draft.tabs.length).toBeGreaterThanOrEqual(1);
    expect(draft.composer.extraTags.length).toBeGreaterThan(0);
    expect(draft.composer.stylePackId).toBe('pack-book-1');
  });

  it('[#367 Review Fixes] enforces 16-tab create_tab guard, syntax-issue weight repair, strict lockedForBook check, empty-recipe VisualDetailPane, and dual-rail tab thumbnails', async () => {
    // 1. 16-tab cap: AI create_tab at max capacity MUST NOT fall through and overwrite active tab
    const store = useVisualStudioDraftStore.getState();
    store.ensureProjectDraft(PROJECT_PATH);
    store.patchComposerDraft(PROJECT_PATH, { extraTags: 'author-sacred-prompt' });
    for (let i = 1; i < 16; i += 1) {
      store.createTab(PROJECT_PATH, { title: `Extra ${i}` });
    }
    store.switchTab(PROJECT_PATH, 'tab-1');
    expect(readProjectVisualDraft(PROJECT_PATH).tabs).toHaveLength(16);
    store.applyAiDraftPatch(PROJECT_PATH, {
      action: 'create_tab',
      title: 'Overflow Tab',
      summary: 'should not overwrite active tab',
      patch: { positive: 'SHOULD_NOT_OVERWRITE' },
    });
    const afterCap = readProjectVisualDraft(PROJECT_PATH);
    expect(afterCap.tabs).toHaveLength(16);
    expect(afterCap.activeTabId).toBe('tab-1');
    expect(afterCap.composer.extraTags).toBe('author-sacred-prompt');

    // 2. Malformed/syntax-issue tag block: clicking + clears raw_segment/syntax_issue and applies weight
    let repairedValue = '2.5::silver hair';
    const tagUi = renderFluent(
      <ControlledTagEditorHarness
        initialValue={repairedValue}
        onSnapshot={(v) => {
          repairedValue = v;
        }}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-tag-weight-inc-0'));
    expect(repairedValue).not.toBe('2.5::silver hair');
    expect(repairedValue).toContain('silver hair');
    tagUi.unmount();

    // 3. Unlocked style pack MUST NOT fall back to stylePacks[0]
    useVisualStudioDraftStore.getState().reset();
    useVisualStudioStore.setState({
      visualStylePacks: [
        {
          ...useVisualStudioStore.getState().visualStylePacks[0]!,
          packId: 'pack-unlocked-only',
          name: '未锁定草稿画风',
          lockedForBook: false,
        },
      ],
    });
    const unlockedUi = renderFluent(
      <ComposerStudioWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        previewBeforeSrc="media://adult-preview.png"
        previewAfterSrc="media://adult-preview.png"
        previewBeforeRail="adult_only"
        previewAfterRail="adult_only"
        previewBeforeBlurOverride="force_blur"
        previewAfterBlurOverride="force_blur"
        onNavigateToEvolution={vi.fn()}
        t={t}
      />,
    );
    expect(screen.getByTestId('vs-style-lock-chip')).toHaveTextContent(
      t('imageStudio.workbench.compose.styleUnlockedShort'),
    );
    // 4. Dual-rail tab thumbnail preserves adult_only / force_blur shield (zero leaked <img>)
    await waitFor(() => {
      const tabThumb = unlockedUi.container.querySelector('.vs-image-tab__thumb');
      expect(tabThumb?.querySelector('[data-safe-visual-shield="blurred"]')).not.toBeNull();
      expect(tabThumb?.querySelector('img')).toBeNull();
    });
    unlockedUi.unmount();

    // 5. VisualDetailPane: merges backend activeDetail.metadata AND passes '' (never assetId) when recipe is absent
    const onLoad = vi.fn();
    const noRecipeAsset = makeAsset({
      assetId: 'asset-no-recipe-xyz',
      metadataJson: undefined,
    });
    const detailWithMetaUi = renderFluent(
      <VisualDetailPane
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        asset={noRecipeAsset}
        detail={
          {
            asset: noRecipeAsset,
            backlinks: [],
            derivationTree: { ancestors: [], descendants: [] },
            metadata: { prompt: 'backend-merged-prompt', negativePrompt: 'backend-neg' },
          } as never
        }
        onLoadIntoComposerTab={onLoad}
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-detail-load-tab-btn'));
    expect(onLoad).toHaveBeenLastCalledWith(
      expect.objectContaining({
        prompt: 'backend-merged-prompt',
        negativePrompt: 'backend-neg',
      }),
    );
    detailWithMetaUi.unmount();

    const detailEmptyUi = renderFluent(
      <VisualDetailPane
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        asset={noRecipeAsset}
        detail={null}
        onLoadIntoComposerTab={onLoad}
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-detail-fork-tab-btn'));
    expect(onLoad).toHaveBeenLastCalledWith(
      expect.objectContaining({
        prompt: '',
        parentAssetId: 'asset-no-recipe-xyz',
        openNewTab: true,
      }),
    );
    detailEmptyUi.unmount();
  });
});
