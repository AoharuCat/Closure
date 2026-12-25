import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  CARD_TEMPORAL_STATE_LIMITS,
  DEFAULT_WRITING_RULES_CONFIG,
  writingRulesConfigSchema,
  chapterRuleOverridesSchema,
  type ChapterRuleOverrides,
  type ChapterSubtextPacket,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { getDesktopBridge, getDesktopNamespace } from '../../../shared/api/callDesktop';
import { getChapterSubtextPacket, hasWorldSimV2Bridge } from '../../../shared/api/worldSim';
import { CHAPTER_SETTINGS_CHANGED_EVENT } from '../../../shared/hooks/useToolEvents';
import { translate } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { useWorldStateStore } from '../../../shared/store/worldStateStore';
import {
  canonicalProjectPath,
  isSameCanonicalProjectPath,
} from '../../../shared/store/canonicalProjectPath';
import { useToastStore } from '../../../shared/store/toastStore';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../../../shared/store/storage';
import { randomUUID } from '../../../shared/util/id';
import {
  getCachedWritingRules,
  readExistingProjectWritingRules,
  subscribeWritingRulesCache,
} from '../../writing-rules/writingRulesApi';
import * as P from './referenceDrawerProjections';

export {
  computeChapterPositionMap,
  parseChapterTimelinePosition,
  parseEpisodeRangeBounds,
  sanitizeInterludeFactSummary,
  scanEntitiesInManuscript,
} from './referenceDrawerProjections';
export type * from './referenceDrawerProjections';

export function isChapterEffectiveInternalUnlocked(
  bookDistributionProfile: WritingRulesConfig['bookDistributionProfile'] | string | undefined,
  chapterDistributionMode: string | undefined,
): boolean {
  if (bookDistributionProfile === 'adult_native_r18') return true;
  if (bookDistributionProfile === 'public_serialized') return false;
  return chapterDistributionMode === 'internal_unlocked';
}

export function resolveReferenceDualTrackFlags(params: {
  chapterInfo: Pick<P.ChapterPositionInfo, 'distributionMode'> | null | undefined;
  bookDistributionProfile: WritingRulesConfig['bookDistributionProfile'];
  positionMap: ReadonlyMap<string, Pick<P.ChapterPositionInfo, 'distributionMode'>>;
}): { dualTrackSanitizedActive: boolean; fullCanonMergeActive: boolean } {
  const { chapterInfo, bookDistributionProfile, positionMap } = params;
  if (!chapterInfo) return { dualTrackSanitizedActive: false, fullCanonMergeActive: false };
  const isTargetUnlocked = isChapterEffectiveInternalUnlocked(
    bookDistributionProfile,
    chapterInfo.distributionMode,
  );
  const dualTrackSanitizedActive =
    !isTargetUnlocked &&
    (bookDistributionProfile === 'dual_track_hybrid' ||
      Array.from(positionMap.values()).some((p) => p.distributionMode === 'internal_unlocked'));
  return { dualTrackSanitizedActive, fullCanonMergeActive: isTargetUnlocked };
}

const VALID_CANON_POLICIES = new Set([
  'facts_only_sanitized',
  'isolated_if_branch',
  'full_canon_merge',
]);

export function resolveEffectiveAuditChapterInfo(
  chapter: P.ExtendedNovelChapterMeta | null | undefined,
  referenceChapterInfo: P.ChapterPositionInfo | null | undefined,
  bookDistributionProfile: WritingRulesConfig['bookDistributionProfile'] | string | undefined,
): P.ChapterPositionInfo | null {
  if (!chapter) return null;
  const allowChapterUnlock = bookDistributionProfile !== 'public_serialized';
  if (referenceChapterInfo) {
    return !allowChapterUnlock && referenceChapterInfo.distributionMode === 'internal_unlocked'
      ? { ...referenceChapterInfo, distributionMode: 'public_platform' }
      : referenceChapterInfo;
  }
  const baseOrd = Math.max(1, chapter.sortOrder + 1);
  const isUnlockedChapter = allowChapterUnlock && chapter.distributionMode === 'internal_unlocked';
  const canonMemoryPolicy = VALID_CANON_POLICIES.has(chapter.canonMemoryPolicy ?? '')
    ? (chapter.canonMemoryPolicy as P.ChapterPositionInfo['canonMemoryPolicy'])
    : isUnlockedChapter
      ? 'facts_only_sanitized'
      : 'full_canon_merge';
  return {
    chapterId: chapter.id,
    mainlineOrdinal: baseOrd,
    timelinePosition: baseOrd,
    displayNumber: `${baseOrd}`,
    chapterKind: chapter.chapterKind ?? 'mainline',
    distributionMode: isUnlockedChapter ? 'internal_unlocked' : 'public_platform',
    canonMemoryPolicy,
  };
}

export interface ChapterAlignedReferenceResult {
  hasActiveChapter: boolean;
  chapterInfo: P.ChapterPositionInfo | null;
  horizonMode: P.ReferenceHorizonMode;
  setHorizonMode: (mode: P.ReferenceHorizonMode) => void;
  maxChapterOrdinal: number;
  maxTimelinePosition: number;
  dualTrackSanitizedActive: boolean;
  fullCanonMergeActive: boolean;
  inSceneCount: number;
  alignedCharacters: P.AlignedCharacterCardView[];
  alignedRelationships: P.AlignedRelationshipView[];
  activeSuppressions: P.ActiveSuppressionAlert[];
  alignedPropsAndLocations: P.AlignedPropOrLocationView[];
  pendingPromises: P.AlignedPromiseItemView[];
  activeGuardrails: P.ActiveWorldGuardrailView[];
  writingRules: WritingRulesConfig;
  chapterOverrides: ChapterRuleOverrides;
  pinnedCardIds: string[];
  pinnedPromiseIds: string[];
  effectiveRulesSummary: P.EffectiveChapterRulesSummary;
  updateChapterOverrides: (patch: Partial<ChapterRuleOverrides> | null) => Promise<void>;
  togglePinnedCard: (cardId: string) => Promise<void>;
  togglePinnedPromise: (promiseId: string) => Promise<void>;
  reloadWritingRules: () => Promise<void>;
}

function normalizePinList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const deduped = Array.from(
    new Set(
      raw
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim()),
    ),
  );
  return deduped.length > 0 ? deduped : undefined;
}

function togglePinId(current: readonly string[], id: string): string[] | undefined {
  const trimmed = id.trim();
  if (!trimmed) return current.length > 0 ? [...current] : undefined;
  const exists = current.includes(trimmed);
  const next = exists ? current.filter((item) => item !== trimmed) : [...current, trimmed];
  return next.length > 0 ? next : undefined;
}

function sanitizeOverridesEntry(raw: Record<string, unknown>): ChapterRuleOverrides {
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (k === 'pinnedCardIds' || k === 'pinnedPromiseIds') {
      const normalized = normalizePinList(v);
      if (normalized) cleaned[k] = normalized;
    } else cleaned[k] = v;
  }
  return cleaned as ChapterRuleOverrides;
}

function patchSingleChapterOverridesInStore(
  store: ReturnType<typeof useAppStore.getState>,
  chapterId: string,
  ruleOverrides: ChapterRuleOverrides | undefined,
): void {
  store.setNovelChapters(
    (store.novelChapters as P.ExtendedNovelChapterMeta[]).map((ch) =>
      ch.id === chapterId ? { ...ch, ruleOverrides } : ch,
    ),
    { persist: false },
  );
}

const CHAPTER_OVERRIDES_REL_PATH = 'settings/chapter-rule-overrides.json';

function joinProjectPath(projectPath: string, relPath: string): string {
  const sep = projectPath.includes('\\') ? '\\' : '/';
  const cleanRoot = projectPath.replace(/[\\/]+$/, '');
  const cleanRel = relPath.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}

function parseDiskOverridesMap(raw: string): Record<string, ChapterRuleOverrides> | null {
  if (!raw.trim()) return {};
  const parsedMap = JSON.parse(raw) as unknown;
  if (!parsedMap || typeof parsedMap !== 'object' || Array.isArray(parsedMap)) return null;
  const validMap: Record<string, ChapterRuleOverrides> = {};
  for (const [cid, val] of Object.entries(parsedMap as Record<string, unknown>)) {
    const check = chapterRuleOverridesSchema.safeParse(val);
    if (check.success) validMap[cid] = check.data;
  }
  return validMap;
}

function parseCreativeWritingRules(
  creativeFields: Record<string, unknown> | undefined,
): WritingRulesConfig | null {
  const parsed = writingRulesConfigSchema.safeParse(creativeFields?.writing_rules);
  return parsed.success ? parsed.data : null;
}

function readLocalOverridesMap(projectPath: string | null): Record<string, ChapterRuleOverrides> {
  if (!projectPath) return {};
  try {
    const raw = readTypedStorage(STORAGE_KEYS.writingChapterOverrides(projectPath));
    return raw ? (parseDiskOverridesMap(raw) ?? {}) : {};
  } catch {
    return {};
  }
}

function writeLocalOverridesMap(
  projectPath: string | null,
  map: Record<string, ChapterRuleOverrides>,
): void {
  if (!projectPath) return;
  writeTypedStorage(STORAGE_KEYS.writingChapterOverrides(projectPath), JSON.stringify(map));
}

const EMPTY_MEMORY_ENTRIES: Array<Record<string, unknown>> = [];
const ON_STAGE_CHARACTER_TYPES = new Set(['character', 'persona', 'npc']);

export function useChapterAlignedReference(input: {
  activeChapter: P.ExtendedNovelChapterMeta | null;
  manuscriptPath: string | null;
  manuscriptTextOverride?: string;
  enabled?: boolean;
}): ChapterAlignedReferenceResult {
  const { activeChapter, manuscriptPath, manuscriptTextOverride, enabled = true } = input;
  const activeProjectId = useAppStore((s) => s.currentProject?.projectId ?? null);
  const activeProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const canonicalProjectKey = activeProjectPath ? canonicalProjectPath(activeProjectPath) : '';
  const storeWritingRules = useAppStore((s) =>
    canonicalProjectKey ? s.projectWritingRulesByPath?.[canonicalProjectKey] : undefined,
  );
  const novelChapters = useAppStore((s) => s.novelChapters) as P.ExtendedNovelChapterMeta[];
  const creativeFields = useAppStore((s) => s.creativeFields) as Record<string, unknown>;
  const memoryEntries = useAppStore((s) => {
    const direct = (s as unknown as { memoryEntries?: unknown[] }).memoryEntries;
    const fromFields = (s.creativeFields as Record<string, unknown>)?.story_memory;
    return (direct ?? (Array.isArray(fromFields) ? fromFields : EMPTY_MEMORY_ENTRIES)) as Array<
      Record<string, unknown>
    >;
  });
  const worldSimDashboard = useWorldStateStore((s) => s.worldSimDashboard);

  const [horizonMode, setHorizonMode] = useState<P.ReferenceHorizonMode>('pre_chapter_baseline');
  const [subtextPacket, setSubtextPacket] = useState<ChapterSubtextPacket | null>(null);
  const cachedWritingRules = useSyncExternalStore(
    subscribeWritingRulesCache,
    () => getCachedWritingRules(activeProjectPath),
    () => null,
  );
  const [preferStoreRules, setPreferStoreRules] = useState(false);
  const prevRulesRef = useRef({ cached: cachedWritingRules, store: storeWritingRules });
  useEffect(() => {
    const prev = prevRulesRef.current;
    const cacheChanged = cachedWritingRules !== prev.cached;
    const storeChanged = storeWritingRules !== prev.store;
    prevRulesRef.current = { cached: cachedWritingRules, store: storeWritingRules };
    if (cacheChanged) setPreferStoreRules(false);
    else if (storeChanged) setPreferStoreRules(Boolean(storeWritingRules));
  }, [cachedWritingRules, storeWritingRules]);
  const writingRules = useMemo<WritingRulesConfig>(
    () =>
      (preferStoreRules
        ? (storeWritingRules ?? cachedWritingRules)
        : (cachedWritingRules ?? storeWritingRules)) ??
      parseCreativeWritingRules(creativeFields) ??
      DEFAULT_WRITING_RULES_CONFIG,
    [preferStoreRules, cachedWritingRules, storeWritingRules, creativeFields?.writing_rules],
  );
  const [overridesByChapterId, setOverridesByChapterId] = useState<
    Record<string, ChapterRuleOverrides>
  >(() => readLocalOverridesMap(activeProjectPath));
  const [ipcRelations, setIpcRelations] = useState<P.AlignedRelationshipView[]>([]);
  const [ipcStateByCardName, setIpcStateByCardName] = useState<
    Record<string, { state: string; chapterLabel?: string }>
  >({});

  const overridesReqSeqRef = useRef(0);
  const overridesWriteInFlightRef = useRef(0);
  const graphReqSeqRef = useRef(0);
  const subtextReqSeqRef = useRef(0);

  const reloadChapterOverridesFromDisk = useCallback(async () => {
    const readFile = getDesktopNamespace('fs')?.readFile;
    if (
      !activeProjectPath ||
      typeof readFile !== 'function' ||
      overridesWriteInFlightRef.current > 0
    )
      return;
    const seq = ++overridesReqSeqRef.current;
    const targetProject = activeProjectPath;
    try {
      const raw = await readFile(joinProjectPath(targetProject, CHAPTER_OVERRIDES_REL_PATH));
      const stillCurrent =
        seq === overridesReqSeqRef.current &&
        overridesWriteInFlightRef.current === 0 &&
        isSameCanonicalProjectPath(useAppStore.getState().currentProject?.path, targetProject);
      if (!stillCurrent) return;
      const validMap =
        raw === null ? {} : typeof raw === 'string' ? parseDiskOverridesMap(raw) : null;
      if (!validMap) return;
      setOverridesByChapterId(validMap);
      writeLocalOverridesMap(targetProject, validMap);
      const store = useAppStore.getState();
      let changed = false;
      const nextChapters = (store.novelChapters as P.ExtendedNovelChapterMeta[]).map((ch) => {
        const nextOv = validMap[ch.id];
        const nextVal = nextOv && Object.keys(nextOv).length > 0 ? nextOv : undefined;
        if (JSON.stringify(ch.ruleOverrides ?? null) === JSON.stringify(nextVal ?? null)) return ch;
        changed = true;
        return { ...ch, ruleOverrides: nextVal };
      });
      if (changed) store.setNovelChapters(nextChapters, { persist: false });
    } catch {
      // Optional chapter overrides file
    }
  }, [activeProjectPath]);

  useEffect(() => {
    setHorizonMode('pre_chapter_baseline');
    setOverridesByChapterId(readLocalOverridesMap(activeProjectPath));
    setPreferStoreRules(false);
    if (!activeProjectPath || typeof window === 'undefined') return;
    const onSettingsChanged = (event: Event) => {
      const { projectPath: evPath, kind } =
        (event as CustomEvent<{ projectPath?: string; kind?: string }>).detail ?? {};
      if (
        evPath &&
        isSameCanonicalProjectPath(evPath, activeProjectPath) &&
        (kind === 'rule-overrides' || kind === 'all')
      ) {
        void reloadChapterOverridesFromDisk();
      }
    };
    window.addEventListener(CHAPTER_SETTINGS_CHANGED_EVENT, onSettingsChanged);
    return () => window.removeEventListener(CHAPTER_SETTINGS_CHANGED_EVENT, onSettingsChanged);
  }, [activeProjectPath, reloadChapterOverridesFromDisk]);

  const reloadWritingRules = useCallback(async () => {
    if (!activeProjectPath || !getDesktopBridge()) return;
    await Promise.all([
      readExistingProjectWritingRules(activeProjectPath),
      reloadChapterOverridesFromDisk(),
    ]);
  }, [activeProjectPath, reloadChapterOverridesFromDisk]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const st = useAppStore.getState();
      if (!st.manuscriptInspection && !st.savedManuscriptReturn) void reloadWritingRules();
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, reloadWritingRules]);

  const positionMap = useMemo(
    () => P.computeChapterPositionMap(novelChapters, writingRules.bookDistributionProfile),
    [novelChapters, writingRules.bookDistributionProfile],
  );
  const chapterInfo = useMemo(
    () => P.resolveChapterPositionInfo(activeChapter, positionMap),
    [activeChapter, positionMap],
  );
  const { maxChapterOrdinal, maxTimelinePosition } = useMemo(
    () => P.computeHorizonBounds(chapterInfo, horizonMode),
    [chapterInfo, horizonMode],
  );

  const readCurrentManuscriptText = useCallback((): string => {
    if (typeof manuscriptTextOverride === 'string') return manuscriptTextOverride;
    if (!manuscriptPath) return '';
    const normTarget = canonicalProjectPath(manuscriptPath);
    const files = useAppStore.getState().openFiles;
    return files.find((f) => canonicalProjectPath(f.path) === normTarget)?.content ?? '';
  }, [manuscriptTextOverride, manuscriptPath]);

  const [debouncedManuscriptText, setDebouncedManuscriptText] = useState(readCurrentManuscriptText);
  const lastChapterIdRef = useRef<string | null>(activeChapter?.id ?? null);
  const lastSeenTextRef = useRef<string>(debouncedManuscriptText);

  useEffect(() => {
    const currentId = activeChapter?.id ?? null;
    const initial = readCurrentManuscriptText();
    lastSeenTextRef.current = initial;
    if (lastChapterIdRef.current !== currentId) {
      lastChapterIdRef.current = currentId;
      setDebouncedManuscriptText(initial);
    } else if (typeof manuscriptTextOverride === 'string') {
      const timer = window.setTimeout(() => setDebouncedManuscriptText(initial), 600);
      return () => window.clearTimeout(timer);
    } else if (initial !== debouncedManuscriptText) {
      setDebouncedManuscriptText(initial);
    }

    if (typeof manuscriptTextOverride === 'string' || !manuscriptPath) return;

    let timer: number | undefined;
    const normTarget = canonicalProjectPath(manuscriptPath);
    const unsub = useAppStore.subscribe((state) => {
      const nextText =
        state.openFiles.find((f) => canonicalProjectPath(f.path) === normTarget)?.content ?? '';
      if (nextText === lastSeenTextRef.current) return;
      lastSeenTextRef.current = nextText;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        setDebouncedManuscriptText(nextText);
      }, 600);
    });

    return () => {
      unsub();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeChapter?.id, manuscriptPath, manuscriptTextOverride, readCurrentManuscriptText]);

  const rawAssetCards = useMemo<P.RawAssetCard[]>(
    () => P.unwrapCollection<P.RawAssetCard>(creativeFields?.asset_cards, ['cards']),
    [creativeFields?.asset_cards],
  );

  useEffect(() => {
    const seq = ++graphReqSeqRef.current;
    const resetGraph = () => {
      setIpcRelations([]);
      setIpcStateByCardName({});
    };
    const cg = getDesktopNamespace('characterGraph');
    const readOptions = cg?.readCharacterGraphSelectionOptions;
    const selectContext = cg?.selectCharacterGraphContext;
    if (
      !enabled ||
      !activeProjectId ||
      !activeProjectPath ||
      !chapterInfo ||
      typeof readOptions !== 'function' ||
      typeof selectContext !== 'function'
    ) {
      resetGraph();
      return;
    }

    void (async () => {
      try {
        const options = await readOptions.call(cg, {
          projectId: activeProjectId,
          requestId: randomUUID(),
          mode: 'history',
        });
        if (!options || seq !== graphReqSeqRef.current) return;
        const horizons = (options.horizons ?? []).filter((h) => h.ordinal <= maxTimelinePosition);
        const times = options.times ?? [];
        const viewpoints = options.viewpoints ?? [];
        const chosenHorizon = horizons[horizons.length - 1];
        const chosenTime =
          times.find((tm) => tm.kind === 'actual-ordinal') ??
          [...times]
            .reverse()
            .find((tm) => tm.kind === 'legacy-record-order' && tm.ceiling <= maxTimelinePosition);
        const chosenVp = viewpoints.find((vp) => vp.kind === 'reader') ?? viewpoints[0];
        if (!chosenHorizon || !chosenTime || !chosenVp) {
          resetGraph();
          return;
        }

        const ctxRes = await selectContext.call(cg, {
          projectId: activeProjectId,
          requestId: randomUUID(),
          mode: options.mode,
          sourceRevision: options.sourceRevision,
          optionsRevision: options.optionsRevision,
          horizonId: chosenHorizon.id,
          timeId: chosenTime.id,
          viewpointId: chosenVp.id,
        });
        if (!ctxRes || ctxRes.status !== 'available' || seq !== graphReqSeqRef.current) return;

        const queryGraph = cg?.queryCharacterGraph;
        const readChars = cg?.readCharacterGraphCharacters;
        if (typeof queryGraph === 'function' && typeof readChars === 'function') {
          const choices = await readChars.call(cg, {
            requestId: randomUUID(),
            context: ctxRes.context,
          });
          if (seq !== graphReqSeqRef.current) return;
          const focusNodeIds = (choices?.characters ?? [])
            .map((c) => c.nodeId)
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
          if (focusNodeIds.length > 0) {
            const page = await queryGraph.call(cg, {
              requestId: randomUUID(),
              context: ctxRes.context,
              focusNodeIds,
              budget: { maxNodes: 24, maxEdges: 48, maxDepth: 1, maxWork: 200 },
              direction: 'both',
            });
            if (seq !== graphReqSeqRef.current) return;
            const nodeLabelById = new Map<string, string>();
            for (const node of page?.nodes ?? [])
              if (node.id && node.label) nodeLabelById.set(node.id, node.label);
            for (const ch of choices?.characters ?? []) {
              if (ch.nodeId && ch.card?.name && !nodeLabelById.has(ch.nodeId))
                nodeLabelById.set(ch.nodeId, ch.card.name);
            }
            setIpcRelations(
              (page?.edges ?? [])
                .map((edge) => {
                  const currentEv = edge.evidence?.find(
                    (ev) => ev.status === 'current' && Boolean(ev.navigationRef),
                  );
                  return {
                    id: edge.id,
                    fromName: nodeLabelById.get(edge.from) ?? edge.from,
                    toName: nodeLabelById.get(edge.to) ?? edge.to,
                    relationLabel: edge.label ?? edge.relationType,
                    summary: currentEv?.excerpt ?? edge.evidence?.[0]?.excerpt ?? '',
                    chapterOrdinal: chosenHorizon.ordinal,
                    chapterDisplay: String(chosenHorizon.ordinal),
                    isSanitizedFromInterlude: false,
                    graphContext: ctxRes.context,
                    graphEvidence: currentEv,
                  };
                })
                .filter((r) => r.fromName && r.toName),
            );
          }
        }

        const readTemporal = cg?.readCardTemporalState;
        if (typeof readTemporal === 'function') {
          const charCards = rawAssetCards
            .filter((c) => P.normalizeCardIdentity(c).cardType === 'character')
            .slice(0, 6);
          const nextMap: Record<string, { state: string; chapterLabel?: string }> = {};
          for (const card of charCards) {
            const { strictId: cardId, name: cardName } = P.normalizeCardIdentity(card);
            if (!cardId || !cardName) continue;
            const stateView = await readTemporal.call(cg, {
              requestId: randomUUID(),
              context: ctxRes.context,
              cardId,
              budget: { ...CARD_TEMPORAL_STATE_LIMITS },
            });
            if (seq !== graphReqSeqRef.current) return;
            if (stateView && (stateView.status === 'available' || stateView.status === 'partial')) {
              const parts: string[] = [];
              for (const f of stateView.fields) {
                const v: unknown = f.state;
                if (typeof v === 'string' && v.trim()) parts.push(v.trim());
                else if (typeof v === 'number' || typeof v === 'boolean') parts.push(String(v));
                else if (v && typeof v === 'object') {
                  for (const sub of Object.values(v as Record<string, unknown>))
                    if (typeof sub === 'string' && sub.trim()) parts.push(sub.trim());
                }
              }
              if (parts.length > 0) {
                nextMap[cardName] = {
                  state: parts.slice(0, 2).join(' · '),
                  chapterLabel: String(chosenHorizon.ordinal),
                };
              }
            }
          }
          setIpcStateByCardName(nextMap);
        }
      } catch {
        if (seq === graphReqSeqRef.current) resetGraph();
      }
    })();
  }, [activeProjectId, activeProjectPath, chapterInfo, maxTimelinePosition, rawAssetCards]);

  const rawEpisodes = useMemo(
    () =>
      P.unwrapCollection<Record<string, unknown>>(creativeFields?.episode_outlines, ['episodes']),
    [creativeFields?.episode_outlines],
  );
  const episodeIdToOrdinal = useMemo(
    () => P.buildEpisodeIdToOrdinalMap(rawEpisodes),
    [rawEpisodes],
  );
  const activeEpisode = useMemo(
    () => P.findActiveEpisode(activeChapter, chapterInfo, rawEpisodes),
    [activeChapter, chapterInfo, rawEpisodes],
  );
  const textEntityHits = useMemo(
    () => P.scanEntitiesInManuscript(debouncedManuscriptText, rawAssetCards),
    [debouncedManuscriptText, rawAssetCards],
  );

  useEffect(() => {
    const seq = ++subtextReqSeqRef.current;
    if (!enabled || !activeProjectPath || !chapterInfo || !hasWorldSimV2Bridge()) {
      setSubtextPacket(null);
      return;
    }

    const activeEpisodeId =
      activeChapter?.episodeId ??
      (activeEpisode && typeof activeEpisode.id === 'string' && activeEpisode.id.trim()
        ? activeEpisode.id.trim()
        : undefined);
    let targetEpisodeId = activeEpisodeId ?? chapterInfo.chapterId;
    if (horizonMode === 'pre_chapter_baseline' && maxChapterOrdinal > 0) {
      const prevEp = rawEpisodes.find(
        (ep, idx) =>
          (typeof ep.episode_number === 'number'
            ? ep.episode_number
            : typeof ep.ordinal === 'number'
              ? ep.ordinal
              : typeof ep.index === 'number'
                ? ep.index + 1
                : idx + 1) === maxChapterOrdinal,
      );
      const prevId = prevEp && typeof prevEp.id === 'string' ? prevEp.id.trim() : '';
      if (prevId) targetEpisodeId = prevId;
    }

    const onStageIds = Array.from(textEntityHits.keys()).filter((id) =>
      rawAssetCards.some((card) => {
        const identity = P.normalizeCardIdentity(card);
        return (
          identity.id === id &&
          (ON_STAGE_CHARACTER_TYPES.has(identity.cardType) || Boolean(card.masqueradeIdentities))
        );
      }),
    );

    void (async () => {
      const res = await getChapterSubtextPacket({
        projectPath: activeProjectPath,
        episodeId: targetEpisodeId,
        ...(onStageIds.length > 0 ? { onStageCharacterIds: onStageIds } : {}),
      });
      if (seq !== subtextReqSeqRef.current) return;
      setSubtextPacket(res.ok && res.packet ? res.packet : null);
    })();
  }, [
    enabled,
    activeProjectPath,
    activeChapter?.episodeId,
    activeEpisode,
    chapterInfo,
    horizonMode,
    maxChapterOrdinal,
    rawEpisodes,
    textEntityHits,
    rawAssetCards,
  ]);

  const { dualTrackSanitizedActive, fullCanonMergeActive } = useMemo(
    () =>
      resolveReferenceDualTrackFlags({
        chapterInfo,
        bookDistributionProfile: writingRules.bookDistributionProfile,
        positionMap,
      }),
    [chapterInfo, writingRules.bookDistributionProfile, positionMap],
  );

  const characterNameById = useMemo(
    () => P.buildCharacterNameByIdMap(rawAssetCards),
    [rawAssetCards],
  );
  const horizonCtx = useMemo<P.HorizonProjectionContext>(
    () => ({
      chapterInfo,
      positionMap,
      episodeIdToOrdinal,
      maxTimelinePosition,
      fullCanonMergeActive,
    }),
    [chapterInfo, positionMap, episodeIdToOrdinal, maxTimelinePosition, fullCanonMergeActive],
  );

  const alignedCharacters = useMemo(
    () =>
      P.projectAlignedCharacters(horizonCtx, {
        activeEpisode,
        rawAssetCards,
        textEntityHits,
        rawEpisodes,
        memoryEntries,
        ipcStateByCardName,
        characterNameById,
        sceneAgendaSubtexts: subtextPacket?.sceneAgendaSubtexts,
        activeActorClocks: worldSimDashboard?.activeActorClocks,
      }),
    [
      horizonCtx,
      activeEpisode,
      rawAssetCards,
      textEntityHits,
      rawEpisodes,
      memoryEntries,
      ipcStateByCardName,
      characterNameById,
      subtextPacket?.sceneAgendaSubtexts,
      worldSimDashboard?.activeActorClocks,
    ],
  );
  const alignedRelationships = useMemo(
    () =>
      P.projectAlignedRelationships(horizonCtx, {
        alignedCharacters,
        rawGraph: creativeFields?.relationship_graph,
        characterNameById,
        ipcRelations,
      }),
    [
      horizonCtx,
      alignedCharacters,
      creativeFields?.relationship_graph,
      characterNameById,
      ipcRelations,
    ],
  );
  const activeSuppressions = useMemo(
    () => P.projectActiveSuppressions(horizonCtx, rawAssetCards, activeChapter?.episodeId),
    [horizonCtx, rawAssetCards, activeChapter?.episodeId],
  );
  const alignedPropsAndLocations = useMemo(
    () =>
      P.projectAlignedPropsAndLocations(horizonCtx, activeEpisode, rawAssetCards, textEntityHits),
    [horizonCtx, activeEpisode, rawAssetCards, textEntityHits],
  );
  const pendingPromises = useMemo(
    () => P.projectPendingPromises(horizonCtx, activeEpisode, creativeFields?.promise_registry),
    [horizonCtx, activeEpisode, creativeFields?.promise_registry],
  );
  const activeGuardrails = useMemo(
    () =>
      P.projectActiveGuardrails(creativeFields?.world_setting, creativeFields?.world_guardrails),
    [creativeFields?.world_setting, creativeFields?.world_guardrails],
  );

  const chapterOverrides = useMemo<ChapterRuleOverrides>(
    () =>
      activeChapter
        ? {
            ...(activeChapter.ruleOverrides ?? {}),
            ...(overridesByChapterId[activeChapter.id] ?? {}),
          }
        : {},
    [activeChapter, overridesByChapterId],
  );
  const pinnedCardIds = useMemo(
    () => normalizePinList(chapterOverrides.pinnedCardIds) ?? [],
    [chapterOverrides.pinnedCardIds],
  );
  const pinnedPromiseIds = useMemo(
    () => normalizePinList(chapterOverrides.pinnedPromiseIds) ?? [],
    [chapterOverrides.pinnedPromiseIds],
  );
  const effectiveRulesSummary = useMemo(
    () => P.computeEffectiveRulesSummary(writingRules, chapterOverrides),
    [writingRules, chapterOverrides],
  );

  const updateChapterOverrides = useCallback(
    async (patch: Partial<ChapterRuleOverrides> | null) => {
      if (!activeChapter) return;
      overridesWriteInFlightRef.current += 1;
      overridesReqSeqRef.current += 1;
      try {
        const fsApi = getDesktopNamespace('fs');
        const ovPath = activeProjectPath
          ? joinProjectPath(activeProjectPath, CHAPTER_OVERRIDES_REL_PATH)
          : '';
        let diskMap: Record<string, ChapterRuleOverrides> | null = null;
        if (ovPath && typeof fsApi?.readFile === 'function') {
          try {
            const raw = await fsApi.readFile(ovPath);
            if (typeof raw === 'string') diskMap = parseDiskOverridesMap(raw);
          } catch {
            // Optional or unreadable overrides file on disk
          }
        }
        overridesReqSeqRef.current += 1;
        const diskForChapter = diskMap?.[activeChapter.id] ?? {};
        const nextForChapter: ChapterRuleOverrides =
          patch === null
            ? {}
            : sanitizeOverridesEntry({ ...diskForChapter, ...chapterOverrides, ...patch });
        const nextMap: Record<string, ChapterRuleOverrides> = diskMap
          ? { ...diskMap }
          : { ...overridesByChapterId };
        if (Object.keys(nextForChapter).length === 0) delete nextMap[activeChapter.id];
        else nextMap[activeChapter.id] = nextForChapter;

        const prevOverridesMap = overridesByChapterId;
        const store = useAppStore.getState();
        const prevOv = (store.novelChapters as P.ExtendedNovelChapterMeta[]).find(
          (ch) => ch.id === activeChapter.id,
        )?.ruleOverrides;
        setOverridesByChapterId(nextMap);
        writeLocalOverridesMap(activeProjectPath, nextMap);
        patchSingleChapterOverridesInStore(
          store,
          activeChapter.id,
          Object.keys(nextForChapter).length > 0 ? nextForChapter : undefined,
        );
        if (ovPath && fsApi?.writeFile) {
          try {
            if (typeof fsApi.createEntry === 'function') {
              await fsApi.createEntry(joinProjectPath(activeProjectPath!, 'settings'), true);
            }
            const writeOk = await fsApi.writeFile(ovPath, JSON.stringify(nextMap, null, 2));
            if (writeOk === false) throw new Error('chapter-rule-overrides-write-failed');
          } catch {
            writeLocalOverridesMap(activeProjectPath, prevOverridesMap);
            const latest = useAppStore.getState();
            if (latest.currentProject?.path === activeProjectPath) {
              setOverridesByChapterId(prevOverridesMap);
              patchSingleChapterOverridesInStore(latest, activeChapter.id, prevOv);
              const msg = translate(
                latest.resolvedLocale ?? 'zh-CN',
                'modelRoles.saveFailedRestored',
              );
              useToastStore.getState().showToast(msg, 'error', 5000);
            }
          }
        }
      } finally {
        overridesWriteInFlightRef.current -= 1;
      }
    },
    [activeChapter, chapterOverrides, overridesByChapterId, activeProjectPath],
  );

  const togglePinnedCard = useCallback(
    (id: string) => updateChapterOverrides({ pinnedCardIds: togglePinId(pinnedCardIds, id) }),
    [pinnedCardIds, updateChapterOverrides],
  );
  const togglePinnedPromise = useCallback(
    (id: string) => updateChapterOverrides({ pinnedPromiseIds: togglePinId(pinnedPromiseIds, id) }),
    [pinnedPromiseIds, updateChapterOverrides],
  );

  const inSceneCount =
    alignedCharacters.filter((c) => c.inText || c.inOutline).length +
    alignedPropsAndLocations.length;

  return {
    hasActiveChapter: Boolean(activeChapter),
    chapterInfo,
    horizonMode,
    setHorizonMode,
    maxChapterOrdinal,
    maxTimelinePosition,
    dualTrackSanitizedActive,
    fullCanonMergeActive,
    inSceneCount,
    alignedCharacters,
    alignedRelationships,
    activeSuppressions,
    alignedPropsAndLocations,
    pendingPromises,
    activeGuardrails,
    writingRules,
    chapterOverrides,
    pinnedCardIds,
    pinnedPromiseIds,
    effectiveRulesSummary,
    updateChapterOverrides,
    togglePinnedCard,
    togglePinnedPromise,
    reloadWritingRules,
  };
}
