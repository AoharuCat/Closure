import { create } from 'zustand';
import type {
  CoverAspectRatio,
  CoverCompositionScheme,
  CoverLayoutSpec,
  CoverPlatformPreset,
  CoverTitlePosition,
  VisualContentRail,
  VisualProviderEngine,
} from '@closure/shared-contracts';
import { isSelectableVisualProviderEngine } from '@closure/shared-contracts';
import { tagKey } from '@closure/novelai-core/duplicateTags';
import { formatPromptInline, parsePrompt } from '@closure/novelai-core/prompt';
import { registerProjectReset } from '../../../../shared/store/resetRegistry';
import { canonicalProjectKey } from '../../../../shared/store/canonicalProjectPath';
import type { VisualBackdropMode } from './SafeVisualImage';
import type { ComposerPreciseRefItem } from './ImageStudioPreciseRefSection';

export const MAX_COMPOSER_WORKSPACE_TABS = 16;

export interface SpatialCharDraft {
  readonly id: string;
  readonly label: string;
  readonly cardId?: string;
  readonly genderTag: '1girl' | '1boy' | '1person';
  readonly dna: string;
  readonly outfit: string;
  readonly x: number;
  readonly y: number;
}

export interface CompiledCharCaptionDraft {
  readonly charCaption: string;
  readonly negativeCaption?: string;
  readonly centers: ReadonlyArray<{ x: number; y: number }>;
}

export interface ComposerCompiledPayloadDraft {
  readonly positive: string;
  readonly negative: string;
  readonly charCaptions?: readonly CompiledCharCaptionDraft[];
  readonly useCoords?: boolean;
}

export type ComposerPromptMode = 'blocks' | 'text';
export type ComposerPromptTab = 'prompt' | 'params' | 'refs';

export interface ComposerDraftState {
  stageMode: 'single' | 'compare' | 'sketch';
  stageBackdrop: VisualBackdropMode;
  stageCollapsed: boolean;
  promptMode: ComposerPromptMode;
  promptTab: ComposerPromptTab;
  charPoints: SpatialCharDraft[] | null;
  activeCharId: string;
  selectedSceneSourceKey: string;
  sceneAtmosphere: string;
  intentText: string;
  engine: VisualProviderEngine;
  sizeKey: string;
  steps: number;
  cfgScale: number;
  sampler: string;
  sampleCount: number;
  seed: string;
  antiSplit: boolean;
  textOverlay: string;
  extraTags: string;
  negativeTags: string;
  /** Disabled tag occurrence keys (`${tagKey}#${occurrenceIndex}`) omitted when compiling/sending. */
  disabledTagKeys: string[];
  baseImageAssetId: string;
  baseImageStrength: number;
  baseImageNoise: number;
  parentAssetId: string | null;
  branchId: string | null;
  stylePackId: string | null;
  preciseReferences: ComposerPreciseRefItem[];
  localPreviewCaption: string;
  lastCompiledFingerprint: string | null;
  lastCompiledPayload: ComposerCompiledPayloadDraft | null;
}

export interface LoadIntoComposerTabPayload {
  readonly title?: string;
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly sizeKey?: string;
  readonly steps?: number;
  readonly engine?: VisualProviderEngine;
  readonly parentAssetId?: string | null;
  readonly branchId?: string | null;
  readonly stylePackId?: string | null;
  readonly openNewTab?: boolean;
}

export interface ComposerAiEditRecord {
  readonly patchId?: string;
  readonly summary: string;
  readonly previousComposer: ComposerDraftState;
  readonly appliedAt: number;
}

export interface ComposerWorkspaceTab {
  readonly tabId: string;
  readonly title: string;
  readonly composer: ComposerDraftState;
  readonly activeNodeId: string | null;
  readonly previewThumbSrc?: string | null;
  readonly previewThumbRail?: VisualContentRail;
  readonly previewThumbBlurOverride?: 'auto' | 'force_blur' | 'force_clear';
  readonly lastAiEdit?: ComposerAiEditRecord | null;
  readonly updatedAt: number;
}

export interface ComposerCharPointPatch {
  readonly id?: string;
  readonly label?: string;
  readonly genderTag?: '1girl' | '1boy' | '1person';
  readonly dna?: string;
  readonly outfit?: string;
  readonly x?: number;
  readonly y?: number;
}

export interface ComposerAiDraftPatchFields {
  readonly positive?: string;
  readonly addTags?: readonly string[];
  readonly removeTags?: readonly string[];
  readonly negative?: string;
  readonly sceneAtmosphere?: string;
  readonly sizeKey?: string;
  readonly steps?: number;
  readonly engine?: VisualProviderEngine;
  readonly parentAssetId?: string | null;
  readonly branchId?: string | null;
  readonly stylePackId?: string | null;
  readonly sourceProposalId?: string;
  readonly charPointsPatch?: readonly ComposerCharPointPatch[];
}

export interface ComposerAiDraftPatchEvent {
  readonly patchId?: string;
  readonly appliedAt?: number;
  readonly projectPath?: string;
  readonly targetTabId?: string;
  readonly action?: 'patch' | 'create_tab' | 'switch_tab';
  readonly title?: string;
  readonly summary: string;
  readonly patch?: ComposerAiDraftPatchFields;
}

export interface CoverSlotNormalizedLayout {
  readonly xRatio: number;
  readonly yRatio: number;
  readonly widthRatio: number;
  readonly fontSizeRatio: number;
  readonly align: 'left' | 'center' | 'right';
}

export interface CoverKonvaLayoutDraft {
  readonly title?: CoverSlotNormalizedLayout;
  readonly subtitle?: CoverSlotNormalizedLayout;
  readonly author?: CoverSlotNormalizedLayout;
}

export interface CoverStudioDraftState {
  selectedBgAssetId: string;
  milestone: CoverLayoutSpec['milestone'];
  scheme: CoverCompositionScheme;
  renderMode: CoverLayoutSpec['titleRenderMode'];
  titlePosition: CoverTitlePosition;
  aspectRatio: CoverAspectRatio;
  selectedPlatform: CoverPlatformPreset;
  showSafeAreaOverlay: boolean;
  titleText: string | null;
  authorText: string;
  subtitleText: string | null;
  fontPreset: 'xianxia' | 'modern' | 'romance' | null;
  layout: CoverKonvaLayoutDraft;
}

export interface BatchQueueDraftState {
  innerTab: 'matrix' | 'missing' | 'queue';
  dimSubjects: string | null;
  dimActions: string | null;
  dimStyles: string | null;
  repeatFactor: string;
  batchEngine: VisualProviderEngine;
  batchSizeKey: string;
  batchSteps: string;
  selectedMissingCardIds: Record<string, boolean>;
  stopAnlasInput: string;
}

export interface VisualStudioProjectDraft {
  readonly projectKey: string;
  readonly revision: number;
  readonly dirty: boolean;
  /** Backwards-compatible mirror of the active tab's composer state. */
  readonly composer: ComposerDraftState;
  readonly tabs: readonly ComposerWorkspaceTab[];
  readonly activeTabId: string;
  readonly cover: CoverStudioDraftState;
  readonly batch: BatchQueueDraftState;
}

export function createInitialComposerDraft(): ComposerDraftState {
  return {
    stageMode: 'single',
    stageBackdrop: 'checker',
    stageCollapsed: false,
    promptMode: 'blocks',
    promptTab: 'prompt',
    charPoints: null,
    activeCharId: 'char-1',
    selectedSceneSourceKey: '',
    sceneAtmosphere: '',
    intentText: '',
    engine: 'novelai_v5_full',
    sizeKey: '832x1216',
    steps: 28,
    cfgScale: 5.5,
    sampler: 'k_euler_ancestral',
    sampleCount: 1,
    seed: '',
    antiSplit: true,
    textOverlay: '',
    extraTags: '1girl, cowboy shot, depth of field',
    negativeTags: '',
    disabledTagKeys: [],
    baseImageAssetId: '',
    baseImageStrength: 0.7,
    baseImageNoise: 0,
    parentAssetId: null,
    branchId: null,
    stylePackId: null,
    preciseReferences: [],
    localPreviewCaption: '',
    lastCompiledFingerprint: null,
    lastCompiledPayload: null,
  };
}

function cloneComposerDraft(src: ComposerDraftState): ComposerDraftState {
  return {
    ...src,
    charPoints: src.charPoints ? src.charPoints.map((c) => ({ ...c })) : null,
    disabledTagKeys: [...src.disabledTagKeys],
    preciseReferences: src.preciseReferences.map((r) => ({ ...r })),
    lastCompiledPayload: src.lastCompiledPayload
      ? {
          ...src.lastCompiledPayload,
          ...(src.lastCompiledPayload.charCaptions
            ? {
                charCaptions: src.lastCompiledPayload.charCaptions.map((c) => ({
                  ...c,
                  centers: c.centers.map((pt) => ({ ...pt })),
                })),
              }
            : {}),
        }
      : null,
  };
}

function createInitialCoverDraft(): CoverStudioDraftState {
  return {
    selectedBgAssetId: '',
    milestone: 'milestone_a_concept',
    scheme: 'single_focal_thumbnail_punch',
    renderMode: 'konva_vector_overlay_no_text',
    titlePosition: 'top',
    aspectRatio: '3:4',
    selectedPlatform: 'qidian_tomato_3_4',
    showSafeAreaOverlay: true,
    titleText: null,
    authorText: '',
    subtitleText: null,
    fontPreset: null,
    layout: {},
  };
}

function createInitialBatchDraft(): BatchQueueDraftState {
  return {
    innerTab: 'matrix',
    dimSubjects: null,
    dimActions: null,
    dimStyles: null,
    repeatFactor: '1',
    batchEngine: 'novelai_v5_full',
    batchSizeKey: '832x1216',
    batchSteps: '28',
    selectedMissingCardIds: {},
    stopAnlasInput: '200',
  };
}

function createDefaultWorkspaceTab(
  tabId = 'tab-1',
  title = '',
  composer: ComposerDraftState = createInitialComposerDraft(),
): ComposerWorkspaceTab {
  return {
    tabId,
    title,
    composer,
    activeNodeId: null,
    previewThumbSrc: null,
    lastAiEdit: null,
    updatedAt: Date.now(),
  };
}

export function createInitialVisualProjectDraft(projectKey: string): VisualStudioProjectDraft {
  const initialComposer = createInitialComposerDraft();
  const initialTab = createDefaultWorkspaceTab('tab-1', '', initialComposer);
  return {
    projectKey,
    revision: 0,
    dirty: false,
    composer: initialComposer,
    tabs: [initialTab],
    activeTabId: initialTab.tabId,
    cover: createInitialCoverDraft(),
    batch: createInitialBatchDraft(),
  };
}

export function getActiveComposerTab(draft: VisualStudioProjectDraft): ComposerWorkspaceTab {
  return draft.tabs.find((tab) => tab.tabId === draft.activeTabId) ?? draft.tabs[0]!;
}

/** Applies structured AI prompt patch fields onto an existing ComposerDraftState without mutating input. */
export function applyPatchFieldsToComposer(
  prev: ComposerDraftState,
  patch: ComposerAiDraftPatchFields | undefined,
): ComposerDraftState {
  if (!patch) return cloneComposerDraft(prev);
  const next = cloneComposerDraft(prev);

  let workingPositive = typeof patch.positive === 'string' ? patch.positive : next.extraTags;

  if (Array.isArray(patch.removeTags) && patch.removeTags.length > 0) {
    const removeSet = new Set(patch.removeTags.map((t) => tagKey(t)).filter(Boolean));
    if (removeSet.size > 0) {
      const parsed = parsePrompt(workingPositive);
      const kept = parsed.filter((item) => !removeSet.has(tagKey(item.tag)));
      workingPositive = formatPromptInline(kept);
    }
  }

  if (Array.isArray(patch.addTags) && patch.addTags.length > 0) {
    const parsed = parsePrompt(workingPositive);
    const existingKeys = new Set(parsed.map((item) => tagKey(item.tag)).filter(Boolean));
    const additions: string[] = [];
    for (const rawTag of patch.addTags) {
      const cleaned = rawTag.trim();
      const key = tagKey(cleaned);
      if (!cleaned || !key || existingKeys.has(key)) continue;
      existingKeys.add(key);
      additions.push(cleaned);
    }
    if (additions.length > 0) {
      workingPositive = workingPositive.trim()
        ? `${workingPositive.trim()}, ${additions.join(', ')}`
        : additions.join(', ');
    }
  }

  next.extraTags = workingPositive;
  if (typeof patch.negative === 'string') next.negativeTags = patch.negative;
  if (typeof patch.sceneAtmosphere === 'string') next.sceneAtmosphere = patch.sceneAtmosphere;
  if (typeof patch.sizeKey === 'string' && patch.sizeKey.trim())
    next.sizeKey = patch.sizeKey.trim();
  if (typeof patch.steps === 'number' && Number.isFinite(patch.steps)) {
    next.steps = Math.max(1, Math.min(50, Math.round(patch.steps)));
  }
  if (patch.engine && isSelectableVisualProviderEngine(patch.engine)) {
    next.engine = patch.engine;
  }
  if (patch.parentAssetId !== undefined) next.parentAssetId = patch.parentAssetId;
  if (patch.branchId !== undefined) next.branchId = patch.branchId;
  if (patch.stylePackId !== undefined) next.stylePackId = patch.stylePackId;

  if (Array.isArray(patch.charPointsPatch) && patch.charPointsPatch.length > 0) {
    const baseChars: SpatialCharDraft[] = next.charPoints
      ? next.charPoints.map((c) => ({ ...c }))
      : [
          { id: 'char-1', label: '1', genderTag: '1person', dna: '', outfit: '', x: 0.3, y: 0.5 },
          { id: 'char-2', label: '2', genderTag: '1person', dna: '', outfit: '', x: 0.7, y: 0.5 },
        ];
    for (let i = 0; i < patch.charPointsPatch.length; i++) {
      const charPatch: ComposerCharPointPatch = patch.charPointsPatch[i]!;
      const idx = charPatch.id
        ? baseChars.findIndex((c) => c.id === charPatch.id)
        : i < baseChars.length
          ? i
          : -1;
      if (idx >= 0) {
        const curr = baseChars[idx]!;
        baseChars[idx] = {
          ...curr,
          ...(typeof charPatch.label === 'string' ? { label: charPatch.label } : {}),
          ...(charPatch.genderTag ? { genderTag: charPatch.genderTag } : {}),
          ...(typeof charPatch.dna === 'string' ? { dna: charPatch.dna } : {}),
          ...(typeof charPatch.outfit === 'string' ? { outfit: charPatch.outfit } : {}),
          ...(typeof charPatch.x === 'number' && Number.isFinite(charPatch.x)
            ? { x: Math.max(0, Math.min(1, charPatch.x)) }
            : {}),
          ...(typeof charPatch.y === 'number' && Number.isFinite(charPatch.y)
            ? { y: Math.max(0, Math.min(1, charPatch.y)) }
            : {}),
        };
      } else if (baseChars.length < 6) {
        const newIdx = baseChars.length + 1;
        baseChars.push({
          id: charPatch.id || `char-${newIdx}`,
          label: charPatch.label || `${newIdx}`,
          genderTag: charPatch.genderTag ?? '1person',
          dna: charPatch.dna ?? '',
          outfit: charPatch.outfit ?? '',
          x:
            typeof charPatch.x === 'number' && Number.isFinite(charPatch.x)
              ? Math.max(0, Math.min(1, charPatch.x))
              : 0.5,
          y:
            typeof charPatch.y === 'number' && Number.isFinite(charPatch.y)
              ? Math.max(0, Math.min(1, charPatch.y))
              : 0.5,
        });
      }
    }
    next.charPoints = baseChars;
  }

  return next;
}

export interface CreateComposerTabOptions {
  readonly title?: string;
  readonly cloneFromTabId?: string;
  readonly initialComposer?: Partial<ComposerDraftState>;
  readonly activeNodeId?: string | null;
  readonly previewThumbSrc?: string | null;
  readonly previewThumbRail?: VisualContentRail;
  readonly previewThumbBlurOverride?: 'auto' | 'force_blur' | 'force_clear';
}

interface VisualStudioDraftStoreState {
  draft: VisualStudioProjectDraft | null;
  ensureProjectDraft: (projectPath: string) => VisualStudioProjectDraft;
  patchComposerDraft: (projectPath: string, patch: Partial<ComposerDraftState>) => void;
  createTab: (projectPath: string, options?: CreateComposerTabOptions) => string;
  switchTab: (projectPath: string, tabId: string) => void;
  renameTab: (projectPath: string, tabId: string, title: string) => void;
  closeTab: (projectPath: string, tabId: string) => void;
  setTabMeta: (
    projectPath: string,
    tabId: string,
    meta: {
      activeNodeId?: string | null;
      previewThumbSrc?: string | null;
      previewThumbRail?: VisualContentRail;
      previewThumbBlurOverride?: 'auto' | 'force_blur' | 'force_clear';
    },
  ) => void;
  loadIntoTab: (projectPath: string, payload: LoadIntoComposerTabPayload) => string;
  applyCharacterDnaToActiveTab: (projectPath: string, dnaTags: readonly string[]) => void;
  applyAiDraftPatch: (projectPath: string, event: ComposerAiDraftPatchEvent) => void;
  undoLastAiEdit: (projectPath: string, tabId?: string) => void;
  dismissAiEditNotice: (projectPath: string, tabId?: string) => void;
  patchCoverDraft: (projectPath: string, patch: Partial<CoverStudioDraftState>) => void;
  patchBatchDraft: (projectPath: string, patch: Partial<BatchQueueDraftState>) => void;
  markDraftSaved: (projectPath: string) => void;
  reset: () => void;
}

function resolveKey(projectPath: string): string {
  return canonicalProjectKey(projectPath) ?? projectPath.trim();
}

function nextTabId(tabs: readonly ComposerWorkspaceTab[]): string {
  const used = new Set(tabs.map((t) => t.tabId));
  let seq = tabs.length + 1;
  while (used.has(`tab-${seq}`)) seq += 1;
  return `tab-${seq}`;
}

/** Pure render-safe draft reader (never invokes Zustand `set()` during render). */
export function readProjectVisualDraft(projectPath: string): VisualStudioProjectDraft {
  const key = resolveKey(projectPath);
  const current = useVisualStudioDraftStore.getState().draft;
  if (current && current.projectKey === key) return current;
  return createInitialVisualProjectDraft(key);
}

export const useVisualStudioDraftStore = create<VisualStudioDraftStoreState>((set, get) => ({
  draft: null,

  ensureProjectDraft: (projectPath) => {
    const key = resolveKey(projectPath);
    const current = get().draft;
    if (current && current.projectKey === key) return current;
    const next = createInitialVisualProjectDraft(key);
    set({ draft: next });
    return next;
  },

  patchComposerDraft: (projectPath, patch) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      const now = Date.now();
      let updatedComposer = base.composer;
      const nextTabs = base.tabs.map((tab) => {
        if (tab.tabId !== base.activeTabId) return tab;
        updatedComposer = { ...tab.composer, ...patch };
        return { ...tab, composer: updatedComposer, updatedAt: now };
      });
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          composer: updatedComposer,
          tabs: nextTabs,
        },
      };
    });
  },

  createTab: (projectPath, options) => {
    const key = resolveKey(projectPath);
    let createdId = '';
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      if (base.tabs.length >= MAX_COMPOSER_WORKSPACE_TABS) {
        createdId = base.activeTabId;
        return { draft: base };
      }
      const sourceTab = options?.cloneFromTabId
        ? base.tabs.find((t) => t.tabId === options.cloneFromTabId)
        : undefined;
      const baseComposer = sourceTab
        ? cloneComposerDraft(sourceTab.composer)
        : createInitialComposerDraft();
      const mergedComposer: ComposerDraftState = options?.initialComposer
        ? { ...baseComposer, ...options.initialComposer }
        : baseComposer;
      createdId = nextTabId(base.tabs);
      const newTab: ComposerWorkspaceTab = {
        tabId: createdId,
        title: options?.title?.trim() ?? '',
        composer: mergedComposer,
        activeNodeId: options?.activeNodeId ?? sourceTab?.activeNodeId ?? null,
        previewThumbSrc: options?.previewThumbSrc ?? sourceTab?.previewThumbSrc ?? null,
        previewThumbRail: options?.previewThumbRail ?? sourceTab?.previewThumbRail ?? 'general',
        previewThumbBlurOverride:
          options?.previewThumbBlurOverride ?? sourceTab?.previewThumbBlurOverride ?? 'auto',
        lastAiEdit: null,
        updatedAt: Date.now(),
      };
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          composer: mergedComposer,
          tabs: [...base.tabs, newTab],
          activeTabId: createdId,
        },
      };
    });
    return createdId;
  },

  switchTab: (projectPath, tabId) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      const target = base.tabs.find((t) => t.tabId === tabId);
      if (!target || target.tabId === base.activeTabId) return state;
      return {
        draft: {
          ...base,
          activeTabId: target.tabId,
          composer: target.composer,
        },
      };
    });
  },

  renameTab: (projectPath, tabId, title) => {
    const key = resolveKey(projectPath);
    const trimmed = title.trim();
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          tabs: base.tabs.map((tab) =>
            tab.tabId === tabId ? { ...tab, title: trimmed, updatedAt: Date.now() } : tab,
          ),
        },
      };
    });
  },

  closeTab: (projectPath, tabId) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      if (base.tabs.length <= 1) return state;
      const idx = base.tabs.findIndex((t) => t.tabId === tabId);
      if (idx === -1) return state;
      const remaining = base.tabs.filter((t) => t.tabId !== tabId);
      const nextActive =
        base.activeTabId === tabId
          ? remaining[Math.min(idx, remaining.length - 1)]!
          : (remaining.find((t) => t.tabId === base.activeTabId) ?? remaining[0]!);
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          tabs: remaining,
          activeTabId: nextActive.tabId,
          composer: nextActive.composer,
        },
      };
    });
  },

  setTabMeta: (projectPath, tabId, meta) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      let changed = false;
      const nextTabs = base.tabs.map((tab) => {
        if (tab.tabId !== tabId) return tab;
        const nextNodeId = meta.activeNodeId !== undefined ? meta.activeNodeId : tab.activeNodeId;
        const nextThumb =
          meta.previewThumbSrc !== undefined ? meta.previewThumbSrc : tab.previewThumbSrc;
        const nextRail =
          meta.previewThumbRail !== undefined ? meta.previewThumbRail : tab.previewThumbRail;
        const nextBlur =
          meta.previewThumbBlurOverride !== undefined
            ? meta.previewThumbBlurOverride
            : tab.previewThumbBlurOverride;
        if (
          nextNodeId === tab.activeNodeId &&
          nextThumb === tab.previewThumbSrc &&
          nextRail === tab.previewThumbRail &&
          nextBlur === tab.previewThumbBlurOverride
        ) {
          return tab;
        }
        changed = true;
        return {
          ...tab,
          activeNodeId: nextNodeId,
          previewThumbSrc: nextThumb,
          previewThumbRail: nextRail,
          previewThumbBlurOverride: nextBlur,
        };
      });
      if (!changed) return state;
      return { draft: { ...base, tabs: nextTabs } };
    });
  },

  loadIntoTab: (projectPath, payload) => {
    const key = resolveKey(projectPath);
    let targetTabId = '';
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      const now = Date.now();
      const active = getActiveComposerTab(base);
      const defaultExtra = createInitialComposerDraft().extraTags;
      const activeIsUntouched =
        !active.title &&
        !active.activeNodeId &&
        !active.composer.intentText.trim() &&
        !active.composer.negativeTags.trim() &&
        active.composer.extraTags === defaultExtra;

      const patch: Partial<ComposerDraftState> = {
        extraTags: payload.prompt,
        intentText: payload.prompt,
        disabledTagKeys: [],
        promptTab: 'prompt',
        ...(payload.negativePrompt !== undefined ? { negativeTags: payload.negativePrompt } : {}),
        ...(payload.sizeKey ? { sizeKey: payload.sizeKey } : {}),
        ...(typeof payload.steps === 'number' && Number.isFinite(payload.steps)
          ? { steps: Math.max(1, Math.min(50, Math.round(payload.steps))) }
          : {}),
        ...(payload.engine && isSelectableVisualProviderEngine(payload.engine)
          ? { engine: payload.engine }
          : {}),
        ...(payload.parentAssetId !== undefined ? { parentAssetId: payload.parentAssetId } : {}),
        ...(payload.branchId !== undefined ? { branchId: payload.branchId } : {}),
        ...(payload.stylePackId !== undefined ? { stylePackId: payload.stylePackId } : {}),
      };

      const shouldCreateNew =
        (payload.openNewTab === true || !activeIsUntouched) &&
        base.tabs.length < MAX_COMPOSER_WORKSPACE_TABS;

      if (shouldCreateNew) {
        const createdId = nextTabId(base.tabs);
        targetTabId = createdId;
        const freshComposer: ComposerDraftState = {
          ...createInitialComposerDraft(),
          ...patch,
        };
        const newTab: ComposerWorkspaceTab = {
          tabId: createdId,
          title: payload.title?.trim() ?? '',
          composer: freshComposer,
          activeNodeId: payload.parentAssetId ?? null,
          previewThumbSrc: null,
          lastAiEdit: null,
          updatedAt: now,
        };
        return {
          draft: {
            ...base,
            revision: base.revision + 1,
            dirty: true,
            tabs: [...base.tabs, newTab],
            activeTabId: createdId,
            composer: freshComposer,
          },
        };
      }

      targetTabId = active.tabId;
      const updatedComposer: ComposerDraftState = {
        ...active.composer,
        ...patch,
      };
      const nextTabs = base.tabs.map((tab) =>
        tab.tabId === active.tabId
          ? {
              ...tab,
              ...(payload.title?.trim() ? { title: payload.title.trim() } : {}),
              composer: updatedComposer,
              updatedAt: now,
            }
          : tab,
      );
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          tabs: nextTabs,
          composer: updatedComposer,
        },
      };
    });
    return targetTabId;
  },

  applyCharacterDnaToActiveTab: (projectPath, dnaTags) => {
    const cleaned = dnaTags.map((t) => t.trim()).filter(Boolean);
    if (cleaned.length === 0) return;
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      const active = getActiveComposerTab(base);
      const baseChars: SpatialCharDraft[] = active.composer.charPoints
        ? active.composer.charPoints.map((c) => ({ ...c }))
        : [
            { id: 'char-1', label: '1', genderTag: '1person', dna: '', outfit: '', x: 0.3, y: 0.5 },
            { id: 'char-2', label: '2', genderTag: '1person', dna: '', outfit: '', x: 0.7, y: 0.5 },
          ];
      const activeId = active.composer.activeCharId || baseChars[0]!.id;
      const nextChars = baseChars.map((ch) => {
        if (ch.id !== activeId) return ch;
        const existing = ch.dna
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean);
        const seen = new Set(existing.map((s) => tagKey(s)));
        const merged = [...existing];
        for (const tag of cleaned) {
          const k = tagKey(tag);
          if (!k || seen.has(k)) continue;
          seen.add(k);
          merged.push(tag);
        }
        return { ...ch, dna: merged.join(', ') };
      });
      const updatedComposer: ComposerDraftState = {
        ...active.composer,
        charPoints: nextChars,
        promptTab: 'prompt',
      };
      const now = Date.now();
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          composer: updatedComposer,
          tabs: base.tabs.map((tab) =>
            tab.tabId === active.tabId
              ? { ...tab, composer: updatedComposer, updatedAt: now }
              : tab,
          ),
        },
      };
    });
  },

  applyAiDraftPatch: (projectPath, event) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      const action = event.action ?? 'patch';
      const now = event.appliedAt ?? Date.now();

      if (action === 'switch_tab' && event.targetTabId) {
        const target = base.tabs.find((t) => t.tabId === event.targetTabId);
        if (!target) return state;
        return {
          draft: {
            ...base,
            activeTabId: target.tabId,
            composer: target.composer,
          },
        };
      }

      if (action === 'create_tab') {
        if (base.tabs.length >= MAX_COMPOSER_WORKSPACE_TABS) return state;
        const sourceTab =
          (event.targetTabId ? base.tabs.find((t) => t.tabId === event.targetTabId) : null) ??
          getActiveComposerTab(base);
        const previousComposer = cloneComposerDraft(sourceTab.composer);
        const nextComposer = applyPatchFieldsToComposer(previousComposer, event.patch);
        const preferredId =
          event.targetTabId && !base.tabs.some((t) => t.tabId === event.targetTabId)
            ? event.targetTabId
            : nextTabId(base.tabs);
        const created: ComposerWorkspaceTab = {
          tabId: preferredId,
          title: event.title?.trim() ?? '',
          composer: nextComposer,
          activeNodeId: sourceTab.activeNodeId,
          previewThumbSrc: sourceTab.previewThumbSrc,
          previewThumbRail: sourceTab.previewThumbRail ?? 'general',
          previewThumbBlurOverride: sourceTab.previewThumbBlurOverride ?? 'auto',
          lastAiEdit: {
            patchId: event.patchId,
            summary: event.summary,
            previousComposer,
            appliedAt: now,
          },
          updatedAt: now,
        };
        return {
          draft: {
            ...base,
            revision: base.revision + 1,
            dirty: true,
            tabs: [...base.tabs, created],
            activeTabId: preferredId,
            composer: nextComposer,
          },
        };
      }

      const targetId =
        event.targetTabId && base.tabs.some((t) => t.tabId === event.targetTabId)
          ? event.targetTabId
          : base.activeTabId;
      let nextActiveComposer = base.composer;
      const nextTabs = base.tabs.map((tab) => {
        if (tab.tabId !== targetId) return tab;
        const previousComposer = cloneComposerDraft(tab.composer);
        const updatedComposer = applyPatchFieldsToComposer(previousComposer, event.patch);
        if (tab.tabId === base.activeTabId) {
          nextActiveComposer = updatedComposer;
        }
        return {
          ...tab,
          ...(event.title?.trim() ? { title: event.title.trim() } : {}),
          composer: updatedComposer,
          lastAiEdit: {
            patchId: event.patchId,
            summary: event.summary,
            previousComposer,
            appliedAt: now,
          },
          updatedAt: now,
        };
      });
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          tabs: nextTabs,
          composer: nextActiveComposer,
        },
      };
    });
  },

  undoLastAiEdit: (projectPath, tabId) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      const targetId = tabId ?? base.activeTabId;
      let nextActiveComposer = base.composer;
      let changed = false;
      const nextTabs = base.tabs.map((tab) => {
        if (tab.tabId !== targetId || !tab.lastAiEdit) return tab;
        changed = true;
        const restored = cloneComposerDraft(tab.lastAiEdit.previousComposer);
        if (tab.tabId === base.activeTabId) nextActiveComposer = restored;
        return { ...tab, composer: restored, lastAiEdit: null, updatedAt: Date.now() };
      });
      if (!changed) return state;
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          tabs: nextTabs,
          composer: nextActiveComposer,
        },
      };
    });
  },

  dismissAiEditNotice: (projectPath, tabId) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      const targetId = tabId ?? base.activeTabId;
      const nextTabs = base.tabs.map((tab) =>
        tab.tabId === targetId && tab.lastAiEdit ? { ...tab, lastAiEdit: null } : tab,
      );
      return { draft: { ...base, tabs: nextTabs } };
    });
  },

  patchCoverDraft: (projectPath, patch) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          cover: { ...base.cover, ...patch },
        },
      };
    });
  },

  patchBatchDraft: (projectPath, patch) => {
    const key = resolveKey(projectPath);
    set((state) => {
      const base =
        state.draft && state.draft.projectKey === key
          ? state.draft
          : createInitialVisualProjectDraft(key);
      return {
        draft: {
          ...base,
          revision: base.revision + 1,
          dirty: true,
          batch: { ...base.batch, ...patch },
        },
      };
    });
  },

  markDraftSaved: (projectPath) => {
    const key = resolveKey(projectPath);
    set((state) => {
      if (!state.draft || state.draft.projectKey !== key) return state;
      return { draft: { ...state.draft, dirty: false } };
    });
  },

  reset: () => set({ draft: null }),
}));

registerProjectReset(() => {
  useVisualStudioDraftStore.getState().reset();
});
