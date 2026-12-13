import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  createDefaultWritingRulesConfig,
  type BookDistributionProfile,
  type WritingPreset,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import { useAppStore } from '../../shared/store/appStore';
import { contentModeFromProfile } from '../../shared/store/agentSettingsSlice';
import { registerEditorContentFlush } from '../../shared/store/editorContentFlush';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { WritingRulesTavernBadge } from './WritingRulesTavernBadge';
import { isR18UnlockedProfile, isWritingStyleEstablished } from './builtInSuites';
import { ContentModeSwitchConfirmDialog } from '../overview/ContentModeSwitchConfirmDialog';
import {
  Button,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Select,
  Tab,
  TabList,
  Tooltip,
} from '../../shared/components/fluent';
import { PanelEmpty, PanelHeader } from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { FiveStageStyleSection } from './FiveStageStyleSection';
import { CameraDisciplineSection } from './CameraDisciplineSection';
import { ChapterTitlePolicySection, type OutlinePhaseSummary } from './ChapterTitlePolicySection';
import { IntimacyAndWelfareSection } from './IntimacyAndWelfareSection';
import { ProseScaleCalibrationSection } from './ProseScaleCalibrationSection';
import { HindsightMemorySection } from './HindsightMemorySection';
import {
  ContentModeSwitchConfirmationRequiredError,
  applyPersonalWritingPresetToConfig,
  checkStyleMdStatus,
  extractGenreTags,
  extractOutlinePhasesFromSource,
  formatWritingRulesErrorMessage,
  getCachedWritingRules,
  loadProjectWritingRules,
  saveProjectWritingRules,
  setCachedWritingRules,
  subscribeWritingRulesCache,
  wakeWorkbenchForStyleSetup,
  type StyleMdComplementStatus,
} from './writingRulesApi';
import './WritingRulesPage.css';

export { extractGenreTags };

const LazyStyleLearningDrawer = lazy(() => import('../cocreation/StyleLearningDrawer'));
const LazyConditionalFeedbackSection = lazy(() => import('./ConditionalFeedbackSection'));

const STUDIO_TABS = ['all', 'fiveStage', 'camera', 'titles', 'intimacy', 'hindsight'] as const;
type StudioTab = (typeof STUDIO_TABS)[number];

const WRITING_RULES_TAB_EVENT = 'closure:writing-rules-tab';
const WRITING_RULES_TAB_WINDOW_KEY = '__CLOSURE_WRITING_RULES_TAB__';

const isStudioTab = (value: unknown): value is StudioTab =>
  typeof value === 'string' && (STUDIO_TABS as readonly string[]).includes(value);

function readPendingWritingRulesTab(consume: boolean): StudioTab | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & { [WRITING_RULES_TAB_WINDOW_KEY]?: unknown };
  const pending = win[WRITING_RULES_TAB_WINDOW_KEY];
  if (consume && pending !== undefined) delete win[WRITING_RULES_TAB_WINDOW_KEY];
  return isStudioTab(pending) ? pending : null;
}

export function WritingRulesPage() {
  const { resolvedLocale, project, creativeFields, novelChapters, openFile } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      project: s.currentProject,
      creativeFields: s.creativeFields,
      novelChapters: s.novelChapters,
      openFile: s.openFile,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const isSandboxShowcase = isSandboxShowcaseMeta(project);

  const normProjectKey = project?.path ? normalizeProjectPathForCompare(project.path) : '';
  const storeProjectRules = useAppStore((s) =>
    normProjectKey ? s.projectWritingRulesByPath?.[normProjectKey] : undefined,
  );

  const [activeTab, setActiveTab] = useState<StudioTab>(
    () => readPendingWritingRulesTab(false) ?? 'all',
  );
  const [styleDrawerOpen, setStyleDrawerOpen] = useState(false);

  useEffect(() => {
    const pending = readPendingWritingRulesTab(true);
    if (pending) setActiveTab(pending);
    const onTabIntent = (evt: Event) => {
      const requested = (evt as CustomEvent<{ tab?: unknown }>).detail?.tab;
      if (!isStudioTab(requested)) return;
      if (readPendingWritingRulesTab(false) === requested) readPendingWritingRulesTab(true);
      setActiveTab(requested);
    };
    window.addEventListener(WRITING_RULES_TAB_EVENT, onTabIntent);
    return () => window.removeEventListener(WRITING_RULES_TAB_EVENT, onTabIntent);
  }, []);
  const [styleDrawerMounted, setStyleDrawerMounted] = useState(false);
  const [config, setConfig] = useState<WritingRulesConfig>(
    () =>
      getCachedWritingRules(project?.path) ??
      storeProjectRules ??
      createDefaultWritingRulesConfig(),
  );
  const [presets, setPresets] = useState<WritingPreset[]>([]);
  const [styleMdStatus, setStyleMdStatus] = useState<StyleMdComplementStatus>({
    exists: false,
    sectionCount: 0,
    fullPath: '',
    content: '',
  });
  const [saving, setSaving] = useState(false);
  const [savingCrossBookPack, setSavingCrossBookPack] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [presetActionError, setPresetActionError] = useState<string | null>(null);
  const [pendingModeSwitch, setPendingModeSwitch] = useState<{
    fromProfile: BookDistributionProfile;
    toProfile: BookDistributionProfile;
    existingChapterCount: number;
  } | null>(null);
  const [modeSwitchSubmitting, setModeSwitchSubmitting] = useState(false);
  const closeParticipantId = `writing-rules:${useId()}`;
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightCountByPathRef = useRef<Map<string, number>>(new Map());
  const inFlightPromiseByPathRef = useRef<Map<string, Promise<void>>>(new Map());
  const mountedRef = useRef(true);
  const visitEpochRef = useRef(0);
  const dirtySeqRef = useRef(0);
  const startedSeqRef = useRef(0);
  const savedSeqRef = useRef(0);
  const saveErrorRef = useRef(false);
  const userMutatedRef = useRef(false);
  const activeProjectPathRef = useRef<string | undefined>(project?.path);
  activeProjectPathRef.current = project?.path;
  const isSandboxRef = useRef(isSandboxShowcase);
  isSandboxRef.current = isSandboxShowcase;
  const lastSeenStoreRef = useRef<{ key: string; rules: WritingRulesConfig | undefined }>({
    key: normProjectKey,
    rules: storeProjectRules,
  });
  const latestConfigRef = useRef<WritingRulesConfig>(config);
  latestConfigRef.current = config;
  const persistedProfileRef = useRef<BookDistributionProfile>(config.bookDistributionProfile);

  const isActiveVisit = (targetPath?: string, expectedEpoch?: number): boolean =>
    mountedRef.current &&
    (expectedEpoch === undefined || visitEpochRef.current === expectedEpoch) &&
    (targetPath
      ? Boolean(activeProjectPathRef.current) &&
        normalizeProjectPathForCompare(targetPath) ===
          normalizeProjectPathForCompare(activeProjectPathRef.current!)
      : !activeProjectPathRef.current);
  const getInFlightCount = (targetPath?: string): number =>
    targetPath
      ? (inFlightCountByPathRef.current.get(normalizeProjectPathForCompare(targetPath)) ?? 0)
      : 0;
  const adjustInFlightCount = (targetPath: string, delta: number): number => {
    const key = normalizeProjectPathForCompare(targetPath);
    const next = Math.max(0, (inFlightCountByPathRef.current.get(key) ?? 0) + delta);
    if (next === 0) inFlightCountByPathRef.current.delete(key);
    else inFlightCountByPathRef.current.set(key, next);
    return next;
  };

  const refreshPersonalPresets = async (
    targetPath?: string,
    expectedEpoch = visitEpochRef.current,
  ) => {
    const list = await presetHubApi.listWritingRulePresets(
      targetPath ? { projectPath: targetPath } : undefined,
    );
    if (isActiveVisit(targetPath, expectedEpoch)) setPresets(list);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const persistCurrentRules = async (
    targetPath: string,
    options?: {
      throwOnError?: boolean;
      showSavedToast?: boolean;
      isSandbox?: boolean;
      snapshotConfig?: WritingRulesConfig;
      snapshotSeq?: number;
      visitEpoch?: number;
    },
  ): Promise<void> => {
    const pathKey = normalizeProjectPathForCompare(targetPath);
    const visitEpoch = options?.visitEpoch ?? visitEpochRef.current;
    let pendingSnapshot = options?.snapshotConfig;
    const isExplicitSnapshot = pendingSnapshot !== undefined;
    if (!isExplicitSnapshot && debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (options?.isSandbox ?? isSandboxRef.current) {
      if (isActiveVisit(targetPath, visitEpoch)) {
        savedSeqRef.current = dirtySeqRef.current;
        startedSeqRef.current = dirtySeqRef.current;
        saveErrorRef.current = false;
        setIsDirty(false);
        setSaveError(false);
      }
      return;
    }

    const runLoop = async () => {
      let forceOnce = Boolean(options?.showSavedToast);
      while (
        pendingSnapshot !== undefined ||
        (isActiveVisit(targetPath, visitEpoch) &&
          (dirtySeqRef.current > savedSeqRef.current || saveErrorRef.current || forceOnce))
      ) {
        const snapshotMode = pendingSnapshot !== undefined;
        const cfgSnapshot = pendingSnapshot ?? latestConfigRef.current;
        const seqSnapshot = snapshotMode ? (options?.snapshotSeq ?? 0) : dirtySeqRef.current;
        pendingSnapshot = undefined;
        forceOnce = false;
        if (!snapshotMode) startedSeqRef.current = Math.max(startedSeqRef.current, seqSnapshot);
        adjustInFlightCount(targetPath, 1);
        if (isActiveVisit(targetPath, visitEpoch)) {
          setSaving(true);
          setSaveError(false);
        }
        try {
          const saved = await saveProjectWritingRules(targetPath, cfgSnapshot);
          if (!isActiveVisit(targetPath, visitEpoch)) break;
          savedSeqRef.current = Math.max(savedSeqRef.current, seqSnapshot);
          startedSeqRef.current = Math.max(startedSeqRef.current, savedSeqRef.current);
          saveErrorRef.current = false;
          const profileChanged = persistedProfileRef.current !== saved.bookDistributionProfile;
          persistedProfileRef.current = saved.bookDistributionProfile;
          if (dirtySeqRef.current <= savedSeqRef.current && !debounceTimerRef.current) {
            setConfig(saved);
            latestConfigRef.current = saved;
            setIsDirty(false);
            setSaveError(false);
          }
          if (profileChanged) {
            setPresetActionError(null);
            void refreshPersonalPresets(targetPath, visitEpoch);
          }
          if (options?.showSavedToast)
            showToast(t('writingRulesStudio.page.savedToast'), 'success');
          if (snapshotMode || dirtySeqRef.current <= savedSeqRef.current) break;
        } catch (err) {
          if (err instanceof ContentModeSwitchConfirmationRequiredError) {
            if (isActiveVisit(targetPath, visitEpoch)) {
              savedSeqRef.current = Math.max(savedSeqRef.current, seqSnapshot);
              startedSeqRef.current = Math.max(startedSeqRef.current, savedSeqRef.current);
              saveErrorRef.current = false;
              setIsDirty(false);
              setPendingModeSwitch({
                fromProfile: err.fromProfile,
                toProfile: err.toProfile,
                existingChapterCount: err.existingChapterCount,
              });
            }
          } else {
            if (isActiveVisit(targetPath, visitEpoch)) {
              startedSeqRef.current = savedSeqRef.current;
              saveErrorRef.current = true;
              setSaveError(true);
              showToast(t('writingRulesStudio.page.saveFailedToast'), 'error');
            }
            if (options?.throwOnError) throw err;
          }
          break;
        } finally {
          const remaining = adjustInFlightCount(targetPath, -1);
          if (isActiveVisit(targetPath) && remaining === 0) setSaving(false);
        }
      }
    };

    const priorFlight = inFlightPromiseByPathRef.current.get(pathKey);
    if (priorFlight) {
      await priorFlight.catch(() => undefined);
      if (
        !isExplicitSnapshot &&
        (!isActiveVisit(targetPath, visitEpoch) ||
          (dirtySeqRef.current <= savedSeqRef.current &&
            !saveErrorRef.current &&
            !options?.showSavedToast))
      ) {
        return;
      }
    }
    const flight = runLoop().finally(() => {
      if (inFlightPromiseByPathRef.current.get(pathKey) === flight)
        inFlightPromiseByPathRef.current.delete(pathKey);
    });
    inFlightPromiseByPathRef.current.set(pathKey, flight);
    await flight;
  };

  const flushPendingSaveRef = useRef(persistCurrentRules);
  flushPendingSaveRef.current = persistCurrentRules;

  const outlineSource =
    (creativeFields as Record<string, unknown> | undefined)?.outline_v2 ?? creativeFields?.outline;
  const outlinePhases = useMemo<OutlinePhaseSummary[]>(
    () => extractOutlinePhasesFromSource(outlineSource),
    [outlineSource],
  );
  const genreTags = useMemo(
    () => extractGenreTags(project, (creativeFields ?? {}) as Record<string, unknown>),
    [project, creativeFields],
  );

  useEffect(() => {
    return registerCloseSaveParticipant(closeParticipantId, {
      labelKey: 'writingRulesStudio.navTitle',
      prepare: async () => {
        if (isSandboxRef.current) {
          if (debounceTimerRef.current) {
            clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = null;
          }
          savedSeqRef.current = dirtySeqRef.current;
          startedSeqRef.current = dirtySeqRef.current;
          saveErrorRef.current = false;
          return;
        }
        const currentPath = activeProjectPathRef.current;
        if (!currentPath) return;
        const pathKey = normalizeProjectPathForCompare(currentPath);
        if (
          debounceTimerRef.current ||
          dirtySeqRef.current > savedSeqRef.current ||
          saveErrorRef.current ||
          inFlightPromiseByPathRef.current.has(pathKey)
        ) {
          await flushPendingSaveRef.current(currentPath, { throwOnError: true });
        }
      },
      discard: () => {
        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        savedSeqRef.current = dirtySeqRef.current;
        startedSeqRef.current = dirtySeqRef.current;
        saveErrorRef.current = false;
        if (mountedRef.current) {
          setIsDirty(false);
          setSaveError(false);
        }
      },
    });
  }, [closeParticipantId]);

  useEffect(() => {
    const unregisterFlush = registerEditorContentFlush(() => {
      if (isSandboxRef.current) return;
      const currentPath = activeProjectPathRef.current;
      if (currentPath && (debounceTimerRef.current || dirtySeqRef.current > savedSeqRef.current)) {
        void flushPendingSaveRef.current(currentPath).catch(() => undefined);
      }
    });
    const onGlobalSaveKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 's') return;
      if (isSandboxRef.current) return;
      const currentPath = activeProjectPathRef.current;
      if (currentPath && (debounceTimerRef.current || dirtySeqRef.current > savedSeqRef.current)) {
        void flushPendingSaveRef.current(currentPath).catch(() => undefined);
      }
    };
    window.addEventListener('keydown', onGlobalSaveKey, true);
    return () => {
      unregisterFlush();
      window.removeEventListener('keydown', onGlobalSaveKey, true);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const visitEpoch = ++visitEpochRef.current;
    const mountedProjectPath = project?.path;
    const mountedIsSandbox = isSandboxShowcase;
    userMutatedRef.current = false;
    dirtySeqRef.current = 0;
    startedSeqRef.current = 0;
    savedSeqRef.current = 0;
    saveErrorRef.current = false;
    setIsDirty(false);
    setSaveError(false);
    setPresetActionError(null);
    setPendingModeSwitch(null);
    setModeSwitchSubmitting(false);
    setStyleDrawerOpen(false);
    setSavingCrossBookPack(false);
    setSaving(getInFlightCount(mountedProjectPath) > 0);
    void refreshPersonalPresets(mountedProjectPath, visitEpoch);
    if (!mountedProjectPath)
      return () => {
        cancelled = true;
      };

    const initialConfig =
      getCachedWritingRules(mountedProjectPath) ??
      useAppStore.getState().projectWritingRulesByPath?.[
        normalizeProjectPathForCompare(mountedProjectPath)
      ] ??
      createDefaultWritingRulesConfig();
    persistedProfileRef.current = initialConfig.bookDistributionProfile;
    setConfig(initialConfig);
    latestConfigRef.current = initialConfig;

    void loadProjectWritingRules(mountedProjectPath).then((loaded) => {
      if (
        !cancelled &&
        isActiveVisit(mountedProjectPath, visitEpoch) &&
        !userMutatedRef.current &&
        getInFlightCount(mountedProjectPath) === 0 &&
        !debounceTimerRef.current
      ) {
        persistedProfileRef.current = loaded.bookDistributionProfile;
        setConfig(loaded);
        latestConfigRef.current = loaded;
      }
    });
    void checkStyleMdStatus(mountedProjectPath).then((st) => {
      if (!cancelled && isActiveVisit(mountedProjectPath, visitEpoch)) setStyleMdStatus(st);
    });

    const unsubscribeCache = subscribeWritingRulesCache(() => {
      if (
        cancelled ||
        !isActiveVisit(mountedProjectPath, visitEpoch) ||
        getInFlightCount(mountedProjectPath) > 0 ||
        debounceTimerRef.current
      )
        return;
      const latestCached = getCachedWritingRules(mountedProjectPath);
      if (latestCached && latestCached !== latestConfigRef.current) {
        setConfig(latestCached);
        latestConfigRef.current = latestCached;
      }
    });

    return () => {
      cancelled = true;
      unsubscribeCache();
      const hadDebounce = debounceTimerRef.current !== null;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (
        !mountedIsSandbox &&
        (hadDebounce || dirtySeqRef.current > Math.max(savedSeqRef.current, startedSeqRef.current))
      ) {
        void flushPendingSaveRef
          .current(mountedProjectPath, {
            isSandbox: false,
            snapshotConfig: latestConfigRef.current,
            snapshotSeq: dirtySeqRef.current,
            visitEpoch,
          })
          .catch(() => undefined);
      }
    };
  }, [project?.path]);

  useEffect(() => {
    const prev = lastSeenStoreRef.current;
    if (prev.key === normProjectKey && prev.rules === storeProjectRules) return;
    lastSeenStoreRef.current = { key: normProjectKey, rules: storeProjectRules };
    if (!storeProjectRules || getInFlightCount(project?.path) > 0 || debounceTimerRef.current)
      return;
    if (storeProjectRules !== latestConfigRef.current) {
      setConfig(storeProjectRules);
      latestConfigRef.current = storeProjectRules;
      if (project?.path) setCachedWritingRules(project.path, storeProjectRules);
    }
  }, [normProjectKey, project?.path, storeProjectRules]);

  const handleConfigChange = (next: WritingRulesConfig) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    userMutatedRef.current = true;
    setConfig(next);
    latestConfigRef.current = next;
    if (!project?.path) return;
    const projectPath = project.path;
    const visitEpoch = visitEpochRef.current;
    dirtySeqRef.current += 1;
    saveErrorRef.current = false;
    setIsDirty(true);
    setSaveError(false);
    setCachedWritingRules(projectPath, next);
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (!isActiveVisit(projectPath, visitEpoch)) return;
      void flushPendingSaveRef.current(projectPath, { visitEpoch }).catch(() => undefined);
    }, 300);
  };

  const handleDistributionProfileSelect = (targetProfile: BookDistributionProfile) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const currentCfg = latestConfigRef.current;
    if (targetProfile === currentCfg.bookDistributionProfile) return;
    const crossesBoundary =
      contentModeFromProfile(currentCfg.bookDistributionProfile) !==
      contentModeFromProfile(targetProfile);
    if (crossesBoundary) {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      setPendingModeSwitch({
        fromProfile: currentCfg.bookDistributionProfile,
        toProfile: targetProfile,
        existingChapterCount: novelChapters.length,
      });
      return;
    }
    setPresetActionError(null);
    handleConfigChange({ ...currentCfg, bookDistributionProfile: targetProfile });
  };

  const handleConfirmModeSwitch = async () => {
    if (isSandboxShowcase) {
      setPendingModeSwitch(null);
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!project?.path || !pendingModeSwitch || modeSwitchSubmitting) return;
    const targetPath = project.path;
    const visitEpoch = visitEpochRef.current;
    userMutatedRef.current = true;
    adjustInFlightCount(targetPath, 1);
    setModeSwitchSubmitting(true);
    try {
      const next: WritingRulesConfig = {
        ...latestConfigRef.current,
        bookDistributionProfile: pendingModeSwitch.toProfile,
      };
      const saved = await saveProjectWritingRules(targetPath, next, { confirmedByUser: true });
      if (!isActiveVisit(targetPath, visitEpoch)) return;
      savedSeqRef.current = dirtySeqRef.current;
      startedSeqRef.current = dirtySeqRef.current;
      saveErrorRef.current = false;
      persistedProfileRef.current = saved.bookDistributionProfile;
      setConfig(saved);
      latestConfigRef.current = saved;
      setIsDirty(false);
      setSaveError(false);
      setPresetActionError(null);
      setPendingModeSwitch(null);
      showToast(
        t('overviewSetup.switchSuccessToast', {
          label: t(`overviewSetup.profile_${saved.bookDistributionProfile}`),
        }),
        'success',
      );
      await refreshPersonalPresets(targetPath, visitEpoch);
    } catch (err) {
      if (isActiveVisit(targetPath, visitEpoch)) {
        const reason = formatWritingRulesErrorMessage(
          err,
          t('writingRulesStudio.page.saveFailedToast'),
        );
        showToast(t('writingRulesStudio.page.modeSwitchFailedToast', { reason }), 'error');
      }
    } finally {
      adjustInFlightCount(targetPath, -1);
      if (isActiveVisit(targetPath, visitEpoch)) setModeSwitchSubmitting(false);
    }
  };

  const handleSaveNow = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!project?.path || saving) return;
    userMutatedRef.current = true;
    await persistCurrentRules(project.path, { showSavedToast: true });
  };

  const handleResetDefault = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const fresh = createDefaultWritingRulesConfig({
      bookDistributionProfile: latestConfigRef.current.bookDistributionProfile,
    });
    handleConfigChange(fresh);
  };

  const handleWakeAi = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    wakeWorkbenchForStyleSetup(t('writingRulesStudio.page.wakeAiPrompt'));
    showToast(t('writingRulesStudio.page.wakeAiToast'), 'info');
  };

  const flushPendingRulesForDiskAuthority = async (
    targetPath = project?.path,
    visitEpoch = visitEpochRef.current,
  ): Promise<boolean> => {
    if (!targetPath) return true;
    const pathKey = normalizeProjectPathForCompare(targetPath);
    if (
      debounceTimerRef.current ||
      dirtySeqRef.current > savedSeqRef.current ||
      inFlightPromiseByPathRef.current.has(pathKey) ||
      saveErrorRef.current
    ) {
      await persistCurrentRules(targetPath, { visitEpoch });
    }
    return isActiveVisit(targetPath, visitEpoch) && !saveErrorRef.current;
  };

  const reportPresetError = (err: unknown, toastKey: string) => {
    const reason = formatWritingRulesErrorMessage(
      err,
      t('writingRulesStudio.page.saveFailedToast'),
    );
    const message = t(toastKey, { reason });
    setPresetActionError(message);
    showToast(message, 'error');
  };

  const handleSavePreset = async (name: string): Promise<boolean> => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return false;
    }
    const targetPath = project?.path;
    const visitEpoch = visitEpochRef.current;
    setPresetActionError(null);
    try {
      if (!(await flushPendingRulesForDiskAuthority(targetPath, visitEpoch))) return false;
      const created = await presetHubApi.saveWritingRulePreset({
        name,
        config: latestConfigRef.current,
        genreTags,
        sourceProjectName: project?.name,
        ...(targetPath ? { projectPath: targetPath } : {}),
      });
      const updated = await presetHubApi.listWritingRulePresets(
        targetPath ? { projectPath: targetPath } : undefined,
      );
      if (!isActiveVisit(targetPath, visitEpoch)) return false;
      setPresets(updated.length > 0 ? updated : [created]);
      showToast(
        t('writingRulesStudio.fiveStage.presetSavedToast', { name: created.name }),
        'success',
      );
      return true;
    } catch (err) {
      if (isActiveVisit(targetPath, visitEpoch))
        reportPresetError(err, 'writingRulesStudio.fiveStage.presetSaveFailedToast');
      return false;
    }
  };

  const handleApplyPreset = (preset: WritingPreset) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const base = latestConfigRef.current;
    const result = applyPersonalWritingPresetToConfig(
      base,
      preset,
      isR18UnlockedProfile(base.bookDistributionProfile),
    );
    if (!result.applied) {
      showToast(t('writingRulesStudio.fiveStage.r18PresetBlockedToast'), 'warning');
      return;
    }
    handleConfigChange(result.config);
    showToast(t('writingRulesStudio.fiveStage.presetAppliedToast', { name: preset.name }), 'info');
  };

  const handleDeletePreset = async (presetId: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const targetPath = project?.path;
    const visitEpoch = visitEpochRef.current;
    setPresetActionError(null);
    try {
      if (!(await flushPendingRulesForDiskAuthority(targetPath, visitEpoch))) return;
      const opts = targetPath ? { projectPath: targetPath } : undefined;
      await presetHubApi.deleteWritingRulePreset(presetId, opts);
      const updated = await presetHubApi.listWritingRulePresets(opts);
      if (isActiveVisit(targetPath, visitEpoch)) setPresets(updated);
    } catch (err) {
      if (isActiveVisit(targetPath, visitEpoch))
        reportPresetError(err, 'writingRulesStudio.fiveStage.presetDeleteFailedToast');
    }
  };

  const handleSaveCrossBookPack = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!project || savingCrossBookPack) return;
    const targetPath = project.path;
    const visitEpoch = visitEpochRef.current;
    setSavingCrossBookPack(true);
    setPresetActionError(null);
    try {
      if (!(await flushPendingRulesForDiskAuthority(targetPath, visitEpoch))) return;
      const cfg = latestConfigRef.current;
      const packName = `${project.name} · ${t('writingRulesStudio.page.crossBookPackSuffix')}`;
      const res = await presetHubApi.savePack({
        kind: 'writing_rules',
        name: packName,
        description: t('writingRulesStudio.page.crossBookPackDesc'),
        genreTags,
        ratingScope: isR18UnlockedProfile(cfg.bookDistributionProfile) ? 'adult_only' : 'general',
        sourceProjectName: project.name,
        payload: { writingRules: cfg },
        ...(targetPath ? { projectPath: targetPath } : {}),
      });
      if (!isActiveVisit(targetPath, visitEpoch)) return;
      if (res.ok) {
        void refreshPersonalPresets(targetPath, visitEpoch);
        showToast(
          t('writingRulesStudio.page.crossBookPackSavedToast', {
            name: res.pack?.name ?? packName,
          }),
          'success',
        );
      } else {
        showToast(
          t('writingRulesStudio.page.crossBookPackFailedToast', { reason: res.error ?? '' }),
          'error',
        );
      }
    } finally {
      if (isActiveVisit(targetPath, visitEpoch)) setSavingCrossBookPack(false);
    }
  };

  const handleSaveWordbankPack = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!project) return;
    const targetPath = project.path;
    const visitEpoch = visitEpochRef.current;
    const rhetoric = latestConfigRef.current.cameraDiscipline.rhetoric;
    const packName = `${project.name} · ${t('writingRulesStudio.wordbank.packSuffix')}`;
    const res = await presetHubApi.savePack({
      kind: 'anti_cliche_wordbank',
      name: packName,
      description: t('writingRulesStudio.wordbank.packDesc'),
      genreTags,
      ratingScope: 'general',
      sourceProjectName: project.name,
      payload: {
        enabledSlopFamilies: rhetoric.enabledSlopFamilies,
        projectCustomLexicon: rhetoric.projectCustomLexicon,
      },
      ...(targetPath ? { projectPath: targetPath } : {}),
    });
    if (!isActiveVisit(targetPath, visitEpoch)) return;
    showToast(
      res.ok
        ? t('writingRulesStudio.wordbank.packSavedToast', { name: res.pack?.name ?? packName })
        : t('writingRulesStudio.page.crossBookPackFailedToast', { reason: res.error ?? '' }),
      res.ok ? 'success' : 'error',
    );
  };

  const r18Unlocked = isR18UnlockedProfile(config.bookDistributionProfile);
  const styleEstablished = isWritingStyleEstablished(
    config,
    styleMdStatus.content || (styleMdStatus.exists ? 'present' : undefined),
  );
  const saveStatusLabel = saving
    ? t('writingRulesStudio.page.saving')
    : saveError
      ? t('writingRulesStudio.page.saveRetryBtn')
      : t('writingRulesStudio.page.saveNowBtn');

  if (!project) {
    return (
      <div className="writing-rules-page is-empty" data-testid="writing-rules-empty">
        <PanelEmpty
          iconName="quote"
          title={t('writingRulesStudio.page.noProjectTitle')}
          description={t('writingRulesStudio.page.noProjectDesc')}
        />
      </div>
    );
  }

  return (
    <div className="writing-rules-page" data-testid="writing-rules-page">
      <PanelHeader
        className="wr-panel-header"
        icon={<FluentIcon name="quote" />}
        titleAs="h2"
        title={t('writingRulesStudio.page.title')}
        extra={
          <div className="wr-header-controls">
            <Select
              id="wr-book-distribution-select"
              size="small"
              className="wr-distribution-select"
              aria-label={t('writingRulesStudio.page.distributionLabel')}
              data-testid="book-distribution-select"
              value={config.bookDistributionProfile}
              onChange={(_, data) =>
                handleDistributionProfileSelect(data.value as BookDistributionProfile)
              }
            >
              <option value="public_serialized">
                {t('writingRulesStudio.page.distribution.public_serialized')}
              </option>
              <option value="dual_track_hybrid">
                {t('writingRulesStudio.page.distribution.dual_track_hybrid')}
              </option>
              <option value="adult_native_r18">
                {t('writingRulesStudio.page.distribution.adult_native_r18')}
              </option>
            </Select>

            {(isDirty || saving || saveError) && (
              <Button
                size="small"
                appearance={saveError ? 'primary' : 'subtle'}
                aria-label={saveStatusLabel}
                icon={<FluentIcon name={saveError ? 'warning' : 'save'} />}
                disabled={saving}
                data-testid="save-writing-rules-btn"
                data-save-status={saving ? 'saving' : saveError ? 'error' : 'dirty'}
                className={`wr-autosave-indicator${saveError ? ' is-error' : ''}`}
                onClick={() => void handleSaveNow()}
              >
                {saveStatusLabel}
              </Button>
            )}

            <WritingRulesTavernBadge
              projectPath={project.path}
              isSandboxShowcase={isSandboxShowcase}
              r18Unlocked={r18Unlocked}
              t={t}
            />

            {styleMdStatus.exists && styleMdStatus.fullPath && (
              <Tooltip label={t('writingRulesStudio.page.styleMd.detected')}>
                <Button
                  size="small"
                  appearance="subtle"
                  className="wr-style-md-entry"
                  data-testid="style-md-complement-strip"
                  icon={<FluentIcon name="document" />}
                  aria-description={t('writingRulesStudio.page.styleMd.detected')}
                  onClick={() =>
                    openFile(styleMdStatus.fullPath, 'style.md', styleMdStatus.content)
                  }
                >
                  {t('writingRulesStudio.page.styleMd.openBtn')}
                </Button>
              </Tooltip>
            )}

            <Button
              size="small"
              appearance="secondary"
              aria-label={t('writingRulesStudio.page.saveCrossBookPackBtn')}
              icon={<FluentIcon name="save" />}
              disabled={savingCrossBookPack}
              data-testid="save-cross-book-rules-pack-btn"
              onClick={() => {
                void handleSaveCrossBookPack();
              }}
            >
              {t('writingRulesStudio.page.saveCrossBookPackBtn')}
            </Button>

            <Button
              size="small"
              appearance="primary"
              aria-label={t('writingRulesStudio.page.wakeAiBtn')}
              icon={<FluentIcon name="bot" />}
              data-testid="wake-ai-style-btn"
              onClick={handleWakeAi}
            >
              {t('writingRulesStudio.page.wakeAiBtn')}
            </Button>

            <Button
              size="small"
              appearance="subtle"
              aria-label={t('writingRulesStudio.page.resetDefaultBtn')}
              icon={<FluentIcon name="refresh" />}
              onClick={handleResetDefault}
            >
              {t('writingRulesStudio.page.resetDefaultBtn')}
            </Button>
          </div>
        }
      />

      <TabList
        className="wr-tablist"
        size="small"
        selectedValue={activeTab}
        onTabSelect={(_, data) => setActiveTab(data.value as StudioTab)}
        aria-label={t('writingRulesStudio.page.title')}
      >
        {STUDIO_TABS.map((tabKey) => (
          <Tab key={tabKey} value={tabKey} data-testid={`wr-tab-${tabKey}`}>
            {tabKey === 'intimacy' && !r18Unlocked
              ? t('writingRulesStudio.page.tabs.intimacyPublic')
              : t(`writingRulesStudio.page.tabs.${tabKey}`)}
          </Tab>
        ))}
      </TabList>

      {isSandboxShowcase && (
        <MessageBar
          intent="info"
          layout="multiline"
          data-testid="writing-rules-sandbox-readonly-banner"
        >
          <MessageBarBody>{t('writingRulesStudio.page.sandboxReadonlyBanner')}</MessageBarBody>
        </MessageBar>
      )}

      <div className="wr-scroll-body">
        <ContentTransition transitionKey={activeTab} className="wr-tab-content">
          {(activeTab === 'all' || activeTab === 'fiveStage') && (
            <>
              <FiveStageStyleSection
                config={config}
                styleEstablished={styleEstablished}
                onWakeAi={handleWakeAi}
                onChange={handleConfigChange}
                presets={presets}
                genreTags={genreTags}
                onSavePreset={handleSavePreset}
                onApplyPreset={handleApplyPreset}
                onDeletePreset={handleDeletePreset}
                presetError={presetActionError}
                onClearPresetError={() => setPresetActionError(null)}
                locale={resolvedLocale}
                t={t}
              />
              <ProseScaleCalibrationSection
                config={config}
                readOnly={isSandboxShowcase}
                onChange={handleConfigChange}
                onOpenStyleLearningDrawer={() => {
                  setStyleDrawerMounted(true);
                  setStyleDrawerOpen(true);
                }}
                t={t}
              />
              <Suspense fallback={null}>
                <LazyConditionalFeedbackSection
                  config={config}
                  readOnly={isSandboxShowcase}
                  allowAdult={r18Unlocked}
                  onChange={handleConfigChange}
                  t={t}
                />
              </Suspense>
            </>
          )}

          {(activeTab === 'all' || activeTab === 'camera') && (
            <CameraDisciplineSection
              config={config}
              onChange={handleConfigChange}
              onSaveWordbankPack={handleSaveWordbankPack}
              locale={resolvedLocale}
              t={t}
            />
          )}

          {(activeTab === 'all' || activeTab === 'titles') && (
            <ChapterTitlePolicySection
              config={config}
              onChange={handleConfigChange}
              outlinePhases={outlinePhases}
              locale={resolvedLocale}
              t={t}
            />
          )}

          {(activeTab === 'all' || activeTab === 'intimacy') && (
            <IntimacyAndWelfareSection
              config={config}
              onChange={handleConfigChange}
              genreTags={genreTags}
              t={t}
            />
          )}

          {activeTab === 'hindsight' && (
            <HindsightMemorySection projectPath={project.path} readOnly={isSandboxShowcase} t={t} />
          )}
        </ContentTransition>
      </div>

      {styleDrawerMounted && (
        <Suspense fallback={null}>
          <LazyStyleLearningDrawer
            open={styleDrawerOpen}
            onClose={() => setStyleDrawerOpen(false)}
            projectPath={project.path}
            readOnly={isSandboxShowcase}
          />
        </Suspense>
      )}

      {pendingModeSwitch ? (
        <ContentModeSwitchConfirmDialog
          open={true}
          fromProfile={pendingModeSwitch.fromProfile}
          toProfile={pendingModeSwitch.toProfile}
          existingChapterCount={pendingModeSwitch.existingChapterCount}
          submitting={modeSwitchSubmitting}
          onCancel={() => {
            if (!modeSwitchSubmitting) setPendingModeSwitch(null);
          }}
          onConfirm={() => {
            void handleConfirmModeSwitch();
          }}
        />
      ) : null}
    </div>
  );
}

export default WritingRulesPage;
