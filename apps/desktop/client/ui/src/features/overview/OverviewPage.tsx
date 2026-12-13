import { useState, useEffect, useRef } from 'react';
import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Badge,
  Button,
  Dropdown,
  Field,
  FluentIcon,
  Input,
  Option,
  Tag,
  TagGroup,
  ToggleButton,
  makeStyles,
} from '../../shared/components/fluent';
import {
  AddRegular,
  CameraRegular,
  DismissRegular,
  ImageAddRegular,
  LocationRegular,
  OpenRegular,
  ShieldRegular,
} from '@fluentui/react-icons';
import { PanelEmpty } from '../../shared/components/panel';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { SpringCollapse, useReducedMotion } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { getAsyncShellBridge } from '../../shared/store/chapterDiskDerivation';
import {
  FLUSH_PENDING_EDITS_EVENT,
  flushAllBeforeSaveOrCommit,
} from '../../shared/hooks/useCloseGuard';
import { randomUUID } from '../../shared/util/id';
import { normalizePath } from '../../shared/utils/paths';
import { resolveProjectCoverUrl } from '../../shared/utils/projectCoverUrl';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { openWriting } from '../editor/openWriting';
import { CommercialCompassSection } from './CommercialCompassSection';
import { CreativePhilosophySection } from './CreativePhilosophySection';
import { ContentModeSwitchConfirmDialog } from './ContentModeSwitchConfirmDialog';
import { GenreCascadeBar } from './GenreCascadeBar';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';
import {
  MapTransitionPrecursorsBar,
  type OverviewLocationCardLite,
} from './MapTransitionPrecursorsBar';
import {
  OverviewCoverDirectorBanner,
  OverviewCoverStudioTrigger,
} from './OverviewCoverVisualAnchor';
import { OverviewPhaseAndStats, deriveOverviewProjectPhase } from './OverviewPhaseAndStats';
import { OverviewSynopsisField } from './OverviewSynopsisField';
import { RhythmRulerSection } from './RhythmRulerSection';
import { WorkingStyleSection } from './WorkingStyleSection';
import { WorldGuardrailsSection } from './WorldGuardrailsSection';
import { ensureSafeDeletePortalMounted, useSafeDeleteStore } from '../safe-delete';
import './overviewSetup.css';
import { gitIsRepo, gitLog, gitCreateNode } from '../../shared/api/git';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { useTourStore } from '../tour/tourStore';
import {
  BOOK_DISTRIBUTION_PROFILES,
  collectAllStoryUnits,
  filterGenreTaxonomyForContentMode,
  type BookDistributionProfile,
  type EpisodeOutline,
  type GenreAxis,
  type GenreAxisValue,
  type GitCommitEntry,
  type NarrativePerson,
  type NarrativePerspective,
  type PovMode,
  type ProtagonistFocus,
} from '@closure/shared-contracts';
import type { z } from 'zod';
import type {
  outlineV2Schema,
  worldSettingSchema,
  assetCardSchema,
  creativeBriefSchema,
} from '@closure/shared-contracts';

type OutlineV2 = z.infer<typeof outlineV2Schema>;
type WorldSetting = z.infer<typeof worldSettingSchema>;
type AssetCard = z.infer<typeof assetCardSchema>;
type CreativeBrief = z.infer<typeof creativeBriefSchema>;

const PERSON_OPTIONS: readonly NarrativePerson[] = [
  'first_person',
  'third_person',
  'second_person',
];
const PRIMARY_POV_OPTIONS: readonly PovMode[] = [
  'single_limited',
  'dual_pov',
  'multi_pov',
  'omniscient',
];
const FOCUS_OPTIONS: readonly ProtagonistFocus[] = [
  'male_lead',
  'female_lead',
  'dual_lead',
  'ensemble',
];

const SCALE_BADGE_KEYS: Record<BookDistributionProfile, string> = {
  public_serialized: 'overviewSetup.scaleBadgeAllAges',
  dual_track_hybrid: 'overviewSetup.scaleBadgeDualTrack',
  adult_native_r18: 'overviewSetup.scaleBadgeR18',
};

export function allocateVolumeChapters(
  count: number,
  totalTarget: number,
  mode: 'even' | 'ascending' | 'three_act',
): number[] {
  if (count <= 0) return [];
  const target = totalTarget > 0 ? Math.round(totalTarget) : Math.max(count * 30, 90);
  if (count === 1) return [target];

  if (mode === 'even') {
    const base = Math.floor(target / count);
    const remainder = target - base * count;
    return Array.from({ length: count }, (_, i) => base + (i < remainder ? 1 : 0));
  }

  if (mode === 'ascending') {
    const weights = Array.from({ length: count }, (_, i) => i + 2);
    const weightSum = weights.reduce((s, w) => s + w, 0);
    const raw = weights.map((w) => Math.max(1, Math.floor((target * w) / weightSum)));
    let diff = target - raw.reduce((s, v) => s + v, 0);
    let idx = count - 1;
    while (diff > 0) {
      raw[idx] += 1;
      diff -= 1;
      idx = idx > 0 ? idx - 1 : count - 1;
    }
    return raw;
  }

  // three_act
  if (count === 2) {
    const first = Math.max(1, Math.round(target * 0.35));
    return [first, Math.max(1, target - first)];
  }
  if (count === 3) {
    const act1 = Math.max(1, Math.round(target * 0.2));
    const act3 = Math.max(1, Math.round(target * 0.25));
    const act2 = Math.max(1, target - act1 - act3);
    return [act1, act2, act3];
  }
  const opening = Math.max(1, Math.round(target * 0.18));
  const finale = Math.max(1, Math.round(target * 0.22));
  const middleTotal = Math.max(count - 2, target - opening - finale);
  const middleSplits = allocateVolumeChapters(count - 2, middleTotal, 'even');
  return [opening, ...middleSplits, finale];
}

// 轴标签走 i18n（UI 可见文案纪律）；值本身是内容术语不 i18n（mirror FormChipsControl
// 的 VocabSuggestion 词表快选先例——值直显、只有框架文案进 locale）。
const GENRE_AXIS_LABEL_KEYS: Record<GenreAxis['key'], string> = {
  domain: 'overview.genreAxisDomain',
  orientation: 'overview.genreAxisOrientation',
  creation: 'overview.genreAxisCreation',
  trope: 'overview.genreAxisTrope',
  style: 'overview.genreAxisStyle',
};

const DEBOUNCE_MS = 500;

const useOverviewHandoffStyles = makeStyles({
  resumeActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 'var(--space-xs)',
  },
});

function relativeTime(
  ts: number,
  t: (k: string, v?: Record<string, string | number>) => string,
): string {
  const mins = Math.floor((Date.now() - ts * 1000) / 60000);
  if (mins < 1) return t('timeline.timeJustNow');
  if (mins < 60) return t('timeline.timeMinutesAgo', { value: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t('timeline.timeHoursAgo', { value: hrs });
  const days = Math.floor(hrs / 24);
  return t('timeline.timeDaysAgo', { value: days });
}

export function OverviewPage() {
  const handoffStyles = useOverviewHandoffStyles();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const reducedMotion = useReducedMotion();
  const project = useAppStore((s) => s.currentProject);
  const isSandboxShowcase = isSandboxShowcaseMeta(project);
  const chapters = useAppStore((s) => s.novelChapters) as NovelChapterMeta[];
  const documentHydrated = useAppStore((s) => s.projectDocumentHydrated);
  const activeFilePath = useAppStore((s) => s.activeFilePath);
  const writingChapterId = useAppStore((s) => s.writingChapterId);
  const updateProjectMeta = useAppStore((s) => s.updateProjectMeta);
  const saveProject = useAppStore((s) => s.saveProject);
  const showToast = useToastStore((s) => s.showToast);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const atlasSnapshot = useAppStore((s) => s.atlasSnapshot);
  const refreshAtlasSnapshot = useAppStore((s) => s.refreshAtlasSnapshot);
  // 设定页跳转闭环（B 波 polish，task 08-30；CR P12/P20 修订）：统计条人物/地点数可点 →
  // 设定页（PatchReviewPanel toast→setActivePage 跳转先例同款通道；setSettingTypeFilter
  // 预选类型——slice 未水合先读回持久化基线再叠加，不覆盖既有视图态，CR P2①）。
  const setSettingTypeFilter = useAppStore((s) => s.setSettingTypeFilter);

  const outline = useAppStore((s) => s.creativeFields.outline) as OutlineV2 | undefined;
  const worldSetting = useAppStore((s) => s.creativeFields.world_setting) as
    | WorldSetting
    | undefined;
  const assetCards = useAppStore((s) => s.creativeFields.asset_cards) as AssetCard[] | undefined;
  const creativeBrief = useAppStore((s) => s.creativeFields.creative_brief) as
    | CreativeBrief
    | undefined;
  const episodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines) as
    | EpisodeOutline[]
    | undefined;
  const fieldMetadata = useAppStore((s) => s.fieldMetadata);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const loadProjectWritingRulesConfig = useAppStore((s) => s.loadProjectWritingRulesConfig);
  const saveProjectWritingRulesConfig = useAppStore((s) => s.saveProjectWritingRulesConfig);

  const jumpToSettingCards = (type: 'character' | 'location') => {
    // CR P20：预选前查该类型真实卡数——地点数是两源合计（asset_cards 优先，无 location 卡
    // 时全量来自 legacy world_setting.locations 回退——统计有数但设定页没有该类卡）。此时
    // 预选会经 effectiveTypeFilter 死过滤回落 'all'＝静默错位（点「地点 5」落全卡列表）；
    // 无卡不预选，显式落 'all'。
    const hasCards = (assetCards ?? []).some((c) => c.type === type);
    setSettingTypeFilter(hasCards ? type : 'all');
    setActivePage('setting');
  };

  // Story 2.5 + P1-07：inline 编辑 genre_tags / commitments / world_constitution 走
  // creativeFieldsSlice.updateField（mirror 既有 creative field 编辑流：set field →
  // version bump → syncField IPC → project.yaml）。
  const updateField = useAppStore((s) => s.updateField);

  const [name, setName] = useState('');
  const [logline, setLogline] = useState('');
  const [synopsis, setSynopsis] = useState('');
  const [versions, setVersions] = useState<GitCommitEntry[]>([]);
  const [coverBust, setCoverBust] = useState(0);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const gitRepoStatus = useAppStore((s) => s.gitRepoStatus);
  const scheduleGitStatusRefresh = useAppStore((s) => s.scheduleGitStatusRefresh);
  const setGitDirtyCount = useAppStore((s) => s.setGitDirtyCount);

  // Story 2.5 承诺区 inline 输入框状态（genre_tags / world_constitution / commitments）。
  const [genreTagInput, setGenreTagInput] = useState('');
  const [constitutionInput, setConstitutionInput] = useState('');
  const [commitmentTypeInput, setCommitmentTypeInput] = useState('');
  const [commitmentContentInput, setCommitmentContentInput] = useState('');

  // Wave 3A + M-P1-27: Collapse heavy setup deck by default so cover, stats & progress fit in
  // the first screen; auto-expand during Spotlight Tour Stop 1 (`overview-guardrails`).
  const tourActive = useTourStore((s) => s.active);
  const tourStepIndex = useTourStore((s) => s.stepIndex);
  const [deckExpanded, setDeckExpanded] = useState(() => tourActive && tourStepIndex === 0);
  useEffect(() => {
    if (tourActive && tourStepIndex === 0) {
      setDeckExpanded(true);
    }
  }, [tourActive, tourStepIndex]);
  const [pendingModeSwitch, setPendingModeSwitch] = useState<{
    fromProfile: BookDistributionProfile;
    toProfile: BookDistributionProfile;
    existingChapterCount: number;
  } | null>(null);
  const [modeSwitchSubmitting, setModeSwitchSubmitting] = useState(false);

  // Identity of the project we last hydrated local fields from. Used to
  // re-seed inputs only on a real project switch, not on our own meta writes.
  const hydratedPathRef = useRef<string | null>(null);
  const lastValidNameRef = useRef<string>('');
  // Gates the debounced flush so we never write back a value we merely loaded.
  const userEditedRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Story 3.4（R5）：Tracks the last meta snapshot WE wrote to the store. Used to
  // distinguish our own writes (keystroke → updateProjectMeta → store changes →
  // effect fires) from external changes (agent patch / other panel edits currentProject).
  // When the store meta matches lastWrittenMetaRef, it's our own write → skip re-seed.
  // When it differs AND the user isn't actively typing (userEditedRef=false) → external
  // change → re-seed. Mirror OutlineEditor.tsx self-heal guard (storeOutline !== lastWrittenRef).
  const lastWrittenMetaRef = useRef<{ name: string; logline: string; synopsis: string }>({
    name: '',
    logline: '',
    synopsis: '',
  });

  // Hydrate local inputs from the project. Keyed on path for project switches;
  // for same-project content changes (agent patch), re-seed only when the change
  // is external (not our own write) and the user isn't mid-keystroke (userEditedRef gate).
  useEffect(() => {
    if (!project) return;
    const projectPath = project.path ?? null;
    const storeMeta = {
      name: project.name ?? '',
      logline: project.logline ?? '',
      synopsis: project.synopsis ?? '',
    };

    // Project switch: always re-seed.
    if (hydratedPathRef.current !== projectPath) {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
      hydratedPathRef.current = projectPath;
      userEditedRef.current = false;
      lastWrittenMetaRef.current = storeMeta;
      if (storeMeta.name.trim()) lastValidNameRef.current = storeMeta.name;
      setName(storeMeta.name);
      setLogline(storeMeta.logline);
      setSynopsis(storeMeta.synopsis);
      setSnapshotLoading(false);
      return;
    }

    // Same project: skip if this is our own write (updateProjectMeta on each
    // keystroke creates a new currentProject object, firing this effect).
    const last = lastWrittenMetaRef.current;
    if (
      storeMeta.name === last.name &&
      storeMeta.logline === last.logline &&
      storeMeta.synopsis === last.synopsis
    ) {
      return;
    }

    // External change (agent patch / other panel) — re-seed only when the user
    // isn't actively typing (don't steal focus / clobber mid-keystroke).
    if (userEditedRef.current) return;
    lastWrittenMetaRef.current = storeMeta;
    if (storeMeta.name.trim()) lastValidNameRef.current = storeMeta.name;
    setName(storeMeta.name);
    setLogline(storeMeta.logline);
    setSynopsis(storeMeta.synopsis);
  }, [project]);

  const markEdited = () => {
    userEditedRef.current = true;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      if (!userEditedRef.current) return;
      userEditedRef.current = false;
      void saveProject();
    }, DEBOUNCE_MS);
  };

  // Flush pending meta debounce on global Ctrl+S / close guard and on unmount.
  useEffect(() => {
    const onGlobalFlush = () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = undefined;
      }
      userEditedRef.current = false;
    };
    window.addEventListener(FLUSH_PENDING_EDITS_EVENT, onGlobalFlush);
    return () => {
      window.removeEventListener(FLUSH_PENDING_EDITS_EVENT, onGlobalFlush);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (userEditedRef.current) {
        userEditedRef.current = false;
        void saveProject();
      }
    };
  }, [saveProject]);

  // Load recent version nodes for the activity feed. Best-effort: a project
  // with no repo simply shows an empty activity stream.
  const projectPath = project?.path;
  useEffect(() => {
    if (!projectPath) {
      setVersions([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        if (await gitIsRepo(projectPath)) {
          const log = await gitLog(projectPath, 4);
          if (!cancelled) setVersions(log);
        } else if (!cancelled) {
          setVersions([]);
        }
      } catch {
        if (!cancelled) setVersions([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  // Automatic backups commit outside this page. Refresh the activity list when
  // git:changed arrives; Git dirty count is coalesced through store gitRepoStatus.
  useEffect(() => {
    if (!projectPath) return;
    let cancelled = false;
    const unsub = window.closureDesktop?.agent?.onToolEvent?.((data) => {
      if (data.type !== 'git:changed') return;
      void gitLog(projectPath, 4).then(
        (log) => {
          if (!cancelled) setVersions(log);
        },
        () => {
          /* The unified health status reports Git failures. */
        },
      );
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [projectPath]);

  // Coalesce Git health check (+500ms) with StatusBar via single store source (no [versions] double-run).
  useEffect(() => {
    if (!projectPath || isSandboxShowcase) return;
    scheduleGitStatusRefresh(500);
  }, [projectPath, isSandboxShowcase, scheduleGitStatusRefresh]);

  const statusMatchesProject = Boolean(
    projectPath && sameProjectPath(gitRepoStatus.projectPath, projectPath),
  );
  const healthStatus: 'ok' | 'warn' | 'error' | null = !statusMatchesProject
    ? null
    : gitRepoStatus.error
      ? 'error'
      : gitRepoStatus.isRepo === null
        ? null
        : gitRepoStatus.isRepo === false
          ? 'warn'
          : gitRepoStatus.dirtyCount > 0
            ? 'warn'
            : 'ok';
  const healthHint =
    !statusMatchesProject || healthStatus === null
      ? ''
      : gitRepoStatus.error
        ? t('overview.healthError')
        : gitRepoStatus.isRepo === false
          ? t('overview.healthNoRepo')
          : gitRepoStatus.dirtyCount > 0
            ? t('overview.healthUnsaved', { count: gitRepoStatus.dirtyCount })
            : t('overview.healthOk');

  // Snapshot handler
  const handleSnapshot = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath || snapshotLoading) return;
    const capturedProjectPath = projectPath;
    const isCurrentProject = () =>
      normalizePath(useAppStore.getState().currentProject?.path ?? '') ===
      normalizePath(capturedProjectPath);
    setSnapshotLoading(true);
    try {
      const flushed = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
      if (flushed.failed.length > 0 || flushed.participantFailures.length > 0 || flushed.error) {
        throw new Error(flushed.error ?? 'save failed before snapshot');
      }
      if (!isCurrentProject()) return;
      const now = new Date();
      const msg = `snapshot: ${now.toLocaleDateString()} ${now.toLocaleTimeString()}`;
      await gitCreateNode(capturedProjectPath, msg);
      if (!isCurrentProject()) return;
      setGitDirtyCount(0);
      const log = await gitLog(capturedProjectPath, 4);
      if (!isCurrentProject()) return;
      setVersions(log);
      showToast(t('overview.snapshotSuccess'), 'success');
    } catch (err) {
      if (!isCurrentProject()) return;
      const reason = err instanceof Error ? err.message : String(err);
      showToast(t('overview.snapshotFailed', { reason }), 'error');
    } finally {
      if (isCurrentProject()) setSnapshotLoading(false);
    }
  };

  // Stats
  const totalChapters = chapters.length;
  const projectWordCount = useAppStore((s) => s.projectWordCount);
  const refreshWordCount = useAppStore((s) => s.refreshWordCount);
  const prevChapterStatsKeyRef = useRef<string | null>(null);
  // Recompute word count when the chapter set changes after initial shell hydration,
  // avoiding a redundant full-tree word-count scan right on project open when
  // openProjectShell + Stage 2A already supplied initial/reconciled word counts.
  useEffect(() => {
    const statsKey = `${projectPath ?? ''}:${chapters.length}`;
    const prevKey = prevChapterStatsKeyRef.current;
    prevChapterStatsKeyRef.current = statsKey;
    const hasShellBridge = typeof getAsyncShellBridge()?.project?.openProjectShell === 'function';
    if (hasShellBridge && (prevKey === null || !prevKey.startsWith(`${projectPath ?? ''}:`))) {
      return;
    }
    void refreshWordCount();
  }, [refreshWordCount, chapters.length, projectPath]);
  const totalWords = projectWordCount;
  const characterCount = assetCards?.filter((c) => c.type === 'character').length ?? 0;
  const assetLocationNames = (assetCards ?? [])
    .filter((c) => c.type === 'location')
    .map((c) => c.name);
  const legacyLocationNames = worldSetting?.locations?.map((l) => l.name) ?? [];
  const locationNames = assetLocationNames.length > 0 ? assetLocationNames : legacyLocationNames;
  const locationCount = locationNames.length;
  const assetRuleNames = (assetCards ?? []).filter((c) => c.type === 'rule').map((c) => c.name);
  const legacyRules = worldSetting?.rules ?? [];
  const worldConstitution = worldSetting?.world_constitution ?? [];
  const ruleLabels =
    assetRuleNames.length > 0
      ? assetRuleNames
      : legacyRules.length > 0
        ? legacyRules
        : worldConstitution;
  const era = worldSetting?.era;
  const hasWorldSummary = Boolean(era) || ruleLabels.length > 0 || locationNames.length > 0;

  // Phase progress (chapters.sortOrder is 0-based; convert to 1-based ordinal before comparing with cumulative estimated_chapters)
  const phases = outline?.phases ?? [];
  const currentPhaseIndex = (() => {
    if (phases.length === 0 || chapters.length === 0) return -1;
    const lastChapterOrder = Math.max(...chapters.map((c) => c.sortOrder));
    let acc = 0;
    for (let i = 0; i < phases.length; i++) {
      acc += phases[i].estimated_chapters ?? 0;
      if (lastChapterOrder + 1 <= acc) return i;
    }
    return phases.length - 1;
  })();

  const orderedChapters = [...chapters].sort((a, b) => b.sortOrder - a.sortOrder).slice(0, 3);
  const hasActivity = versions.length > 0 || orderedChapters.length > 0;
  const hasOutline = Object.values(outline ?? {}).some((value) => {
    if (Array.isArray(value)) return value.length > 0;
    if (value != null && typeof value === 'object') return Object.keys(value).length > 0;
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'boolean') return value;
    return false;
  });
  const hasSettingProgress = Boolean(
    logline.trim() ||
      synopsis.trim() ||
      characterCount > 0 ||
      locationCount > 0 ||
      hasWorldSummary ||
      totalWords > 0,
  );
  const projectPhase = deriveOverviewProjectPhase({
    documentHydrated,
    chapterCount: chapters.length,
    hasOutline,
    hasSettingProgress,
  });
  const resumeChapter =
    (activeFilePath && projectPath
      ? chapters.find((chapter) =>
          chapter.sections?.some(
            (section) =>
              section.contentFile &&
              normalizeProjectPathForCompare(`${projectPath}/${section.contentFile}`) ===
                normalizeProjectPathForCompare(activeFilePath),
          ),
        )
      : undefined) ??
    (writingChapterId !== null
      ? chapters.find((chapter) => chapter.id === writingChapterId)
      : undefined);
  const firstChapter = [...chapters]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .find((chapter) => chapter.sections?.some((section) => section.contentFile));
  const openChapter = (chapter?: NovelChapterMeta) => openWriting(chapter);

  // Pick a cover image, copy it into the project as cover.<ext>, and persist it
  // to the project meta — the same flow as project creation. The cover is a
  // first-class project field, not derived from the assets library.
  const handlePickCover = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath) return;
    const capturedProjectPath = projectPath;
    const isCurrentProject = () =>
      normalizePath(useAppStore.getState().currentProject?.path ?? '') ===
      normalizePath(capturedProjectPath);
    const src = await window.closureDesktop?.project?.pickCoverImage();
    if (!src || !isCurrentProject()) return;
    const dest = await window.closureDesktop.project.copyCoverImage(src, capturedProjectPath);
    if (!isCurrentProject()) return;
    updateProjectMeta({ coverImage: dest });
    try {
      const result = await saveProject();
      if (!result.ok) {
        if (isCurrentProject()) showToast(t('creative.coverSaveFailed'), 'error');
        return;
      }
    } catch (err) {
      if (!isCurrentProject()) return;
      console.warn('[overview] cover metadata save failed:', err);
      showToast(t('creative.coverSaveFailed'), 'error');
      return;
    }
    if (!isCurrentProject()) return;
    // The destination path is stable (cover.<ext>); bump a cache-buster so the
    // <img> re-fetches when the file is replaced in place.
    setCoverBust((n) => n + 1);
  };

  const coverImage = project?.coverImage;
  const coverUrl = resolveProjectCoverUrl(project?.path, coverImage, coverBust);

  // ── Story 2.5 + P1-07 GenreContract 承诺区 inline 编辑 handlers ──
  // genre_tags / commitments / world_constitution 走 creativeFieldsSlice.updateField
  // （set 整个 creative_brief / world_setting，mirror 既有 creative field 编辑流）。

  const genreTags = creativeBrief?.genre_tags ?? [];
  const commitments = creativeBrief?.commitments ?? [];
  // worldConstitution 已在摘要派生区声明（dogfood R2 #102 摘要回退消费）。

  // Wave 3A: Hydrate project writing rules & derive effective distribution profile
  useEffect(() => {
    if (!projectPath) return;
    void loadProjectWritingRulesConfig(projectPath);
  }, [loadProjectWritingRulesConfig, projectPath]);

  const normalizedProjectKey = projectPath ? normalizeProjectPathForCompare(projectPath) : '';
  const currentProjectWritingRules = normalizedProjectKey
    ? projectWritingRulesByPath[normalizedProjectKey]
    : undefined;
  const effectiveProfile: BookDistributionProfile =
    currentProjectWritingRules?.bookDistributionProfile ?? 'public_serialized';
  const allowAdultTaxonomy = effectiveProfile !== 'public_serialized';
  const creativePreferences = useAppStore((s) => s.creativeFields.creative_preferences) as
    | Record<string, unknown>
    | undefined;

  const filteredTaxonomy = filterGenreTaxonomyForContentMode({ allowAdult: allowAdultTaxonomy });
  const taxonomyAxesForPicker: readonly GenreAxis[] = [
    ...filteredTaxonomy.filter((a) => a.pickHint === 'few'),
    ...filteredTaxonomy.filter((a) => a.pickHint !== 'few'),
  ];

  const handleSelectScaleProfile = async (targetProfile: BookDistributionProfile) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath || targetProfile === effectiveProfile) return;
    const outcome = await saveProjectWritingRulesConfig(projectPath, {
      bookDistributionProfile: targetProfile,
    });
    if (!outcome.ok && outcome.requiresConfirmation) {
      setPendingModeSwitch({
        fromProfile: outcome.fromProfile,
        toProfile: outcome.toProfile,
        existingChapterCount: outcome.existingChapterCount,
      });
      return;
    }
    if (outcome.ok) {
      showToast(
        t('overviewSetup.switchSuccessToast', {
          label: t(`overviewSetup.profile_${outcome.rules.bookDistributionProfile}`),
        }),
        'success',
      );
    }
  };

  const handleConfirmModeSwitch = async () => {
    if (!projectPath || !pendingModeSwitch || modeSwitchSubmitting) return;
    setModeSwitchSubmitting(true);
    try {
      const outcome = await saveProjectWritingRulesConfig(
        projectPath,
        { bookDistributionProfile: pendingModeSwitch.toProfile },
        { confirmedByUser: true },
      );
      if (outcome.ok) {
        showToast(
          t('overviewSetup.switchSuccessToast', {
            label: t(`overviewSetup.profile_${outcome.rules.bookDistributionProfile}`),
          }),
          'success',
        );
      }
      setPendingModeSwitch(null);
    } finally {
      setModeSwitchSubmitting(false);
    }
  };

  // Wave 3A + 8A.3: CreativeBrief & Narrative perspective inline handlers
  const updateCreativeBrief = (patch: Partial<CreativeBrief>) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const merged: Record<string, unknown> = {
      ...(creativeBrief ?? {}),
      rawRequirement: creativeBrief?.rawRequirement ?? '',
    };
    for (const [key, val] of Object.entries(patch)) {
      if (val === undefined) {
        delete merged[key];
      } else {
        merged[key] = val;
      }
    }
    updateField('creative_brief', merged as CreativeBrief);
  };

  const perspective: NarrativePerspective = creativeBrief?.narrative_perspective ?? {};
  const updatePerspective = (patch: Partial<NarrativePerspective>) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const nextPerspective: NarrativePerspective = {
      ...(creativeBrief?.narrative_perspective ?? {}),
      ...patch,
    };
    updateField('creative_brief', {
      ...creativeBrief,
      rawRequirement: creativeBrief?.rawRequirement ?? '',
      narrative_perspective: nextPerspective,
    });
  };

  // Wave 3A + 8A.3: Volume estimated chapters bar + Atlas bindings (single source: outline.phases[])
  const outlineLocked = Boolean(fieldMetadata?.outline?.locked);
  const locationCards = (assetCards ?? []).filter((c) => c.type === 'location');
  const locationCardNameById = new Map(locationCards.map((c) => [c.id, c.name]));
  const mappedLocationCount = (() => {
    if (!atlasSnapshot?.hasAtlas || locationCards.length === 0) return null;
    const mappedIds = new Set(
      atlasSnapshot.locationBindings
        .map((b) => b.locationId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    return locationCards.filter((c) => mappedIds.has(c.id)).length;
  })();

  useEffect(() => {
    if (!projectPath || isSandboxShowcase) return;
    if (typeof window === 'undefined' || !window.closureDesktop?.atlas) return;
    const st = useAppStore.getState();
    if (st.atlasSnapshotProjectPath === projectPath && st.atlasSnapshot !== null) return;
    void refreshAtlasSnapshot(projectPath);
  }, [projectPath, isSandboxShowcase, refreshAtlasSnapshot]);
  const totalEstimatedChapters = phases.reduce(
    (sum, p) => sum + Math.max(0, p.estimated_chapters ?? 0),
    0,
  );

  const [volumeDrafts, setVolumeDrafts] = useState<
    Record<string, { title?: string; chapters?: string }>
  >({});
  const volumeDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingVolumePhasesRef = useRef<{
    path: string;
    phases: NonNullable<OutlineV2['phases']>;
  } | null>(null);
  const phasesRef = useRef(phases);
  phasesRef.current = phases;

  const commitPhases = (nextPhases: NonNullable<OutlineV2['phases']>) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (volumeDebounceRef.current) {
      clearTimeout(volumeDebounceRef.current);
      volumeDebounceRef.current = undefined;
    }
    pendingVolumePhasesRef.current = null;
    setVolumeDrafts({});
    updateField('outline', { ...(outline ?? {}), phases: nextPhases });
  };

  const flushPendingVolumePhases = () => {
    if (volumeDebounceRef.current) {
      clearTimeout(volumeDebounceRef.current);
      volumeDebounceRef.current = undefined;
    }
    const pending = pendingVolumePhasesRef.current;
    pendingVolumePhasesRef.current = null;
    if (!pending) return;
    const livePath = useAppStore.getState().currentProject?.path ?? '';
    if (pending.path && livePath && !sameProjectPath(livePath, pending.path)) return;
    setVolumeDrafts({});
    updateField('outline', {
      ...((useAppStore.getState().creativeFields.outline as OutlineV2 | undefined) ?? {}),
      phases: pending.phases,
    });
  };
  const flushPendingVolumePhasesRef = useRef(flushPendingVolumePhases);
  flushPendingVolumePhasesRef.current = flushPendingVolumePhases;

  useEffect(() => {
    if (volumeDebounceRef.current) {
      clearTimeout(volumeDebounceRef.current);
      volumeDebounceRef.current = undefined;
    }
    pendingVolumePhasesRef.current = null;
    setVolumeDrafts({});
  }, [projectPath]);

  useEffect(() => {
    const onGlobalFlush = () => flushPendingVolumePhasesRef.current();
    window.addEventListener(FLUSH_PENDING_EDITS_EVENT, onGlobalFlush);
    return () => {
      window.removeEventListener(FLUSH_PENDING_EDITS_EVENT, onGlobalFlush);
      flushPendingVolumePhasesRef.current();
    };
  }, []);

  const scheduleVolumePhasesCommit = (nextPhases: NonNullable<OutlineV2['phases']>) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    pendingVolumePhasesRef.current = { path: projectPath ?? '', phases: nextPhases };
    if (volumeDebounceRef.current) clearTimeout(volumeDebounceRef.current);
    volumeDebounceRef.current = setTimeout(
      () => flushPendingVolumePhasesRef.current(),
      DEBOUNCE_MS,
    );
  };

  const handleAddVolume = () => {
    if (outlineLocked) return;
    const base = pendingVolumePhasesRef.current?.phases ?? phases;
    commitPhases([
      ...base.map((p, i) => ({ ...p, id: p.id || `phase-${i + 1}` })),
      {
        id: randomUUID(),
        title: t('overviewSetup.volumeDefaultTitle', { index: base.length + 1 }),
        estimated_chapters: 30,
      },
    ]);
  };

  const handleApplyVolumePreset = (mode: 'even' | 'ascending' | 'three_act') => {
    if (outlineLocked) return;
    const base = pendingVolumePhasesRef.current?.phases ?? phases;
    const basePhases =
      base.length > 0
        ? base.map((p, i) => ({ ...p, id: p.id || `phase-${i + 1}` }))
        : [1, 2, 3].map((idx) => ({
            id: randomUUID(),
            title: t('overviewSetup.volumeDefaultTitle', { index: idx }),
            estimated_chapters: 30,
          }));
    const targetTotal =
      base.length > 0 && totalEstimatedChapters > 0
        ? totalEstimatedChapters
        : Math.max(basePhases.length * 30, 90);
    const counts = allocateVolumeChapters(basePhases.length, targetTotal, mode);
    commitPhases(basePhases.map((p, idx) => ({ ...p, estimated_chapters: counts[idx] ?? 0 })));
  };

  const handleUpdateVolumeTitle = (idx: number, nextTitle: string) => {
    if (outlineLocked) return;
    const base = pendingVolumePhasesRef.current?.phases ?? phasesRef.current;
    const key = base[idx]?.id || `phase-${idx + 1}`;
    setVolumeDrafts((prev) => ({ ...prev, [key]: { ...prev[key], title: nextTitle } }));
    scheduleVolumePhasesCommit(
      base.map((p, i) =>
        i === idx ? { ...p, id: p.id || `phase-${i + 1}`, title: nextTitle } : p,
      ),
    );
  };

  const handleUpdateVolumeChapters = (idx: number, rawValue: string) => {
    if (outlineLocked) return;
    const parsed = rawValue.trim() === '' ? 0 : Math.max(0, Math.floor(Number(rawValue)));
    if (!Number.isFinite(parsed)) return;
    const base = pendingVolumePhasesRef.current?.phases ?? phasesRef.current;
    const key = base[idx]?.id || `phase-${idx + 1}`;
    setVolumeDrafts((prev) => ({ ...prev, [key]: { ...prev[key], chapters: rawValue } }));
    scheduleVolumePhasesCommit(
      base.map((p, i) =>
        i === idx ? { ...p, id: p.id || `phase-${i + 1}`, estimated_chapters: parsed } : p,
      ),
    );
  };

  const handleUpdateVolumeLocations = (idx: number, nextLocationRefs: string[]) => {
    if (outlineLocked) return;
    const deduped = [...new Set(nextLocationRefs.map((s) => s.trim()).filter(Boolean))];
    commitPhases(
      phases.map((p, i) => {
        if (i !== idx) return p;
        const nextPhase = { ...p, id: p.id || `phase-${i + 1}` };
        if (deduped.length > 0) {
          nextPhase.map_location_refs = deduped;
        } else {
          delete nextPhase.map_location_refs;
        }
        return nextPhase;
      }),
    );
  };

  const handleUpdateVolumeTierIdentity = (idx: number, rawValue: string) => {
    if (outlineLocked) return;
    commitPhases(
      phases.map((p, i) => {
        if (i !== idx) return p;
        const nextPhase = { ...p, id: p.id || `phase-${i + 1}` };
        if (rawValue) {
          nextPhase.protagonist_tier_identity = rawValue;
        } else {
          delete nextPhase.protagonist_tier_identity;
        }
        return nextPhase;
      }),
    );
  };

  const handleUpdateVolumeTransitionTrigger = (idx: number, rawValue: string) => {
    if (outlineLocked) return;
    commitPhases(
      phases.map((p, i) => {
        if (i !== idx) return p;
        const nextPhase = { ...p, id: p.id || `phase-${i + 1}` };
        if (rawValue) {
          nextPhase.map_transition_trigger = rawValue;
        } else {
          delete nextPhase.map_transition_trigger;
        }
        return nextPhase;
      }),
    );
  };

  const handleJumpVolumeToAtlas = (
    phase: NonNullable<OutlineV2['phases']>[number],
    idx: number,
    displayTitle: string,
    overrideLocationRefs?: string[],
  ) => {
    if (!projectPath) return;
    const phaseId = phase.id || `phase-${idx + 1}`;
    const refs =
      overrideLocationRefs && overrideLocationRefs.length > 0
        ? overrideLocationRefs
        : phase.map_location_refs;
    focusWorldMap(
      projectPath,
      {
        kind: 'phase-stage',
        phaseId,
        ...(refs && refs.length > 0 ? { locationRefs: refs } : {}),
      },
      {
        returnOrigin: {
          page: 'overview',
          label: displayTitle,
          contextId: phaseId,
        },
      },
    );
  };

  const handleRemoveVolume = async (idx: number) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (outlineLocked) return;
    const target = phases[idx];
    if (!target) return;

    const hasPhaseDetails = Boolean(
      target.goal?.trim() ||
        target.antagonist?.trim() ||
        target.climax?.trim() ||
        target.hook?.trim() ||
        target.protagonist_tier_identity?.trim() ||
        (target.map_location_refs?.length ?? 0) > 0,
    );
    const allStoryUnits = collectAllStoryUnits(outline);
    const hasStoryUnits =
      (target.story_units?.length ?? 0) > 0 ||
      allStoryUnits.some(
        (unit) =>
          unit.phaseIndex === idx ||
          (Boolean(target.id) && unit.phase_ref === target.id) ||
          (idx === 0 && unit.source === 'root' && !unit.phase_ref),
      );
    const hasLinkedEpisodes = Boolean(
      target.id &&
        (episodeOutlines ?? []).some((ep) => {
          const record = ep as unknown as {
            phase_ref?: string;
            phaseRef?: string;
            phase_id?: string;
            phaseId?: string;
          };
          return (
            ep.phase_ref === target.id ||
            record.phaseRef === target.id ||
            record.phase_id === target.id ||
            record.phaseId === target.id
          );
        }),
    );
    const prevEstimatedEnd = phases
      .slice(0, idx)
      .reduce((sum, p) => sum + Math.max(0, p.estimated_chapters ?? 0), 0);
    const maxChapterOrder = chapters.length > 0 ? Math.max(...chapters.map((c) => c.sortOrder)) : 0;
    const hasWrittenChaptersInRange = chapters.length > 0 && maxChapterOrder + 1 > prevEstimatedEnd;

    if (hasPhaseDetails || hasStoryUnits || hasLinkedEpisodes || hasWrittenChaptersInRange) {
      const displayTitle =
        target.title?.trim() || t('overviewSetup.volumeDefaultTitle', { index: idx + 1 });
      const hasSafeDeleteBridge = Boolean(
        projectPath &&
          target.id &&
          typeof window !== 'undefined' &&
          typeof window.closureDesktop?.fs?.previewDeleteImpact === 'function' &&
          typeof window.closureDesktop?.fs?.executeSafeDelete === 'function',
      );
      if (hasSafeDeleteBridge) {
        ensureSafeDeletePortalMounted();
        useSafeDeleteStore.getState().openSafeDelete({
          projectPath: projectPath!,
          target: {
            kind: 'volume',
            id: target.id,
            label: displayTitle,
          },
        });
        return;
      }

      const confirmed = await useConfirmStore.getState().requestConfirm({
        title: t('overviewSetup.volumeDeleteConfirmTitle'),
        message: t('overviewSetup.volumeDeleteConfirmMessage', { title: displayTitle }),
        confirmLabel: t('overviewSetup.volumeDeleteConfirmBtn'),
        variant: 'danger',
      });
      if (!confirmed) return;
    }

    commitPhases(phases.filter((_, i) => i !== idx));
  };

  const addGenreTag = (tag: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const trimmed = tag.trim();
    if (!trimmed || genreTags.includes(trimmed)) return;
    updateField('creative_brief', {
      ...creativeBrief,
      genre_tags: [...genreTags, trimmed],
      rawRequirement: creativeBrief?.rawRequirement ?? '',
    });
    setGenreTagInput('');
  };
  // CR-8（9.4 CR 批）：轴分组 chip 点击走值族替换——先移除 tags 中该轴值的同族项（value 本身 + 全部
  // aliases）再写入 value。防「alias 与 canonical 并存双写」（tags 已含旧复合值 玄幻仙侠 时点 仙侠，
  // 旧实现会双双在列——检索/展示面同义双份）。已选值（exact 命中）点击 no-op（保 inline 追加的
  // 既有去重语义，不重排既有顺序）。自由输入通道（addGenreTag）不受影响。
  const pickTaxonomyValue = (entry: GenreAxisValue) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (genreTags.includes(entry.value)) return;
    const family = new Set([entry.value, ...(entry.aliases ?? [])]);
    const remaining = genreTags.filter((t) => !family.has(t));
    updateField('creative_brief', {
      ...creativeBrief,
      genre_tags: [...remaining, entry.value],
      rawRequirement: creativeBrief?.rawRequirement ?? '',
    });
  };
  const removeGenreTag = (tag: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    updateField('creative_brief', {
      ...creativeBrief,
      genre_tags: genreTags.filter((t) => t !== tag),
      rawRequirement: creativeBrief?.rawRequirement ?? '',
    });
  };
  const addConstitution = (rule: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const trimmed = rule.trim();
    if (!trimmed) return;
    updateField('world_setting', {
      ...worldSetting,
      world_constitution: [...worldConstitution, trimmed],
    });
    setConstitutionInput('');
  };
  const removeConstitution = (idx: number) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    updateField('world_setting', {
      ...worldSetting,
      world_constitution: worldConstitution.filter((_, i) => i !== idx),
    });
  };
  const addCommitment = (typeText: string, contentText: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const cleanType = typeText.trim();
    const cleanContent = contentText.trim();
    if (!cleanType || !cleanContent) return;
    updateField('creative_brief', {
      ...creativeBrief,
      commitments: [...commitments, { type: cleanType, content: cleanContent }],
      rawRequirement: creativeBrief?.rawRequirement ?? '',
    });
    setCommitmentTypeInput('');
    setCommitmentContentInput('');
  };
  const updateCommitmentAt = (idx: number, patch: { type?: string; content?: string }) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const next = commitments.map((item, i) =>
      i === idx
        ? {
            type: patch.type !== undefined ? patch.type : item.type,
            content: patch.content !== undefined ? patch.content : item.content,
          }
        : item,
    );
    updateField('creative_brief', {
      ...creativeBrief,
      commitments: next,
      rawRequirement: creativeBrief?.rawRequirement ?? '',
    });
  };
  const removeCommitment = (idx: number) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    updateField('creative_brief', {
      ...creativeBrief,
      commitments: commitments.filter((_, i) => i !== idx),
      rawRequirement: creativeBrief?.rawRequirement ?? '',
    });
  };

  const activePovOptions: readonly PovMode[] =
    perspective.pov_mode && !PRIMARY_POV_OPTIONS.includes(perspective.pov_mode)
      ? [...PRIMARY_POV_OPTIONS, perspective.pov_mode]
      : PRIMARY_POV_OPTIONS;

  const hasPremiseInfo = Boolean(
    logline.trim() ||
      synopsis.trim() ||
      creativeBrief?.core_selling_point?.trim() ||
      genreTags.length > 0 ||
      hasOutline ||
      chapters.length > 0,
  );

  const handleLeadGapDeepening = () => {
    const bookTitle = (name || project?.name || '').trim() || t('overview.untitledBook');
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: t('nav.overview'),
      prompt: t('overview.deepInquiryLeaderPrompt', { book: bookTitle }),
    });
  };

  const handleOpenLivingGapTree = () => {
    dispatchDeepCreativeHandoff({
      target: 'living_gap_tree',
      sourceLabel: t('nav.overview'),
    });
  };

  return (
    <div className="overview-scroll">
      <div className="overview-page">
        {/* ── Hero ── */}
        <section className="overview-hero">
          <div className="overview-cover-slot" data-testid="overview-cover-anchor">
            <div className={`overview-cover${coverUrl ? '' : ' overview-cover--empty'}`}>
              {coverUrl ? (
                <Button
                  appearance="transparent"
                  className="overview-cover-set"
                  onClick={() => {
                    void handlePickCover();
                  }}
                  title={t('overview.changeCover')}
                  aria-label={t('overview.changeCover')}
                >
                  <img className="overview-cover-img" src={coverUrl} alt="" />
                  <span className="overview-cover-overlay">
                    <CameraRegular aria-hidden="true" />
                  </span>
                </Button>
              ) : (
                <Button
                  appearance="transparent"
                  className="overview-cover-placeholder"
                  onClick={() => {
                    void handlePickCover();
                  }}
                  title={t('overview.setCover')}
                  aria-label={t('overview.setCover')}
                >
                  <ImageAddRegular aria-hidden="true" />
                </Button>
              )}
            </div>
            <OverviewCoverStudioTrigger hasCover={Boolean(coverUrl)} />
          </div>
          <div className="overview-hero-body">
            <div className="overview-header-row">
              {isSandboxShowcase ? (
                <h1 className="overview-hero-title-readonly">{name || project?.name}</h1>
              ) : (
                <Input
                  className="overview-name-input"
                  input={{ className: 'overview-name-text' }}
                  size="large"
                  aria-label={t('overview.projectName')}
                  placeholder={t('overview.projectName')}
                  value={name}
                  onChange={(e) => {
                    const value = e.target.value;
                    setName(value);
                    if (value.trim().length > 0) {
                      lastValidNameRef.current = value;
                      updateProjectMeta({ name: value });
                      lastWrittenMetaRef.current = { ...lastWrittenMetaRef.current, name: value };
                      markEdited();
                    }
                  }}
                  onBlur={() => {
                    if (name.trim().length === 0) {
                      const fallback = lastValidNameRef.current || project?.name || '';
                      if (fallback) {
                        setName(fallback);
                        lastWrittenMetaRef.current = {
                          ...lastWrittenMetaRef.current,
                          name: fallback,
                        };
                      }
                      showToast(t('workspace.projectNameEmptyReverted'), 'warning');
                    }
                  }}
                />
              )}
              {project?.type && (
                <Badge appearance="tint" color="brand" className="overview-type-badge">
                  {project.type === 'novel' ? t('overview.typeNovel') : t('overview.typeScript')}
                </Badge>
              )}
            </div>
            {isSandboxShowcase ? (
              <>
                {logline.trim() ? (
                  <p className="overview-logline-readonly" data-testid="overview-logline-readonly">
                    {logline}
                  </p>
                ) : null}
                {synopsis.trim() ? (
                  <p
                    className="overview-synopsis-readonly"
                    data-testid="overview-synopsis-readonly"
                  >
                    {synopsis}
                  </p>
                ) : null}
              </>
            ) : (
              <>
                <AutoGrowTextarea
                  className="overview-logline-input"
                  textareaClassName="overview-logline-text"
                  aria-label={t('overview.logline')}
                  placeholder={t('overview.loglinePlaceholder')}
                  value={logline}
                  rows={1}
                  textarea={{
                    onKeyDown: (e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        e.currentTarget.blur();
                      }
                    },
                  }}
                  onChange={(e) => {
                    const value = e.target.value.replace(/[\r\n]+/g, ' ');
                    setLogline(value);
                    updateProjectMeta({ logline: value || undefined });
                    lastWrittenMetaRef.current = { ...lastWrittenMetaRef.current, logline: value };
                    markEdited();
                  }}
                />
                <OverviewSynopsisField
                  value={synopsis}
                  projectKey={project?.path ?? project?.projectId}
                  ariaLabel={t('overview.synopsis')}
                  placeholder={t('overview.synopsisPlaceholder')}
                  expandLabel={t('overview.synopsisExpand')}
                  collapseLabel={t('overview.synopsisCollapse')}
                  onChange={(value) => {
                    setSynopsis(value);
                    updateProjectMeta({ synopsis: value || undefined });
                    lastWrittenMetaRef.current = { ...lastWrittenMetaRef.current, synopsis: value };
                    markEdited();
                  }}
                />
              </>
            )}
          </div>
        </section>

        <OverviewCoverDirectorBanner
          projectId={project?.projectId}
          projectName={name || project?.name}
          hasCoverImage={Boolean(coverUrl)}
          chapterCount={chapters.length}
          hasPremiseInfo={hasPremiseInfo}
          isSandboxShowcase={isSandboxShowcase}
        />

        <OverviewPhaseAndStats
          t={t}
          resolvedLocale={resolvedLocale}
          projectPhase={projectPhase}
          resumeChapter={resumeChapter}
          firstChapter={firstChapter}
          resumeActionsClassName={handoffStyles.resumeActions}
          healthStatus={healthStatus}
          healthHint={healthHint}
          totalChapters={totalChapters}
          totalWords={totalWords}
          characterCount={characterCount}
          locationCount={locationCount}
          mappedLocationCount={mappedLocationCount}
          phases={phases}
          documentHydrated={documentHydrated}
          currentPhaseIndex={currentPhaseIndex}
          snapshotLoading={snapshotLoading}
          onOpenChapter={(chapter) => {
            void openChapter(chapter);
          }}
          onOpenOutline={() => setActivePage('outline')}
          onLeadGapDeepening={handleLeadGapDeepening}
          onOpenLivingGapTree={handleOpenLivingGapTree}
          onJumpToSettingCards={jumpToSettingCards}
          onOpenWorldMap={() => {
            if (projectPath) {
              focusWorldMap(
                projectPath,
                { kind: 'time-slice' },
                { returnOrigin: { page: 'overview', label: t('nav.overview') } },
              );
            } else {
              setActivePage('world_map');
            }
          }}
          onOpenTimeline={() => setActiveSidebarPanel('timeline')}
          onSaveSnapshot={() => {
            void handleSnapshot();
          }}
        />

        {/* ── Wave 3A：立项定位与分卷规划盘（三模式尺度 + 主视角人称 + 分卷预计章数切分）── */}
        <section
          className="overview-setup-deck closure-card"
          data-testid="overview-setup-deck"
          data-tour-target="tour-overview-guardrails"
        >
          <div className="overview-setup-deck__header">
            <div className="overview-setup-deck__title-wrap">
              <div className="overview-setup-deck__title-row">
                <h3 className="overview-section-title">{t('overviewSetup.deckTitle')}</h3>
                {!deckExpanded && (
                  <div className="overview-setup-deck__summary-pills">
                    <Badge
                      appearance="tint"
                      color={effectiveProfile === 'adult_native_r18' ? 'danger' : 'brand'}
                    >
                      {t(SCALE_BADGE_KEYS[effectiveProfile])}
                    </Badge>
                    <Badge appearance="outline" color="informative">
                      {phases.length > 0
                        ? t('overviewSetup.deckSummaryChapters', {
                            phases: phases.length,
                            chapters: totalEstimatedChapters,
                          })
                        : t('overviewSetup.deckSummaryNoPhases')}
                    </Badge>
                    {perspective.person ? (
                      <Badge appearance="outline" color="informative">
                        {t(`overviewSetup.person_${perspective.person}`)}
                      </Badge>
                    ) : null}
                    {genreTags.length > 0 ? (
                      <Badge appearance="tint" color="informative">
                        {genreTags.slice(0, 2).join(' · ')}
                        {genreTags.length > 2 ? ` +${genreTags.length - 2}` : ''}
                      </Badge>
                    ) : null}
                  </div>
                )}
              </div>
              {!deckExpanded && (
                <p className="overview-setup-deck__subtitle">{t('overviewSetup.deckSubtitle')}</p>
              )}
            </div>

            <Button
              size="small"
              appearance="secondary"
              className="overview-deck-toggle-btn"
              data-testid="overview-deck-toggle-btn"
              aria-expanded={deckExpanded}
              aria-controls={deckExpanded ? 'overview-setup-deck-body' : undefined}
              icon={
                <FluentIcon
                  name="chevronDown"
                  className={`overview-chevron${deckExpanded ? ' is-open' : ''}`}
                />
              }
              iconPosition="after"
              onClick={() => setDeckExpanded((prev) => !prev)}
            >
              {deckExpanded ? t('overviewSetup.deckCollapse') : t('overviewSetup.deckExpand')}
            </Button>
          </div>

          <SpringCollapse
            open={deckExpanded}
            id="overview-setup-deck-body"
            className="overview-collapse-host"
          >
            <div className="overview-setup-deck__body">
              {/* 0. Wave 8A.3 商业准星三件套（核心卖点 + 线索词 + 结构骨架 + 读者代入爽感 + 主打推进模式） */}
              <CommercialCompassSection
                creativeBrief={creativeBrief}
                onUpdateBrief={updateCreativeBrief}
                isSandboxShowcase={isSandboxShowcase}
                resolvedLocale={resolvedLocale}
              />

              {/* 1. 全书三模式尺度定位卡 */}
              <div className="overview-setup-deck__block">
                <span className="overview-contract-label">
                  {t('overviewSetup.scaleSectionTitle')}
                </span>
                <SegmentedControl
                  variant="unstyled"
                  className="overview-scale-grid"
                  optionClassName="overview-scale-card"
                  activeOptionClassName="is-active"
                  aria-label={t('overviewSetup.scaleSectionTitle')}
                  value={effectiveProfile}
                  onChange={(profileId) => {
                    void handleSelectScaleProfile(profileId);
                  }}
                  options={BOOK_DISTRIBUTION_PROFILES.map((profileId) => ({
                    value: profileId,
                    className:
                      profileId === 'adult_native_r18' ? 'overview-scale-card--r18' : undefined,
                    buttonProps: { 'data-profile-id': profileId },
                    label: (
                      <>
                        <span className="overview-scale-card__title">
                          {t(`overviewSetup.profile_${profileId}`)}
                        </span>
                        <span className="overview-scale-card__desc">
                          {t(`overviewSetup.profile_${profileId}_desc`)}
                        </span>
                      </>
                    ),
                  }))}
                />
              </div>

              {/* 2. 叙事视角与主角聚焦 */}
              <div className="overview-setup-deck__block">
                <span className="overview-contract-label">
                  {t('overviewSetup.perspectiveSectionTitle')}
                </span>
                <div className="overview-perspective-grid">
                  <div className="overview-perspective-axis">
                    <span className="overview-guardrail-card__inline-label">
                      {t('overviewSetup.personLabel')}
                    </span>
                    <div
                      role="group"
                      aria-label={t('overviewSetup.personLabel')}
                      className="overview-perspective-pills"
                    >
                      {PERSON_OPTIONS.map((opt) => {
                        const active = perspective.person === opt;
                        return (
                          <ToggleButton
                            key={opt}
                            size="small"
                            checked={active}
                            appearance={active ? 'primary' : 'subtle'}
                            onClick={() => updatePerspective({ person: active ? undefined : opt })}
                          >
                            {t(`overviewSetup.person_${opt}`)}
                          </ToggleButton>
                        );
                      })}
                    </div>
                  </div>

                  <div className="overview-perspective-axis">
                    <span className="overview-guardrail-card__inline-label">
                      {t('overviewSetup.povModeLabel')}
                    </span>
                    <div
                      role="group"
                      aria-label={t('overviewSetup.povModeLabel')}
                      className="overview-perspective-pills"
                    >
                      {activePovOptions.map((opt) => {
                        const active = perspective.pov_mode === opt;
                        return (
                          <ToggleButton
                            key={opt}
                            size="small"
                            checked={active}
                            appearance={active ? 'primary' : 'subtle'}
                            onClick={() =>
                              updatePerspective({ pov_mode: active ? undefined : opt })
                            }
                          >
                            {t(`overviewSetup.pov_${opt}`)}
                          </ToggleButton>
                        );
                      })}
                    </div>
                  </div>

                  <div className="overview-perspective-axis">
                    <span className="overview-guardrail-card__inline-label">
                      {t('overviewSetup.protagonistFocusLabel')}
                    </span>
                    <div
                      role="group"
                      aria-label={t('overviewSetup.protagonistFocusLabel')}
                      className="overview-perspective-pills"
                    >
                      {FOCUS_OPTIONS.map((opt) => {
                        const active = perspective.protagonist_focus === opt;
                        return (
                          <ToggleButton
                            key={opt}
                            size="small"
                            checked={active}
                            appearance={active ? 'primary' : 'subtle'}
                            onClick={() =>
                              updatePerspective({ protagonist_focus: active ? undefined : opt })
                            }
                          >
                            {t(`overviewSetup.focus_${opt}`)}
                          </ToggleButton>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <Field label={t('overviewSetup.viewpointNotesLabel')}>
                  <Input
                    size="small"
                    maxLength={500}
                    aria-label={t('overviewSetup.viewpointNotesLabel')}
                    placeholder={t('overviewSetup.viewpointNotesPlaceholder')}
                    value={perspective.viewpoint_notes ?? ''}
                    onChange={(_, data) =>
                      updatePerspective({ viewpoint_notes: data.value || undefined })
                    }
                  />
                </Field>
              </div>

              {/* 2a. Wave 10.2 前置五轴题材选择（先定流派 → 联动推荐 → 再调标尺） */}
              <div
                className="overview-setup-deck__block overview-genre-first-block"
                data-testid="overview-genre-tags-section"
              >
                <div className="overview-setup-deck__title-row">
                  <span className="overview-contract-label">{t('overview.contractGenreTags')}</span>
                  {allowAdultTaxonomy ? (
                    <Badge appearance="tint" color="danger">
                      {t('overviewSetup.taxonomyAdultUnlockedBadge')}
                    </Badge>
                  ) : null}
                </div>
                {genreTags.length > 0 && (
                  <TagGroup
                    className="overview-contract-tags"
                    aria-label={t('overview.contractGenreTags')}
                    onDismiss={(_, data) => {
                      removeGenreTag(data.value);
                    }}
                  >
                    {genreTags.map((tag) => (
                      <Tag
                        key={tag}
                        value={tag}
                        dismissible={!isSandboxShowcase}
                        appearance="brand"
                        className="overview-contract-chip"
                        primaryText={{ className: 'overview-contract-chip-text' }}
                        aria-label={`${t('overview.contractGenreTagsRemove')} ${tag}`}
                      >
                        {tag}
                      </Tag>
                    ))}
                  </TagGroup>
                )}
                {!isSandboxShowcase ? (
                  <div className="overview-contract-add-row">
                    <Input
                      className="overview-contract-chip-input"
                      aria-label={t('overview.contractGenreTagsAdd')}
                      placeholder={t('overview.contractGenreTagsHint')}
                      value={genreTagInput}
                      onChange={(e) => {
                        setGenreTagInput(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          addGenreTag(genreTagInput);
                        }
                      }}
                    />
                    <Button
                      icon={<AddRegular />}
                      disabled={!genreTagInput.trim()}
                      onClick={() => {
                        addGenreTag(genreTagInput);
                      }}
                    >
                      {t('overview.contractGenreTagsAdd')}
                    </Button>
                  </div>
                ) : null}
                {/* E9.4 + Wave 3A + Wave 10.2：按项目尺度过滤后的五轴分组 quick-pick */}
                <Accordion collapsible className="overview-contract-quickpick">
                  <AccordionItem value="taxonomy">
                    <AccordionHeader size="small" className="overview-contract-quickpick-summary">
                      {t('overview.contractGenreTagsTaxonomy')}
                    </AccordionHeader>
                    <AccordionPanel
                      className="overview-contract-quickpick-panel"
                      collapseMotion={reducedMotion ? { duration: 0, exitDuration: 0 } : undefined}
                    >
                      {taxonomyAxesForPicker.map((axis) => (
                        <div key={axis.key} className="overview-contract-quickpick-axis">
                          <span className="overview-contract-quickpick-axis-label">
                            {t(GENRE_AXIS_LABEL_KEYS[axis.key])}
                          </span>
                          <div className="overview-contract-quickpick-axis-list">
                            {axis.values.map((entry) => {
                              const selected =
                                genreTags.includes(entry.value) ||
                                (entry.aliases?.some((a) => genreTags.includes(a)) ?? false);
                              return (
                                <ToggleButton
                                  key={entry.value}
                                  size="small"
                                  className="overview-contract-quickpick-item"
                                  checked={selected}
                                  onClick={() => {
                                    pickTaxonomyValue(entry);
                                  }}
                                >
                                  {entry.value}
                                </ToggleButton>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </AccordionPanel>
                  </AccordionItem>
                </Accordion>

                {/* Wave 10.2：非破坏性流派联动推荐条 */}
                <GenreCascadeBar
                  genreTags={genreTags}
                  effectiveProfile={effectiveProfile}
                  creativeBrief={creativeBrief}
                  worldSetting={worldSetting}
                  creativePreferences={creativePreferences}
                  writingRules={currentProjectWritingRules}
                  projectPath={projectPath}
                  projectId={project?.projectId}
                  isSandboxShowcase={isSandboxShowcase}
                  resolvedLocale={resolvedLocale}
                  onUpdateBrief={updateCreativeBrief}
                  onUpdateWorldSetting={(nextWs) => updateField('world_setting', nextWs)}
                  onUpdateCreativePreferences={(patch) =>
                    updateField('creative_preferences', {
                      ...(creativePreferences ?? {}),
                      ...patch,
                    })
                  }
                  onSaveWritingRules={async (nextRules) => {
                    if (!projectPath) return;
                    await saveProjectWritingRulesConfig(projectPath, nextRules);
                  }}
                />
              </div>

              {/* 2b. Wave 8A.3 + Wave 10.2 全书节奏标尺（25 套流派预设 + 拆书工坊导入 + 三档松紧度） */}
              <RhythmRulerSection
                creativeBrief={creativeBrief}
                projectPath={projectPath}
                projectId={project?.projectId}
                allowAdult={allowAdultTaxonomy}
                isSandboxShowcase={isSandboxShowcase}
                resolvedLocale={resolvedLocale}
                onUpdateBrief={updateCreativeBrief}
                onNavigateToDecon={() => setActivePage('decon')}
              />

              {/* 3. 分卷预计章数切分条 + Atlas 地图与阶层闭环（直连 outline.phases[] 单源） */}
              <div className="overview-setup-deck__block" data-testid="overview-volume-bar">
                <div className="overview-volume-bar__top">
                  <div className="overview-setup-deck__title-row">
                    <span className="overview-contract-label">
                      {t('overviewSetup.volumeBarTitle')}
                    </span>
                    {phases.length > 0 ? (
                      <Badge appearance="tint" color="informative">
                        {t('overviewSetup.volumeTotalBadge', {
                          count: phases.length,
                          chapters: totalEstimatedChapters,
                        })}
                      </Badge>
                    ) : null}
                  </div>

                  <div className="overview-volume-bar__presets">
                    <Button
                      size="small"
                      appearance="outline"
                      className="overview-volume-preset-btn"
                      disabled={outlineLocked}
                      onClick={() => handleApplyVolumePreset('even')}
                    >
                      {t('overviewSetup.volumePresetEven')}
                    </Button>
                    <Button
                      size="small"
                      appearance="outline"
                      className="overview-volume-preset-btn"
                      disabled={outlineLocked}
                      onClick={() => handleApplyVolumePreset('ascending')}
                    >
                      {t('overviewSetup.volumePresetAscending')}
                    </Button>
                    <Button
                      size="small"
                      appearance="outline"
                      className="overview-volume-preset-btn"
                      disabled={outlineLocked}
                      onClick={() => handleApplyVolumePreset('three_act')}
                    >
                      {t('overviewSetup.volumePresetThreeAct')}
                    </Button>
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<AddRegular />}
                      disabled={outlineLocked}
                      onClick={handleAddVolume}
                    >
                      {t('overviewSetup.volumeAddButton')}
                    </Button>
                    <Button
                      size="small"
                      appearance="subtle"
                      onClick={() => setActivePage('outline')}
                    >
                      {t('overviewSetup.volumeOpenOutlineLink')}
                    </Button>
                  </div>
                </div>

                <p className="overview-volume-bar__hint">
                  {outlineLocked
                    ? t('overviewSetup.volumeBarLockedHint')
                    : t('overviewSetup.volumeBarNoCapHint')}
                </p>

                {phases.length > 0 ? (
                  <>
                    <div className="overview-volume-bar__visual" aria-hidden="true">
                      {phases.map((p, idx) => {
                        const weight = Math.max(1, p.estimated_chapters ?? 1);
                        return (
                          <span
                            key={p.id ?? idx}
                            className="overview-volume-bar__segment"
                            style={{ flexGrow: weight }}
                            title={`${p.title}: ${p.estimated_chapters ?? 0}`}
                          />
                        );
                      })}
                    </div>

                    <div className="overview-volume-rows">
                      {phases.map((p, idx) => {
                        const phaseId = p.id || `phase-${idx + 1}`;
                        const displayTitle =
                          p.title?.trim() ||
                          t('overviewSetup.volumeDefaultTitle', { index: idx + 1 });
                        const boundLocationRefs = p.map_location_refs ?? [];
                        const locationDropdownValue =
                          boundLocationRefs.length > 0
                            ? t('overviewSetup.volumeLocationsSelectedCount', {
                                count: boundLocationRefs.length,
                              })
                            : '';
                        return (
                          <div
                            key={p.id ?? idx}
                            className="overview-volume-row"
                            data-volume-phase-id={phaseId}
                          >
                            <div className="overview-volume-row__main">
                              <span className="overview-volume-row__index" aria-hidden="true">
                                {String(idx + 1).padStart(2, '0')}
                              </span>
                              <Input
                                size="small"
                                disabled={outlineLocked}
                                className="overview-volume-row__title-input"
                                aria-label={t('overviewSetup.volumeTitleAria', { index: idx + 1 })}
                                value={
                                  volumeDrafts[p.id || `phase-${idx + 1}`]?.title ?? p.title ?? ''
                                }
                                onChange={(_, data) => handleUpdateVolumeTitle(idx, data.value)}
                                onBlur={() => flushPendingVolumePhases()}
                              />
                              <Input
                                size="small"
                                type="number"
                                min={0}
                                disabled={outlineLocked}
                                className="overview-volume-row__chapters"
                                aria-label={t('overviewSetup.volumeChaptersAria', {
                                  title: displayTitle,
                                })}
                                value={
                                  volumeDrafts[p.id || `phase-${idx + 1}`]?.chapters ??
                                  (p.estimated_chapters !== undefined
                                    ? String(p.estimated_chapters)
                                    : '')
                                }
                                onChange={(_, data) => handleUpdateVolumeChapters(idx, data.value)}
                                onBlur={() => flushPendingVolumePhases()}
                              />
                              <span className="overview-volume-row__unit">
                                {t('overviewSetup.volumeChapterUnit')}
                              </span>
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<DismissRegular />}
                                disabled={outlineLocked}
                                aria-label={t('overviewSetup.volumeDeleteAria', {
                                  title: displayTitle,
                                })}
                                onClick={() => {
                                  void handleRemoveVolume(idx);
                                }}
                              />
                            </div>

                            <div className="overview-volume-row__meta">
                              <div className="overview-volume-row__locations">
                                <LocationRegular
                                  aria-hidden="true"
                                  className="overview-volume-row__meta-icon"
                                />
                                {boundLocationRefs.length > 0 ? (
                                  <TagGroup
                                    className="overview-volume-row__location-tags"
                                    aria-label={t('overviewSetup.volumeLocationsLabel')}
                                    onDismiss={(_, data) => {
                                      const targetId = String(data.value);
                                      handleUpdateVolumeLocations(
                                        idx,
                                        boundLocationRefs.filter((id) => id !== targetId),
                                      );
                                    }}
                                  >
                                    {boundLocationRefs.map((locId) => {
                                      const locName = locationCardNameById.get(locId) ?? locId;
                                      return (
                                        <Tag
                                          key={locId}
                                          value={locId}
                                          size="small"
                                          dismissible={!outlineLocked && !isSandboxShowcase}
                                          appearance="outline"
                                          data-volume-location-pill={locId}
                                          aria-label={t('overviewSetup.volumeLocationRemoveAria', {
                                            name: locName,
                                          })}
                                        >
                                          {locName}
                                        </Tag>
                                      );
                                    })}
                                  </TagGroup>
                                ) : null}

                                <Dropdown
                                  multiselect
                                  size="small"
                                  className="overview-volume-row__location-dropdown"
                                  disabled={
                                    outlineLocked || isSandboxShowcase || locationCards.length === 0
                                  }
                                  aria-label={t('overviewSetup.volumeLocationsDropdownAria', {
                                    title: displayTitle,
                                  })}
                                  placeholder={
                                    locationCards.length > 0
                                      ? t('overviewSetup.volumeLocationsPlaceholder')
                                      : t('overviewSetup.volumeLocationsEmptyPlaceholder')
                                  }
                                  value={locationDropdownValue}
                                  selectedOptions={boundLocationRefs}
                                  onOptionSelect={(_, data) => {
                                    handleUpdateVolumeLocations(idx, data.selectedOptions);
                                  }}
                                >
                                  {locationCards.map((card) => (
                                    <Option key={card.id} value={card.id} text={card.name}>
                                      {card.name}
                                    </Option>
                                  ))}
                                </Dropdown>

                                <Button
                                  size="small"
                                  appearance="subtle"
                                  icon={<OpenRegular />}
                                  iconPosition="after"
                                  disabled={!projectPath}
                                  className="overview-volume-row__atlas-btn"
                                  data-testid={`volume-atlas-jump-${phaseId}`}
                                  aria-label={t('overviewSetup.volumeJumpAtlasAria', {
                                    title: displayTitle,
                                  })}
                                  onClick={() => handleJumpVolumeToAtlas(p, idx, displayTitle)}
                                >
                                  {t('overviewSetup.volumeJumpAtlasBtn')}
                                </Button>
                              </div>

                              <div className="overview-volume-row__tier">
                                <ShieldRegular
                                  aria-hidden="true"
                                  className="overview-volume-row__meta-icon"
                                />
                                <Input
                                  size="small"
                                  disabled={outlineLocked}
                                  readOnly={isSandboxShowcase}
                                  className="overview-volume-row__tier-input"
                                  aria-label={t('overviewSetup.volumeTierIdentityAria', {
                                    title: displayTitle,
                                  })}
                                  placeholder={t('overviewSetup.volumeTierIdentityPlaceholder')}
                                  value={p.protagonist_tier_identity ?? ''}
                                  onChange={(_, data) =>
                                    handleUpdateVolumeTierIdentity(idx, data.value)
                                  }
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <MapTransitionPrecursorsBar
                      phases={phases}
                      locationCards={locationCards as readonly OverviewLocationCardLite[]}
                      projectPath={projectPath ?? null}
                      outlineLocked={outlineLocked}
                      isSandboxShowcase={isSandboxShowcase}
                      onUpdateTransitionTrigger={handleUpdateVolumeTransitionTrigger}
                      onFocusPhaseAtlas={handleJumpVolumeToAtlas}
                      t={t}
                    />
                  </>
                ) : (
                  <p className="overview-empty-hint">{t('overviewSetup.volumeEmptyHint')}</p>
                )}
              </div>
            </div>
          </SpringCollapse>
        </section>

        <CreativePhilosophySection
          philosophy={creativeBrief?.creative_philosophy}
          proseScaleCalibration={currentProjectWritingRules?.proseScaleCalibration}
          projectPath={projectPath}
          isSandboxShowcase={isSandboxShowcase}
          resolvedLocale={resolvedLocale}
          onChange={(nextPhilosophy) =>
            updateCreativeBrief({ creative_philosophy: nextPhilosophy })
          }
          onOpenWritingRules={() => setActivePage('writing_rules')}
        />

        {pendingModeSwitch ? (
          <ContentModeSwitchConfirmDialog
            open={true}
            fromProfile={pendingModeSwitch.fromProfile}
            toProfile={pendingModeSwitch.toProfile}
            existingChapterCount={pendingModeSwitch.existingChapterCount}
            submitting={modeSwitchSubmitting}
            onCancel={() => !modeSwitchSubmitting && setPendingModeSwitch(null)}
            onConfirm={() => void handleConfirmModeSwitch()}
          />
        ) : null}

        {/* ── Story 2.5 GenreContract 承诺区（五轴题材选择已前置至节奏标尺之上） ── */}
        <section className="overview-contract closure-card">
          <div className="overview-setup-deck__title-row">
            <h3 className="overview-section-title">{t('overview.contractSection')}</h3>
          </div>

          {/* world_constitution：inline 列表加删（impossible list） */}
          <div className="overview-contract-group">
            <span className="overview-contract-label">
              {t('overview.contractWorldConstitution')}
            </span>
            {worldConstitution.length > 0 && (
              <ul className="overview-contract-rules">
                {worldConstitution.map((rule, i) => (
                  <li key={`${rule}-${i}`} className="overview-contract-rule">
                    <span className="overview-contract-rule-text">{rule}</span>
                    {!isSandboxShowcase ? (
                      <Button
                        appearance="subtle"
                        size="small"
                        icon={<DismissRegular />}
                        className="overview-contract-rule-remove"
                        onClick={() => {
                          removeConstitution(i);
                        }}
                        title={t('overview.contractWorldConstitutionRemove')}
                        aria-label={`${t('overview.contractWorldConstitutionRemove')} ${rule}`}
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {!isSandboxShowcase ? (
              <div className="overview-contract-add-row">
                <Input
                  className="overview-contract-rule-input"
                  aria-label={t('overview.contractWorldConstitutionAdd')}
                  placeholder={t('overview.contractWorldConstitutionHint')}
                  value={constitutionInput}
                  onChange={(e) => {
                    setConstitutionInput(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      addConstitution(constitutionInput);
                    }
                  }}
                />
                <Button
                  icon={<AddRegular />}
                  disabled={!constitutionInput.trim()}
                  onClick={() => {
                    addConstitution(constitutionInput);
                  }}
                >
                  {t('overview.contractWorldConstitutionAdd')}
                </Button>
              </div>
            ) : null}
          </div>

          {/* P1-07：commitments 开放作者直接编辑、新增与删除保存。 */}
          <div className="overview-contract-group" data-testid="overview-commitments-section">
            <span className="overview-contract-label">{t('overview.contractCommitments')}</span>
            {commitments.length > 0 ? (
              <ul className="overview-contract-commitments">
                {commitments.map((c, i) => (
                  <li key={i} className="overview-contract-commitment">
                    {!isSandboxShowcase ? (
                      <>
                        <Input
                          size="small"
                          className="overview-contract-commitment-type"
                          data-testid={`overview-commitment-type-${i}`}
                          aria-label={t('overview.contractCommitmentTypePlaceholder')}
                          value={c.type}
                          onChange={(e) => {
                            updateCommitmentAt(i, { type: e.target.value });
                          }}
                        />
                        <Input
                          size="small"
                          className="overview-contract-commitment-content"
                          data-testid={`overview-commitment-content-${i}`}
                          aria-label={t('overview.contractCommitmentContentPlaceholder')}
                          value={c.content}
                          onChange={(e) => {
                            updateCommitmentAt(i, { content: e.target.value });
                          }}
                        />
                        <Button
                          appearance="subtle"
                          size="small"
                          icon={<DismissRegular />}
                          className="overview-contract-rule-remove"
                          data-testid={`overview-commitment-remove-${i}`}
                          onClick={() => {
                            removeCommitment(i);
                          }}
                          title={t('overview.contractCommitmentRemove')}
                          aria-label={`${t('overview.contractCommitmentRemove')} ${c.type}`}
                        />
                      </>
                    ) : (
                      <>
                        <span className="overview-contract-commitment-type">{c.type}</span>
                        <span className="overview-contract-commitment-content">{c.content}</span>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="overview-empty-hint">{t('overview.contractCommitmentsEmpty')}</p>
            )}
            {!isSandboxShowcase ? (
              <div className="overview-contract-add-row">
                <Input
                  size="small"
                  data-testid="overview-commitment-type-input"
                  aria-label={t('overview.contractCommitmentTypePlaceholder')}
                  placeholder={t('overview.contractCommitmentTypePlaceholder')}
                  value={commitmentTypeInput}
                  onChange={(e) => {
                    setCommitmentTypeInput(e.target.value);
                  }}
                />
                <Input
                  size="small"
                  className="overview-contract-rule-input"
                  data-testid="overview-commitment-content-input"
                  aria-label={t('overview.contractCommitmentContentPlaceholder')}
                  placeholder={t('overview.contractCommitmentContentPlaceholder')}
                  value={commitmentContentInput}
                  onChange={(e) => {
                    setCommitmentContentInput(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      addCommitment(commitmentTypeInput, commitmentContentInput);
                    }
                  }}
                />
                <Button
                  icon={<AddRegular />}
                  data-testid="overview-commitment-add-btn"
                  disabled={!commitmentTypeInput.trim() || !commitmentContentInput.trim()}
                  onClick={() => {
                    addCommitment(commitmentTypeInput, commitmentContentInput);
                  }}
                >
                  {t('overview.contractCommitmentAdd')}
                </Button>
              </div>
            ) : null}
          </div>
        </section>

        {/* ── Wave 3A：六大网文防写崩护栏面板（按频道与项目尺度自适应显隐）── */}
        <WorldGuardrailsSection bookDistributionProfile={effectiveProfile} />

        {/* ── dogfood R2 #22：工作方式卡——creative_preferences 四轴显示与直改（暗数据补面） ── */}
        <WorkingStyleSection />

        {/* ── Bottom grid: activity feed + world summary ── */}
        <section className="overview-bottom-grid">
          <div className="overview-activity closure-card">
            <div className="overview-activity-header">
              <h3 className="overview-section-title">{t('overview.activity')}</h3>
              {projectPath && !isSandboxShowcase && (
                <div className="overview-activity-actions">
                  {orderedChapters.length > 0 && (
                    <Button
                      size="small"
                      appearance="subtle"
                      data-testid="overview-rollback-latest-btn"
                      onClick={() => {
                        ensureSafeDeletePortalMounted();
                        useSafeDeleteStore.getState().openChapterRollback({
                          projectPath,
                          chapterId: orderedChapters[0]?.id,
                        });
                      }}
                    >
                      <FluentIcon name="undo" />
                      <span>{t('overviewSetup.safeDelete_overviewRollbackBtn')}</span>
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="overview-open-trash-btn"
                    onClick={() => {
                      ensureSafeDeletePortalMounted();
                      useSafeDeleteStore.getState().openTrashDrawer({ projectPath });
                    }}
                  >
                    <FluentIcon name="history" />
                    <span>{t('overviewSetup.safeDelete_overviewTrashBtn')}</span>
                  </Button>
                </div>
              )}
            </div>
            {hasActivity ? (
              <ul className="overview-activity-list">
                {versions.map((v) => (
                  <li key={v.oid}>
                    <Button
                      appearance="subtle"
                      className="overview-activity-item"
                      onClick={() => setActiveSidebarPanel('timeline')}
                    >
                      <FluentIcon name="history" className="overview-activity-icon" />
                      {v.tag && (
                        <Badge
                          appearance="tint"
                          color="brand"
                          className="overview-activity-tag"
                          title={v.tag}
                        >
                          <span className="overview-activity-tag-label">{v.tag}</span>
                        </Badge>
                      )}
                      <span className="overview-activity-text" title={v.message.split('\n')[0]}>
                        <span className="overview-activity-msg">{v.message.split('\n')[0]}</span>
                      </span>
                      <span className="overview-activity-time">{relativeTime(v.timestamp, t)}</span>
                    </Button>
                  </li>
                ))}
                {orderedChapters.map((ch) => (
                  <li key={ch.id}>
                    <Button
                      appearance="subtle"
                      className="overview-activity-item"
                      onClick={() => {
                        void openChapter(ch);
                      }}
                    >
                      <FluentIcon name="document" className="overview-activity-icon" />
                      <span className="overview-activity-text">{ch.title}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              // W7a：卡内空态走共享 PanelEmpty（紧凑）。无版本无章节 = 真空项目，保留星芒。
              <PanelEmpty
                className="overview-card-empty"
                iconName="history"
                title={t('overview.noActivity')}
              />
            )}
          </div>
          <div className="overview-world-summary closure-card">
            <h3 className="overview-section-title">{t('overview.worldSummary')}</h3>
            {hasWorldSummary ? (
              <div className="overview-world-content">
                {era && (
                  <p className="overview-world-line">
                    {t('overview.era')}: {era}
                  </p>
                )}
                {ruleLabels.length > 0 && (
                  <p className="overview-world-line">
                    {t('overview.rules')}: {ruleLabels.slice(0, 2).join('、')}
                  </p>
                )}
                {locationNames.length > 0 && (
                  <p className="overview-world-line">
                    {t('overview.coreLocations')}: {locationNames.slice(0, 3).join('、')}
                  </p>
                )}
              </div>
            ) : (
              // W7a：同屏星芒预算（单屏静态 ≤ 3）——世界观摘要空态是提示性空态，不加装饰。
              <PanelEmpty
                className="overview-card-empty"
                iconName="library"
                decorated={false}
                title={t('overview.noWorldSetting')}
              />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
