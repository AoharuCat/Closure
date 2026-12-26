import { resolveSceneLocationIds } from '@closure/shared-contracts/renderer';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { getDesktopBridge } from '../../shared/api/callDesktop';
import { LocationRegular, MapRegular } from '@fluentui/react-icons';
import {
  EPISODE_BATCH_CORE_DIMENSIONS,
  episodeBatchReviewReportSchema,
  normalizeUnitPhase,
  PAYOFF_SETTLEMENT_VOCAB,
  PROMISE_CATEGORY_VOCAB,
  promiseRegistrySchema,
  resolveEpisodeUnitRef,
  summarizeEpisodeBatchBadges,
  TWIST_MECHANISM_VOCAB,
  type EpisodeBatchDimensionStatus,
  type EpisodeBatchFindingSeverity,
  type EpisodeBatchRangePreset,
  type EpisodeBatchReviewDimension,
  type EpisodeBatchReviewReport,
  type EpisodeBatchReviewRequest,
  type EpisodeBatchSuggestedPatch,
  type EpisodeOutline,
  type EpisodeUnitPhase,
  type PromiseEntry,
  type SpatialTransitionMode,
  type StoryUnit,
} from '@closure/shared-contracts';
import { findFirstSceneIdForChapter, type EpisodeUpdatePatch } from '../editor/outlinePanelModel';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../../shared/store/storage';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { SpringCollapse } from '../../shared/components/motion';
import { VirtualList } from '../../shared/components/VirtualList';
import { randomUUID } from '../../shared/util/id';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import { OutlineHint } from './OutlineSectionHeading';
import { resolveOutlineLocationInfo, type OutlineAssetCardLite } from './StoryUnitsSection';
import {
  clearPersistedEpisodePrecheck,
  getCachedEpisodePrecheck,
  loadPersistedEpisodePrecheck,
  savePersistedEpisodePrecheck,
} from './episodePrecheckPersistence';
import { findChapterForEpisode, openOrCreateChapterForEpisode } from './episodeWritingBridge';
import './outlineMirrorPrecheck.css';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Editable text fields for inline episode draft (author-editable, debounced save). */
type EpisodeDraft = {
  title: string;
  purpose: string;
  summary: string;
  core_event: string;
  hook: string;
};
const EMPTY_DRAFT: EpisodeDraft = { title: '', purpose: '', summary: '', core_event: '', hook: '' };

const EDITABLE_PATCH_FIELDS = new Set<keyof EpisodeDraft>([
  'title',
  'purpose',
  'summary',
  'core_event',
  'hook',
]);

const EPISODE_DEBOUNCE_MS = 500;

/** 集纲状态 → i18n 键（schema 封闭枚举，map 保证缺键即编译错）。徽章 data-status 分色。 */
const EPISODE_STATUS_KEYS = {
  planned: 'outline.episodeStatusPlanned',
  drafted: 'outline.episodeStatusDrafted',
  revised: 'outline.episodeStatusRevised',
  locked: 'outline.episodeStatusLocked',
} as const;

const PRECHECK_RANGE_OPTIONS: ReadonlyArray<Exclude<EpisodeBatchRangePreset, 'custom_range'>> = [
  'first_5',
  'first_10',
  'first_15',
  'current_phase_all',
];

const UNIT_PHASE_OPTIONS: readonly EpisodeUnitPhase[] = ['setup', 'escalate', 'climax', 'harvest'];
const SPATIAL_TRANSITION_MODES: readonly SpatialTransitionMode[] = [
  'continuous',
  'montage_skip',
  'hard_cut',
  'flashback',
  'freeform_override',
];

const epLocationDraftListeners = new Set<() => void>();

export function subscribeEpisodeLocationDrafts(listener: () => void): () => void {
  epLocationDraftListeners.add(listener);
  return () => {
    epLocationDraftListeners.delete(listener);
  };
}

function readEpisodeLocationDraftMap(projectPath: string | null): Record<string, string> {
  if (!projectPath) return {};
  try {
    const raw = readTypedStorage(STORAGE_KEYS.outlineEpisodeLocationRefs(projectPath));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function writeEpisodeLocationDraft(
  projectPath: string | null,
  episodeId: string,
  locationRef: string | null,
): void {
  if (!projectPath) return;
  const map = readEpisodeLocationDraftMap(projectPath);
  if (locationRef && locationRef.trim()) {
    map[episodeId] = locationRef.trim();
  } else {
    delete map[episodeId];
  }
  writeTypedStorage(STORAGE_KEYS.outlineEpisodeLocationRefs(projectPath), JSON.stringify(map));
  for (const listener of epLocationDraftListeners) {
    listener();
  }
}

function readSceneNodeLocationRefs(sceneGraph: unknown, sceneId: string | null): string[] {
  if (!sceneId || !sceneGraph || typeof sceneGraph !== 'object') return [];
  const nodes = (sceneGraph as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return [];
  const found = nodes.find((n): n is Record<string, unknown> =>
    Boolean(n && typeof n === 'object' && (n as { id?: unknown }).id === sceneId),
  );
  return found ? resolveSceneLocationIds(found) : [];
}

/** 读取单章当前生效的地点引用（优先同章首场景 locationIds/location_refs，回退项目级大纲草稿）。 */
export function getEffectiveEpisodeLocationRef(
  episode: Pick<EpisodeOutline, 'id' | 'index'>,
  sceneGraph: unknown,
  projectPath: string | null,
  episodes?: readonly EpisodeOutline[],
): string | null {
  const sceneId = findFirstSceneIdForChapter(sceneGraph, episode.index, episodes);
  const sceneRefs = readSceneNodeLocationRefs(sceneGraph, sceneId);
  if (sceneRefs.length > 0) return sceneRefs[0]!;
  const draftMap = readEpisodeLocationDraftMap(projectPath);
  return draftMap[episode.id] ?? null;
}

/** Episode location anchor chip (outside .outline-ep-form). */
export function EpisodeLocationChip({
  episode,
  projectPath,
  locked,
  testId,
  t,
}: {
  episode: EpisodeOutline;
  projectPath: string | null;
  locked: boolean;
  testId?: string;
  t: Translate;
}) {
  const sceneGraph = useAppStore((s) => s.creativeFields.scene_graph);
  const sceneGraphCommitted = useAppStore((s) => s.sceneGraphCommitted);
  const episodeOutlines = useAppStore(
    (s) => s.creativeFields.episode_outlines as readonly EpisodeOutline[] | undefined,
  );
  const sceneGraphLocked = useAppStore((s) => Boolean(s.fieldMetadata.scene_graph?.locked));
  const assetCards = useAppStore(
    (s) => s.creativeFields.asset_cards as ReadonlyArray<OutlineAssetCardLite> | undefined,
  );
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const saveSceneGraph = useAppStore((s) => s.saveSceneGraph);
  const [open, setOpen] = useState(false);
  const [customDraft, setCustomDraft] = useState('');
  const [, setDraftTick] = useState(0);
  useEffect(() => subscribeEpisodeLocationDrafts(() => setDraftTick((n) => n + 1)), []);
  const matchedSceneId = useMemo(
    () => findFirstSceneIdForChapter(sceneGraph, episode.index, episodeOutlines),
    [sceneGraph, episode.index, episodeOutlines],
  );
  const currentRef = getEffectiveEpisodeLocationRef(
    episode,
    sceneGraph,
    projectPath,
    episodeOutlines,
  );
  const resolved = useMemo(
    () => (currentRef ? resolveOutlineLocationInfo(currentRef, assetCards, atlasSnapshot) : null),
    [currentRef, assetCards, atlasSnapshot],
  );

  const locationOptions = useMemo(() => {
    const out: Array<{ value: string; label: string }> = [];
    const seen = new Set<string>();
    for (const card of assetCards ?? []) {
      if (card.type !== 'location' || !card.id || seen.has(card.id)) continue;
      seen.add(card.id);
      out.push({ value: card.id, label: card.name?.trim() || card.id });
    }
    for (const binding of atlasSnapshot?.locationBindings ?? []) {
      const value = binding.locationId || binding.objectId;
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push({ value, label: binding.title || value });
    }
    return out;
  }, [assetCards, atlasSnapshot]);

  const persistLocationRef = (nextRef: string | null) => {
    if (locked) return;
    const clean = nextRef?.trim() || null;
    writeEpisodeLocationDraft(projectPath, episode.id, clean);
    const baseGraph = sceneGraphCommitted?.graph ?? sceneGraph;
    if (matchedSceneId && !sceneGraphLocked && baseGraph && typeof baseGraph === 'object') {
      const sg = baseGraph as { nodes?: unknown[]; [key: string]: unknown };
      if (Array.isArray(sg.nodes)) {
        const nextNodes = sg.nodes.map((node) => {
          if (!node || typeof node !== 'object' || (node as { id?: unknown }).id !== matchedSceneId)
            return node;
          const copy = { ...(node as Record<string, unknown>) };
          if (clean) {
            copy.locationIds = [clean];
            copy.location_refs = [clean];
          } else {
            delete copy.locationIds;
            delete copy.location_refs;
          }
          return copy;
        });
        void saveSceneGraph({ ...sg, nodes: nextNodes } as Parameters<typeof saveSceneGraph>[0]);
      }
    }
    setCustomDraft('');
    setOpen(false);
  };

  const handleOpenAtlas = () => {
    if (!projectPath || !resolved) return;
    const origin = {
      page: 'outline' as const,
      label: episode.title || episode.id,
      contextId: episode.id,
    };
    if (resolved.objectId) {
      focusWorldMap(
        projectPath,
        {
          kind: 'object',
          objectId: resolved.objectId,
          ...(resolved.mapId ? { mapId: resolved.mapId } : {}),
        },
        { returnOrigin: origin },
      );
    } else if (resolved.assetCardId) {
      focusWorldMap(
        projectPath,
        { kind: 'location-card', assetCardId: resolved.assetCardId },
        { returnOrigin: origin },
      );
    } else if (matchedSceneId) {
      focusWorldMap(
        projectPath,
        { kind: 'scene', actualsceneId: matchedSceneId },
        { returnOrigin: origin },
      );
    } else {
      focusWorldMap(projectPath, { kind: 'time-slice' }, { returnOrigin: origin });
    }
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning="below-start"
      withArrow
    >
      <PopoverTrigger disableButtonEnhancement>
        <button
          type="button"
          className={`outline-ep-location-chip${resolved ? ' has-location' : ''}`}
          disabled={locked && !resolved}
          data-testid={testId ?? `ep-location-chip-${episode.id}`}
          title={
            resolved
              ? `${t('outlinePage.spatial.epLocationPopoverTitle')}：${resolved.label}`
              : t('outlinePage.spatial.epLocationTagEmpty')
          }
        >
          <LocationRegular className="outline-ep-location-chip__icon" aria-hidden="true" />
          <span className="outline-ep-location-chip__label">
            {resolved ? resolved.label : t('outlinePage.spatial.epLocationTagEmpty')}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverSurface
        className="closure-acrylic outline-ep-location-popover"
        data-testid={`ep-location-popover-${episode.id}`}
      >
        <div className="outline-phase-spatial-head">
          <span className="outline-ep-location-popover__title">
            {t('outlinePage.spatial.epLocationPopoverTitle')}
          </span>
          {resolved && !resolved.isMapped && (
            <Badge appearance="tint" color="informative" size="small">
              {t('outlinePage.spatial.epLocationPendingMapBadge')}
            </Badge>
          )}
        </div>

        {!locked && (
          <>
            <Select
              size="small"
              aria-label={t('outlinePage.spatial.epLocationSelectLabel')}
              data-testid={`ep-location-select-${episode.id}`}
              value={locationOptions.some((o) => o.value === currentRef) ? (currentRef ?? '') : ''}
              onChange={(e) => {
                if (e.target.value) persistLocationRef(e.target.value);
              }}
            >
              <option value="">{t('outlinePage.spatial.epLocationSelectLabel')}</option>
              {locationOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>

            <div className="outline-ep-location-popover__custom">
              <Input
                size="small"
                value={customDraft}
                placeholder={t('outlinePage.spatial.epLocationCustomPlaceholder')}
                aria-label={t('outlinePage.spatial.epLocationCustomPlaceholder')}
                data-testid={`ep-location-custom-input-${episode.id}`}
                onChange={(e) => setCustomDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && customDraft.trim()) {
                    e.preventDefault();
                    persistLocationRef(customDraft);
                  }
                }}
              />
              <Button
                size="small"
                appearance="secondary"
                disabled={!customDraft.trim()}
                data-testid={`ep-location-custom-add-${episode.id}`}
                onClick={() => persistLocationRef(customDraft)}
              >
                {t('outlinePage.spatial.epLocationCustomAddBtn')}
              </Button>
            </div>
          </>
        )}

        <div className="outline-ep-location-popover__foot">
          {resolved && !locked ? (
            <Button
              size="small"
              appearance="subtle"
              data-testid={`ep-location-clear-${episode.id}`}
              onClick={() => persistLocationRef(null)}
            >
              {t('outlinePage.spatial.epLocationClearBtn')}
            </Button>
          ) : (
            <span />
          )}
          {resolved && projectPath && (
            <Button
              size="small"
              appearance="subtle"
              icon={<MapRegular />}
              data-testid={`ep-location-atlas-btn-${episode.id}`}
              onClick={handleOpenAtlas}
            >
              {t('outlinePage.spatial.epLocationOpenAtlasBtn')}
            </Button>
          )}
        </div>
      </PopoverSurface>
    </Popover>
  );
}

export const EXPECTATION_ANCHOR_ITEMS = [
  {
    value: '被迫压力钩',
    i18nKey: 'outlinePage.storyUnits.anchor_forced_pressure',
    promiseCategory: 'countdown_crisis',
  },
  {
    value: '排行贪欲钩',
    i18nKey: 'outlinePage.storyUnits.anchor_ranking_greed',
    promiseCategory: 'ranking_milestone',
  },
  {
    value: '人物情感钩',
    i18nKey: 'outlinePage.storyUnits.anchor_character_bond',
    promiseCategory: 'revenge_debt',
  },
  {
    value: '人前显圣钩',
    i18nKey: 'outlinePage.storyUnits.anchor_public_awe',
    promiseCategory: 'power_showcase',
  },
  {
    value: '全村希望钩',
    i18nKey: 'outlinePage.storyUnits.anchor_last_hope',
    promiseCategory: 'countdown_crisis',
  },
  {
    value: '解决能力钩',
    i18nKey: 'outlinePage.storyUnits.anchor_means_quest',
    promiseCategory: 'setup_payoff',
  },
  {
    value: '外挂神器钩',
    i18nKey: 'outlinePage.storyUnits.anchor_cheat_debut',
    promiseCategory: 'power_showcase',
  },
  {
    value: '未知悬疑钩',
    i18nKey: 'outlinePage.storyUnits.anchor_mystery_threat',
    promiseCategory: 'prophecy',
  },
  {
    value: '方法掌控钩',
    i18nKey: 'outlinePage.storyUnits.anchor_mastermind_plan',
    promiseCategory: 'setup_payoff',
  },
  {
    value: '信息前置钩',
    i18nKey: 'outlinePage.storyUnits.anchor_forewarned_crisis',
    promiseCategory: 'countdown_crisis',
  },
  {
    value: '信息预期钩',
    i18nKey: 'outlinePage.storyUnits.anchor_collision_irony',
    promiseCategory: 'mirror',
  },
] as const;

export const PROMISE_ANCHOR_REF_PREFIX = 'promise:';

const EXPECTATION_ANCHOR_VALUE_SET: ReadonlySet<string> = new Set(
  EXPECTATION_ANCHOR_ITEMS.map((item) => item.value),
);

const PROMISE_CATEGORY_GLOSS: ReadonlyMap<string, string> = new Map(
  PROMISE_CATEGORY_VOCAB.map((item) => [item.value, item.gloss]),
);

/** Resolve effective expectation anchor refs (preferring expectation_anchor_refs + legacy enum migration). */
export function resolveEpisodeExpectationAnchors(
  ep: Pick<EpisodeOutline, 'expectation_anchor_refs' | 'foreshadowing'>,
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const ref of ep.expectation_anchor_refs ?? []) {
    if (typeof ref === 'string' && ref.length > 0 && !seen.has(ref)) {
      seen.add(ref);
      merged.push(ref);
    }
  }
  for (const legacy of ep.foreshadowing ?? []) {
    if (
      typeof legacy === 'string' &&
      EXPECTATION_ANCHOR_VALUE_SET.has(legacy) &&
      !seen.has(legacy)
    ) {
      seen.add(legacy);
      merged.push(legacy);
    }
  }
  return merged;
}

/** Toggle expectation anchor ref on expectation_anchor_refs while stripping legacy enums from foreshadowing. */
export function buildExpectationAnchorPatch(
  ep: Pick<EpisodeOutline, 'expectation_anchor_refs' | 'foreshadowing'>,
  refValue: string,
): Pick<EpisodeUpdatePatch, 'expectation_anchor_refs' | 'foreshadowing'> {
  const currentRefs = resolveEpisodeExpectationAnchors(ep);
  const nextRefs = currentRefs.includes(refValue)
    ? currentRefs.filter((x) => x !== refValue)
    : [...currentRefs, refValue];

  const rawForeshadowing = ep.foreshadowing ?? [];
  const hasLegacyAnchorInForeshadowing = rawForeshadowing.some((x) =>
    EXPECTATION_ANCHOR_VALUE_SET.has(x),
  );
  if (!hasLegacyAnchorInForeshadowing) {
    return { expectation_anchor_refs: nextRefs };
  }
  return {
    expectation_anchor_refs: nextRefs,
    foreshadowing: rawForeshadowing.filter((x) => !EXPECTATION_ANCHOR_VALUE_SET.has(x)),
  };
}

function sliceEpisodesByRange(
  episodes: readonly EpisodeOutline[],
  preset: Exclude<EpisodeBatchRangePreset, 'custom_range'>,
): EpisodeOutline[] {
  if (preset === 'first_5') return episodes.slice(0, 5);
  if (preset === 'first_10') return episodes.slice(0, 10);
  if (preset === 'first_15') return episodes.slice(0, 15);
  return [...episodes];
}

function isEditablePatchField(field: string): field is keyof EpisodeDraft {
  return EDITABLE_PATCH_FIELDS.has(field as keyof EpisodeDraft);
}

type BatchIpcOutcome =
  | { kind: 'report'; report: EpisodeBatchReviewReport }
  | { kind: 'error'; message: string }
  | { kind: 'unavailable' };

async function invokeEpisodeBatchPrecheckIpc(
  projectPath: string | null,
  request: EpisodeBatchReviewRequest,
): Promise<BatchIpcOutcome> {
  if (typeof window === 'undefined') return { kind: 'unavailable' };
  const desktop = getDesktopBridge() as unknown as Record<string, unknown> | undefined;
  if (!desktop) return { kind: 'unavailable' };
  const settingBridge = desktop.setting as Record<string, unknown> | undefined;
  const parseEnvelope = (raw: unknown): BatchIpcOutcome => {
    if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      if (obj.ok === false) {
        return {
          kind: 'error',
          message: typeof obj.error === 'string' ? obj.error : 'Batch precheck failed',
        };
      }
      const candidate = 'report' in obj ? obj.report : 'data' in obj ? obj.data : raw;
      const parsed = episodeBatchReviewReportSchema.safeParse(candidate);
      if (parsed.success) return { kind: 'report', report: parsed.data };
    }
    const direct = episodeBatchReviewReportSchema.safeParse(raw);
    if (direct.success) return { kind: 'report', report: direct.data };
    return { kind: 'error', message: 'Invalid batch precheck report payload' };
  };

  try {
    if (typeof settingBridge?.runEpisodeBatchReview === 'function') {
      const raw = await (
        settingBridge.runEpisodeBatchReview as (
          p: string,
          req: EpisodeBatchReviewRequest,
        ) => Promise<unknown>
      )(projectPath ?? '', request);
      return parseEnvelope(raw);
    }
  } catch (err) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  return { kind: 'unavailable' };
}

export type PhaseEpisodesProps = {
  phaseId: string;
  phaseTitle: string;
  episodes: EpisodeOutline[];
  /** 详情栏开始退场：立刻冲刷挂起的表单输入（不等动画结束）。 */
  closing: boolean;
  aiDisabled: boolean;
  episodesLocked: boolean;
  onUpdateEpisode: (episodeId: string, patch: EpisodeUpdatePatch) => void;
  onAddEpisode: (phaseId: string) => void;
  onRemoveEpisode: (episode: EpisodeOutline) => void;
  onRefineEpisodes: (phaseTitle: string) => void;
  /** 「查看对应结构」：canResolve 如实判该章有无场景可定位（无 → 禁用 + 说明）。 */
  episodeStructure: {
    canResolve: (ep: EpisodeOutline) => boolean;
    onView: (ep: EpisodeOutline) => void;
  };
  onDiscussEpisode: (ep: EpisodeOutline) => void;
  /** 可选显式项目路径与工作台发送覆写（未传时自动读取 appStore）。 */
  projectPath?: string | null;
  onSendWorkbenchPrecheck?: (prompt: string) => void;
  initialPrecheckReport?: EpisodeBatchReviewReport | null;
  storyUnits?: readonly StoryUnit[];
  isSkeletonMode?: boolean;
  outlineLocked?: boolean;
  onChangeStoryUnits?: (nextUnits: StoryUnit[]) => void;
  t: Translate;
};

/** Episode list tab in outline detail pane (batch precheck bar + inline episode form). */
export function PhaseEpisodes({
  phaseId,
  phaseTitle,
  episodes,
  closing,
  aiDisabled,
  episodesLocked,
  onUpdateEpisode,
  onAddEpisode,
  onRemoveEpisode,
  onRefineEpisodes,
  episodeStructure,
  onDiscussEpisode,
  projectPath,
  onSendWorkbenchPrecheck,
  initialPrecheckReport = null,
  storyUnits = [],
  isSkeletonMode = false,
  outlineLocked = false,
  onChangeStoryUnits,
  t,
}: PhaseEpisodesProps) {
  const baseId = useId();
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const storeSendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const rawPromiseRegistry = useAppStore((s) => s.creativeFields.promise_registry);
  const resolvedProjectPath = projectPath !== undefined ? projectPath : storeProjectPath;

  const openPromises = useMemo<PromiseEntry[]>(() => {
    const parsed = promiseRegistrySchema.safeParse(rawPromiseRegistry);
    if (!parsed.success) return [];
    return parsed.data.promises.filter((p) => p.status === 'open');
  }, [rawPromiseRegistry]);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EpisodeDraft>(EMPTY_DRAFT);
  const [selectedUnitFilter, setSelectedUnitFilter] = useState<string>('all');
  const [craftPanelOpenIds, setCraftPanelOpenIds] = useState<Record<string, boolean>>({});
  const episodeDirtyRef = useRef(false);
  const episodeDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const initialCachedPrecheck =
    initialPrecheckReport !== null ? null : getCachedEpisodePrecheck(resolvedProjectPath, phaseId);
  const [rangePreset, setRangePreset] = useState<Exclude<EpisodeBatchRangePreset, 'custom_range'>>(
    (initialCachedPrecheck?.rangePreset as
      | Exclude<EpisodeBatchRangePreset, 'custom_range'>
      | undefined) ?? 'first_10',
  );
  const [precheckRunning, setPrecheckRunning] = useState(false);
  const [report, setReport] = useState<EpisodeBatchReviewReport | null>(
    initialPrecheckReport ?? initialCachedPrecheck?.report ?? null,
  );
  const [reportUpdatedAtMs, setReportUpdatedAtMs] = useState<number | null>(
    initialPrecheckReport ? Date.now() : (initialCachedPrecheck?.updatedAtMs ?? null),
  );
  const [precheckError, setPrecheckError] = useState<string | null>(null);
  const [dispatchedCount, setDispatchedCount] = useState<number | null>(null);
  const [focusedEpisodeId, setFocusedEpisodeId] = useState<string | null>(null);
  const precheckLoadSeqRef = useRef(0);

  useEffect(() => {
    setPrecheckError(null);
    setDispatchedCount(null);
    setFocusedEpisodeId(null);
    setCraftPanelOpenIds({});
    setSelectedUnitFilter('all');
    const seq = ++precheckLoadSeqRef.current;
    if (initialPrecheckReport !== null) {
      setReport(initialPrecheckReport);
      setReportUpdatedAtMs(Date.now());
      return;
    }
    const syncCached = getCachedEpisodePrecheck(resolvedProjectPath, phaseId);
    setReport(syncCached?.report ?? null);
    setReportUpdatedAtMs(syncCached?.updatedAtMs ?? null);
    if (!resolvedProjectPath || !phaseId) return;
    void loadPersistedEpisodePrecheck(resolvedProjectPath, phaseId).then((loaded) => {
      if (precheckLoadSeqRef.current !== seq || !loaded) return;
      setReport(loaded.report);
      setReportUpdatedAtMs(loaded.updatedAtMs);
      if (
        loaded.rangePreset === 'first_5' ||
        loaded.rangePreset === 'first_10' ||
        loaded.rangePreset === 'first_15' ||
        loaded.rangePreset === 'current_phase_all'
      ) {
        setRangePreset(loaded.rangePreset);
      }
    });
  }, [initialPrecheckReport, resolvedProjectPath, phaseId]);

  const episodeEditRef = useRef<{ id: string; patch: EpisodeUpdatePatch } | null>(null);
  episodeEditRef.current = editingId
    ? {
        id: editingId,
        patch: {
          ...(draft.title.trim() ? { title: draft.title } : {}),
          purpose: draft.purpose,
          summary: draft.summary,
          core_event: draft.core_event,
          hook: draft.hook,
        },
      }
    : null;

  const flushEpisodeEdit = () => {
    if (!episodeDirtyRef.current) return;
    episodeDirtyRef.current = false;
    const entry = episodeEditRef.current;
    if (entry) onUpdateEpisode(entry.id, entry.patch);
  };
  const flushEpisodeRef = useRef(flushEpisodeEdit);
  flushEpisodeRef.current = flushEpisodeEdit;

  const cancelEpisodeTimer = () => {
    if (episodeDebounceRef.current) {
      clearTimeout(episodeDebounceRef.current);
      episodeDebounceRef.current = undefined;
    }
  };

  useEffect(
    () => () => {
      cancelEpisodeTimer();
      flushEpisodeRef.current();
    },
    [],
  );

  // 详情栏退场开始即冲刷（退场期间根元素 inert，用户已无法继续输入）。
  useEffect(() => {
    if (!closing) return;
    cancelEpisodeTimer();
    flushEpisodeRef.current();
  }, [closing]);

  const openEpisodeEdit = (ep: EpisodeOutline) => {
    cancelEpisodeTimer();
    flushEpisodeRef.current();
    setEditingId(ep.id);
    // Wave 8 P0-10a：打开单章编辑时工艺卡默认折叠（Tier 0 直写心流），由作者按需主动点开。
    setCraftPanelOpenIds((prev) => (prev[ep.id] ? { ...prev, [ep.id]: false } : prev));
    setDraft({
      title: ep.title ?? '',
      purpose: ep.purpose ?? '',
      summary: ep.summary ?? '',
      core_event: ep.core_event ?? '',
      hook: ep.hook ?? '',
    });
    episodeDirtyRef.current = false;
  };

  const closeEpisodeEdit = () => {
    // 收起前冲刷（editingId 置 null 后 episodeEditRef 变 null，晚到的 timer 会丢写）。
    cancelEpisodeTimer();
    flushEpisodeRef.current();
    if (editingId) {
      const closingId = editingId;
      setCraftPanelOpenIds((prev) => (prev[closingId] ? { ...prev, [closingId]: false } : prev));
    }
    setEditingId(null);
  };

  const handleEpisodeField = (key: keyof EpisodeDraft, value: string) => {
    episodeDirtyRef.current = true;
    setDraft((prev) => ({ ...prev, [key]: value }));
    cancelEpisodeTimer();
    episodeDebounceRef.current = setTimeout(() => flushEpisodeRef.current(), EPISODE_DEBOUNCE_MS);
  };

  const selectedSlice = useMemo(
    () => sliceEpisodesByRange(episodes, rangePreset),
    [episodes, rangePreset],
  );

  const episodesById = useMemo(() => {
    const map = new Map<string, EpisodeOutline>();
    for (const ep of episodes) map.set(ep.id, ep);
    return map;
  }, [episodes]);

  const episodeBadges: Record<string, EpisodeBatchFindingSeverity> = useMemo(
    () => (report ? summarizeEpisodeBatchBadges(report) : {}),
    [report],
  );

  const mergedDimensions: EpisodeBatchDimensionStatus[] = useMemo(() => {
    if (!report) return [];
    const byDim = new Map<EpisodeBatchReviewDimension, EpisodeBatchDimensionStatus>();
    for (const ds of report.dimensionStatuses) {
      byDim.set(ds.dimension, ds);
    }
    // 根据 findings 兜底推导未显式列出的维度状态
    for (const f of report.findings) {
      const existing = byDim.get(f.dimension);
      const derivedStatus: 'pass' | 'warn' | 'block' =
        f.severity === 'block' ? 'block' : f.severity === 'warn' ? 'warn' : 'pass';
      if (!existing) {
        byDim.set(f.dimension, { dimension: f.dimension, status: derivedStatus });
      } else if (
        (derivedStatus === 'block' && existing.status !== 'block') ||
        (derivedStatus === 'warn' && existing.status === 'pass')
      ) {
        byDim.set(f.dimension, { ...existing, status: derivedStatus });
      }
    }
    const result: EpisodeBatchDimensionStatus[] = [];
    for (const coreDim of EPISODE_BATCH_CORE_DIMENSIONS) {
      result.push(byDim.get(coreDim) ?? { dimension: coreDim, status: 'pass' });
      byDim.delete(coreDim);
    }
    for (const extra of byDim.values()) {
      result.push(extra);
    }
    return result;
  }, [report]);

  const visibleFindings = useMemo(() => {
    if (!report) return [];
    if (!focusedEpisodeId) return report.findings;
    return report.findings.filter((f) => f.episodeIds.includes(focusedEpisodeId));
  }, [report, focusedEpisodeId]);

  const formatRangeLabel = (preset: Exclude<EpisodeBatchRangePreset, 'custom_range'>) =>
    preset === 'current_phase_all'
      ? t('outlineMirrorPrecheck.precheck.ranges.current_phase_all', { count: episodes.length })
      : t(`outlineMirrorPrecheck.precheck.ranges.${preset}`);

  const sendSliceToWorkbench = () => {
    if (selectedSlice.length === 0 || aiDisabled) return;
    cancelEpisodeTimer();
    flushEpisodeRef.current();
    const episodeList = selectedSlice
      .map((ep) => `E${(ep.index ?? 0) + 1}「${ep.title}」(${ep.id})`)
      .join('、');
    const prompt = t('outlineMirrorPrecheck.precheck.workbenchPrompt', {
      phaseTitle,
      phaseId,
      rangeLabel: formatRangeLabel(rangePreset),
      count: selectedSlice.length,
      episodeList,
    });
    if (onSendWorkbenchPrecheck) {
      onSendWorkbenchPrecheck(prompt);
    } else {
      void storeSendAgentMessage(prompt);
    }
    setPrecheckError(null);
    setDispatchedCount(selectedSlice.length);
  };

  const handleRunBatchPrecheck = async () => {
    if (selectedSlice.length === 0 || precheckRunning || aiDisabled) return;
    cancelEpisodeTimer();
    flushEpisodeRef.current();
    setPrecheckRunning(true);
    setPrecheckError(null);
    setDispatchedCount(null);
    setFocusedEpisodeId(null);

    const request: EpisodeBatchReviewRequest = {
      ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
      phaseId,
      rangePreset,
      episodeIds: selectedSlice.map((ep) => ep.id),
      triggerSource: 'outline_panel_manual',
    };

    const runSeq = ++precheckLoadSeqRef.current;
    const targetPhaseId = phaseId;
    try {
      const outcome = await invokeEpisodeBatchPrecheckIpc(resolvedProjectPath, request);
      if (precheckLoadSeqRef.current !== runSeq) return;
      if (outcome.kind === 'report') {
        setReport(outcome.report);
        setReportUpdatedAtMs(Date.now());
        void savePersistedEpisodePrecheck(
          resolvedProjectPath,
          targetPhaseId,
          outcome.report,
          rangePreset,
        );
      } else if (outcome.kind === 'unavailable') {
        sendSliceToWorkbench();
      } else {
        setPrecheckError(outcome.message);
      }
    } finally {
      if (precheckLoadSeqRef.current === runSeq) {
        setPrecheckRunning(false);
      }
    }
  };

  const handleApplyPatch = (patch: EpisodeBatchSuggestedPatch) => {
    if (episodesLocked) return;
    if (!isEditablePatchField(patch.field)) return;
    const nextVal = patch.suggestedValue ?? '';
    if (patch.field === 'title' && !nextVal.trim()) return;

    // 先冲刷挂起的行内输入，再走标准集纲局部投影通道（100% 兼容 OUTLINE_UNDO_SCOPE 撤销/重做）
    cancelEpisodeTimer();
    flushEpisodeRef.current();

    if (editingId === patch.episodeId) {
      setDraft((prev) => ({ ...prev, [patch.field]: nextVal }));
      episodeDirtyRef.current = false;
    }

    onUpdateEpisode(patch.episodeId, { [patch.field]: nextVal });
  };

  const isPatchAlreadyApplied = (patch: EpisodeBatchSuggestedPatch): boolean => {
    if (!isEditablePatchField(patch.field)) return false;
    const targetEp = episodesById.get(patch.episodeId);
    if (!targetEp) return false;
    return (targetEp[patch.field] ?? '') === (patch.suggestedValue ?? '');
  };

  const lockedTitle = episodesLocked ? t('outline.episodesLockedHint') : undefined;
  const fieldId = (epId: string, name: string) => `${baseId}-${epId}-${name}`;

  const focusedEpisodeOrdinal = useMemo(() => {
    if (!focusedEpisodeId) return null;
    const ep = episodesById.get(focusedEpisodeId);
    return ep ? (ep.index ?? 0) + 1 : null;
  }, [episodesById, focusedEpisodeId]);

  return (
    <section className="outline-pane-section outline-ep-sub" data-section="episodes">
      {episodesLocked && (
        <AlertBanner intent="warning" className="outline-ep-lockbar" role="status">
          {t('outline.episodesLockedHint')}
        </AlertBanner>
      )}
      <div className="outline-ep-header">
        <h3 className="outline-pane-section-title">{t('outline.phaseEpisodes')}</h3>
        <span className="outline-ep-count">
          {t('outline.episodeCount', { count: episodes.length })}
        </span>
        <OutlineHint text={t('outlinePage.pane.episodesHint')} />
        <Button
          className="outline-ep-add"
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="add" />}
          disabled={episodesLocked}
          title={lockedTitle ?? t('outline.addEpisode')}
          onClick={() => onAddEpisode(phaseId)}
        >
          {t('outline.addEpisode')}
        </Button>
      </div>

      {/* ── Wave 3B：动笔前连排细纲批量体检条 ── */}
      {episodes.length > 0 && (
        <div className="outline-precheck-bar" data-testid="episode-batch-precheck-bar">
          <div className="outline-precheck-toolbar">
            <div className="outline-precheck-title-wrap">
              <span className="outline-precheck-title">
                {t('outlineMirrorPrecheck.precheck.barTitle')}
              </span>
              <OutlineHint text={t('outlineMirrorPrecheck.precheck.barHint')} />
              <span className="outline-ep-count">
                {t('outlineMirrorPrecheck.precheck.selectedSliceCount', {
                  count: selectedSlice.length,
                })}
              </span>
            </div>

            <div className="outline-precheck-controls">
              <Select
                size="small"
                className="outline-precheck-range-dropdown"
                select={{ className: 'outline-precheck-range-select' }}
                aria-label={t('outlineMirrorPrecheck.precheck.rangeSelectAria')}
                value={rangePreset}
                disabled={precheckRunning}
                onChange={(e) =>
                  setRangePreset(e.target.value as Exclude<EpisodeBatchRangePreset, 'custom_range'>)
                }
              >
                {PRECHECK_RANGE_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {formatRangeLabel(opt)}
                  </option>
                ))}
              </Select>

              <Button
                appearance="primary"
                size="small"
                icon={<FluentIcon name="shield" />}
                disabled={aiDisabled || precheckRunning || selectedSlice.length === 0}
                data-action="run-episode-batch-precheck"
                onClick={() => {
                  void handleRunBatchPrecheck();
                }}
              >
                {precheckRunning
                  ? t('outlineMirrorPrecheck.precheck.runningButton')
                  : t('outlineMirrorPrecheck.precheck.runButton')}
              </Button>

              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="chat" />}
                disabled={aiDisabled || precheckRunning || selectedSlice.length === 0}
                data-action="workbench-episode-batch-precheck"
                onClick={sendSliceToWorkbench}
              >
                {t('outlineMirrorPrecheck.precheck.askWorkbenchButton')}
              </Button>

              {(report || precheckError || dispatchedCount !== null) && (
                <Button
                  appearance="subtle"
                  size="small"
                  data-action="clear-episode-batch-precheck"
                  onClick={() => {
                    setReport(null);
                    setReportUpdatedAtMs(null);
                    setPrecheckError(null);
                    setDispatchedCount(null);
                    setFocusedEpisodeId(null);
                    void clearPersistedEpisodePrecheck(resolvedProjectPath, phaseId);
                  }}
                >
                  {t('outlineMirrorPrecheck.precheck.clearReport')}
                </Button>
              )}
            </div>
          </div>

          {dispatchedCount !== null && (
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              className="outline-precheck-summary-text"
              role="status"
              data-precheck-dispatched
            >
              {t('outlineMirrorPrecheck.precheck.dispatchedBanner', {
                phase: phaseTitle,
                count: dispatchedCount,
              })}
            </InlineNotice>
          )}

          {precheckError && (
            <AlertBanner intent="error" role="alert">
              {t('outlineMirrorPrecheck.precheck.errorBanner', { message: precheckError })}
            </AlertBanner>
          )}

          {report && (
            <div
              className="outline-precheck-summary-box"
              data-testid="episode-batch-precheck-report"
            >
              <div className="outline-precheck-verdict-row">
                <span className="outline-precheck-verdict-pill" data-verdict={report.verdict}>
                  {t(`outlineMirrorPrecheck.precheck.verdicts.${report.verdict}`)}
                </span>
                <span className="outline-ep-count">
                  {t('outlineMirrorPrecheck.precheck.reviewedCount', {
                    count: report.reviewedEpisodeIds.length,
                  })}
                </span>
                {reportUpdatedAtMs !== null && (
                  <span className="outline-ep-count" data-testid="precheck-updated-at">
                    {t('outlineMirrorPrecheck.precheck.updatedAtBadge', {
                      time: new Date(reportUpdatedAtMs).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      }),
                    })}
                  </span>
                )}
                {focusedEpisodeOrdinal !== null && (
                  <Button
                    appearance="subtle"
                    size="small"
                    onClick={() => setFocusedEpisodeId(null)}
                  >
                    {t('outlineMirrorPrecheck.precheck.filterEpisodeLabel', {
                      index: focusedEpisodeOrdinal,
                    })}
                  </Button>
                )}
              </div>

              <p className="outline-precheck-summary-text">{report.summary}</p>

              {/* 六维健康度摘要 */}
              <div
                className="outline-precheck-dimensions"
                role="list"
                aria-label={t('outlineMirrorPrecheck.precheck.dimensionsLabel')}
              >
                {mergedDimensions.map((dimItem) => (
                  <span
                    key={dimItem.dimension}
                    role="listitem"
                    className="outline-precheck-dim-pill"
                    data-dimension={dimItem.dimension}
                    data-status={dimItem.status}
                    title={dimItem.note}
                  >
                    <span>
                      {t(`outlineMirrorPrecheck.precheck.dimensions.${dimItem.dimension}`)}
                    </span>
                    <strong>
                      {t(`outlineMirrorPrecheck.precheck.dimensionStatus.${dimItem.status}`)}
                    </strong>
                  </span>
                ))}
              </div>

              {/* 问题卡片与单章局部补丁一键采纳 */}
              {visibleFindings.length === 0 ? (
                <p className="outline-precheck-finding-detail">
                  {t('outlineMirrorPrecheck.precheck.noFindings')}
                </p>
              ) : (
                <div className="outline-precheck-findings-list">
                  {visibleFindings.map((finding) => (
                    <div
                      key={finding.findingId}
                      className="outline-precheck-finding-card"
                      data-finding-id={finding.findingId}
                      data-severity={finding.severity}
                    >
                      <div className="outline-precheck-finding-head">
                        <span className="outline-ep-alert-badge" data-severity={finding.severity}>
                          {t(`outlineMirrorPrecheck.precheck.severities.${finding.severity}`)}
                        </span>
                        <span className="outline-precheck-finding-title">{finding.title}</span>
                        <span className="outline-ep-count">
                          {finding.episodeIds
                            .map((id) => {
                              const ep = episodesById.get(id);
                              return ep ? `E${(ep.index ?? 0) + 1}` : id;
                            })
                            .join(', ')}
                        </span>
                      </div>
                      <p className="outline-precheck-finding-detail">{finding.detail}</p>
                      {finding.groundingQuote && (
                        <blockquote className="outline-precheck-grounding">
                          {t('outlineMirrorPrecheck.precheck.groundingPrefix')}
                          {finding.groundingQuote}
                        </blockquote>
                      )}

                      {finding.suggestedPatches.length > 0 && (
                        <div className="outline-precheck-patches">
                          {finding.suggestedPatches.map((patch, idx) => {
                            if (
                              !isEditablePatchField(patch.field) ||
                              patch.suggestedValue === undefined
                            ) {
                              return null;
                            }
                            const targetEp = episodesById.get(patch.episodeId);
                            if (!targetEp) return null;
                            const applied = isPatchAlreadyApplied(patch);
                            const patchLockedHint = episodesLocked
                              ? t('outlineMirrorPrecheck.precheck.patchLockedHint')
                              : undefined;

                            return (
                              <div
                                key={`${finding.findingId}-patch-${idx}`}
                                className="outline-precheck-patch-item"
                                data-patch-episode={patch.episodeId}
                                data-patch-field={patch.field}
                              >
                                <div className="outline-precheck-patch-meta">
                                  <span className="outline-precheck-patch-value">
                                    E{(targetEp.index ?? 0) + 1} ·{' '}
                                    {t(
                                      `outlineMirrorPrecheck.precheck.patchFieldLabels.${patch.field}`,
                                    )}{' '}
                                    → {patch.suggestedValue}
                                  </span>
                                  <span className="outline-precheck-patch-rationale">
                                    {patch.rationale}
                                  </span>
                                </div>
                                <Button
                                  appearance={applied ? 'subtle' : 'secondary'}
                                  size="small"
                                  icon={<FluentIcon name="check" />}
                                  disabled={episodesLocked || applied}
                                  title={patchLockedHint}
                                  data-action="apply-suggested-patch"
                                  onClick={() => handleApplyPatch(patch)}
                                >
                                  {applied
                                    ? t('outlineMirrorPrecheck.precheck.patchApplied')
                                    : t('outlineMirrorPrecheck.precheck.applyPatch')}
                                </Button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {storyUnits.length > 0 && episodes.length > 0 && (
        <div className="outline-ep-unit-filter-bar" data-testid="episode-unit-filter-bar">
          <Button
            size="small"
            appearance={selectedUnitFilter === 'all' ? 'primary' : 'subtle'}
            onClick={() => setSelectedUnitFilter('all')}
          >
            {t('outlinePage.storyUnits.filterAllUnits', { count: episodes.length })}
          </Button>
          {storyUnits.map((u, idx) => {
            const cnt = episodes.filter(
              (e) =>
                resolveEpisodeUnitRef(e as { unit_ref?: unknown; story_unit_id?: unknown }) ===
                u.id,
            ).length;
            return (
              <Button
                key={u.id}
                size="small"
                appearance={selectedUnitFilter === u.id ? 'primary' : 'subtle'}
                data-testid={`episode-unit-filter-${u.id}`}
                onClick={() => setSelectedUnitFilter(u.id)}
              >
                U{idx + 1} · {u.title} ({cnt})
              </Button>
            );
          })}
          {episodes.some(
            (e) => !resolveEpisodeUnitRef(e as { unit_ref?: unknown; story_unit_id?: unknown }),
          ) && (
            <Button
              size="small"
              appearance={selectedUnitFilter === 'unassigned' ? 'primary' : 'subtle'}
              data-testid="episode-unit-filter-unassigned"
              onClick={() => setSelectedUnitFilter('unassigned')}
            >
              {t('outlinePage.storyUnits.filterUnassigned', {
                count: episodes.filter(
                  (e) =>
                    !resolveEpisodeUnitRef(e as { unit_ref?: unknown; story_unit_id?: unknown }),
                ).length,
              })}
            </Button>
          )}
        </div>
      )}

      {onChangeStoryUnits && !isSkeletonMode && storyUnits.length === 0 && (
        <div className="outline-ep-unit-filter-bar">
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="add" />}
            disabled={outlineLocked || episodesLocked}
            data-testid="episodes-tab-add-unit-btn"
            onClick={() => {
              onChangeStoryUnits([
                ...storyUnits,
                {
                  id: `unit-${randomUUID().slice(0, 8)}`,
                  phase_ref: phaseId,
                  title: t('outlinePage.storyUnits.defaultUnitTitle', { index: 1 }),
                  estimated_episodes: 5,
                },
              ]);
            }}
          >
            {t('outlinePage.storyUnits.addUnitBtn')}
          </Button>
        </div>
      )}

      {episodes.length === 0 ? (
        <p className="outline-ep-empty">{t('outline.episodesEmpty')}</p>
      ) : (
        (() => {
          const filteredEpisodes =
            selectedUnitFilter === 'all' || storyUnits.length === 0
              ? episodes
              : episodes.filter((ep) => {
                  const ref = resolveEpisodeUnitRef(
                    ep as { unit_ref?: unknown; story_unit_id?: unknown },
                  );
                  return selectedUnitFilter === 'unassigned' ? !ref : ref === selectedUnitFilter;
                });
          return (
            <VirtualList
              as="ul"
              className="outline-ep-list"
              items={filteredEpisodes}
              scrollMode="ancestor"
              estimateSize={(i) => (filteredEpisodes[i]?.id === editingId ? 380 : 64)}
              overscan={8}
              threshold={40}
              measureDynamic
              getItemKey={(ep) => ep.id}
              renderItem={(ep, index, { measureRef }) => {
                const editing = editingId === ep.id;
                const desc = ep.purpose || ep.summary;
                const rowSeverity = episodeBadges[ep.id];
                const matchedChapter = findChapterForEpisode(novelChapters, ep);
                const resolvedUnitRef = resolveEpisodeUnitRef(
                  ep as { unit_ref?: unknown; story_unit_id?: unknown },
                );
                const resolvedUnitPhase = normalizeUnitPhase(ep.unit_phase);
                const assignedUnitIdx = resolvedUnitRef
                  ? storyUnits.findIndex((u) => u.id === resolvedUnitRef)
                  : -1;
                const assignedUnit = assignedUnitIdx >= 0 ? storyUnits[assignedUnitIdx] : undefined;
                const payoffTagSet = new Set(ep.payoffs ?? []);
                const anchorRefs = resolveEpisodeExpectationAnchors(ep);
                const anchorTagSet = new Set(anchorRefs);
                const matchedPayoffCount = PAYOFF_SETTLEMENT_VOCAB.filter((p) =>
                  payoffTagSet.has(p.value),
                ).length;
                const matchedCanonicalAnchorCount = EXPECTATION_ANCHOR_ITEMS.filter((a) =>
                  anchorTagSet.has(a.value),
                ).length;
                const matchedPromiseAnchorCount = openPromises.filter(
                  (p) =>
                    anchorTagSet.has(`${PROMISE_ANCHOR_REF_PREFIX}${p.id}`) ||
                    anchorTagSet.has(p.id),
                ).length;
                const matchedAnchorCount = matchedCanonicalAnchorCount + matchedPromiseAnchorCount;
                const craftExpanded = Boolean(craftPanelOpenIds[ep.id]);

                const togglePayoffTag = (val: string) => {
                  if (episodesLocked) return;
                  cancelEpisodeTimer();
                  flushEpisodeRef.current();
                  const nextPayoffs = payoffTagSet.has(val)
                    ? (ep.payoffs ?? []).filter((x) => x !== val)
                    : [...(ep.payoffs ?? []), val];
                  const settlementStr = PAYOFF_SETTLEMENT_VOCAB.map((p) => p.value)
                    .filter((v) => nextPayoffs.includes(v))
                    .join('、');
                  const nextChain = {
                    ...(ep.conflict_chain ?? {}),
                    payoff_settlement: settlementStr || undefined,
                  };
                  const hasAnyChain = Object.values(nextChain).some(
                    (v) => typeof v === 'string' && v.trim().length > 0,
                  );
                  onUpdateEpisode(ep.id, {
                    payoffs: nextPayoffs,
                    conflict_chain: hasAnyChain ? nextChain : null,
                  });
                };

                const toggleAnchorRef = (refValue: string) => {
                  if (episodesLocked) return;
                  cancelEpisodeTimer();
                  flushEpisodeRef.current();
                  onUpdateEpisode(ep.id, buildExpectationAnchorPatch(ep, refValue));
                };

                const togglePromiseLink = (promiseId: string) => {
                  if (episodesLocked) return;
                  cancelEpisodeTimer();
                  flushEpisodeRef.current();
                  const prefixed = `${PROMISE_ANCHOR_REF_PREFIX}${promiseId}`;
                  // If stored as bare promiseId historically, untoggling cleans it; otherwise toggle canonical promise:<id>.
                  const targetRef =
                    anchorTagSet.has(promiseId) && !anchorTagSet.has(prefixed)
                      ? promiseId
                      : prefixed;
                  onUpdateEpisode(ep.id, buildExpectationAnchorPatch(ep, targetRef));
                };

                return (
                  <li
                    key={ep.id}
                    ref={measureRef as never}
                    data-index={index}
                    className={`outline-ep-row${editing ? ' is-editing' : ''}`}
                    data-episode-id={ep.id}
                  >
                    <div className="outline-ep-item">
                      {/* CR-22：index 缺失兜底 0（显示侧防 ENaN）。 */}
                      <span className="outline-ep-id">E{(ep.index ?? 0) + 1}</span>
                      <div className="outline-ep-main">
                        <span className="outline-ep-line">
                          <span className="outline-ep-title">{ep.title}</span>
                          {ep.status && EPISODE_STATUS_KEYS[ep.status] && (
                            <span className="outline-ep-status" data-status={ep.status}>
                              {t(EPISODE_STATUS_KEYS[ep.status])}
                            </span>
                          )}
                          {(assignedUnit || resolvedUnitPhase) && (
                            <span
                              className="outline-ep-craft-pill"
                              data-testid={`ep-unit-badge-${ep.id}`}
                            >
                              {assignedUnit ? `U${assignedUnitIdx + 1}` : ''}
                              {assignedUnit && resolvedUnitPhase ? '·' : ''}
                              {resolvedUnitPhase
                                ? t(`outlinePage.storyUnits.unitPhaseShort_${resolvedUnitPhase}`)
                                : ''}
                            </span>
                          )}
                          {ep.conflict_chain?.twist_type && (
                            <span
                              className="outline-ep-craft-pill"
                              data-testid={`ep-twist-badge-${ep.id}`}
                            >
                              {ep.conflict_chain.twist_type}
                            </span>
                          )}
                          {matchedPayoffCount > 0 && (
                            <span
                              className="outline-ep-craft-pill"
                              data-testid={`ep-payoff-badge-${ep.id}`}
                            >
                              {t('outlinePage.storyUnits.payoffBadgeSummary', {
                                count: matchedPayoffCount,
                              })}
                            </span>
                          )}
                          {matchedAnchorCount > 0 && (
                            <span
                              className="outline-ep-craft-pill"
                              data-testid={`ep-anchor-badge-${ep.id}`}
                            >
                              {t('outlinePage.storyUnits.anchorBadgeSummary', {
                                count: matchedAnchorCount,
                              })}
                            </span>
                          )}
                          <EpisodeLocationChip
                            episode={ep}
                            projectPath={resolvedProjectPath}
                            locked={episodesLocked}
                            t={t}
                          />
                          {rowSeverity && (
                            <button
                              type="button"
                              className="outline-ep-alert-badge"
                              data-severity={rowSeverity}
                              data-episode-badge={ep.id}
                              title={t('outlineMirrorPrecheck.precheck.rowBadgeTitle', {
                                severity: t(
                                  `outlineMirrorPrecheck.precheck.severities.${rowSeverity}`,
                                ),
                              })}
                              onClick={() =>
                                setFocusedEpisodeId((prev) => (prev === ep.id ? null : ep.id))
                              }
                            >
                              {t(`outlineMirrorPrecheck.precheck.severities.${rowSeverity}`)}
                            </button>
                          )}
                        </span>
                        {desc && <span className="outline-ep-desc">{desc}</span>}
                      </div>
                      <Button
                        className="outline-ep-write-btn outline-ep-write-btn"
                        appearance="subtle"
                        size="small"
                        data-testid={`outline-ep-write-${ep.id}`}
                        onClick={() => {
                          void openOrCreateChapterForEpisode({
                            episode: ep,
                            action: matchedChapter ? 'open' : 'create',
                            t,
                          });
                        }}
                      >
                        {t(
                          matchedChapter
                            ? 'outlinePage.episodeBridge.openChapter'
                            : 'outlinePage.episodeBridge.createAndWrite',
                        )}
                      </Button>
                      <Button
                        className="outline-ep-ai-draft-btn"
                        appearance="subtle"
                        size="small"
                        icon={<FluentIcon name="sparkle" />}
                        disabled={aiDisabled}
                        data-testid={`outline-ep-ai-draft-${ep.id}`}
                        onClick={() => {
                          void openOrCreateChapterForEpisode({
                            episode: ep,
                            action: 'ai_draft',
                            t,
                          });
                        }}
                      >
                        {t('outlinePage.episodeBridge.aiDraftShort')}
                      </Button>
                      <Button
                        className="outline-ep-edit"
                        appearance="subtle"
                        size="small"
                        icon={
                          <FluentIcon
                            name="chevronDown"
                            className={`outline-collapse-chevron-down${editing ? ' is-open' : ''}`}
                          />
                        }
                        iconPosition="after"
                        disabled={episodesLocked}
                        aria-expanded={editing}
                        aria-controls={editing ? fieldId(ep.id, 'edit-body') : undefined}
                        title={lockedTitle ?? t('outline.editEpisode')}
                        onClick={() => (editing ? closeEpisodeEdit() : openEpisodeEdit(ep))}
                      >
                        {editing ? t('outline.episodeFormClose') : t('outline.editEpisode')}
                      </Button>
                      <EpisodeActionsMenu
                        ep={ep}
                        hasExistingChapter={Boolean(matchedChapter)}
                        aiDisabled={aiDisabled}
                        episodesLocked={episodesLocked}
                        episodeStructure={episodeStructure}
                        onDiscussEpisode={onDiscussEpisode}
                        onRemoveEpisode={onRemoveEpisode}
                        t={t}
                      />
                    </div>
                    <SpringCollapse
                      open={editing}
                      id={fieldId(ep.id, 'edit-body')}
                      className="outline-collapse-motion"
                    >
                      <div className="outline-ep-form">
                        <div className="outline-pane-field">
                          <label className="outline-pane-label" htmlFor={fieldId(ep.id, 'title')}>
                            {t('outline.episodeTitle')}
                          </label>
                          <Input
                            id={fieldId(ep.id, 'title')}
                            size="small"
                            input={{ className: 'outline-ep-form-input' }}
                            value={draft.title}
                            placeholder={t('outlinePage.pane.episodeTitlePlaceholder')}
                            onChange={(e) => handleEpisodeField('title', e.target.value)}
                          />
                        </div>
                        {(['purpose', 'summary', 'core_event'] as const).map((key) => (
                          <div key={key} className="outline-pane-field">
                            <label className="outline-pane-label" htmlFor={fieldId(ep.id, key)}>
                              {t(
                                key === 'purpose'
                                  ? 'outline.episodePurpose'
                                  : key === 'summary'
                                    ? 'outline.episodeSummary'
                                    : 'outline.episodeCoreEvent',
                              )}
                            </label>
                            <AutoGrowTextarea
                              id={fieldId(ep.id, key)}
                              size="small"
                              rows={2}
                              textareaClassName="outline-ep-form-input"
                              value={draft[key]}
                              onChange={(e) => handleEpisodeField(key, e.target.value)}
                            />
                          </div>
                        ))}
                        <div className="outline-pane-field">
                          <label className="outline-pane-label" htmlFor={fieldId(ep.id, 'hook')}>
                            {t('outline.episodeHook')}
                          </label>
                          <Input
                            id={fieldId(ep.id, 'hook')}
                            size="small"
                            input={{ className: 'outline-ep-form-input' }}
                            value={draft.hook}
                            onChange={(e) => handleEpisodeField('hook', e.target.value)}
                          />
                        </div>
                      </div>

                      {/* Sibling Craft Planning Drawer (strictly outside .outline-ep-form so .outline-ep-form stays button-free) */}
                      <div
                        className="outline-ep-craft-panel"
                        data-testid={`episode-craft-panel-${ep.id}`}
                        data-craft-expanded={craftExpanded ? 'true' : 'false'}
                      >
                        <div className="outline-ep-craft-header">
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={
                              <FluentIcon
                                name="chevronDown"
                                className={`outline-collapse-chevron-down${craftExpanded ? ' is-open' : ''}`}
                              />
                            }
                            iconPosition="after"
                            aria-expanded={craftExpanded}
                            aria-controls={craftExpanded ? fieldId(ep.id, 'craft-body') : undefined}
                            data-testid={`toggle-ep-craft-${ep.id}`}
                            onClick={() =>
                              setCraftPanelOpenIds((prev) => ({
                                ...prev,
                                [ep.id]: !craftExpanded,
                              }))
                            }
                          >
                            {craftExpanded
                              ? t('outlinePage.storyUnits.craftDrawerToggleOpen')
                              : t('outlinePage.storyUnits.craftDrawerToggleClosed')}
                          </Button>
                          <div className="outline-ep-craft-summary-badges">
                            {matchedPayoffCount > 0 && (
                              <Badge appearance="tint" color="informative" size="small">
                                {t('outlinePage.storyUnits.payoffBadgeSummary', {
                                  count: matchedPayoffCount,
                                })}
                              </Badge>
                            )}
                            {matchedAnchorCount > 0 && (
                              <Badge appearance="tint" color="informative" size="small">
                                {t('outlinePage.storyUnits.anchorBadgeSummary', {
                                  count: matchedAnchorCount,
                                })}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <SpringCollapse
                          open={craftExpanded}
                          id={fieldId(ep.id, 'craft-body')}
                          className="outline-collapse-motion"
                        >
                          <div className="outline-ep-craft-grid">
                            {storyUnits.length > 0 && (
                              <div>
                                <label
                                  className="outline-pane-label"
                                  htmlFor={fieldId(ep.id, 'unit_ref')}
                                >
                                  {t('outlinePage.storyUnits.epUnitLabel')}
                                </label>
                                <Select
                                  id={fieldId(ep.id, 'unit_ref')}
                                  size="small"
                                  disabled={episodesLocked}
                                  aria-label={t('outlinePage.storyUnits.epUnitLabel')}
                                  data-testid={`ep-unit-select-${ep.id}`}
                                  value={resolvedUnitRef ?? ''}
                                  onChange={(e) => {
                                    cancelEpisodeTimer();
                                    flushEpisodeRef.current();
                                    onUpdateEpisode(ep.id, {
                                      unit_ref: e.target.value || null,
                                    });
                                  }}
                                >
                                  <option value="">{t('outlinePage.storyUnits.epUnitNone')}</option>
                                  {storyUnits.map((u, idx) => (
                                    <option key={u.id} value={u.id}>
                                      U{idx + 1} · {u.title}
                                    </option>
                                  ))}
                                </Select>
                              </div>
                            )}

                            <div>
                              <label
                                className="outline-pane-label"
                                htmlFor={fieldId(ep.id, 'unit_phase')}
                              >
                                {t('outlinePage.storyUnits.epUnitPhaseLabel')}
                              </label>
                              <Select
                                id={fieldId(ep.id, 'unit_phase')}
                                size="small"
                                disabled={episodesLocked}
                                aria-label={t('outlinePage.storyUnits.epUnitPhaseLabel')}
                                data-testid={`ep-unit-phase-select-${ep.id}`}
                                value={resolvedUnitPhase ?? ''}
                                onChange={(e) => {
                                  cancelEpisodeTimer();
                                  flushEpisodeRef.current();
                                  const raw = e.target.value;
                                  onUpdateEpisode(ep.id, {
                                    unit_phase: raw ? (raw as EpisodeUnitPhase) : null,
                                  });
                                }}
                              >
                                <option value="">
                                  {t('outlinePage.storyUnits.epUnitPhaseNone')}
                                </option>
                                {UNIT_PHASE_OPTIONS.map((ph) => (
                                  <option key={ph} value={ph}>
                                    {t(`outlinePage.storyUnits.unitPhase_${ph}`)}
                                  </option>
                                ))}
                              </Select>
                            </div>

                            <div>
                              <label
                                className="outline-pane-label"
                                htmlFor={fieldId(ep.id, 'twist_type')}
                              >
                                {t('outlinePage.storyUnits.twistLabel')}
                              </label>
                              <Select
                                id={fieldId(ep.id, 'twist_type')}
                                size="small"
                                disabled={episodesLocked}
                                aria-label={t('outlinePage.storyUnits.twistLabel')}
                                data-testid={`ep-twist-select-${ep.id}`}
                                value={ep.conflict_chain?.twist_type ?? ''}
                                onChange={(e) => {
                                  cancelEpisodeTimer();
                                  flushEpisodeRef.current();
                                  const nextTwist = e.target.value || undefined;
                                  const nextChain = {
                                    ...(ep.conflict_chain ?? {}),
                                    twist_type: nextTwist,
                                  };
                                  const hasAnyChain = Object.values(nextChain).some(
                                    (v) => typeof v === 'string' && v.trim().length > 0,
                                  );
                                  onUpdateEpisode(ep.id, {
                                    conflict_chain: hasAnyChain ? nextChain : null,
                                  });
                                }}
                              >
                                <option value="">{t('outlinePage.storyUnits.twistNone')}</option>
                                {TWIST_MECHANISM_VOCAB.map((tw) => (
                                  <option key={tw.value} value={tw.value}>
                                    {tw.value}
                                  </option>
                                ))}
                              </Select>
                            </div>

                            <div>
                              <label
                                className="outline-pane-label"
                                htmlFor={fieldId(ep.id, 'spatial_transition')}
                              >
                                {t('outlinePage.spatial.epSpatialTransitionLabel')}
                              </label>
                              <Select
                                id={fieldId(ep.id, 'spatial_transition')}
                                size="small"
                                disabled={episodesLocked}
                                aria-label={t('outlinePage.spatial.epSpatialTransitionLabel')}
                                data-testid={`ep-spatial-transition-select-${ep.id}`}
                                value={ep.spatialTransition?.mode ?? ''}
                                onChange={(e) => {
                                  cancelEpisodeTimer();
                                  flushEpisodeRef.current();
                                  const raw = e.target.value;
                                  onUpdateEpisode(ep.id, {
                                    spatialTransition: raw
                                      ? {
                                          ...(ep.spatialTransition ?? {}),
                                          mode: raw as SpatialTransitionMode,
                                        }
                                      : null,
                                  });
                                }}
                              >
                                <option value="">
                                  {t('outlinePage.spatial.unitRouteUnsetOption')}
                                </option>
                                {SPATIAL_TRANSITION_MODES.map((mode) => (
                                  <option key={mode} value={mode}>
                                    {t(`outlinePage.spatial.epTransition_${mode}`)}
                                  </option>
                                ))}
                              </Select>
                            </div>
                          </div>

                          <div>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                marginBottom: 4,
                              }}
                            >
                              <span className="outline-pane-label">
                                {t('outlinePage.storyUnits.payoffSettlementLabel')}
                              </span>
                              <OutlineHint
                                text={t('outlinePage.storyUnits.payoffSettlementHint')}
                              />
                            </div>
                            <div
                              className="outline-ep-chip-group"
                              role="group"
                              aria-label={t('outlinePage.storyUnits.payoffSettlementLabel')}
                              data-testid={`ep-payoff-chips-${ep.id}`}
                            >
                              {PAYOFF_SETTLEMENT_VOCAB.map((item) => {
                                const active = payoffTagSet.has(item.value);
                                return (
                                  <button
                                    key={item.value}
                                    type="button"
                                    disabled={episodesLocked}
                                    aria-pressed={active}
                                    title={item.gloss}
                                    data-payoff-tag={item.value}
                                    className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                                    onClick={() => togglePayoffTag(item.value)}
                                  >
                                    {item.value}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          <div>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                marginBottom: 4,
                              }}
                            >
                              <span className="outline-pane-label">
                                {t('outlinePage.storyUnits.expectationAnchorsLabel')}
                              </span>
                              <OutlineHint
                                text={t('outlinePage.storyUnits.expectationAnchorsHint')}
                              />
                            </div>
                            <div
                              className="outline-ep-chip-group"
                              role="group"
                              aria-label={t('outlinePage.storyUnits.expectationAnchorsLabel')}
                              data-testid={`ep-anchor-chips-${ep.id}`}
                            >
                              {EXPECTATION_ANCHOR_ITEMS.map((item) => {
                                const active = anchorTagSet.has(item.value);
                                return (
                                  <button
                                    key={item.value}
                                    type="button"
                                    disabled={episodesLocked}
                                    aria-pressed={active}
                                    data-anchor-tag={item.value}
                                    data-promise-category={item.promiseCategory}
                                    title={PROMISE_CATEGORY_GLOSS.get(item.promiseCategory)}
                                    className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                                    onClick={() => toggleAnchorRef(item.value)}
                                  >
                                    {t(item.i18nKey)}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          {openPromises.length > 0 && (
                            <div
                              className="outline-ep-promise-links"
                              data-testid={`ep-promise-links-${ep.id}`}
                            >
                              <div className="outline-ep-craft-label-row">
                                <span className="outline-pane-label">
                                  {t('outlinePage.storyUnits.linkedPromisesLabel')}
                                </span>
                                <OutlineHint
                                  text={t('outlinePage.storyUnits.linkedPromisesHint')}
                                />
                              </div>
                              <div
                                className="outline-ep-chip-group"
                                role="group"
                                aria-label={t('outlinePage.storyUnits.linkedPromisesLabel')}
                              >
                                {openPromises.map((promise) => {
                                  const prefixed = `${PROMISE_ANCHOR_REF_PREFIX}${promise.id}`;
                                  const active =
                                    anchorTagSet.has(prefixed) || anchorTagSet.has(promise.id);
                                  const categoryGloss = promise.category
                                    ? PROMISE_CATEGORY_GLOSS.get(promise.category)
                                    : undefined;
                                  const tooltip = categoryGloss
                                    ? `${promise.summary} · ${categoryGloss}`
                                    : promise.summary;
                                  return (
                                    <button
                                      key={promise.id}
                                      type="button"
                                      disabled={episodesLocked}
                                      aria-pressed={active}
                                      data-promise-ref={promise.id}
                                      title={tooltip}
                                      className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                                      onClick={() => togglePromiseLink(promise.id)}
                                    >
                                      <span>{promise.title}</span>
                                      {typeof promise.cadenceChapters === 'number' && (
                                        <span className="outline-ep-promise-cadence">
                                          {t('outlinePage.storyUnits.promiseCadenceShort', {
                                            count: promise.cadenceChapters,
                                          })}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </SpringCollapse>
                      </div>
                    </SpringCollapse>
                  </li>
                );
              }}
            />
          );
        })()
      )}

      <Button
        className="outline-ep-refine"
        appearance="secondary"
        size="small"
        icon={<FluentIcon name="sparkle" />}
        disabled={aiDisabled || episodesLocked}
        title={lockedTitle}
        onClick={() => onRefineEpisodes(phaseTitle)}
      >
        {t('outline.refineEpisodes')}
      </Button>
    </section>
  );
}

/** 集纲行「⋯」：查看对应结构 / 交给工作台讨论 / 删除此集（确认由父层 requestConfirm）。 */
function EpisodeActionsMenu({
  ep,
  hasExistingChapter,
  aiDisabled,
  episodesLocked,
  episodeStructure,
  onDiscussEpisode,
  onRemoveEpisode,
  t,
}: {
  ep: EpisodeOutline;
  hasExistingChapter: boolean;
  aiDisabled: boolean;
  episodesLocked: boolean;
  episodeStructure: PhaseEpisodesProps['episodeStructure'];
  onDiscussEpisode: (ep: EpisodeOutline) => void;
  onRemoveEpisode: (ep: EpisodeOutline) => void;
  t: Translate;
}) {
  const restoreFocusTarget = useRestoreFocusTarget();
  const label = t('outline.epContextAria', { title: ep.title });
  return (
    <Menu positioning="below-end">
      <MenuTrigger disableButtonEnhancement>
        <Button
          {...restoreFocusTarget}
          className="outline-ep-context"
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="more" />}
          aria-label={label}
          title={label}
        />
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItem
            icon={<FluentIcon name="openInNew" />}
            onClick={() => episodeStructure.onView(ep)}
          >
            {t('outline.epViewStructure')}
          </MenuItem>
          <MenuItem
            icon={<FluentIcon name="edit" />}
            onClick={() => {
              void openOrCreateChapterForEpisode({
                episode: ep,
                action: hasExistingChapter ? 'open' : 'create',
                t,
              });
            }}
          >
            {t(
              hasExistingChapter
                ? 'outlinePage.episodeBridge.openChapter'
                : 'outlinePage.episodeBridge.createAndWrite',
            )}
          </MenuItem>
          <MenuItem
            icon={<FluentIcon name="sparkle" />}
            disabled={aiDisabled}
            onClick={() => {
              void openOrCreateChapterForEpisode({
                episode: ep,
                action: 'ai_draft',
                t,
              });
            }}
          >
            {t('outlinePage.episodeBridge.aiDraftChapter')}
          </MenuItem>
          <MenuDivider />
          <MenuItem
            icon={<FluentIcon name="chat" />}
            disabled={aiDisabled || episodesLocked}
            title={episodesLocked ? t('outline.episodesLockedHint') : undefined}
            onClick={() => onDiscussEpisode(ep)}
          >
            {t('outline.epDiscuss')}
          </MenuItem>
          <MenuDivider />
          <MenuItem
            icon={<FluentIcon name="delete" />}
            className="outline-ep-remove closure-menu-item--danger"
            disabled={episodesLocked}
            title={episodesLocked ? t('outline.episodesLockedHint') : undefined}
            onClick={() => onRemoveEpisode(ep)}
          >
            {t('outline.removeEpisode')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
