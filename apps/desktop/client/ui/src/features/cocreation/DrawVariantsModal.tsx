import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import {
  AppDialog,
  EmptyState,
  LoadingState,
  requestConfirm,
  showAppToast,
} from '../../shared/components/shells';
import {
  defaultVariantCountForMode,
  hasDrawModeBridge,
  runDrawVariants,
  selectDrawVariant,
  type DrawVariantMode,
  type DrawVariantsSessionExtendedDto,
  type ScenarioDirectorConstraintId,
  type SelectDrawVariantIpcInput,
} from '../../shared/api/cocreationKernel';
import {
  composeScenarioPromptWithConstraints,
  EMPTY_SCENARIO_OPTIONAL_CONSTRAINTS,
  OPENING_ARENA_MAX_VARIANTS,
  OPENING_ARENA_MIN_VARIANTS,
  OpeningArenaPanel,
  OpeningArenaVariantGrid,
  sortVariantsForArena,
  type ScenarioOptionalConstraints,
} from './OpeningArenaPanel';
import { useModelReadiness } from '../../shared/hooks/useModelReadiness';
import {
  acknowledgePendingEditFailure,
  capturePendingEditFailure,
  coordinatePendingEdit,
  flushAllPendingEdits,
} from '../../shared/store/pendingEditCoordinator';
import { useCocreationModalStore, type OpeningReferenceData } from './cocreationModalStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  canonicalProjectPath,
  normalizeRelativePathForCompare,
} from '../../shared/store/canonicalProjectPath';
import { normalizePath } from '../../shared/utils/paths';
import { localizeCocreationError, resolveChapterContentFile } from './helpers';
import './cocreation.css';

/** Flush debounced edits & save dirty open tab before running/committing draw variants. */
export async function flushAndSaveTargetTab(
  targetAbs: string | null | undefined,
): Promise<{ ok: boolean; latestContent?: string }> {
  if (!(await useCocreationModalStore.getState().flushDirtyTabs(targetAbs, true))) {
    return { ok: false };
  }
  if (!targetAbs) return { ok: true };
  const normTarget = canonicalProjectPath(targetAbs);
  const findTab = () =>
    useAppStore.getState().openFiles?.find((f) => canonicalProjectPath(f.path) === normTarget);
  let tab = findTab();
  if (!tab || tab.kind !== 'text' || tab.unloaded) return { ok: true };
  for (let attempt = 0; attempt < 4 && tab && tab.content !== tab.savedContent; attempt++) {
    const saveFile = useAppStore.getState().saveFile;
    if (typeof saveFile !== 'function') break;
    const beforeSaved = tab.savedContent;
    const ok = await saveFile(tab.path);
    tab = findTab();
    if (!ok && (!tab || tab.savedContent === beforeSaved)) {
      return { ok: false, latestContent: tab?.content };
    }
  }
  tab = findTab();
  return { ok: !tab || tab.content === tab.savedContent, latestContent: tab?.content };
}

export interface DrawVariantsModalProps {
  open: boolean;
  onClose: () => void;
  projectPath?: string;
  sessionId?: string;
  targetChapterId?: string;
  targetRelativePath?: string;
  baselineText?: string;
  initialPrompt?: string;
  initialMode?: DrawVariantMode;
  openingReference?: OpeningReferenceData;
  readOnly?: boolean;
  onCommitted?: (writtenPath?: string) => void;
}

interface DirectionDraft {
  readonly id: string;
  readonly label: string;
  readonly stylePrompt: string;
}

const MIN_DIRECTIONS = OPENING_ARENA_MIN_VARIANTS;
const MAX_DIRECTIONS = OPENING_ARENA_MAX_VARIANTS;

export function DrawVariantsModal({
  open,
  onClose,
  projectPath: explicitProjectPath,
  sessionId: explicitSessionId,
  targetChapterId,
  targetRelativePath,
  baselineText,
  initialPrompt = '',
  initialMode = 'standard',
  openingReference: initialOpeningRef,
  readOnly = false,
  onCommitted,
}: DrawVariantsModalProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const novelChapters = useAppStore((s) => s.novelChapters);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const { t } = useI18n(storeLocale);
  const readiness = useModelReadiness({ observeLocalLlama: false });

  const projectPath = explicitProjectPath ?? storeProjectPath;
  // Strictly preserve author-direct GUI semantics: only bind `sessionId` when explicitly provided.
  const sessionId = explicitSessionId;
  const bridgeReady = hasDrawModeBridge();

  const defaultDirections = useMemo<DirectionDraft[]>(
    () =>
      (
        [
          ['dir-1', 'tensionLabel', 'tensionPrompt'],
          ['dir-2', 'atmosphereLabel', 'atmospherePrompt'],
          ['dir-3', 'dialogueLabel', 'dialoguePrompt'],
        ] as const
      ).map(([id, l, p]) => ({
        id,
        label: t(`cocreation.draw.preset.${l}`),
        stylePrompt: t(`cocreation.draw.preset.${p}`),
      })),
    [t],
  );

  const [mode, setMode] = useState<DrawVariantMode>(initialMode);
  const [variantCount, setVariantCount] = useState<number>(() =>
    defaultVariantCountForMode(initialMode),
  );
  const [directorConstraints, setDirectorConstraints] = useState<ScenarioDirectorConstraintId[]>(
    [],
  );
  const [optionalConstraints, setOptionalConstraints] = useState<ScenarioOptionalConstraints>(
    EMPTY_SCENARIO_OPTIONAL_CONSTRAINTS,
  );
  const [openRefInit] = useState(initialOpeningRef);
  const [antiClicheInput, setAntiClicheInput] = useState(
    () => openRefInit?.antiClicheHints?.join(', ') ?? '',
  );
  const [openingRef, setOpeningRef] = useState<OpeningReferenceData | null>(openRefInit ?? null);
  const [basePrompt, setBasePrompt] = useState(
    initialPrompt || openRefInit?.sanitizedSummary || '',
  );
  const [directions, setDirections] = useState<DirectionDraft[]>(defaultDirections);
  const [selectedChapterId, setSelectedChapterId] = useState<string>(targetChapterId ?? '');
  const [running, setRunning] = useState(false);
  const [committingId, setCommittingId] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [session, setSession] = useState<DrawVariantsSessionExtendedDto | null>(null);
  const [selectedForHybrid, setSelectedForHybrid] = useState<string[]>([]);
  const [compareMode, setCompareMode] = useState(false);
  const [sortByRank, setSortByRank] = useState(true);
  const [lastReceiptSummary, setLastReceiptSummary] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const contextEpochRef = useRef(0);
  const sessionTargetKeyRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const needsChapterPicker = !targetRelativePath && !targetChapterId;
  const normalizedTargetRelativePath = useMemo(
    () => targetRelativePath?.trim().replace(/\\/g, '/').replace(/^\/+/, '') || undefined,
    [targetRelativePath],
  );
  const chapterIdFromRelativePath = useMemo(() => {
    if (!normalizedTargetRelativePath) return undefined;
    const targetRelNorm = normalizeRelativePathForCompare(normalizedTargetRelativePath, {
      basePath: projectPath,
    });
    return novelChapters.find((ch) => {
      const rel = (
        resolveChapterContentFile(ch) ?? `chapters/${ch.id.replace(/\.md$/i, '')}.md`
      ).replace(/^\/+/, '');
      return normalizeRelativePathForCompare(rel, { basePath: projectPath }) === targetRelNorm;
    })?.id;
  }, [normalizedTargetRelativePath, novelChapters, projectPath]);
  const targetScopeKey = `${canonicalProjectPath(projectPath)}\0${targetChapterId ?? ''}\0${targetRelativePath?.trim().replace(/\\/g, '/') ?? ''}`;
  const prevTargetScopeKeyRef = useRef(targetScopeKey);
  const resetArenaRunState = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    contextEpochRef.current += 1;
    sessionTargetKeyRef.current = null;
    setSession(null);
    setSelectedForHybrid([]);
    setCompareMode(false);
    setLastReceiptSummary(null);
    setCommittingId(null);
    setActionBusy(false);
    setRunning(false);
  }, []);

  useEffect(() => {
    if (prevTargetScopeKeyRef.current === targetScopeKey) return;
    prevTargetScopeKeyRef.current = targetScopeKey;
    resetArenaRunState();
    setError(null);
    setSelectedChapterId(
      targetChapterId ?? (needsChapterPicker ? (novelChapters[0]?.id ?? '') : ''),
    );
  }, [needsChapterPicker, novelChapters, resetArenaRunState, targetChapterId, targetScopeKey]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const nextChapterId =
        targetChapterId ?? (needsChapterPicker ? (novelChapters[0]?.id ?? '') : '');
      const reopenChapterId =
        targetChapterId ??
        (normalizedTargetRelativePath ? (chapterIdFromRelativePath ?? '') : nextChapterId);
      const reopenTargetKey = `${targetScopeKey}\0${reopenChapterId}`;
      setMode(initialMode);
      setVariantCount(defaultVariantCountForMode(initialMode));
      setOpeningRef(initialOpeningRef ?? null);
      setBasePrompt(initialPrompt || initialOpeningRef?.sanitizedSummary || '');
      if (initialOpeningRef?.antiClicheHints?.length)
        setAntiClicheInput(initialOpeningRef.antiClicheHints.join(', '));
      setDirections((prev) => (prev.length >= MIN_DIRECTIONS ? prev : defaultDirections));
      setSelectedChapterId(nextChapterId);
      setError(null);
      if (sessionTargetKeyRef.current && sessionTargetKeyRef.current !== reopenTargetKey) {
        resetArenaRunState();
      }
    }
    wasOpenRef.current = open;
  }, [
    chapterIdFromRelativePath,
    defaultDirections,
    initialMode,
    initialOpeningRef,
    initialPrompt,
    needsChapterPicker,
    normalizedTargetRelativePath,
    novelChapters,
    open,
    resetArenaRunState,
    targetChapterId,
    targetScopeKey,
  ]);

  const effectiveTargetChapterId =
    targetChapterId ??
    (normalizedTargetRelativePath ? chapterIdFromRelativePath : selectedChapterId || undefined);
  const matchedChapter = useMemo(
    () => novelChapters.find((ch) => ch.id === effectiveTargetChapterId),
    [effectiveTargetChapterId, novelChapters],
  );
  const effectiveTargetRelativePath = useMemo(() => {
    if (targetRelativePath?.trim()) return targetRelativePath.trim().replace(/\\/g, '/');
    const fromChapter = resolveChapterContentFile(matchedChapter);
    if (fromChapter) return fromChapter;
    if (effectiveTargetChapterId)
      return `chapters/${effectiveTargetChapterId.replace(/\.md$/i, '')}.md`;
    return undefined;
  }, [effectiveTargetChapterId, matchedChapter, targetRelativePath]);

  const isOpeningMode = mode === 'opening';
  const effectiveAdoptRelativePath =
    effectiveTargetRelativePath ?? (isOpeningMode ? 'chapters/ch01.md' : undefined);
  const effectiveAdoptChapterId = effectiveTargetChapterId ?? (isOpeningMode ? 'ch01' : undefined);
  const autoCreateChapter = !effectiveTargetRelativePath && isOpeningMode;
  const hasAdoptTarget = Boolean(effectiveAdoptRelativePath);

  const handleModeChange = useCallback((nextMode: DrawVariantMode) => {
    setMode(nextMode);
    setVariantCount(defaultVariantCountForMode(nextMode));
  }, []);
  const handleToggleDirectorConstraint = useCallback((id: ScenarioDirectorConstraintId) => {
    setDirectorConstraints((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);
  const handleOptionalConstraintsChange = useCallback(
    (patch: Partial<ScenarioOptionalConstraints>) => {
      setOptionalConstraints((prev) => ({ ...prev, ...patch }));
    },
    [],
  );
  const handleToggleHybridPick = useCallback((variantId: string) => {
    setSelectedForHybrid((prev) =>
      prev.includes(variantId) ? prev.filter((id) => id !== variantId) : [...prev, variantId],
    );
  }, []);

  const handleCancelRun = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    contextEpochRef.current += 1;
    setRunning(false);
    const agentApi = (
      window as {
        closureDesktop?: {
          agent?: { cancelDrawVariants?: (i: { projectPath: string }) => Promise<unknown> };
        };
      }
    ).closureDesktop?.agent;
    if (projectPath && typeof agentApi?.cancelDrawVariants === 'function') {
      void agentApi.cancelDrawVariants({ projectPath }).catch(() => {});
    }
    showAppToast({ level: 'info', message: t('cocreation.draw.arena.cancelledToast') });
  }, [projectPath, t]);
  const handleUpdateDirection = useCallback(
    (id: string, patch: Partial<Pick<DirectionDraft, 'label' | 'stylePrompt'>>) => {
      setDirections((prev) => prev.map((d) => (d.id === id ? { ...d, ...patch } : d)));
    },
    [],
  );

  const handleAddDirection = useCallback(() => {
    setDirections((prev) => {
      if (prev.length >= MAX_DIRECTIONS) return prev;
      const nextNum = prev.length + 1;
      return [
        ...prev,
        {
          id: `dir-${Date.now()}-${nextNum}`,
          label: t('cocreation.draw.preset.extraLabel', { index: nextNum }),
          stylePrompt: t('cocreation.draw.preset.extraPrompt'),
        },
      ];
    });
  }, [t]);

  const handleRemoveDirection = useCallback((id: string) => {
    setDirections((prev) =>
      prev.length <= MIN_DIRECTIONS ? prev : prev.filter((d) => d.id !== id),
    );
  }, []);

  const activeRunCount = mode === 'standard' ? directions.length : variantCount;

  const canRun = useMemo(
    () =>
      bridgeReady &&
      Boolean(projectPath) &&
      readiness.textModel.ready &&
      !readOnly &&
      Boolean(basePrompt.trim()) &&
      (mode !== 'standard' ||
        (directions.length >= MIN_DIRECTIONS &&
          directions.every((d) => Boolean(d.label.trim()) && Boolean(d.stylePrompt.trim())))),
    [basePrompt, bridgeReady, directions, mode, projectPath, readOnly, readiness.textModel.ready],
  );

  const effectiveTargetAbsPath = useMemo(() => {
    if (!projectPath || !effectiveTargetRelativePath) return null;
    const cleanRel = effectiveTargetRelativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    return normalizePath(`${normalizePath(projectPath).replace(/\/+$/, '')}/${cleanRel}`);
  }, [effectiveTargetRelativePath, projectPath]);

  const handleRunDraw = useCallback(async () => {
    if (!canRun || !projectPath) return;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const epoch = contextEpochRef.current;
    const runTargetKey = `${targetScopeKey}\0${effectiveTargetChapterId ?? ''}`;
    setRunning(true);
    setError(null);
    setLastReceiptSummary(null);
    try {
      const flushed = await flushAndSaveTargetTab(effectiveTargetAbsPath);
      if (contextEpochRef.current !== epoch || controller.signal.aborted) return;
      if (!flushed.ok) {
        const msg = t('cocreation.common.actionFailed');
        setError(msg);
        showAppToast({ level: 'error', message: msg });
        return;
      }
      const composedPrompt =
        mode === 'scenario_pivot'
          ? composeScenarioPromptWithConstraints(basePrompt, optionalConstraints, t)
          : basePrompt.trim();
      const parsedBlacklist = antiClicheInput
        .split(/[,;\n\r]+/)
        .map((item) => item.trim().slice(0, 80))
        .filter((item) => item.length > 0)
        .slice(0, 24);
      const result = await runDrawVariants({
        projectPath,
        ...(sessionId ? { sessionId } : {}),
        ...(effectiveTargetChapterId ? { targetChapterId: effectiveTargetChapterId } : {}),
        basePrompt: composedPrompt,
        baselineText: flushed.latestContent ?? baselineText,
        ...(mode === 'standard'
          ? {
              directions: directions.map((d) => ({
                id: d.id,
                label: d.label.trim(),
                stylePrompt: d.stylePrompt.trim(),
              })),
            }
          : {
              mode,
              variantCount,
              ...(mode === 'scenario_pivot' && directorConstraints.length > 0
                ? { directorConstraints }
                : {}),
              ...(mode === 'opening' && parsedBlacklist.length > 0
                ? { antiClicheBlacklist: parsedBlacklist }
                : {}),
            }),
      });
      if (contextEpochRef.current !== epoch || controller.signal.aborted) return;
      sessionTargetKeyRef.current = runTargetKey;
      setSession(result);
      setSelectedForHybrid([]);
      setCompareMode(false);
    } catch (err) {
      if (contextEpochRef.current !== epoch || controller.signal.aborted) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      setError(msg);
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      if (contextEpochRef.current === epoch) setRunning(false);
    }
  }, [
    antiClicheInput,
    basePrompt,
    baselineText,
    canRun,
    directions,
    directorConstraints,
    effectiveTargetAbsPath,
    effectiveTargetChapterId,
    mode,
    optionalConstraints,
    projectPath,
    sessionId,
    t,
    targetScopeKey,
    variantCount,
  ]);

  const executeCoordinatedDrawCommit = useCallback(
    async (options: {
      commitKeyPrefix: string;
      buildPayload: (
        base: Omit<SelectDrawVariantIpcInput, 'winnerVariantId'>,
      ) => SelectDrawVariantIpcInput;
      successMessage: (chars: number) => string;
      setBusy: (busy: boolean) => void;
    }) => {
      if (!session || !projectPath || readOnly || !effectiveAdoptRelativePath) return;
      const epoch = contextEpochRef.current;
      options.setBusy(true);
      setError(null);
      let commitKey: string | null = null;
      try {
        const flushed = await flushAndSaveTargetTab(effectiveTargetAbsPath);
        if (contextEpochRef.current !== epoch) return;
        if (!flushed.ok) {
          const msg = t('cocreation.common.actionFailed');
          setError(msg);
          showAppToast({ level: 'error', message: msg });
          return;
        }
        await flushAllPendingEdits({ throwOnError: false });
        if (contextEpochRef.current !== epoch) return;
        const selectTargetChapterId =
          effectiveAdoptChapterId ?? (session.targetChapterId?.trim() || undefined);
        const requireAdultTrack =
          session.effectiveRatingTrack === 'dual_track_adult' ||
          session.effectiveRatingTrack === 'adult_only';
        commitKey = `${options.commitKeyPrefix}:${effectiveAdoptRelativePath}`;
        const basePayload: Omit<SelectDrawVariantIpcInput, 'winnerVariantId'> = {
          projectPath,
          ...(sessionId ? { sessionId } : {}),
          ...(selectTargetChapterId ? { targetChapterId: selectTargetChapterId } : {}),
          ...(requireAdultTrack ? { requireAdultTrack: true } : {}),
          ...(autoCreateChapter ? { autoCreateChapterIfMissing: true } : {}),
          drawSessionId: session.drawSessionId,
          targetRelativePath: effectiveAdoptRelativePath,
          ...(session.baselineHash ? { expectedBaselineHash: session.baselineHash } : {}),
        };
        const res = await coordinatePendingEdit({
          key: commitKey,
          persist: () => selectDrawVariant(options.buildPayload(basePayload)),
        });
        if (contextEpochRef.current !== epoch) return;
        setSession((prev) =>
          prev
            ? {
                ...prev,
                committed: true,
                winnerVariantId: res.winnerVariantId,
                committedAt: Date.now(),
              }
            : prev,
        );
        showAppToast({ level: 'success', message: options.successMessage(res.charCount) });
        onCommitted?.(res.writtenRelativePath ?? effectiveAdoptRelativePath);
      } catch (err) {
        if (commitKey) {
          const token = capturePendingEditFailure(err, commitKey);
          if (token) {
            try {
              acknowledgePendingEditFailure({ token, decision: 'abandon-command' });
            } catch {
              // Superseded failure token.
            }
          }
        }
        if (contextEpochRef.current !== epoch) return;
        const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
        setError(msg);
        showAppToast({ level: 'error', message: msg });
      } finally {
        if (contextEpochRef.current === epoch) options.setBusy(false);
      }
    },
    [
      autoCreateChapter,
      effectiveAdoptChapterId,
      effectiveAdoptRelativePath,
      effectiveTargetAbsPath,
      onCommitted,
      projectPath,
      readOnly,
      session,
      sessionId,
      t,
    ],
  );

  const handleSelectWinner = useCallback(
    async (variantId: string, variantLabel: string) => {
      if (!session || !projectPath || readOnly || !effectiveAdoptRelativePath) return;
      const epoch = contextEpochRef.current;
      const confirmed = await requestConfirm({
        title: t('cocreation.draw.adoptConfirmTitle'),
        message: t('cocreation.draw.adoptConfirmMessage', { label: variantLabel }),
        confirmLabel: t('cocreation.draw.adoptAction'),
        cancelLabel: t('cocreation.common.cancel'),
        variant: 'primary',
      });
      if (!confirmed || contextEpochRef.current !== epoch) return;
      await executeCoordinatedDrawCommit({
        commitKeyPrefix: 'draw-variant',
        buildPayload: (base) => ({ ...base, winnerVariantId: variantId }),
        successMessage: (chars) =>
          t('cocreation.draw.toast.adopted', { label: variantLabel, chars }),
        setBusy: (busy) => setCommittingId(busy ? variantId : null),
      });
    },
    [effectiveAdoptRelativePath, executeCoordinatedDrawCommit, projectPath, readOnly, session, t],
  );

  const handleHybridSynthesize = useCallback(
    async (beatInstructions: string) => {
      if (selectedForHybrid.length < 2) return;
      await executeCoordinatedDrawCommit({
        commitKeyPrefix: 'draw-variant-hybrid',
        buildPayload: (base) => ({
          ...base,
          action: 'hybrid_synthesize',
          selectedVariantIds: selectedForHybrid,
          ...(beatInstructions.trim()
            ? { beatInstructions: beatInstructions.trim().slice(0, 4000) }
            : {}),
        }),
        successMessage: (chars) => t('cocreation.draw.arena.hybridSuccessToast', { chars }),
        setBusy: setActionBusy,
      });
    },
    [executeCoordinatedDrawCommit, selectedForHybrid, t],
  );

  const handleCritiqueAndRegenerate = useCallback(
    async (critique: string, positiveReplacement: string): Promise<boolean> => {
      if (!session || !projectPath || readOnly || !critique.trim()) return false;
      const epoch = contextEpochRef.current;
      setActionBusy(true);
      setError(null);
      try {
        const res = await selectDrawVariant({
          projectPath,
          ...(sessionId ? { sessionId } : {}),
          ...(effectiveAdoptChapterId || session.targetChapterId?.trim()
            ? { targetChapterId: effectiveAdoptChapterId ?? session.targetChapterId?.trim() }
            : {}),
          ...(['dual_track_adult', 'adult_only'].includes(session.effectiveRatingTrack)
            ? { requireAdultTrack: true }
            : {}),
          drawSessionId: session.drawSessionId,
          action: 'critique_and_regenerate',
          critique: critique.trim(),
          ...(positiveReplacement.trim()
            ? { positiveReplacement: positiveReplacement.trim().slice(0, 600) }
            : {}),
        });
        if (contextEpochRef.current !== epoch) return false;
        if (res.regeneratedSession) {
          setSession(res.regeneratedSession);
          setSelectedForHybrid([]);
        }
        const summary = res.opinionReceipt?.summary ?? critique.trim();
        setLastReceiptSummary(summary);
        showAppToast({ level: 'success', message: t('cocreation.draw.arena.critiqueRegenToast') });
        return true;
      } catch (err) {
        if (contextEpochRef.current !== epoch) return false;
        const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
        setError(msg);
        showAppToast({ level: 'error', message: msg });
        return false;
      } finally {
        if (contextEpochRef.current === epoch) setActionBusy(false);
      }
    },
    [effectiveAdoptChapterId, projectPath, readOnly, session, sessionId, t],
  );

  const orderedVariants = useMemo(
    () => (session ? sortVariantsForArena(session.variants, sortByRank) : []),
    [session, sortByRank],
  );

  return (
    <AppDialog
      modalId="cocreation-draw-variants-modal"
      open={open}
      onClose={onClose}
      size="wide"
      iconName="sparkle"
      title={t('cocreation.draw.title')}
      subtitle={t('cocreation.draw.subtitle')}
      data-testid="cocreation-draw-variants-modal"
      headerActions={
        <Badge size="small" appearance="tint" color="informative">
          {t('cocreation.draw.textOnlyBadge')}
        </Badge>
      }
      footer={
        <>
          <Button onClick={onClose}>{t('cocreation.common.close')}</Button>
          {readiness.textModel.ready && bridgeReady && projectPath && !readOnly && (
            <Button
              appearance="primary"
              icon={<FluentIcon name="sparkle" />}
              disabled={!canRun || running || actionBusy}
              data-testid="draw-run-btn"
              onClick={() => void handleRunDraw()}
            >
              {running
                ? t('cocreation.draw.generating')
                : t('cocreation.draw.runButton', { count: activeRunCount })}
            </Button>
          )}
        </>
      }
    >
      <div className="cc-stack">
        {error && (
          <MessageBar intent="error" layout="multiline" role="alert">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
        {!bridgeReady || !projectPath ? (
          <EmptyState
            iconName="sparkle"
            decorated={false}
            title={t('cocreation.common.bridgeUnavailableTitle')}
            description={t('cocreation.common.bridgeUnavailableDesc')}
          />
        ) : !readiness.textModel.ready ? (
          <EmptyState
            className="cc-draw-empty-model"
            iconName="settings"
            decorated={false}
            badge={t('cocreation.draw.noModelBadge')}
            badgeColor="warning"
            title={t('cocreation.draw.noModelTitle')}
            description={t('cocreation.draw.noModelDesc')}
            data-testid="draw-no-model-empty"
            primaryAction={{
              label: t('cocreation.common.openModelSettings'),
              onClick: () => {
                onClose();
                openSettingsSection('model');
              },
            }}
          />
        ) : (
          <>
            <OpeningArenaPanel
              mode={mode}
              onModeChange={handleModeChange}
              variantCount={variantCount}
              onVariantCountChange={setVariantCount}
              directorConstraints={directorConstraints}
              onToggleDirectorConstraint={handleToggleDirectorConstraint}
              optionalConstraints={optionalConstraints}
              onOptionalConstraintsChange={handleOptionalConstraintsChange}
              antiClicheInput={antiClicheInput}
              onAntiClicheInputChange={setAntiClicheInput}
              openingReference={openingRef}
              onClearOpeningReference={() => setOpeningRef(null)}
              running={running}
              onCancelRun={handleCancelRun}
              session={session}
              readOnly={readOnly}
              canAdopt={hasAdoptTarget}
              actionBusy={actionBusy}
              selectedForHybrid={selectedForHybrid}
              onToggleHybridPick={handleToggleHybridPick}
              compareMode={compareMode}
              onToggleCompareMode={setCompareMode}
              sortByRank={sortByRank}
              onToggleSortByRank={setSortByRank}
              onHybridSynthesize={handleHybridSynthesize}
              onCritiqueAndRegenerate={handleCritiqueAndRegenerate}
              lastReceiptSummary={lastReceiptSummary}
              t={t}
            />

            <section className="cc-surface-card cc-surface-card--opaque">
              {needsChapterPicker && (
                <Field label={t('cocreation.draw.targetChapterLabel')}>
                  {novelChapters.length > 0 ? (
                    <Select
                      aria-label={t('cocreation.draw.targetChapterLabel')}
                      value={selectedChapterId}
                      data-testid="draw-target-chapter-select"
                      onChange={(_, data) => {
                        setSelectedChapterId(data.value);
                        if (data.value !== selectedChapterId) {
                          contextEpochRef.current += 1;
                          sessionTargetKeyRef.current = null;
                          setSession(null);
                          setSelectedForHybrid([]);
                          setCommittingId(null);
                          setRunning(false);
                          setError(null);
                        }
                      }}
                    >
                      <option value="">{t('cocreation.draw.targetChapterPlaceholder')}</option>
                      {novelChapters.map((ch, idx) => (
                        <option key={ch.id} value={ch.id}>
                          {t('cocreation.recall.horizonChapterOption', {
                            order: idx + 1,
                            title: ch.title || ch.id,
                          })}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <MessageBar
                      intent="warning"
                      layout="multiline"
                      data-testid="draw-no-target-banner"
                    >
                      <MessageBarBody>
                        {isOpeningMode
                          ? t('cocreation.draw.arena.autoCreateCh1Hint')
                          : t('cocreation.draw.noTargetChapterHint')}
                      </MessageBarBody>
                    </MessageBar>
                  )}
                </Field>
              )}

              {needsChapterPicker && novelChapters.length > 0 && !hasAdoptTarget && (
                <MessageBar intent="warning" layout="multiline" data-testid="draw-no-target-banner">
                  <MessageBarBody>{t('cocreation.draw.noTargetChapterHint')}</MessageBarBody>
                </MessageBar>
              )}

              <Field label={t('cocreation.draw.basePromptLabel')} required>
                <Textarea
                  rows={3}
                  value={basePrompt}
                  placeholder={t('cocreation.draw.basePromptPlaceholder')}
                  data-testid="draw-base-prompt-input"
                  onChange={(_, data) => setBasePrompt(data.value)}
                />
              </Field>

              {mode === 'standard' && (
                <>
                  <div className="cc-section-header">
                    <h3 className="cc-section-title">
                      <FluentIcon name="branch" />
                      {t('cocreation.draw.directionsTitle', { count: directions.length })}
                    </h3>
                    {directions.length < MAX_DIRECTIONS && (
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="add" />}
                        data-testid="draw-add-direction-btn"
                        onClick={handleAddDirection}
                      >
                        {t('cocreation.draw.addDirection')}
                      </Button>
                    )}
                  </div>

                  <div className="cc-draw-directions">
                    {directions.map((dir, index) => (
                      <div key={dir.id} className="cc-surface-card">
                        <div className="cc-row cc-row--between">
                          <Badge size="small" appearance="tint" color="brand">
                            #{index + 1}
                          </Badge>
                          {directions.length > MIN_DIRECTIONS && (
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="close" />}
                              aria-label={t('cocreation.draw.removeDirection')}
                              onClick={() => handleRemoveDirection(dir.id)}
                            />
                          )}
                        </div>
                        <Input
                          size="small"
                          value={dir.label}
                          aria-label={t('cocreation.draw.directionLabelAria', { index: index + 1 })}
                          placeholder={t('cocreation.draw.directionLabelPlaceholder')}
                          onChange={(_, data) =>
                            handleUpdateDirection(dir.id, { label: data.value })
                          }
                        />
                        <Textarea
                          rows={2}
                          value={dir.stylePrompt}
                          aria-label={t('cocreation.draw.directionStyleAria', { index: index + 1 })}
                          placeholder={t('cocreation.draw.directionStylePlaceholder')}
                          onChange={(_, data) =>
                            handleUpdateDirection(dir.id, { stylePrompt: data.value })
                          }
                        />
                      </div>
                    ))}
                  </div>
                </>
              )}
            </section>

            {running && (
              <LoadingState
                variant="spinner"
                label={t('cocreation.draw.generating')}
                description={t('cocreation.draw.generatingDesc', { count: activeRunCount })}
              />
            )}

            {session && (
              <OpeningArenaVariantGrid
                session={session}
                variants={orderedVariants}
                readOnly={readOnly}
                actionBusy={actionBusy}
                committingId={committingId}
                hasAdoptTarget={hasAdoptTarget}
                autoCreateChapter={autoCreateChapter}
                selectedForHybrid={selectedForHybrid}
                onToggleHybridPick={handleToggleHybridPick}
                onAdoptVariant={(variantId, label) => void handleSelectWinner(variantId, label)}
                renderVariantError={(message) => (
                  <MessageBar intent="error" layout="multiline">
                    <MessageBarBody>{message}</MessageBarBody>
                  </MessageBar>
                )}
                t={t}
              />
            )}
          </>
        )}
      </div>
    </AppDialog>
  );
}

export default DrawVariantsModal;
