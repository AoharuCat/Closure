import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { PRECISE_REFERENCE_ANLAS_COST } from '@closure/novelai-core/preciseReference';
import { formatPromptInline, parsePrompt } from '@closure/novelai-core/prompt';
import {
  isSelectableVisualProviderEngine,
  type CanonicalVisualIR,
  type FullPromptPresetRecord,
  type ModelConfig,
  type VisualContentRail,
  type VisualProviderEngine,
} from '@closure/shared-contracts';
import type {
  ImageStudioView,
  MediaUseTarget,
} from '@closure/shared-contracts/contracts/image-studio';
import type { NormalizedNovelAiMetadata } from '@closure/shared-contracts/utils/novelAiStealthPng';
import {
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tab,
  TabList,
} from '../../../../shared/components/fluent';
import { Collapsible } from '../../../../shared/components/Collapsible';
import { EmptyState } from '../../../../shared/components/EmptyState';
import { CollapseMotion, ContentTransition } from '../../../../shared/components/motion';
import { imageStudioAvailable, requestImageStudio } from '../../../../shared/api/imageStudio';
import {
  onVisualStudioDraftPatched,
  syncVisualStudioLiveDraft,
  visualStudioApi,
} from '../../../../shared/api/visualStudioApi';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { sameProjectPath } from '../../../../shared/store/projectRunBusy';
import type { SettingsSection } from '../../../../shared/store/panelsSlice';
import { isSandboxShowcaseMeta } from '../../../tour/sandboxGuard';
import { SafeVisualImage, type VisualBackdropMode } from './SafeVisualImage';
import { VisualCompareSlider } from './VisualCompareSlider';
import { ClosureSketchMaskCanvas } from './ClosureSketchMaskCanvas';
import { inspectPngBytesForStudio } from './VisualDetailPane';
import { ImageStudioCompactEvolutionStrip } from './ImageStudioCompactEvolutionStrip';
import { ComposerEvolutionModals } from './ComposerEvolutionModals';
import { computeMinCharDistance } from './ComposerSpatialGridSection';
import {
  ImageStudioDirectorToolsPopover,
  type DirectorQuickToolKey,
} from './ImageStudioDirectorToolsPopover';
import { ImageStudioGenerationBar } from './ImageStudioGenerationBar';
import { COMPOSER_SIZE_PRESETS, ImageStudioPromptCabin } from './ImageStudioPromptCabin';
import { ImageStudioTabsBar } from './ImageStudioTabsBar';
import { buildActivePromptText } from './ImageStudioTagBlockEditor';
import type { VisualDeriveVariantRequest } from './StudioOperationPanel';
import { useComposerEvolutionFlow } from './useComposerEvolutionFlow';
import { studioEvolutionBridge } from './studioEvolutionBridge';
import { selectCompiledPayloadForEngine } from './composerStudioHelpers';
import {
  DEFAULT_VISUAL_NEGATIVE_PROMPT,
  estimateVisualBatchAnlas,
  extractArtistsFromPromptText,
  extractCardVisualProfile,
  normalizeVisualPromptFieldForIr,
  translateVisualPhraseToTags,
} from './visualStudioWave6Helpers';
import {
  getActiveComposerTab,
  readProjectVisualDraft,
  useVisualStudioDraftStore,
  type CompiledCharCaptionDraft,
  type ComposerCompiledPayloadDraft,
  type ComposerDraftState,
  type SpatialCharDraft,
} from './visualStudioDraftStore';

const OPUS_FREE_MAX_PIXELS = 1_048_576;
const OPUS_FREE_MAX_STEPS = 28;
const MULTI_CHAR_BLEED_THRESHOLD = 0.18;
const EMPTY_ASSET_CARDS: Record<string, unknown>[] = [];
const LIVE_SYNC_THROTTLE_MS = 250;

export type SpatialCharPoint = SpatialCharDraft;

export interface ComposerOperationHandoff {
  readonly requestId: number;
  readonly compiledPrompt: string;
  readonly negativePrompt: string;
  readonly width: number;
  readonly height: number;
  readonly steps: number;
  readonly engine: VisualProviderEngine;
  readonly stopAnlas: number;
  readonly estimatedAnlas: number;
  readonly opusFreeEligible: boolean;
  readonly intentText: string;
  readonly charCaptions?: readonly CompiledCharCaptionDraft[];
  readonly useCoords?: boolean;
}

export interface ComposerStudioWorkspaceProps {
  projectId?: string;
  projectPath: string;
  activeStudioRail?: VisualContentRail;
  targetChapterId?: string;
  view?: ImageStudioView | null;
  modelConfig?: ModelConfig | null;
  previewBeforeSrc: string | null;
  previewAfterSrc: string | null;
  previewBeforeRail?: VisualContentRail;
  previewBeforeBlurOverride?: 'auto' | 'force_blur' | 'force_clear';
  previewAfterRail?: VisualContentRail;
  previewAfterBlurOverride?: 'auto' | 'force_blur' | 'force_clear';
  restoredMetadata?: NormalizedNovelAiMetadata | null;
  stopAnlas?: number;
  onStopAnlasChange?: (value: number) => void;
  onOpenDetailPane?: (assetId?: string) => void;
  onBindMedia?: (assetId: string, target?: MediaUseTarget) => Promise<void>;
  onNavigateToEvolution: () => void;
  onNavigateToBatchQueue?: () => void;
  onOpenManagedOpsDrawer?: (handoff?: ComposerOperationHandoff) => void;
  onSendToOperations?: (handoff: ComposerOperationHandoff) => void;
  onOpenSettingsSection?: (section: SettingsSection) => void;
  exportedMaskBase64?: string | null;
  onExportMask?: (maskBase64: string) => void;
  onExportMaskToOps?: (maskBase64: string) => void;
  onClearExportedMask?: () => void;
  deriveRequest?: VisualDeriveVariantRequest | null;
  onClearDeriveRequest?: () => void;
  managedMediaSection?: React.ReactNode;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Unified Single-Screen Compose & Generate Workbench (`ComposerStudioWorkspace`):
 * - Multi-image canvas tabs (`ImageStudioTabsBar`)
 * - Stage Card (Stage / Compare / Sketch + Backdrop + Single-Row Action Bar + Compact Evolution Strip)
 * - 3-Tab Prompt Cabin (`提示词 | 参数 | 参考 (n)`) with draggable Tag Block Editor & AI Co-Edit Undo
 * - Sticky bottom `ImageStudioGenerationBar`
 */
export function ComposerStudioWorkspace({
  projectId = 'project-default',
  projectPath,
  activeStudioRail,
  targetChapterId,
  view,
  modelConfig,
  previewBeforeSrc,
  previewAfterSrc,
  previewBeforeRail = 'general',
  previewBeforeBlurOverride = 'auto',
  previewAfterRail = 'general',
  previewAfterBlurOverride = 'auto',
  restoredMetadata,
  stopAnlas: controlledStopAnlas,
  onStopAnlasChange,
  onOpenDetailPane,
  onBindMedia,
  onNavigateToEvolution,
  onNavigateToBatchQueue,
  onOpenManagedOpsDrawer,
  onSendToOperations,
  onOpenSettingsSection,
  exportedMaskBase64 = null,
  onExportMask,
  onExportMaskToOps,
  onClearExportedMask,
  deriveRequest,
  onClearDeriveRequest,
  managedMediaSection,
  t,
}: ComposerStudioWorkspaceProps) {
  const compiledResult = useVisualStudioStore((s) => s.visualCompiledResult);
  const compileBusy = useVisualStudioStore((s) => s.visualCompileBusy);
  const compileError = useVisualStudioStore((s) => s.visualCompileError);
  const compileVisualStudioPrompt = useVisualStudioStore((s) => s.compileVisualStudioPrompt);
  const refreshVisualOperationQueue = useVisualStudioStore((s) => s.refreshVisualOperationQueue);
  const refreshVisualQueueBatchStatus = useVisualStudioStore(
    (s) => s.refreshVisualQueueBatchStatus,
  );
  const currentProject = useAppStore((s) => s.currentProject);
  const stylePacks = useVisualStudioStore((s) => s.visualStylePacks);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const storeModelConfig = useAppStore((s) => s.modelConfig);
  const effectiveModelConfig = modelConfig ?? storeModelConfig;
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject) || projectId === '00000';
  const stageBodyId = useId();

  const assetCards = useAppStore((s) => {
    const raw = s as { creativeFields?: { asset_cards?: unknown }; assetCards?: unknown };
    if (Array.isArray(raw.assetCards)) return raw.assetCards as Record<string, unknown>[];
    if (Array.isArray(raw.creativeFields?.asset_cards))
      return raw.creativeFields.asset_cards as Record<string, unknown>[];
    return EMPTY_ASSET_CARDS;
  });

  const characterCards = useMemo(
    () =>
      assetCards.filter(
        (c) => c && typeof c === 'object' && String(c.type ?? '').toLowerCase() === 'character',
      ),
    [assetCards],
  );
  const locationCards = useMemo(
    () =>
      assetCards.filter(
        (c) => c && typeof c === 'object' && String(c.type ?? '').toLowerCase() === 'location',
      ),
    [assetCards],
  );
  const lockedStylePack = useMemo(
    () => (stylePacks ?? []).find((p) => p.lockedForBook) ?? null,
    [stylePacks],
  );

  // Reactive multi-tab project draft from Zustand store
  const draftKey = projectPath || projectId;
  const storeDraft = useVisualStudioDraftStore((s) => s.draft);
  const ensureProjectDraft = useVisualStudioDraftStore((s) => s.ensureProjectDraft);
  const patchComposerDraft = useVisualStudioDraftStore((s) => s.patchComposerDraft);
  const createTab = useVisualStudioDraftStore((s) => s.createTab);
  const switchTab = useVisualStudioDraftStore((s) => s.switchTab);
  const renameTab = useVisualStudioDraftStore((s) => s.renameTab);
  const closeTab = useVisualStudioDraftStore((s) => s.closeTab);
  const setTabMeta = useVisualStudioDraftStore((s) => s.setTabMeta);
  const applyAiDraftPatch = useVisualStudioDraftStore((s) => s.applyAiDraftPatch);
  const undoLastAiEdit = useVisualStudioDraftStore((s) => s.undoLastAiEdit);
  const dismissAiEditNotice = useVisualStudioDraftStore((s) => s.dismissAiEditNotice);

  useEffect(() => {
    ensureProjectDraft(draftKey);
  }, [draftKey, ensureProjectDraft]);

  const projectDraft = useMemo(
    () =>
      storeDraft && storeDraft.projectKey === readProjectVisualDraft(draftKey).projectKey
        ? storeDraft
        : readProjectVisualDraft(draftKey),
    [storeDraft, draftKey],
  );
  const activeTab = useMemo(() => getActiveComposerTab(projectDraft), [projectDraft]);
  const composer = activeTab.composer;

  const patchDraft = useCallback(
    (patch: Partial<ComposerDraftState>) => {
      patchComposerDraft(draftKey, patch);
    },
    [draftKey, patchComposerDraft],
  );

  const slotPrefix = t('imageStudio.workbench.compose.slotPrefix');
  const charPoints = useMemo<SpatialCharDraft[]>(
    () =>
      composer.charPoints ?? [
        {
          id: 'char-1',
          label: `${slotPrefix}1`,
          genderTag: '1person',
          dna: '',
          outfit: '',
          x: 0.3,
          y: 0.5,
        },
        {
          id: 'char-2',
          label: `${slotPrefix}2`,
          genderTag: '1person',
          dna: '',
          outfit: '',
          x: 0.7,
          y: 0.5,
        },
      ],
    [composer.charPoints, slotPrefix],
  );
  const activeChar = useMemo(
    () => charPoints.find((ch) => ch.id === composer.activeCharId) ?? charPoints[0],
    [charPoints, composer.activeCharId],
  );
  const engine: VisualProviderEngine = isSelectableVisualProviderEngine(composer.engine)
    ? composer.engine
    : 'novelai_v5_full';

  const [stopAnlasInput, setStopAnlasInput] = useState(
    String(controlledStopAnlas !== undefined ? controlledStopAnlas : 200),
  );
  const [actionNotice, setActionNotice] = useState<{
    intent: 'success' | 'error';
    message: string;
  } | null>(null);
  const [proposeBusy, setProposeBusy] = useState(false);
  const [aiTransformBusy, setAiTransformBusy] = useState(false);
  const [stealthStatus, setStealthStatus] = useState('');
  const [managedMediaOpen, setManagedMediaOpen] = useState(false);
  const [toolsPopoverOpen, setToolsPopoverOpen] = useState(false);
  const [selectedDirectorTool, setSelectedDirectorTool] =
    useState<DirectorQuickToolKey>('bg-removal');

  useEffect(() => {
    if (controlledStopAnlas !== undefined) {
      setStopAnlasInput(String(controlledStopAnlas));
    }
  }, [controlledStopAnlas]);

  // Subscribe to Main-process real-time AI prompt co-edit events (#338 & #344)
  useEffect(() => {
    const unsubscribe = onVisualStudioDraftPatched((event) => {
      if (event.projectPath && projectPath && !sameProjectPath(event.projectPath, projectPath)) {
        return;
      }
      applyAiDraftPatch(draftKey, {
        patchId: event.patchId,
        appliedAt: event.appliedAt,
        projectPath: event.projectPath,
        targetTabId: event.targetTabId,
        action: event.action,
        title: event.title,
        summary: event.summary,
        patch: event.patch,
      });
    });
    return unsubscribe;
  }, [draftKey, projectPath, applyAiDraftPatch]);

  // Throttled live draft snapshot sync to Main process (250ms) so Agent tools always see live tabs
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!projectPath || !visualStudioApi.hasBridge()) return;
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      const snapshot = {
        projectPath,
        activeTabId: projectDraft.activeTabId,
        tabs: projectDraft.tabs.map((tab, idx) => ({
          tabId: tab.tabId,
          title: tab.title || t('imageStudio.workbench.tabs.defaultTabTitle', { index: idx + 1 }),
          ...(tab.activeNodeId ? { activeNodeId: tab.activeNodeId } : {}),
          positive: buildActivePromptText(tab.composer.extraTags, tab.composer.disabledTagKeys),
          negative: tab.composer.negativeTags,
          engine: isSelectableVisualProviderEngine(tab.composer.engine)
            ? tab.composer.engine
            : ('novelai_v5_full' as const),
          sizeKey: tab.composer.sizeKey,
          steps: tab.composer.steps,
          ...(tab.composer.seed ? { seed: tab.composer.seed } : {}),
          ...(tab.composer.charPoints ? { charPoints: [...tab.composer.charPoints] } : {}),
          ...(tab.composer.sceneAtmosphere
            ? { sceneAtmosphere: tab.composer.sceneAtmosphere }
            : {}),
          ...(tab.composer.parentAssetId ? { parentAssetId: tab.composer.parentAssetId } : {}),
          ...(tab.composer.branchId ? { branchId: tab.composer.branchId } : {}),
          updatedAt: tab.updatedAt,
        })),
      };
      void syncVisualStudioLiveDraft(snapshot);
    }, LIVE_SYNC_THROTTLE_MS);
    return () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    };
  }, [projectPath, projectDraft.activeTabId, projectDraft.revision, projectDraft.tabs, t]);

  // Restore stealth PNG metadata into active tab
  const lastRestoredRef = useRef<NormalizedNovelAiMetadata | null>(null);
  useEffect(() => {
    if (!restoredMetadata || restoredMetadata === lastRestoredRef.current) return;
    lastRestoredRef.current = restoredMetadata;
    patchDraft({
      ...(restoredMetadata.prompt
        ? { extraTags: restoredMetadata.prompt, intentText: restoredMetadata.prompt }
        : {}),
      ...(restoredMetadata.negativePrompt ? { negativeTags: restoredMetadata.negativePrompt } : {}),
      ...(restoredMetadata.steps ? { steps: restoredMetadata.steps } : {}),
      ...(restoredMetadata.seed ? { seed: String(restoredMetadata.seed) } : {}),
    });
    setStealthStatus(t('imageStudio.workbench.detail.stealthFound'));
  }, [restoredMetadata, patchDraft, t]);

  const activeSize =
    COMPOSER_SIZE_PRESETS.find((p) => p.key === composer.sizeKey) ?? COMPOSER_SIZE_PRESETS[0];
  const totalPixels = activeSize.width * activeSize.height;
  const isOpusFree =
    engine.startsWith('novelai_') &&
    totalPixels <= OPUS_FREE_MAX_PIXELS &&
    composer.steps <= OPUS_FREE_MAX_STEPS &&
    composer.preciseReferences.length === 0 &&
    composer.sampleCount === 1;

  const batchCost = useMemo(
    () =>
      estimateVisualBatchAnlas({
        engine,
        width: activeSize.width,
        height: activeSize.height,
        steps: composer.steps,
        sampleCount: composer.sampleCount,
        hasCref: composer.preciseReferences.length > 0,
      }),
    [
      engine,
      activeSize.width,
      activeSize.height,
      composer.steps,
      composer.sampleCount,
      composer.preciseReferences.length,
    ],
  );
  const estimatedAnlas =
    (compiledResult && compiledResult.opusCost.estimatedAnlas > 0
      ? compiledResult.opusCost.estimatedAnlas * composer.sampleCount
      : batchCost.estimatedAnlas) +
    (composer.preciseReferences.length > 1
      ? (composer.preciseReferences.length - 1) *
        PRECISE_REFERENCE_ANLAS_COST *
        composer.sampleCount
      : 0);

  const parsedStopAnlas = Math.max(0, Math.floor(Number(stopAnlasInput) || 0));

  const hasConfiguredConnection = useMemo(() => {
    if (!effectiveModelConfig?.keys) return false;
    return effectiveModelConfig.keys.some((k) =>
      k.models.some((m) => m.enabled && m.capability === 'image'),
    );
  }, [effectiveModelConfig]);

  const hasTextModelConfigured = useMemo(() => {
    if (!effectiveModelConfig?.keys) return false;
    return effectiveModelConfig.keys.some((k) =>
      k.models.some((m) => m.enabled && m.capability === 'text'),
    );
  }, [effectiveModelConfig]);

  const handleApplyNodePrompt = useCallback(
    (
      prompt: string,
      neg?: string,
      lineage?: { readonly parentAssetId?: string | null; readonly branchId?: string | null },
    ) => {
      patchDraft({
        ...(prompt ? { extraTags: prompt, intentText: prompt } : {}),
        ...(neg !== undefined ? { negativeTags: neg } : {}),
        ...(lineage?.parentAssetId !== undefined ? { parentAssetId: lineage.parentAssetId } : {}),
        ...(lineage?.branchId !== undefined ? { branchId: lineage.branchId } : {}),
      });
    },
    [patchDraft],
  );

  const evolutionFlow = useComposerEvolutionFlow({
    projectId,
    projectPath,
    engine,
    width: activeSize.width,
    height: activeSize.height,
    steps: composer.steps,
    stopAnlas: parsedStopAnlas,
    isSandboxShowcase,
    onApplyNodePrompt: handleApplyNodePrompt,
    onNotice: setActionNotice,
    t,
  });

  const stagePreviewSrc =
    evolutionFlow.hasExplicitFocus && evolutionFlow.focusedPreviewSrc
      ? evolutionFlow.focusedPreviewSrc
      : (previewAfterSrc ?? previewBeforeSrc);

  const stagePreviewRail: VisualContentRail =
    evolutionFlow.hasExplicitFocus && evolutionFlow.focusedNode
      ? evolutionFlow.focusedNode.rail
      : previewAfterSrc
        ? previewAfterRail
        : previewBeforeRail;

  const stagePreviewBlurOverride: 'auto' | 'force_blur' | 'force_clear' =
    evolutionFlow.hasExplicitFocus && evolutionFlow.focusedNode
      ? (evolutionFlow.visualAssets.find((a) => a.assetId === evolutionFlow.focusedNode?.assetId)
          ?.blurOverride ?? 'auto')
      : previewAfterSrc
        ? previewAfterBlurOverride
        : previewBeforeBlurOverride;

  // Keep active tab's thumbnail and dual-rail privacy flags synced for visual tab strip preview
  useEffect(() => {
    if (
      stagePreviewSrc &&
      (activeTab.previewThumbSrc !== stagePreviewSrc ||
        activeTab.previewThumbRail !== stagePreviewRail ||
        activeTab.previewThumbBlurOverride !== stagePreviewBlurOverride)
    ) {
      setTabMeta(draftKey, activeTab.tabId, {
        activeNodeId: evolutionFlow.activeNodeId,
        previewThumbSrc: stagePreviewSrc,
        previewThumbRail: stagePreviewRail,
        previewThumbBlurOverride: stagePreviewBlurOverride,
      });
    }
  }, [
    draftKey,
    activeTab.tabId,
    activeTab.previewThumbSrc,
    activeTab.previewThumbRail,
    activeTab.previewThumbBlurOverride,
    evolutionFlow.activeNodeId,
    stagePreviewSrc,
    stagePreviewRail,
    stagePreviewBlurOverride,
    setTabMeta,
  ]);

  const activeStageAssetId =
    evolutionFlow.focusedNode?.assetId ??
    view?.media[view.media.length - 1]?.assetId ??
    evolutionFlow.visualAssets[0]?.assetId ??
    null;

  const activePositiveText = useMemo(
    () => buildActivePromptText(composer.extraTags, composer.disabledTagKeys),
    [composer.extraTags, composer.disabledTagKeys],
  );

  const duplicateSections = useMemo(
    () => [
      { sectionId: 'base:positive', text: activePositiveText },
      ...(composer.negativeTags.trim()
        ? [{ sectionId: 'base:negative', text: composer.negativeTags }]
        : []),
      ...charPoints
        .filter((c) => c.dna.trim())
        .map((c) => ({ sectionId: `char:${c.id}:dna`, text: c.dna })),
    ],
    [activePositiveText, composer.negativeTags, charPoints],
  );

  const handleApplyDeduplicated = useCallback(
    (cleanedMap: ReadonlyMap<string, string>, removedCount: number) => {
      const nextPos = cleanedMap.get('base:positive');
      const nextNeg = cleanedMap.get('base:negative');
      const nextChars = charPoints.map((ch) => {
        const nextDna = cleanedMap.get(`char:${ch.id}:dna`);
        return nextDna !== undefined ? { ...ch, dna: nextDna } : ch;
      });
      patchDraft({
        ...(nextPos !== undefined ? { extraTags: nextPos, disabledTagKeys: [] } : {}),
        ...(nextNeg !== undefined ? { negativeTags: nextNeg } : {}),
        charPoints: nextChars,
      });
      if (removedCount > 0) {
        setActionNotice({
          intent: 'success',
          message: t('imageStudio.workbench.dedup.cleanedNotice', { count: removedCount }),
        });
      }
    },
    [charPoints, patchDraft, t],
  );

  const handleApplyFullPreset = useCallback(
    (preset: FullPromptPresetRecord) => {
      const nextSizeKey =
        preset.width &&
        preset.height &&
        COMPOSER_SIZE_PRESETS.some((p) => p.key === `${preset.width}x${preset.height}`)
          ? `${preset.width}x${preset.height}`
          : undefined;
      patchDraft({
        ...(preset.positivePrompt ? { extraTags: preset.positivePrompt, disabledTagKeys: [] } : {}),
        ...(preset.negativePrompt !== undefined ? { negativeTags: preset.negativePrompt } : {}),
        ...(preset.steps ? { steps: preset.steps } : {}),
        ...(nextSizeKey ? { sizeKey: nextSizeKey } : {}),
        ...(preset.model && isSelectableVisualProviderEngine(preset.model)
          ? { engine: preset.model }
          : {}),
      });
      setActionNotice({
        intent: 'success',
        message: t('imageStudio.workbench.presets.appliedNotice', { name: preset.name }),
      });
    },
    [patchDraft, t],
  );

  const updateActiveChar = useCallback(
    (patch: Partial<SpatialCharDraft>) => {
      patchDraft({
        charPoints: charPoints.map((ch) =>
          ch.id === (activeChar?.id ?? composer.activeCharId) ? { ...ch, ...patch } : ch,
        ),
      });
    },
    [charPoints, activeChar?.id, composer.activeCharId, patchDraft],
  );

  const handleSelectCharacterCard = (cardId: string) => {
    if (!cardId) {
      updateActiveChar({ cardId: undefined });
      return;
    }
    const card = characterCards.find((c) => String(c.id ?? c.name) === cardId);
    if (!card) return;
    const profile = extractCardVisualProfile(card);
    const nextGender: '1girl' | '1boy' | '1person' =
      profile.genderTags[0] === '1boy'
        ? '1boy'
        : profile.genderTags[0] === '1girl'
          ? '1girl'
          : '1person';
    const normalizedDna =
      profile.permanentDnaTags.length > 0
        ? profile.permanentDnaTags.join(', ')
        : normalizeVisualPromptFieldForIr(profile.rawAppearance, [
            'detailed character portrait',
          ]).join(', ');
    updateActiveChar({
      cardId: profile.id,
      label: profile.name || activeChar?.label || `${slotPrefix}1`,
      genderTag: nextGender,
      dna: normalizedDna,
      outfit: profile.outfitText,
    });
  };

  const handleSelectSceneSource = (sourceKey: string) => {
    if (!sourceKey) {
      patchDraft({ selectedSceneSourceKey: '' });
      return;
    }
    if (sourceKey.startsWith('loc:')) {
      const id = sourceKey.slice(4);
      const card = locationCards.find((c) => String(c.id ?? c.name) === id);
      if (card) {
        const profile = extractCardVisualProfile(card);
        const normalizedAtmo =
          profile.atmosphereText ||
          normalizeVisualPromptFieldForIr(profile.name, [
            'scenic narrative environment, atmospheric lighting',
          ]).join(', ');
        patchDraft({ selectedSceneSourceKey: sourceKey, sceneAtmosphere: normalizedAtmo });
        return;
      }
    }
    if (sourceKey.startsWith('ch:')) {
      const id = sourceKey.slice(3);
      const chapter = (novelChapters ?? []).find((c) => c.id === id);
      if (chapter) {
        const normalizedChapterAtmo = normalizeVisualPromptFieldForIr(chapter.title, [
          'cinematic story scene, atmospheric lighting',
        ]).join(', ');
        patchDraft({ selectedSceneSourceKey: sourceKey, sceneAtmosphere: normalizedChapterAtmo });
        return;
      }
    }
    patchDraft({ selectedSceneSourceKey: sourceKey });
  };

  const minCharDist = useMemo(() => computeMinCharDistance(charPoints), [charPoints]);
  const hasBleedRisk = charPoints.length >= 2 && minCharDist < MULTI_CHAR_BLEED_THRESHOLD;

  const handleAutoSeparateChars = () => {
    patchDraft({
      charPoints: charPoints.map((ch, idx) => ({
        ...ch,
        x: idx === 0 ? 0.3 : idx === 1 ? 0.7 : 0.5,
        y: idx % 2 === 0 ? 0.5 : 0.3,
      })),
    });
  };

  const handleGridCellClick = (col: number, row: number) => {
    const x = Number(((col + 0.5) / 5).toFixed(2));
    const y = Number(((row + 0.5) / 5).toFixed(2));
    updateActiveChar({ x, y });
  };

  const compileInputFingerprint = useMemo(
    () =>
      JSON.stringify({
        engine,
        width: activeSize.width,
        height: activeSize.height,
        steps: composer.steps,
        cfgScale: composer.cfgScale,
        sampler: composer.sampler,
        sampleCount: composer.sampleCount,
        antiSplit: composer.antiSplit,
        positive: activePositiveText,
        negativeTags: composer.negativeTags.trim(),
        charPoints,
        sceneAtmosphere: composer.sceneAtmosphere,
        textOverlay: composer.textOverlay,
        stylePackId: lockedStylePack?.packId ?? null,
        artistString: lockedStylePack?.novelAiConfig.artistString ?? '',
        qualityPrefix: lockedStylePack?.novelAiConfig.qualityPrefix ?? '',
        eraAndMediumTags: lockedStylePack?.novelAiConfig.eraAndMediumTags ?? [],
        negativeGuardUc: lockedStylePack?.novelAiConfig.negativeGuardUc ?? '',
      }),
    [
      engine,
      activeSize.width,
      activeSize.height,
      composer.steps,
      composer.cfgScale,
      composer.sampler,
      composer.sampleCount,
      composer.antiSplit,
      activePositiveText,
      composer.negativeTags,
      charPoints,
      composer.sceneAtmosphere,
      composer.textOverlay,
      lockedStylePack?.packId,
      lockedStylePack?.novelAiConfig.artistString,
      lockedStylePack?.novelAiConfig.qualityPrefix,
      lockedStylePack?.novelAiConfig.eraAndMediumTags,
      lockedStylePack?.novelAiConfig.negativeGuardUc,
    ],
  );

  const buildCurrentIr = useCallback((): CanonicalVisualIR => {
    const isNovelAiEngine = engine.startsWith('novelai_');
    const rawTags = activePositiveText
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const tags = isNovelAiEngine
      ? rawTags.flatMap((seg) => normalizeVisualPromptFieldForIr(seg))
      : rawTags;

    const anyHanfu = charPoints.some((pt) => /汉服|hanfu/i.test(`${pt.outfit} ${pt.dna}`));

    const spatialAndLightingNlu = isNovelAiEngine
      ? normalizeVisualPromptFieldForIr(composer.sceneAtmosphere)
      : [composer.sceneAtmosphere.trim()].filter(Boolean);

    const styleArtistMix =
      lockedStylePack && lockedStylePack.novelAiConfig.artistWeights.length > 0
        ? lockedStylePack.novelAiConfig.artistWeights.map((a) => ({
            artistId: a.artistId,
            weight: a.weight,
            role: a.role,
          }))
        : lockedStylePack?.novelAiConfig.artistString
          ? extractArtistsFromPromptText(lockedStylePack.novelAiConfig.artistString).map(
              (a, idx) => ({
                artistId: a.artistId,
                weight: a.weight,
                role: idx === 0 ? ('primary' as const) : ('companion' as const),
              }),
            )
          : [];

    const dedupeAppend = (base: string[], extra: readonly string[]): string[] => {
      const seen = new Set(base.map((s) => s.toLowerCase()));
      const out = [...base];
      for (const raw of extra) {
        const cleaned = raw.trim();
        if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
        seen.add(cleaned.toLowerCase());
        out.push(cleaned);
      }
      return out;
    };

    const qualityTokens = lockedStylePack?.novelAiConfig.qualityPrefix
      ? lockedStylePack.novelAiConfig.qualityPrefix
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const eraTokens = lockedStylePack?.novelAiConfig.eraAndMediumTags ?? [];
    const cameraAndCompositionTags = dedupeAppend(
      dedupeAppend(tags.slice(1), qualityTokens),
      eraTokens,
    );

    const userNegTokens = composer.negativeTags
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const styleNegTokens = lockedStylePack?.novelAiConfig.negativeGuardUc
      ? lockedStylePack.novelAiConfig.negativeGuardUc
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const globalNegativeTags = dedupeAppend(userNegTokens, styleNegTokens);

    return {
      irVersion: 1,
      subjectCountTags: tags.length > 0 ? [tags[0]!] : [charPoints[0]?.genderTag ?? '1person'],
      cameraAndCompositionTags,
      artistMix: styleArtistMix,
      environmentTags: ['scenery'],
      spatialAndLightingNlu,
      atmosphereTags: ['atmospheric lighting'],
      characters: charPoints.map((pt, idx) => {
        const dnaTokens = isNovelAiEngine
          ? normalizeVisualPromptFieldForIr(pt.dna)
          : pt.dna
              .split(/[,，、]/)
              .map((s) => s.trim())
              .filter(Boolean);
        const outfitNlu = isNovelAiEngine
          ? normalizeVisualPromptFieldForIr(pt.outfit).join(', ')
          : pt.outfit.trim();
        return {
          slotIndex: idx,
          genderAndSpeciesTags: [pt.genderTag],
          permanentDnaTags: dnaTokens,
          attireAndPropsNlu: outfitNlu,
          poseAndActionNlu: '',
          interactionTags: [],
          negativeCaption: '',
          center: { x: pt.x, y: pt.y },
        };
      }),
      textOverlays: composer.textOverlay.trim()
        ? [{ text: composer.textOverlay.trim(), kind: 'title' }]
        : [],
      globalNegativeTags,
      antiHanfuDriftUc: anyHanfu,
    };
  }, [
    engine,
    activePositiveText,
    composer.negativeTags,
    charPoints,
    lockedStylePack,
    composer.sceneAtmosphere,
    composer.textOverlay,
  ]);

  const buildLocalCompiledFallback = useCallback((): ComposerCompiledPayloadDraft => {
    const ir = buildCurrentIr();
    const charTags = charPoints.flatMap((pt) => [
      pt.genderTag,
      ...translateVisualPhraseToTags(pt.dna),
      ...translateVisualPhraseToTags(pt.outfit),
    ]);
    const positive = [
      ...ir.subjectCountTags,
      ...ir.cameraAndCompositionTags,
      ...charTags,
      lockedStylePack?.novelAiConfig.artistString ?? '',
      ...translateVisualPhraseToTags(composer.sceneAtmosphere),
      composer.textOverlay.trim() ? `\nText: "${composer.textOverlay.trim()}"` : '',
    ]
      .filter(Boolean)
      .join(', ');
    const negBase = lockedStylePack?.novelAiConfig.negativeGuardUc
      ? `${DEFAULT_VISUAL_NEGATIVE_PROMPT}, ${lockedStylePack.novelAiConfig.negativeGuardUc}`
      : DEFAULT_VISUAL_NEGATIVE_PROMPT;
    const negative = composer.negativeTags.trim()
      ? `${negBase}, ${composer.negativeTags.trim()}`
      : negBase;
    const isNovelAi = engine.startsWith('novelai_');
    const fallbackCaptions: CompiledCharCaptionDraft[] = isNovelAi
      ? charPoints
          .map((pt) => ({
            charCaption: [
              pt.genderTag,
              ...translateVisualPhraseToTags(pt.dna),
              ...translateVisualPhraseToTags(pt.outfit),
            ]
              .filter(Boolean)
              .join(', '),
            centers: [{ x: pt.x, y: pt.y }],
          }))
          .filter((c) => c.charCaption.length > 0)
      : [];
    return {
      positive: positive || 'masterpiece, best quality, detailed illustration',
      negative,
      ...(fallbackCaptions.length > 0 ? { charCaptions: fallbackCaptions, useCoords: true } : {}),
    };
  }, [
    buildCurrentIr,
    charPoints,
    engine,
    lockedStylePack,
    composer.sceneAtmosphere,
    composer.textOverlay,
    composer.negativeTags,
  ]);

  const handleAssembleAndVerify = useCallback(async (): Promise<ComposerCompiledPayloadDraft> => {
    setActionNotice(null);
    const snapshotFingerprint = compileInputFingerprint;
    const ir = buildCurrentIr();
    const result = await compileVisualStudioPrompt?.(ir, {
      engine,
      width: activeSize.width,
      height: activeSize.height,
      steps: composer.steps,
      scale: composer.cfgScale,
      sampler: composer.sampler,
      sampleCount: composer.sampleCount,
      hasCref: composer.preciseReferences.length > 0,
      antiSplitMode: composer.antiSplit ? 'anti_split' : 'blend',
      ...(lockedStylePack?.naturalLanguageStyleGuide
        ? { naturalLanguageStyleGuide: lockedStylePack.naturalLanguageStyleGuide }
        : {}),
    });

    if (!result) {
      const fallback = buildLocalCompiledFallback();
      patchDraft({
        localPreviewCaption: fallback.positive,
        lastCompiledFingerprint: snapshotFingerprint,
        lastCompiledPayload: fallback,
      });
      return fallback;
    }
    const payload = selectCompiledPayloadForEngine(result, engine);
    patchDraft({
      localPreviewCaption: '',
      lastCompiledFingerprint: snapshotFingerprint,
      lastCompiledPayload: payload,
    });
    return payload;
  }, [
    compileInputFingerprint,
    buildCurrentIr,
    buildLocalCompiledFallback,
    compileVisualStudioPrompt,
    engine,
    activeSize.width,
    activeSize.height,
    composer.steps,
    composer.cfgScale,
    composer.sampler,
    composer.sampleCount,
    composer.preciseReferences.length,
    composer.antiSplit,
    lockedStylePack?.naturalLanguageStyleGuide,
    patchDraft,
  ]);

  const resolveCompiledForDispatch =
    useCallback(async (): Promise<ComposerCompiledPayloadDraft> => {
      if (composer.lastCompiledFingerprint === compileInputFingerprint) {
        if (composer.lastCompiledPayload?.positive.trim()) return composer.lastCompiledPayload;
        if (compiledResult) {
          const selected = selectCompiledPayloadForEngine(compiledResult, engine);
          if (selected.positive.trim()) return selected;
        }
      }
      return handleAssembleAndVerify();
    }, [
      composer.lastCompiledFingerprint,
      compileInputFingerprint,
      composer.lastCompiledPayload,
      compiledResult,
      engine,
      handleAssembleAndVerify,
    ]);

  const handleOpenManagedOpsWithHandoff = async () => {
    setActionNotice(null);
    const resolved = await resolveCompiledForDispatch();
    onStopAnlasChange?.(parsedStopAnlas);
    const handoff: ComposerOperationHandoff = {
      requestId: Date.now(),
      compiledPrompt: resolved.positive,
      negativePrompt: resolved.negative,
      width: activeSize.width,
      height: activeSize.height,
      steps: composer.steps,
      engine,
      stopAnlas: parsedStopAnlas,
      estimatedAnlas,
      opusFreeEligible: isOpusFree,
      intentText: activePositiveText.trim() || resolved.positive,
      ...(resolved.charCaptions?.length ? { charCaptions: resolved.charCaptions } : {}),
      ...(typeof resolved.useCoords === 'boolean' ? { useCoords: resolved.useCoords } : {}),
    };
    onSendToOperations?.(handoff);
    onOpenManagedOpsDrawer?.(handoff);
  };

  const proposeCurrentComposerOperation = async () => {
    const resolved = await resolveCompiledForDispatch();
    onStopAnlasChange?.(parsedStopAnlas);
    const isNaturalLang =
      (engine as string) === 'openai_gpt_image_1_5' ||
      (engine as string) === 'google_gemini_imagen_4';
    const existingNeg = new Set(
      resolved.negative
        .split(/[,，]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const missingNeg = composer.negativeTags
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter((s) => s && !existingNeg.has(s.toLowerCase()));
    const combinedNegative =
      missingNeg.length > 0
        ? [resolved.negative, ...missingNeg].filter(Boolean).join(', ')
        : resolved.negative;
    const opKind = exportedMaskBase64
      ? 'inpaint'
      : composer.baseImageAssetId
        ? 'img2img'
        : 'generate';
    const numericSeed = composer.seed.trim() ? Number(composer.seed.trim()) : undefined;
    const precisePayload =
      composer.preciseReferences.length > 0
        ? {
            preciseReferences: composer.preciseReferences.map((r) => ({
              id: r.id,
              name: r.name,
              kind: r.kind,
              keepOriginalOutfit: r.keepOriginalOutfit,
              strength: r.strength,
              fidelity: r.fidelity,
              assetId: r.assetId,
            })),
          }
        : {};
    return visualStudioApi.operationPropose({
      projectId,
      operationKind: opKind,
      engine,
      sourceOrigin: 'author_ui',
      title:
        activePositiveText.trim().slice(0, 80) ||
        t('imageStudio.workbench.compose.directProposalTitle'),
      targetSubjectKind: activeChar?.cardId ? 'character' : 'project',
      targetSubjectId: activeChar?.cardId ?? projectId,
      targetSlot: 'compose_generate',
      ...(composer.stylePackId || lockedStylePack
        ? { stylePackId: composer.stylePackId ?? lockedStylePack?.packId }
        : {}),
      ...(composer.parentAssetId ? { parentAssetId: composer.parentAssetId } : {}),
      ...(composer.branchId ? { branchId: composer.branchId } : {}),
      sampleCount: composer.sampleCount,
      maxImages: Math.max(4, composer.sampleCount),
      estimatedAnlas,
      stopAnlas: parsedStopAnlas,
      opusFreeEligible: isOpusFree,
      width: activeSize.width,
      height: activeSize.height,
      steps: composer.steps,
      cfgScale: composer.cfgScale,
      sampler: composer.sampler,
      ...(numericSeed !== undefined && Number.isFinite(numericSeed) ? { seed: numericSeed } : {}),
      ...(composer.baseImageAssetId ? { sourceAssetId: composer.baseImageAssetId } : {}),
      ...(exportedMaskBase64 ? { maskBase64: exportedMaskBase64 } : {}),
      compiledPrompt: resolved.positive,
      negativePrompt: combinedNegative,
      ...(resolved.charCaptions?.length ? { charCaptions: resolved.charCaptions } : {}),
      ...(typeof resolved.useCoords === 'boolean' ? { useCoords: resolved.useCoords } : {}),
      ...(isNaturalLang
        ? { naturalLanguagePrompt: resolved.positive, enginePromptOverride: resolved.positive }
        : {}),
      ...(targetChapterId ? { chapterId: targetChapterId } : {}),
      ...(activeStudioRail
        ? { requestedRail: activeStudioRail, ratingScope: activeStudioRail }
        : {}),
      ...precisePayload,
    } as Parameters<typeof visualStudioApi.operationPropose>[0]);
  };

  const handleDirectProposeGenerate = async () => {
    setProposeBusy(true);
    setActionNotice(null);
    try {
      const proposed = await proposeCurrentComposerOperation();
      if (!proposed.ok) {
        setActionNotice({
          intent: 'error',
          message: t('imageStudio.workbench.compose.directProposeFailed', {
            reason: proposed.error || t('imageStudio.unknown'),
          }),
        });
        return;
      }
      await refreshVisualOperationQueue?.(projectId);
      setActionNotice({
        intent: 'success',
        message: t('imageStudio.workbench.compose.directProposeSuccess', {
          stopAnlas: parsedStopAnlas,
          estimated: proposed.data.estimatedAnlas,
        }),
      });
      onNavigateToBatchQueue?.();
    } catch (err) {
      setActionNotice({
        intent: 'error',
        message: t('imageStudio.workbench.compose.directProposeFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setProposeBusy(false);
    }
  };

  const handleEnqueuePausedGenerate = async () => {
    if (isSandboxShowcase) return;
    setProposeBusy(true);
    setActionNotice(null);
    try {
      const proposed = await proposeCurrentComposerOperation();
      if (!proposed.ok) {
        setActionNotice({
          intent: 'error',
          message: t('imageStudio.workbench.compose.directProposeFailed', {
            reason: proposed.error || t('imageStudio.unknown'),
          }),
        });
        return;
      }
      const pausedRes = await studioEvolutionBridge.queueEnqueuePaused({
        proposalId: proposed.data.proposalId,
        authorActionId: `author-paused-${Date.now()}`,
        projectPath,
        stopAnlas: parsedStopAnlas,
      });
      await refreshVisualOperationQueue?.(projectId);
      await refreshVisualQueueBatchStatus?.(projectId, projectPath);
      if (!pausedRes.ok && !pausedRes.unavailable) {
        setActionNotice({ intent: 'error', message: pausedRes.error });
        return;
      }
      setActionNotice({
        intent: 'success',
        message: t('imageStudio.workbench.pausedQueue.enqueuedPausedNotice'),
      });
    } catch (err) {
      setActionNotice({
        intent: 'error',
        message: t('imageStudio.workbench.compose.directProposeFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setProposeBusy(false);
    }
  };

  const handleAiPromptTransform = useCallback(
    async (mode: 'tidy' | 'rewrite' | 'translate') => {
      if (isSandboxShowcase) return;
      const sourceText = activePositiveText.trim();
      if (!sourceText) {
        setActionNotice({
          intent: 'error',
          message: t('imageStudio.workbench.cabin.aiAssistEmpty'),
        });
        return;
      }
      setAiTransformBusy(true);
      setActionNotice(null);
      try {
        if (mode === 'tidy') {
          if (view?.binding && imageStudioAvailable()) {
            const res = await requestImageStudio({
              projectDir: projectPath,
              binding: view.binding,
              action: 'command',
              name: 'prompt.tidy',
              input: {
                project: {
                  prompt_structure: {
                    base_prompt_raw: composer.extraTags,
                  },
                },
              },
            });
            const data = res.ok
              ? (res.data as
                  | { draft?: { prompt_structure?: { base_prompt_raw?: string } } }
                  | undefined)
              : undefined;
            const tidied = data?.draft?.prompt_structure?.base_prompt_raw;
            if (typeof tidied === 'string' && tidied.trim()) {
              patchDraft({
                extraTags: tidied.trim(),
                intentText: tidied.trim(),
                disabledTagKeys: [],
              });
              setActionNotice({
                intent: 'success',
                message: t('imageStudio.workbench.cabin.aiAssistTidyDone'),
              });
              return;
            }
          }
          const normalizedLocal = formatPromptInline(parsePrompt(sourceText));
          patchDraft({
            extraTags: normalizedLocal || sourceText,
            intentText: normalizedLocal || sourceText,
            disabledTagKeys: [],
          });
          setActionNotice({
            intent: 'success',
            message: t('imageStudio.workbench.cabin.aiAssistTidyDone'),
          });
          return;
        }

        if (!view?.binding || !imageStudioAvailable() || !hasTextModelConfigured) {
          setActionNotice({
            intent: 'error',
            message: t('imageStudio.workbench.cabin.aiAssistUnavailable'),
          });
          return;
        }
        const res = await requestImageStudio({
          projectDir: projectPath,
          binding: view.binding,
          action: 'command',
          name: 'paragraph.transform',
          input: { text: sourceText, direction: mode },
        });
        const transformed = res.ok ? (res.data as { text?: string } | undefined)?.text : undefined;
        if (typeof transformed === 'string' && transformed.trim()) {
          patchDraft({
            extraTags: transformed.trim(),
            intentText: transformed.trim(),
            disabledTagKeys: [],
          });
          setActionNotice({
            intent: 'success',
            message: t(
              mode === 'rewrite'
                ? 'imageStudio.workbench.cabin.aiAssistRewriteDone'
                : 'imageStudio.workbench.cabin.aiAssistTranslateDone',
            ),
          });
          return;
        }
        setActionNotice({
          intent: 'error',
          message:
            (!res.ok ? res.error.message : '') ||
            t('imageStudio.workbench.cabin.aiAssistUnavailable'),
        });
      } catch (err) {
        setActionNotice({
          intent: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setAiTransformBusy(false);
      }
    },
    [
      isSandboxShowcase,
      activePositiveText,
      view?.binding,
      projectPath,
      composer.extraTags,
      hasTextModelConfigured,
      patchDraft,
      t,
    ],
  );

  const handleQuickStealthFile = async (file: File) => {
    const buf =
      typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : new ArrayBuffer(0);
    const parsed = inspectPngBytesForStudio(new Uint8Array(buf), file.name);
    if (parsed.normalized) {
      patchDraft({
        ...(parsed.normalized.prompt
          ? { extraTags: parsed.normalized.prompt, intentText: parsed.normalized.prompt }
          : {}),
        ...(parsed.normalized.negativePrompt
          ? { negativeTags: parsed.normalized.negativePrompt }
          : {}),
        ...(parsed.normalized.steps ? { steps: parsed.normalized.steps } : {}),
        ...(parsed.normalized.seed ? { seed: String(parsed.normalized.seed) } : {}),
      });
      setStealthStatus(`${t('imageStudio.workbench.detail.stealthFound')} · ${file.name}`);
    } else {
      setStealthStatus(t('imageStudio.workbench.detail.stealthNotFound'));
    }
  };

  const compiledPreviewText = compiledResult
    ? selectCompiledPayloadForEngine(compiledResult, engine).positive
    : composer.localPreviewCaption;

  const usageTargets = view?.usageTargets ?? [];

  return (
    <div className="vs-stack vs-compose-workspace" data-testid="vs-compose-workspace">
      {/* Multi-Image Workspace Tabs Bar (#338) */}
      <ImageStudioTabsBar
        projectPath={projectPath}
        tabs={projectDraft.tabs}
        activeTabId={projectDraft.activeTabId}
        onSwitchTab={(tabId) => switchTab(draftKey, tabId)}
        onCreateTab={() => createTab(draftKey)}
        onCloneTab={(tabId) => createTab(draftKey, { cloneFromTabId: tabId })}
        onRenameTab={(tabId, title) => renameTab(draftKey, tabId, title)}
        onCloseTab={(tabId) => closeTab(draftKey, tabId)}
        t={t}
      />

      <div className="vs-compose-scroll-body">
        <ContentTransition transitionKey={projectDraft.activeTabId} distance={0}>
          <div className="vs-split-grid vs-compose-split">
            {/* Stage Column (Left on >=960px, Top collapsible on <960px) */}
            <div
              className={`vs-surface-card vs-compose-stage-card${composer.stageCollapsed ? ' vs-compose-stage-card--collapsed' : ''}`}
              data-testid="vs-compose-stage-card"
            >
              <div className="vs-section-head vs-compose-stage-head">
                <TabList
                  size="small"
                  selectedValue={composer.stageMode}
                  onTabSelect={(_, data) => {
                    if (
                      data.value === 'single' ||
                      data.value === 'compare' ||
                      data.value === 'sketch'
                    ) {
                      patchDraft({ stageMode: data.value, stageCollapsed: false });
                    }
                  }}
                >
                  <Tab value="single">{t('imageStudio.workbench.compose.viewStage')}</Tab>
                  <Tab value="compare">{t('imageStudio.workbench.compose.viewCompare')}</Tab>
                  <Tab value="sketch">{t('imageStudio.workbench.compose.viewSketch')}</Tab>
                </TabList>

                <div className="vs-row vs-stage-backdrop-group">
                  {composer.stageMode === 'single' && !composer.stageCollapsed && (
                    <>
                      {(['checker', 'light', 'dark'] as const).map((bg) => (
                        <Button
                          key={bg}
                          size="small"
                          appearance={composer.stageBackdrop === bg ? 'secondary' : 'subtle'}
                          aria-pressed={composer.stageBackdrop === bg}
                          onClick={() => patchDraft({ stageBackdrop: bg })}
                        >
                          {t(
                            bg === 'checker'
                              ? 'imageStudio.workbench.compare.backdropChecker'
                              : bg === 'light'
                                ? 'imageStudio.workbench.compare.backdropLight'
                                : 'imageStudio.workbench.compare.backdropDark',
                          )}
                        </Button>
                      ))}
                    </>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    className="vs-stage-collapse-btn"
                    icon={
                      <FluentIcon
                        name="chevronDown"
                        className={`vs-collapse-chevron-down${!composer.stageCollapsed ? ' is-open' : ''}`}
                      />
                    }
                    aria-expanded={!composer.stageCollapsed}
                    aria-controls={!composer.stageCollapsed ? stageBodyId : undefined}
                    data-testid="vs-stage-collapse-btn"
                    onClick={() => patchDraft({ stageCollapsed: !composer.stageCollapsed })}
                  >
                    {t(
                      composer.stageCollapsed
                        ? 'imageStudio.workbench.stageBar.expandCanvas'
                        : 'imageStudio.workbench.stageBar.collapseCanvas',
                    )}
                  </Button>
                </div>
              </div>

              <CollapseMotion visible={!composer.stageCollapsed}>
                <div id={stageBodyId} className="vs-collapse-motion">
                  <ContentTransition transitionKey={composer.stageMode}>
                    {composer.stageMode === 'single' && (
                      <SafeVisualImage
                        src={stagePreviewSrc}
                        alt={t('imageStudio.title')}
                        rail={stagePreviewRail}
                        blurOverride={stagePreviewBlurOverride}
                        backdrop={composer.stageBackdrop}
                        className={`vs-compose-stage-image${!stagePreviewSrc ? ' vs-compose-stage-image--empty' : ''}`}
                        emptyState={
                          <EmptyState
                            iconName="image"
                            title={t('imageStudio.workbench.compose.emptyStageTitle')}
                            description={t('imageStudio.workbench.compose.emptyStageDesc')}
                          />
                        }
                        scopeKey={`composer-stage-${activeTab.tabId}`}
                        t={t}
                        testId="vs-composer-stage-image"
                      />
                    )}

                    {composer.stageMode === 'compare' && (
                      <VisualCompareSlider
                        beforeSrc={previewBeforeSrc}
                        afterSrc={previewAfterSrc}
                        beforeRail={previewBeforeRail}
                        beforeBlurOverride={previewBeforeBlurOverride}
                        afterRail={previewAfterRail}
                        afterBlurOverride={previewAfterBlurOverride}
                        t={t}
                      />
                    )}

                    {composer.stageMode === 'sketch' && (
                      <ClosureSketchMaskCanvas
                        backgroundImageUrl={stagePreviewSrc}
                        onExportMask={({ base64Png }) => {
                          onExportMask?.(base64Png);
                          onExportMaskToOps?.(base64Png);
                          patchDraft({ promptTab: 'refs' });
                          setActionNotice({
                            intent: 'success',
                            message: t('imageStudio.operation.exportedMaskAttached'),
                          });
                        }}
                        t={t}
                      />
                    )}
                  </ContentTransition>

                  {/* Single-row action strip directly below stage canvas */}
                  <div className="vs-stage-action-bar" data-testid="vs-stage-action-bar">
                    <Menu>
                      <MenuTrigger disableButtonEnhancement>
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="pin" />}
                          disabled={!activeStageAssetId || isSandboxShowcase || !onBindMedia}
                          data-testid="vs-stage-action-adopt"
                        >
                          {t('imageStudio.workbench.stageBar.adoptBtn')}
                        </Button>
                      </MenuTrigger>
                      <MenuPopover>
                        <MenuList>
                          <MenuItem
                            icon={<FluentIcon name="book" />}
                            disabled={!activeStageAssetId || !onBindMedia}
                            onClick={() => {
                              if (activeStageAssetId && onBindMedia) {
                                void onBindMedia(activeStageAssetId);
                              }
                            }}
                          >
                            {t('imageStudio.useCover')}
                          </MenuItem>
                          {usageTargets
                            .filter((entry) => entry.target.kind !== 'project-cover')
                            .map((entry) => (
                              <MenuItem
                                key={`${entry.target.kind}:${entry.target.subjectId}:${entry.target.slot}`}
                                onClick={() => {
                                  if (activeStageAssetId && onBindMedia) {
                                    void onBindMedia(activeStageAssetId, entry.target);
                                  }
                                }}
                              >
                                {`${t(`imageStudio.operation.usageKind.${entry.target.kind}`)} · ${entry.label}`}
                              </MenuItem>
                            ))}
                        </MenuList>
                      </MenuPopover>
                    </Menu>

                    <Button
                      size="small"
                      appearance={composer.stageMode === 'sketch' ? 'secondary' : 'subtle'}
                      icon={<FluentIcon name="edit" />}
                      data-testid="vs-stage-action-inpaint"
                      onClick={() => patchDraft({ stageMode: 'sketch' })}
                    >
                      {t('imageStudio.workbench.stageBar.inpaintBtn')}
                    </Button>

                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="openInNew" />}
                      disabled={!activeStageAssetId || isSandboxShowcase}
                      data-testid="vs-stage-action-outpaint"
                      onClick={() => {
                        setSelectedDirectorTool('outpaint');
                        setToolsPopoverOpen(true);
                      }}
                    >
                      {t('imageStudio.workbench.stageBar.outpaintBtn')}
                    </Button>

                    <ImageStudioDirectorToolsPopover
                      projectId={projectId}
                      projectPath={projectPath}
                      sourceAssetId={activeStageAssetId}
                      engine={engine}
                      isSandboxShowcase={isSandboxShowcase}
                      open={toolsPopoverOpen}
                      onOpenChange={setToolsPopoverOpen}
                      selectedTool={selectedDirectorTool}
                      onSelectedToolChange={setSelectedDirectorTool}
                      onCompleted={evolutionFlow.handleToolCompleted}
                      t={t}
                    />

                    {onOpenDetailPane && (
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="info" />}
                        data-testid="vs-stage-action-detail"
                        onClick={() => onOpenDetailPane(activeStageAssetId ?? undefined)}
                      >
                        {t('imageStudio.workbench.stageBar.inspectBtn')}
                      </Button>
                    )}
                  </div>
                </div>
              </CollapseMotion>

              {/* Compact Single-Image Branch Evolution Strip */}
              <ImageStudioCompactEvolutionStrip
                projectPath={projectPath}
                graph={evolutionFlow.effectiveGraph}
                activeNodeId={evolutionFlow.activeNodeId}
                onSelectNode={evolutionFlow.handleSelectNode}
                onForkFromNode={(node) => void evolutionFlow.handleForkFromNode(node)}
                onOpenBranchCanvas={() => evolutionFlow.setBranchCanvasOpen(true)}
                onOpenCompare={(left, right) => evolutionFlow.setComparePair({ left, right })}
                onOpenPickModal={(_, siblings) => evolutionFlow.setPickCandidates(siblings)}
                t={t}
              />

              {/* Managed media thumbnails collapsed by default so first screen stays focused */}
              {managedMediaSection && (
                <Collapsible
                  open={managedMediaOpen}
                  onToggle={setManagedMediaOpen}
                  className="vs-pro-deck"
                  headerClassName="vs-pro-deck-header"
                  bodyClassName="vs-pro-deck-content"
                  header={
                    <span data-testid="vs-managed-media-toggle">
                      {t('imageStudio.workbench.stageBar.managedMediaFoldTitle', {
                        count: view?.media.length ?? 0,
                      })}
                    </span>
                  }
                >
                  {managedMediaSection}
                </Collapsible>
              )}
            </div>

            {/* Prompt Cabin + Sticky Bottom Generation Bar Column */}
            <div className="vs-surface-card vs-compose-controls-card">
              <ImageStudioPromptCabin
                projectId={projectId}
                projectPath={projectPath}
                isSandboxShowcase={isSandboxShowcase}
                activeStudioRail={activeStudioRail}
                modelConfig={effectiveModelConfig}
                activeTab={composer.promptTab}
                onActiveTabChange={(promptTab) => patchDraft({ promptTab })}
                promptMode={composer.promptMode}
                onPromptModeChange={(promptMode) => patchDraft({ promptMode })}
                positivePrompt={composer.extraTags}
                onPositivePromptChange={(extraTags) =>
                  patchDraft({ extraTags, intentText: extraTags })
                }
                negativePrompt={composer.negativeTags}
                onNegativePromptChange={(negativeTags) => patchDraft({ negativeTags })}
                disabledTagKeys={composer.disabledTagKeys}
                onDisabledTagKeysChange={(disabledTagKeys) => patchDraft({ disabledTagKeys })}
                duplicateSections={duplicateSections}
                onApplyDeduplicated={handleApplyDeduplicated}
                lastAiEdit={activeTab.lastAiEdit}
                onUndoAiEdit={() => undoLastAiEdit(draftKey, activeTab.tabId)}
                onDismissAiEdit={() => dismissAiEditNotice(draftKey, activeTab.tabId)}
                lockedStylePack={lockedStylePack}
                onNavigateToEvolution={onNavigateToEvolution}
                locationCards={locationCards}
                novelChapters={novelChapters ?? []}
                selectedSceneSourceKey={composer.selectedSceneSourceKey}
                sceneAtmosphere={composer.sceneAtmosphere}
                onSelectSceneSource={handleSelectSceneSource}
                onSceneAtmosphereChange={(sceneAtmosphere) => patchDraft({ sceneAtmosphere })}
                characterCards={characterCards}
                charPoints={charPoints}
                activeCharId={activeChar?.id ?? composer.activeCharId}
                slotPrefix={slotPrefix}
                hasBleedRisk={hasBleedRisk}
                onSelectChar={(activeCharId) => patchDraft({ activeCharId })}
                onAddChar={() => {
                  const nextIdx = charPoints.length + 1;
                  const nextId = `char-${nextIdx}`;
                  patchDraft({
                    charPoints: [
                      ...charPoints,
                      {
                        id: nextId,
                        label: `${slotPrefix}${nextIdx}`,
                        genderTag: '1person',
                        dna: '',
                        outfit: '',
                        x: 0.5,
                        y: 0.5,
                      },
                    ],
                    activeCharId: nextId,
                  });
                }}
                onUpdateActiveChar={updateActiveChar}
                onSelectCharacterCard={handleSelectCharacterCard}
                onAutoSeparateChars={handleAutoSeparateChars}
                onGridCellClick={handleGridCellClick}
                engine={engine}
                onEngineChange={(nextEngine) => patchDraft({ engine: nextEngine })}
                sizeKey={composer.sizeKey}
                onSizeKeyChange={(sizeKey) => patchDraft({ sizeKey })}
                steps={composer.steps}
                onStepsChange={(steps) => patchDraft({ steps })}
                cfgScale={composer.cfgScale}
                onCfgScaleChange={(cfgScale) => patchDraft({ cfgScale })}
                sampler={composer.sampler}
                onSamplerChange={(sampler) => patchDraft({ sampler })}
                antiSplit={composer.antiSplit}
                onAntiSplitChange={(antiSplit) => patchDraft({ antiSplit })}
                textOverlay={composer.textOverlay}
                onTextOverlayChange={(textOverlay) => patchDraft({ textOverlay })}
                stopAnlasInput={stopAnlasInput}
                onStopAnlasInputChange={(val) => {
                  setStopAnlasInput(val);
                  const numeric = Math.max(0, Math.floor(Number(val) || 0));
                  onStopAnlasChange?.(numeric);
                }}
                stealthStatus={stealthStatus}
                onQuickStealthFile={(file) => void handleQuickStealthFile(file)}
                availableAssets={evolutionFlow.visualAssets}
                currentStageAssetId={activeStageAssetId}
                baseImageAssetId={composer.baseImageAssetId}
                onBaseImageAssetIdChange={(baseImageAssetId) => patchDraft({ baseImageAssetId })}
                baseImageStrength={composer.baseImageStrength}
                onBaseImageStrengthChange={(baseImageStrength) => patchDraft({ baseImageStrength })}
                baseImageNoise={composer.baseImageNoise}
                onBaseImageNoiseChange={(baseImageNoise) => patchDraft({ baseImageNoise })}
                preciseReferences={composer.preciseReferences}
                onPreciseReferencesChange={(preciseReferences) => patchDraft({ preciseReferences })}
                exportedMaskBase64={exportedMaskBase64}
                onClearExportedMask={onClearExportedMask}
                onSwitchToSketchStage={() =>
                  patchDraft({ stageMode: 'sketch', stageCollapsed: false })
                }
                deriveRequest={deriveRequest}
                onClearDeriveRequest={onClearDeriveRequest}
                compileError={compileError}
                actionNotice={actionNotice}
                compiledPreviewText={compiledPreviewText}
                droppedSlopCount={compiledResult?.droppedSlop.length ?? 0}
                buildCurrentSnapshot={() => ({
                  positivePrompt: activePositiveText,
                  negativePrompt: composer.negativeTags,
                  width: activeSize.width,
                  height: activeSize.height,
                  model: engine,
                  steps: composer.steps,
                  characters: charPoints.map((c) => ({
                    id: c.id,
                    name: c.label,
                    prompt: [c.genderTag, c.dna, c.outfit].filter(Boolean).join(', '),
                    negativePrompt: '',
                  })),
                })}
                onApplyFullPreset={handleApplyFullPreset}
                onAiPromptTransform={handleAiPromptTransform}
                aiTransformBusy={aiTransformBusy}
                hasTextModelConfigured={hasTextModelConfigured}
                onOpenManagedOpsDrawer={() => void handleOpenManagedOpsWithHandoff()}
                onOpenSettingsSection={onOpenSettingsSection}
                t={t}
              />
            </div>
          </div>
        </ContentTransition>
      </div>

      {/* Viewport-pinned GenerationBar outside scroll body: always visible, zero negative-margin leak */}
      <ImageStudioGenerationBar
        engine={engine}
        onEngineChange={(nextEngine) => patchDraft({ engine: nextEngine })}
        sizeKey={composer.sizeKey}
        onSizeKeyChange={(sizeKey) => patchDraft({ sizeKey })}
        steps={composer.steps}
        onStepsChange={(steps) => patchDraft({ steps })}
        sampleCount={composer.sampleCount}
        onSampleCountChange={(sampleCount) => patchDraft({ sampleCount })}
        seed={composer.seed}
        onSeedChange={(seed) => patchDraft({ seed })}
        width={activeSize.width}
        height={activeSize.height}
        isFreeWindow={isOpusFree}
        estimatedAnlas={estimatedAnlas}
        hasConfiguredConnection={hasConfiguredConnection}
        compileBusy={compileBusy}
        proposeBusy={proposeBusy}
        isSandboxShowcase={isSandboxShowcase}
        onGenerate={() => void handleDirectProposeGenerate()}
        onAssembleAndVerify={() => void handleAssembleAndVerify()}
        onEnqueuePaused={() => void handleEnqueuePausedGenerate()}
        onOpenManagedOps={() => void handleOpenManagedOpsWithHandoff()}
        onOpenServiceSettings={
          onOpenSettingsSection ? () => onOpenSettingsSection('studio-service') : undefined
        }
        t={t}
      />

      <ComposerEvolutionModals
        projectId={projectId}
        projectPath={projectPath}
        isSandboxShowcase={isSandboxShowcase}
        graph={evolutionFlow.effectiveGraph}
        activeNodeId={evolutionFlow.activeNodeId}
        branchCanvasOpen={evolutionFlow.branchCanvasOpen}
        onCloseBranchCanvas={() => evolutionFlow.setBranchCanvasOpen(false)}
        comparePair={evolutionFlow.comparePair}
        onCloseCompare={() => evolutionFlow.setComparePair(null)}
        onOpenCompareFromCanvas={(left, right) => {
          evolutionFlow.setBranchCanvasOpen(false);
          evolutionFlow.setComparePair({ left, right });
        }}
        pickCandidates={evolutionFlow.pickCandidates}
        onClosePick={() => evolutionFlow.setPickCandidates(null)}
        onSelectNode={evolutionFlow.handleSelectNode}
        onForkFromNode={evolutionFlow.handleForkFromNode}
        onGraphMutated={evolutionFlow.refreshGraphAndAssets}
        t={t}
      />
    </div>
  );
}
