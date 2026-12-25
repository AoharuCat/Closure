import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  SELECTABLE_VISUAL_GENERATION_MODELS,
  isSelectableVisualProviderEngine,
  type SelectableVisualGenerationModel,
  type VisualAssetRecord,
  type VisualOperationProposal,
  type VisualPipelineJob,
  type VisualProviderEngine,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  ProgressBar,
  Select,
  Tab,
  TabList,
  Textarea,
} from '../../../../shared/components/fluent';
import { AppDialog } from '../../../../shared/components/shells';
import { useRetainedOpenValue } from '../../../../shared/hooks/useDialogExitLifecycle';
import { AnimatedMetric, ContentTransition } from '../../../../shared/components/motion';
import { visualStudioApi } from '../../../../shared/api/visualStudioApi';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { isSandboxShowcaseMeta } from '../../../tour/sandboxGuard';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import {
  buildBatchMatrixItemPrompts,
  buildMissingCardsItemPrompts,
  estimateVisualBatchAnlas,
  invokeVisualAssetDelete,
  invokeVisualAssetFavorite,
  invokeVisualOperationResume,
  resolveProjectAllowedRail,
  type BatchPromptItemSpec,
} from './visualStudioWave6Helpers';
import { readProjectVisualDraft, useVisualStudioDraftStore } from './visualStudioDraftStore';
import { BatchPausedQueueBar } from './BatchPausedQueueBar';
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export interface BatchQueueWorkspaceProps {
  projectId: string;
  projectPath: string;
  onSelectAssetForDetail?: (assetId: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}
interface PendingAuthDialogState {
  readonly proposalId?: string;
  readonly title: string;
  readonly totalImages: number;
  readonly estimatedAnlas: number;
  readonly opusFreeEligible: boolean;
  readonly operationKind: 'batch_matrix' | 'batch_covers' | 'generate';
  readonly engine: VisualProviderEngine;
  readonly width: number;
  readonly height: number;
  readonly steps: number;
  readonly compiledPrompt?: string;
  readonly negativePrompt?: string;
  readonly itemPrompts?: readonly BatchPromptItemSpec[];
  readonly stylePackId?: string;
}
interface BatchStatusNotice {
  readonly intent: 'info' | 'success' | 'warning' | 'error';
  readonly message: string;
}
const EMPTY_ASSET_CARDS: Record<string, unknown>[] = [];
const CANDIDATE_PAGE_SIZE = 24;
const VISUAL_ENGINE_BRAND_LABELS: Partial<Record<SelectableVisualGenerationModel, string>> = {
  novelai_v5_full: 'NovelAI V5 Full',
  novelai_v5_curated: 'NovelAI V5 Curated',
  novelai_v4_5_full: 'NovelAI V4.5 Full',
  novelai_v4_5_curated: 'NovelAI V4.5 Curated',
  novelai_v4_full: 'NovelAI V4 Full',
  novelai_v4_curated: 'NovelAI V4 Curated',
  openai_gpt_image_1_5: 'OpenAI GPT-Image-1.5',
};
const BATCH_SIZE_PRESETS = [
  {
    key: '832x1216',
    labelKey: 'imageStudio.workbench.compose.sizePortrait',
    width: 832,
    height: 1216,
  },
  {
    key: '768x1344',
    labelKey: 'imageStudio.workbench.compose.sizeVertical916',
    width: 768,
    height: 1344,
  },
  {
    key: '1024x1024',
    labelKey: 'imageStudio.workbench.compose.sizeSquare',
    width: 1024,
    height: 1024,
  },
  {
    key: '1216x832',
    labelKey: 'imageStudio.workbench.compose.sizeLandscape',
    width: 1216,
    height: 832,
  },
  { key: '1408x960', labelKey: 'imageStudio.workbench.compose.sizeWide', width: 1408, height: 960 },
] as const;

export function BatchQueueWorkspace({
  projectId,
  projectPath,
  onSelectAssetForDetail,
  t,
}: BatchQueueWorkspaceProps) {
  const proposals = useVisualStudioStore((s) => s.visualProposals);
  const isReadOnly = isSandboxShowcaseMeta(useAppStore((s) => s.currentProject));
  const jobs = useVisualStudioStore((s) => s.visualJobs);
  const visualAssets = useVisualStudioStore((s) => s.visualAssets);
  const stylePacks = useVisualStudioStore((s) => s.visualStylePacks);
  const queueError = useVisualStudioStore((s) => s.visualQueueError);
  const writingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const authoritativeAllowAdult = useVisualStudioStore((s) => s.visualAuthoritativeAllowAdult);
  const refreshVisualOperationQueue = useVisualStudioStore((s) => s.refreshVisualOperationQueue);
  const refreshVisualAssets = useVisualStudioStore((s) => s.refreshVisualAssets);
  const controlVisualJob = useVisualStudioStore((s) => s.controlVisualJob);
  const visualQueuePaused = useVisualStudioStore((s) => s.visualQueuePaused);
  const refreshVisualQueueBatchStatus = useVisualStudioStore(
    (s) => s.refreshVisualQueueBatchStatus,
  );
  const allowedRail = useMemo(
    () => resolveProjectAllowedRail(writingRulesByPath, projectPath, authoritativeAllowAdult),
    [writingRulesByPath, projectPath, authoritativeAllowAdult],
  );
  const assetCards = useAppStore((s) => {
    const raw = s as { creativeFields?: { asset_cards?: unknown }; assetCards?: unknown };
    if (Array.isArray(raw.assetCards)) return raw.assetCards as Record<string, unknown>[];
    if (Array.isArray(raw.creativeFields?.asset_cards)) {
      return raw.creativeFields.asset_cards as Record<string, unknown>[];
    }
    return EMPTY_ASSET_CARDS;
  });
  const savedBatchDraft = useMemo(() => readProjectVisualDraft(projectPath).batch, [projectPath]);
  const patchBatchDraft = useVisualStudioDraftStore((s) => s.patchBatchDraft);
  const [innerTab, setInnerTabState] = useState<'matrix' | 'missing' | 'queue'>(
    () => savedBatchDraft.innerTab,
  );
  const [dimSubjects, setDimSubjectsState] = useState(() => {
    if (savedBatchDraft.dimSubjects !== null) return savedBatchDraft.dimSubjects;
    const charNames = assetCards
      .filter((c) => c && typeof c === 'object' && String(c.type ?? '') === 'character')
      .map((c) => String(c.name ?? '').trim())
      .filter(Boolean)
      .slice(0, 2);
    if (charNames.length > 0) return charNames.join('\n');
    return `${t('imageStudio.workbench.batch.defaultSubjectProtagonist')}\n${t('imageStudio.workbench.batch.defaultSubjectCompanion')}`;
  });
  const [dimActions, setDimActionsState] = useState(
    () =>
      savedBatchDraft.dimActions ??
      `${t('imageStudio.workbench.batch.defaultActionPortrait')}\n${t('imageStudio.workbench.batch.defaultActionCloseup')}`,
  );
  const [dimStyles, setDimStylesState] = useState(() => {
    if (savedBatchDraft.dimStyles !== null) return savedBatchDraft.dimStyles;
    const locked = stylePacks.find((p) => p.lockedForBook) ?? stylePacks[0];
    return locked?.name || t('imageStudio.workbench.batch.defaultStyleWatercolor');
  });
  const [repeatFactor, setRepeatFactorState] = useState(() => savedBatchDraft.repeatFactor);
  const [batchEngine, setBatchEngineState] = useState<VisualProviderEngine>(() =>
    isSelectableVisualProviderEngine(savedBatchDraft.batchEngine)
      ? savedBatchDraft.batchEngine
      : 'novelai_v5_full',
  );
  const [batchSizeKey, setBatchSizeKeyState] = useState<string>(() => savedBatchDraft.batchSizeKey);
  const [batchSteps, setBatchStepsState] = useState(() => savedBatchDraft.batchSteps);
  const [selectedMissingCardIds, setSelectedMissingCardIdsState] = useState<
    Record<string, boolean>
  >(() => savedBatchDraft.selectedMissingCardIds);
  const [stopAnlasInput, setStopAnlasInputState] = useState(() => savedBatchDraft.stopAnlasInput);
  const [reconcileAssetByJobId, setReconcileAssetByJobId] = useState<Record<string, string>>({});
  const setInnerTab = (v: 'matrix' | 'missing' | 'queue') => {
    setInnerTabState(v);
    patchBatchDraft(projectPath, { innerTab: v });
  };
  const setDimSubjects = (v: string) => {
    setDimSubjectsState(v);
    patchBatchDraft(projectPath, { dimSubjects: v });
  };
  const setDimActions = (v: string) => {
    setDimActionsState(v);
    patchBatchDraft(projectPath, { dimActions: v });
  };
  const setDimStyles = (v: string) => {
    setDimStylesState(v);
    patchBatchDraft(projectPath, { dimStyles: v });
  };
  const setRepeatFactor = (v: string) => {
    setRepeatFactorState(v);
    patchBatchDraft(projectPath, { repeatFactor: v });
  };
  const setBatchEngine = (v: VisualProviderEngine) => {
    setBatchEngineState(v);
    patchBatchDraft(projectPath, { batchEngine: v });
  };
  const setBatchSizeKey = (v: string) => {
    setBatchSizeKeyState(v);
    patchBatchDraft(projectPath, { batchSizeKey: v });
  };
  const setBatchSteps = (v: string) => {
    setBatchStepsState(v);
    patchBatchDraft(projectPath, { batchSteps: v });
  };
  const setStopAnlasInput = (v: string) => {
    setStopAnlasInputState(v);
    patchBatchDraft(projectPath, { stopAnlasInput: v });
  };
  const setSelectedMissingCardIds = (
    updater: (prev: Record<string, boolean>) => Record<string, boolean>,
  ) => {
    setSelectedMissingCardIdsState((prev) => {
      const next = updater(prev);
      patchBatchDraft(projectPath, { selectedMissingCardIds: next });
      return next;
    });
  };
  const [authDialog, setAuthDialog] = useState<PendingAuthDialogState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VisualAssetRecord | null>(null);
  const authRetained = useRetainedOpenValue(authDialog);
  const deleteRetained = useRetainedOpenValue(deleteTarget);
  const [authBusy, setAuthBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [resumingJobIds, setResumingJobIds] = useState<Record<string, boolean>>({});
  const [favoritePendingIds, setFavoritePendingIds] = useState<Record<string, boolean>>({});
  const [favoriteOverrides, setFavoriteOverrides] = useState<Record<string, boolean>>({});
  const [deletedOverrides, setDeletedOverrides] = useState<Record<string, boolean>>({});
  const [liveJobsById, setLiveJobsById] = useState<Record<string, VisualPipelineJob>>({});
  const [statusNotice, setStatusNotice] = useState<BatchStatusNotice | null>(null);
  // Candidate pool pagination & favorites filter (zero 12-item hard truncation)
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [showAllAssets, setShowAllAssets] = useState(false);
  const [assetPage, setAssetPage] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const dismissAuthDialog = useCallback(() => {
    if (!authBusy) setAuthDialog(null);
  }, [authBusy]);
  const dismissDeleteDialog = useCallback(() => {
    if (!deleteBusy) setDeleteTarget(null);
  }, [deleteBusy]);

  useEffect(() => {
    setLiveJobsById({});
    setFavoriteOverrides({});
    setDeletedOverrides({});
    setStatusNotice(null);
    setAssetPage(0);
    if (projectId) {
      void refreshVisualOperationQueue?.(projectId);
      void refreshVisualQueueBatchStatus?.(projectId, projectPath);
    }
  }, [projectId, projectPath, refreshVisualOperationQueue, refreshVisualQueueBatchStatus]);

  useEffect(() => {
    const unsubscribe = visualStudioApi.onJobProgress((event) => {
      if (!mountedRef.current) return;
      if (event.kind === 'job_progress' || event.kind === 'job_controlled') {
        const incoming = event.job;
        if (incoming && (!projectId || incoming.projectId === projectId)) {
          setLiveJobsById((prev) => ({ ...prev, [incoming.jobId]: incoming }));
        }
      }
    });
    return () => {
      unsubscribe();
    };
  }, [projectId]);
  const activeSize = useMemo(
    () => BATCH_SIZE_PRESETS.find((p) => p.key === batchSizeKey) ?? BATCH_SIZE_PRESETS[0],
    [batchSizeKey],
  );
  const effectiveSteps = useMemo(() => {
    const parsed = Math.floor(Number(batchSteps));
    return Number.isFinite(parsed) && parsed >= 1 && parsed <= 50 ? parsed : 28;
  }, [batchSteps]);
  const parsedMatrixDims = useMemo(() => {
    const subjects = dimSubjects
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const actions = dimActions
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const styles = dimStyles
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const factor = Math.max(1, Math.min(8, Number(repeatFactor) || 1));
    return { subjects, actions, styles, factor };
  }, [dimSubjects, dimActions, dimStyles, repeatFactor]);
  const matrixCombinations = useMemo(() => {
    const { subjects, actions, styles, factor } = parsedMatrixDims;
    const out: string[] = [];
    for (const s of subjects) {
      for (const a of actions) {
        for (const st of styles) {
          for (let r = 0; r < factor; r++) {
            out.push(`${s} × ${a} × ${st}${factor > 1 ? ` (#${r + 1})` : ''}`);
          }
        }
      }
    }
    return out;
  }, [parsedMatrixDims]);

  const missingCards = useMemo(() => {
    return assetCards.filter((card) => {
      if (!card || typeof card !== 'object') return false;
      const type = String(card.type ?? '');
      if (!['character', 'location', 'item', 'organization'].includes(type)) return false;
      const hasImage = Boolean(card.avatar || card.image || card.visualAssetId);
      return !hasImage;
    });
  }, [assetCards]);

  const chosenMissingCards = useMemo(() => {
    return missingCards.filter(
      (card) => selectedMissingCardIds[String(card.id ?? card.name)] !== false,
    );
  }, [missingCards, selectedMissingCardIds]);

  const scopedProposals = useMemo(
    () => proposals.filter((prop) => !projectId || prop.projectId === projectId),
    [proposals, projectId],
  );

  const pendingProposals = useMemo(
    () => scopedProposals.filter((prop) => prop.opStatus === 'awaiting_author_approval'),
    [scopedProposals],
  );

  const mergedJobs = useMemo<VisualPipelineJob[]>(() => {
    const map = new Map<string, VisualPipelineJob>();
    for (const job of jobs) {
      if (projectId && job.projectId !== projectId) continue;
      map.set(job.jobId, job);
    }
    for (const liveJob of Object.values(liveJobsById)) {
      if (projectId && liveJob.projectId !== projectId) continue;
      const existing = map.get(liveJob.jobId);
      if (!existing || liveJob.updatedAt >= existing.updatedAt) {
        map.set(liveJob.jobId, liveJob);
      }
    }
    return [...map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [jobs, liveJobsById, projectId]);

  const activeVisualAssets = useMemo(() => {
    return visualAssets.filter((asset) => {
      if (asset.deletedAt) return false;
      if (deletedOverrides[asset.assetId]) return false;
      if (favoritesOnly) {
        const isFav = favoriteOverrides[asset.assetId] ?? Boolean(asset.favorite);
        if (!isFav) return false;
      }
      return true;
    });
  }, [visualAssets, deletedOverrides, favoritesOnly, favoriteOverrides]);

  const totalPages = Math.max(1, Math.ceil(activeVisualAssets.length / CANDIDATE_PAGE_SIZE));
  const safeAssetPage = Math.min(assetPage, totalPages - 1);
  const displayedAssets = useMemo(() => {
    if (showAllAssets) return activeVisualAssets;
    const start = safeAssetPage * CANDIDATE_PAGE_SIZE;
    return activeVisualAssets.slice(start, start + CANDIDATE_PAGE_SIZE);
  }, [activeVisualAssets, showAllAssets, safeAssetPage]);

  const handleOpenMatrixAuthorize = () => {
    const count = matrixCombinations.length;
    if (count === 0) return;
    const cappedCount = Math.min(64, count);
    const built = buildBatchMatrixItemPrompts({
      subjects: parsedMatrixDims.subjects,
      actions: parsedMatrixDims.actions,
      styles: parsedMatrixDims.styles,
      repeatFactor: parsedMatrixDims.factor,
      assetCards,
      stylePacks,
      width: activeSize.width,
      height: activeSize.height,
      steps: effectiveSteps,
    });
    const cost = estimateVisualBatchAnlas({
      engine: batchEngine,
      width: activeSize.width,
      height: activeSize.height,
      steps: effectiveSteps,
      sampleCount: cappedCount,
    });
    setAuthDialog({
      title: t('imageStudio.workbench.batch.matrixProposalTitle', { count: cappedCount }),
      totalImages: cappedCount,
      estimatedAnlas: cost.estimatedAnlas,
      opusFreeEligible: cost.opusFreeEligible,
      operationKind: 'batch_matrix',
      engine: batchEngine,
      width: activeSize.width,
      height: activeSize.height,
      steps: effectiveSteps,
      compiledPrompt: built.compiledPrompt,
      negativePrompt: built.negativePrompt,
      itemPrompts: built.itemPrompts.slice(0, cappedCount),
      stylePackId: built.stylePackId,
    });
  };

  const handleOpenMissingAuthorize = () => {
    const count = chosenMissingCards.length;
    if (count === 0) return;
    const cappedCount = Math.min(64, count);
    const built = buildMissingCardsItemPrompts({
      cards: chosenMissingCards.slice(0, cappedCount),
      stylePacks,
      width: activeSize.width,
      height: activeSize.height,
      steps: effectiveSteps,
    });
    const cost = estimateVisualBatchAnlas({
      engine: batchEngine,
      width: activeSize.width,
      height: activeSize.height,
      steps: effectiveSteps,
      sampleCount: cappedCount,
    });
    setAuthDialog({
      title: t('imageStudio.workbench.batch.missingCardsProposalTitle', { count: cappedCount }),
      totalImages: cappedCount,
      estimatedAnlas: cost.estimatedAnlas,
      opusFreeEligible: cost.opusFreeEligible,
      operationKind: 'batch_covers',
      engine: batchEngine,
      width: activeSize.width,
      height: activeSize.height,
      steps: effectiveSteps,
      compiledPrompt: built.compiledPrompt,
      negativePrompt: built.negativePrompt,
      itemPrompts: built.itemPrompts.slice(0, cappedCount),
      stylePackId: built.stylePackId,
    });
  };

  const handleAuthorizeExistingProposal = (proposal: VisualOperationProposal) => {
    if (proposal.opStatus !== 'awaiting_author_approval') return;
    const fallbackCost = estimateVisualBatchAnlas({
      engine: proposal.engine,
      width: proposal.width,
      height: proposal.height,
      steps: proposal.steps ?? 28,
      sampleCount: proposal.sampleCount,
    });
    setStopAnlasInput(String(proposal.stopAnlas));
    setAuthDialog({
      proposalId: proposal.proposalId,
      title: proposal.title,
      totalImages: proposal.sampleCount,
      estimatedAnlas:
        proposal.estimatedAnlas > 0 ? proposal.estimatedAnlas : fallbackCost.estimatedAnlas,
      opusFreeEligible: proposal.opusFreeEligible ?? fallbackCost.opusFreeEligible,
      operationKind:
        proposal.operationKind === 'batch_matrix' || proposal.operationKind === 'batch_covers'
          ? proposal.operationKind
          : 'generate',
      engine: proposal.engine,
      width: proposal.width,
      height: proposal.height,
      steps: proposal.steps ?? 28,
      compiledPrompt: proposal.compiledPrompt,
      negativePrompt: proposal.negativePrompt,
      itemPrompts: proposal.itemPrompts,
      stylePackId: proposal.stylePackId,
    });
  };

  const applyJobSettlementNotice = useCallback(
    (job: VisualPipelineJob, stopFloor: number) => {
      const opStatus = job?.opStatus;
      const detailReason = [job?.errorCode, job?.errorMessage].filter(Boolean).join(' · ');
      if (opStatus === 'failed') {
        setStatusNotice({
          intent: 'error',
          message: detailReason
            ? t('imageStudio.workbench.batch.statusFailedWithReason', {
                completed: job.completedItems,
                total: job.totalItems,
                reason: detailReason,
              })
            : t('imageStudio.workbench.batch.statusFailed', {
                failed: job.failedItems,
                total: job.totalItems,
              }),
        });
        return;
      }
      if (opStatus === 'unknown') {
        setStatusNotice({
          intent: 'warning',
          message: detailReason
            ? t('imageStudio.workbench.batch.statusUnknownWithReason', { reason: detailReason })
            : t('imageStudio.workbench.batch.statusUnknown', { unknown: job.unknownItems }),
        });
        return;
      }
      if (opStatus === 'stopped_by_anlas_limit') {
        setStatusNotice({
          intent: 'warning',
          message: detailReason
            ? t('imageStudio.workbench.batch.statusStopAnlasWithReason', {
                stopAnlas: stopFloor,
                reason: detailReason,
              })
            : t('imageStudio.workbench.batch.statusStopAnlas', { stopAnlas: stopFloor }),
        });
        return;
      }
      if (opStatus === 'stopped_by_author' || opStatus === 'cancelled' || opStatus === 'paused') {
        setStatusNotice({
          intent: 'warning',
          message: t('imageStudio.workbench.batch.statusStoppedOrPaused', {
            status: opStatus,
            completed: job.completedItems,
            total: job.totalItems,
          }),
        });
        return;
      }
      if (job.failedItems > 0 || job.unknownItems > 0) {
        setStatusNotice({
          intent: 'warning',
          message: detailReason
            ? t('imageStudio.workbench.batch.statusPartialWithReason', {
                completed: job.completedItems,
                total: job.totalItems,
                failed: job.failedItems,
                unknown: job.unknownItems,
                reason: detailReason,
              })
            : t('imageStudio.workbench.batch.statusPartial', {
                completed: job.completedItems,
                total: job.totalItems,
                failed: job.failedItems,
                unknown: job.unknownItems,
              }),
        });
        return;
      }
      setStatusNotice({
        intent: 'success',
        message:
          opStatus === 'completed'
            ? t('imageStudio.workbench.batch.statusCompleted', {
                completed: job.completedItems,
                total: job.totalItems,
                stopAnlas: stopFloor,
              })
            : t('imageStudio.workbench.batch.statusSubmitted', { stopAnlas: stopFloor }),
      });
    },
    [t],
  );

  const handleConfirmApproveAndRun = async () => {
    if (!authDialog) return;
    const dialogSnapshot = authDialog;
    setAuthBusy(true);
    setStatusNotice(null);
    const stopFloor = Math.max(0, Math.floor(Number(stopAnlasInput) || 0));

    let proposalId = dialogSnapshot.proposalId;
    try {
      if (!proposalId) {
        const proposed = await visualStudioApi.operationPropose({
          projectId,
          operationKind: dialogSnapshot.operationKind,
          engine: dialogSnapshot.engine,
          sourceOrigin: 'batch_planner',
          title: dialogSnapshot.title,
          targetSubjectKind: 'project',
          targetSubjectId: projectId,
          targetSlot: dialogSnapshot.operationKind,
          ...(dialogSnapshot.stylePackId ? { stylePackId: dialogSnapshot.stylePackId } : {}),
          sampleCount: Math.min(64, dialogSnapshot.totalImages),
          maxImages: Math.min(500, dialogSnapshot.totalImages),
          estimatedAnlas: dialogSnapshot.estimatedAnlas,
          stopAnlas: stopFloor,
          opusFreeEligible: dialogSnapshot.opusFreeEligible,
          width: dialogSnapshot.width,
          height: dialogSnapshot.height,
          steps: dialogSnapshot.steps,
          cfgScale: 5.5,
          sampler: 'k_euler_ancestral',
          ...(dialogSnapshot.compiledPrompt
            ? { compiledPrompt: dialogSnapshot.compiledPrompt }
            : {}),
          ...(dialogSnapshot.negativePrompt
            ? { negativePrompt: dialogSnapshot.negativePrompt }
            : {}),
          ...(dialogSnapshot.itemPrompts && dialogSnapshot.itemPrompts.length > 0
            ? {
                itemPrompts: dialogSnapshot.itemPrompts.map((item) => ({
                  ...(item.subjectId ? { subjectId: item.subjectId } : {}),
                  ...(item.subjectLabel ? { subjectLabel: item.subjectLabel } : {}),
                  compiledPrompt: item.compiledPrompt,
                  ...(item.negativePrompt ? { negativePrompt: item.negativePrompt } : {}),
                  ...(item.width ? { width: item.width } : {}),
                  ...(item.height ? { height: item.height } : {}),
                  ...(item.steps ? { steps: item.steps } : {}),
                })),
              }
            : {}),
        });
        if (!mountedRef.current) return;
        if (!proposed.ok) {
          setAuthDialog(null);
          setAuthBusy(false);
          setStatusNotice({
            intent: 'error',
            message: t('imageStudio.workbench.batch.proposeFailed', {
              reason: proposed.error || t('imageStudio.unknown'),
            }),
          });
          return;
        }
        proposalId = proposed.data.proposalId;
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setAuthDialog(null);
      setAuthBusy(false);
      setStatusNotice({
        intent: 'error',
        message: t('imageStudio.workbench.batch.runException', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
      return;
    }

    // P1-17: Immediately close authorization dialog & transition to live queue view (non-blocking)
    setAuthDialog(null);
    setAuthBusy(false);
    setInnerTab('queue');
    setStatusNotice({
      intent: 'info',
      message: t('imageStudio.workbench.batch.statusRunningInQueue', {
        total: dialogSnapshot.totalImages,
        stopAnlas: stopFloor,
      }),
    });

    const authorActionId = `author-action-${Date.now()}`;
    void visualStudioApi
      .operationApproveAndRun({
        proposalId,
        authorActionId,
        stopAnlas: stopFloor,
      })
      .then(async (runRes) => {
        if (!mountedRef.current) return;
        await refreshVisualOperationQueue?.(projectId);
        if (!runRes.ok) {
          setStatusNotice({
            intent: 'error',
            message: t('imageStudio.workbench.batch.approveFailed', {
              reason: runRes.error || t('imageStudio.unknown'),
            }),
          });
          return;
        }
        const job = runRes.data;
        if (job) {
          setLiveJobsById((prev) => ({ ...prev, [job.jobId]: job }));
          if (job.createdAssetIds.length > 0) {
            await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
          }
          applyJobSettlementNotice(job, stopFloor);
        }
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setStatusNotice({
          intent: 'error',
          message: t('imageStudio.workbench.batch.runException', {
            reason: err instanceof Error ? err.message : String(err),
          }),
        });
      });
  };

  const handleResumeJob = (job: VisualPipelineJob) => {
    if (!canResumeJob(job)) return;
    setResumingJobIds((prev) => ({ ...prev, [job.jobId]: true }));
    setStatusNotice({
      intent: 'info',
      message: t('imageStudio.workbench.batch.statusResuming', { jobId: job.jobId }),
    });
    void invokeVisualOperationResume({
      jobId: job.jobId,
      authorActionId: `author-resume-${Date.now()}`,
      stopAnlas: job.stopAnlas,
    })
      .then(async (res) => {
        if (!mountedRef.current) return;
        setResumingJobIds((prev) => {
          const next = { ...prev };
          delete next[job.jobId];
          return next;
        });
        await refreshVisualOperationQueue?.(projectId);
        if (!res.ok) {
          setStatusNotice({
            intent: 'error',
            message: t('imageStudio.workbench.batch.resumeFailed', {
              reason: res.error || t('imageStudio.unknown'),
            }),
          });
          return;
        }
        setLiveJobsById((prev) => ({ ...prev, [res.data.jobId]: res.data }));
        if (res.data.createdAssetIds.length > 0) {
          await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
        }
        applyJobSettlementNotice(res.data, res.data.stopAnlas);
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setResumingJobIds((prev) => {
          const next = { ...prev };
          delete next[job.jobId];
          return next;
        });
        setStatusNotice({
          intent: 'error',
          message: t('imageStudio.workbench.batch.resumeFailed', {
            reason: err instanceof Error ? err.message : String(err),
          }),
        });
      });
  };

  const handleToggleFavorite = async (asset: VisualAssetRecord) => {
    const currentFav = favoriteOverrides[asset.assetId] ?? Boolean(asset.favorite);
    const nextFav = !currentFav;
    setFavoritePendingIds((prev) => ({ ...prev, [asset.assetId]: true }));
    try {
      const res = await invokeVisualAssetFavorite({
        projectId,
        assetId: asset.assetId,
        favorite: nextFav,
      });
      if (!mountedRef.current) return;
      if (!res.ok || !res.data.ok) {
        setStatusNotice({
          intent: 'error',
          message: t('imageStudio.workbench.batch.favoriteFailed', {
            reason: !res.ok ? res.error : res.data.error || t('imageStudio.unknown'),
          }),
        });
        return;
      }
      setFavoriteOverrides((prev) => ({ ...prev, [asset.assetId]: res.data.favorite }));
      await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
    } finally {
      if (mountedRef.current) {
        setFavoritePendingIds((prev) => {
          const next = { ...prev };
          delete next[asset.assetId];
          return next;
        });
      }
    }
  };

  const handleConfirmDeleteAsset = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteBusy(true);
    try {
      const res = await invokeVisualAssetDelete({
        projectId,
        assetId: target.assetId,
        projectPath,
      });
      if (!mountedRef.current) return;
      if (!res.ok || !res.data.ok) {
        setStatusNotice({
          intent: 'error',
          message: t('imageStudio.workbench.batch.deleteFailed', {
            reason: !res.ok ? res.error : res.data.error || t('imageStudio.unknown'),
          }),
        });
        setDeleteTarget(null);
        return;
      }
      setDeletedOverrides((prev) => ({ ...prev, [target.assetId]: true }));
      setDeleteTarget(null);
      setStatusNotice({
        intent: 'success',
        message: t('imageStudio.workbench.batch.deleteSuccess', { assetId: target.assetId }),
      });
      await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
    } catch (err) {
      if (!mountedRef.current) return;
      setDeleteTarget(null);
      setStatusNotice({
        intent: 'error',
        message: t('imageStudio.workbench.batch.deleteFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      if (mountedRef.current) setDeleteBusy(false);
    }
  };

  const pausedJobsCount = useMemo(
    () => mergedJobs.filter((j) => j.opStatus === 'paused').length,
    [mergedJobs],
  );

  const canResumeJob = (job: VisualPipelineJob): boolean =>
    job.unknownItems === 0 &&
    (job.opStatus === 'paused' ||
      job.opStatus === 'stopped_by_author' ||
      job.opStatus === 'stopped_by_anlas_limit');

  const renderMetricText = (key: string, metrics: Record<string, number>) => {
    const tokens: Record<string, string> = {};
    for (const k of Object.keys(metrics)) tokens[k] = `__M_${k}__`;
    const raw = t(key, tokens);
    const parts: Array<string | ReactNode> = [raw];
    for (const [k, val] of Object.entries(metrics)) {
      const marker = tokens[k];
      for (let i = 0; i < parts.length; i += 1) {
        const segment = parts[i];
        if (typeof segment !== 'string') continue;
        const idx = segment.indexOf(marker);
        if (idx < 0) continue;
        parts.splice(
          i,
          1,
          segment.slice(0, idx),
          <AnimatedMetric key={`${k}-${i}`} value={val} format={{ useGrouping: false }} />,
          segment.slice(idx + marker.length),
        );
        break;
      }
    }
    return parts;
  };

  return (
    <div className="vs-stack" data-testid="vs-batch-queue-workspace">
      <div className="vs-surface-card">
        <div className="vs-section-head">
          <h2 className="vs-section-title">{t('imageStudio.workbench.batch.title')}</h2>
          <TabList
            size="small"
            selectedValue={innerTab}
            onTabSelect={(_, data) => {
              if (data.value === 'matrix' || data.value === 'missing' || data.value === 'queue') {
                setInnerTab(data.value);
              }
            }}
          >
            <Tab value="matrix">{t('imageStudio.workbench.batch.tabMatrix')}</Tab>
            <Tab value="missing">{t('imageStudio.workbench.batch.tabMissingCards')}</Tab>
            <Tab value="queue">
              {`${t('imageStudio.workbench.batch.tabQueue')} (${pendingProposals.length + mergedJobs.length})`}
            </Tab>
          </TabList>
        </div>

        {queueError && (
          <MessageBar intent="error">
            <MessageBarBody>{queueError}</MessageBarBody>
          </MessageBar>
        )}
        {statusNotice && (
          <MessageBar
            intent={statusNotice.intent}
            data-testid="vs-batch-status-notice"
            data-status-intent={statusNotice.intent}
          >
            <MessageBarBody>{statusNotice.message}</MessageBarBody>
          </MessageBar>
        )}

        <ContentTransition transitionKey={innerTab} className="vs-stack">
          {(innerTab === 'matrix' || innerTab === 'missing') && (
            <div className="vs-three-col">
              <Field label={t('imageStudio.workbench.compose.engineLabel')}>
                <Select
                  value={
                    isSelectableVisualProviderEngine(batchEngine) ? batchEngine : 'novelai_v5_full'
                  }
                  data-testid="vs-batch-engine-select"
                  onChange={(event) => {
                    if (isSelectableVisualProviderEngine(event.target.value))
                      setBatchEngine(event.target.value);
                  }}
                >
                  {SELECTABLE_VISUAL_GENERATION_MODELS.map((modelId) => (
                    <option key={modelId} value={modelId}>
                      {VISUAL_ENGINE_BRAND_LABELS[modelId] ??
                        t('imageStudio.workbench.compose.engineCustomCompatible')}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('imageStudio.workbench.compose.sizePresetLabel')}>
                <Select
                  value={batchSizeKey}
                  data-testid="vs-batch-size-select"
                  onChange={(event) => setBatchSizeKey(event.target.value)}
                >
                  {BATCH_SIZE_PRESETS.map((preset) => (
                    <option key={preset.key} value={preset.key}>
                      {t(preset.labelKey)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('imageStudio.workbench.batch.stepsLabel')}>
                <Input
                  type="number"
                  min={1}
                  max={50}
                  value={batchSteps}
                  data-testid="vs-batch-steps-input"
                  onChange={(_, data) => setBatchSteps(data.value)}
                />
              </Field>
            </div>
          )}

          {innerTab === 'matrix' && (
            <div className="vs-stack">
              <div className="vs-three-col">
                <Field label={t('imageStudio.workbench.batch.dimSubjects')}>
                  <Textarea
                    value={dimSubjects}
                    onChange={(_, data) => setDimSubjects(data.value)}
                  />
                </Field>
                <Field label={t('imageStudio.workbench.batch.dimActions')}>
                  <Textarea value={dimActions} onChange={(_, data) => setDimActions(data.value)} />
                </Field>
                <Field label={t('imageStudio.workbench.batch.dimStyles')}>
                  <Textarea value={dimStyles} onChange={(_, data) => setDimStyles(data.value)} />
                </Field>
              </div>

              <div className="vs-row-between">
                <div className="vs-row">
                  <Field
                    className="vs-compact-field vs-repeat-field"
                    label={t('imageStudio.workbench.batch.repeatFactor')}
                  >
                    <Input
                      type="number"
                      min={1}
                      max={8}
                      value={repeatFactor}
                      onChange={(_, data) => setRepeatFactor(data.value)}
                    />
                  </Field>
                  <span className="vs-pill vs-pill--director" data-testid="vs-batch-combo-count">
                    {renderMetricText('imageStudio.workbench.batch.totalCombinations', {
                      count: matrixCombinations.length,
                    })}
                  </span>
                </div>
                <Button
                  appearance={isReadOnly ? 'secondary' : 'primary'}
                  disabled={matrixCombinations.length === 0 || isReadOnly}
                  disabledFocusable={isReadOnly}
                  data-testid="vs-propose-batch-btn"
                  onClick={handleOpenMatrixAuthorize}
                >
                  {t('imageStudio.workbench.batch.proposeBatch')}
                </Button>
              </div>

              {matrixCombinations.length > 0 && (
                <div className="vs-surface-subtle">
                  {matrixCombinations.slice(0, 8).map((combo) => (
                    <span key={combo} className="vs-muted">
                      {`• ${combo}`}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {innerTab === 'missing' && (
            <div className="vs-stack">
              {missingCards.length === 0 ? (
                <p className="vs-muted">{t('imageStudio.workbench.batch.noMissingCards')}</p>
              ) : (
                <>
                  <div className="vs-three-col">
                    {missingCards.map((card) => {
                      const key = String(card.id ?? card.name);
                      const checked = selectedMissingCardIds[key] !== false;
                      return (
                        <div key={key} className="vs-surface-subtle">
                          <Checkbox
                            checked={checked}
                            label={`${String(card.name ?? key)} (${String(card.type ?? '')})`}
                            onChange={(_, data) =>
                              setSelectedMissingCardIds((prev) => ({
                                ...prev,
                                [key]: data.checked === true,
                              }))
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="vs-row">
                    <Button
                      appearance={isReadOnly ? 'secondary' : 'primary'}
                      disabled={chosenMissingCards.length === 0 || isReadOnly}
                      disabledFocusable={isReadOnly}
                      data-testid="vs-propose-missing-btn"
                      onClick={handleOpenMissingAuthorize}
                    >
                      {t('imageStudio.workbench.batch.proposeBatch')}
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}

          {innerTab === 'queue' && (
            <div className="vs-stack">
              <BatchPausedQueueBar
                projectId={projectId}
                projectPath={projectPath}
                queuePaused={visualQueuePaused}
                pausedJobsCount={pausedJobsCount}
                hasActiveJobs={mergedJobs.some(
                  (j) => j.opStatus === 'running' || j.opStatus === 'queued',
                )}
                stopAnlasInput={stopAnlasInput}
                onRefreshAfterControl={async (resumed) => {
                  await refreshVisualQueueBatchStatus?.(projectId, projectPath);
                  await refreshVisualOperationQueue?.(projectId);
                  if (resumed) await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
                }}
                onNotice={(notice) => setStatusNotice(notice)}
                t={t}
              />

              {scopedProposals.length > 0 && (
                <div className="vs-stack-sm">
                  <strong className="vs-capsule-label">
                    {t('imageStudio.workbench.batch.pendingProposalsTitle')}
                  </strong>
                  {scopedProposals.map((prop) => {
                    const awaitingApproval = prop.opStatus === 'awaiting_author_approval';
                    const legacyReadonlyEngine = !isSelectableVisualProviderEngine(prop.engine);
                    return (
                      <div
                        key={prop.proposalId}
                        className="vs-surface-subtle"
                        data-visual-proposal={prop.proposalId}
                      >
                        <div className="vs-row-between">
                          <div className="vs-stack-sm vs-flex-grow">
                            <strong>{prop.title}</strong>
                            <p className="vs-muted">
                              {t('imageStudio.workbench.batch.proposalSummary', {
                                count: prop.sampleCount,
                                estimated: prop.estimatedAnlas,
                                stopAnlas: prop.stopAnlas,
                              })}
                            </p>
                          </div>
                          {legacyReadonlyEngine ? (
                            <Badge
                              appearance="tint"
                              color="warning"
                              data-testid={`vs-legacy-engine-badge-${prop.proposalId}`}
                            >
                              {t('imageStudio.workbench.batch.legacyEngineReadonlyBadge')}
                            </Badge>
                          ) : awaitingApproval ? (
                            <Button
                              size="small"
                              appearance={isReadOnly ? 'secondary' : 'primary'}
                              disabled={isReadOnly}
                              disabledFocusable={isReadOnly}
                              data-testid={`vs-approve-proposal-${prop.proposalId}`}
                              onClick={() => handleAuthorizeExistingProposal(prop)}
                            >
                              {t('imageStudio.workbench.batch.confirmApproveRun')}
                            </Button>
                          ) : (
                            <Badge appearance="tint" color="informative">
                              {prop.opStatus}
                            </Badge>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {mergedJobs.length > 0 && (
                <div className="vs-stack-sm">
                  <strong className="vs-capsule-label">
                    {t('imageStudio.workbench.batch.liveJobsTitle')}
                  </strong>
                  {mergedJobs.map((job) => {
                    const progress = job.totalItems > 0 ? job.completedItems / job.totalItems : 0;
                    const resumable = canResumeJob(job);
                    return (
                      <div
                        key={job.jobId}
                        className="vs-surface-subtle"
                        data-visual-job={job.jobId}
                      >
                        <div className="vs-row-between">
                          <div className="vs-row">
                            <strong>{`${job.operationKind} · ${job.jobId}`}</strong>
                            <Badge
                              appearance="tint"
                              color={
                                job.opStatus === 'failed'
                                  ? 'danger'
                                  : job.unknownItems > 0 ||
                                      job.opStatus === 'unknown' ||
                                      job.opStatus === 'stopped_by_anlas_limit'
                                    ? 'warning'
                                    : job.opStatus === 'completed'
                                      ? 'success'
                                      : 'informative'
                              }
                            >
                              {job.opStatus}
                            </Badge>
                          </div>
                          <span className="vs-muted">
                            {renderMetricText('imageStudio.workbench.batch.jobProgressSummary', {
                              completed: job.completedItems,
                              total: job.totalItems,
                              stopAnlas: job.stopAnlas,
                            })}
                          </span>
                        </div>
                        {job.errorMessage && <p className="vs-muted">{job.errorMessage}</p>}
                        <ProgressBar value={progress} />
                        <div className="vs-row">
                          {(job.opStatus === 'running' || job.opStatus === 'queued') && (
                            <Button
                              size="small"
                              appearance="subtle"
                              data-testid={`vs-pause-job-${job.jobId}`}
                              onClick={() =>
                                void controlVisualJob?.({ action: 'pause', jobId: job.jobId })
                              }
                            >
                              {t('imageStudio.workbench.batch.pauseJob')}
                            </Button>
                          )}
                          {resumable && (
                            <Button
                              size="small"
                              appearance={isReadOnly ? 'secondary' : 'primary'}
                              icon={<FluentIcon name="play" />}
                              disabled={Boolean(resumingJobIds[job.jobId]) || isReadOnly}
                              disabledFocusable={isReadOnly}
                              data-testid={`vs-resume-job-${job.jobId}`}
                              onClick={() => handleResumeJob(job)}
                            >
                              {t('imageStudio.workbench.batch.resumeJob')}
                            </Button>
                          )}
                          {!TERMINAL_JOB_STATUSES.has(job.opStatus) &&
                            job.opStatus !== 'unknown' &&
                            job.unknownItems === 0 && (
                              <>
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  data-testid={`vs-stop-job-${job.jobId}`}
                                  onClick={() =>
                                    void controlVisualJob?.({ action: 'stop', jobId: job.jobId })
                                  }
                                >
                                  {t('imageStudio.workbench.batch.stopJob')}
                                </Button>
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  data-testid={`vs-cancel-job-${job.jobId}`}
                                  onClick={() =>
                                    void controlVisualJob?.({ action: 'cancel', jobId: job.jobId })
                                  }
                                >
                                  {t('imageStudio.workbench.batch.cancelJob')}
                                </Button>
                              </>
                            )}
                          {job.unknownItems > 0 && (
                            <div
                              className="vs-row"
                              data-testid={`vs-reconcile-controls-${job.jobId}`}
                            >
                              {activeVisualAssets.length > 0 && (
                                <Select
                                  size="small"
                                  aria-label={t('imageStudio.workbench.batch.reconcileJob')}
                                  data-testid={`vs-reconcile-asset-${job.jobId}`}
                                  value={reconcileAssetByJobId[job.jobId] ?? ''}
                                  onChange={(ev) =>
                                    setReconcileAssetByJobId((prev) => ({
                                      ...prev,
                                      [job.jobId]: ev.target.value,
                                    }))
                                  }
                                >
                                  <option value="">{t('imageStudio.managed.chooseImage')}</option>
                                  {activeVisualAssets.map((a) => (
                                    <option key={a.assetId} value={a.assetId}>
                                      {a.assetId}
                                    </option>
                                  ))}
                                </Select>
                              )}
                              <Button
                                size="small"
                                appearance="secondary"
                                data-testid={`vs-reconcile-completed-${job.jobId}`}
                                onClick={() => {
                                  const recoveredAssetId =
                                    reconcileAssetByJobId[job.jobId]?.trim() || undefined;
                                  void controlVisualJob?.({
                                    action: 'reconcile',
                                    jobId: job.jobId,
                                    resolution: 'completed',
                                    ...(recoveredAssetId ? { recoveredAssetId } : {}),
                                  });
                                }}
                              >
                                {t('imageStudio.workbench.batch.reconcileJob')}
                              </Button>
                              <Button
                                size="small"
                                appearance="subtle"
                                data-testid={`vs-reconcile-failed-${job.jobId}`}
                                onClick={() =>
                                  void controlVisualJob?.({
                                    action: 'reconcile',
                                    jobId: job.jobId,
                                    resolution: 'failed',
                                  })
                                }
                              >
                                {t('imageStudio.operation.attempt.failed')}
                              </Button>
                              <Button
                                size="small"
                                appearance="subtle"
                                data-testid={`vs-reconcile-cancelled-${job.jobId}`}
                                onClick={() =>
                                  void controlVisualJob?.({
                                    action: 'reconcile',
                                    jobId: job.jobId,
                                    resolution: 'cancelled',
                                  })
                                }
                              >
                                {t('imageStudio.workbench.batch.cancelJob')}
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Full Candidate Pool Grid with Pagination / Show All + Favorite + Confirmed Delete */}
              <div className="vs-stack-sm" data-testid="vs-candidate-pool">
                <div className="vs-row-between">
                  <strong className="vs-capsule-label">
                    {t('imageStudio.workbench.batch.candidatePoolTitle')} (
                    <AnimatedMetric
                      value={activeVisualAssets.length}
                      format={{ useGrouping: false }}
                    />
                    )
                  </strong>
                  <div className="vs-row">
                    <Button
                      size="small"
                      appearance={favoritesOnly ? 'primary' : 'subtle'}
                      aria-pressed={favoritesOnly}
                      icon={<FluentIcon name="sparkle" filled={favoritesOnly} />}
                      data-testid="vs-candidate-pool-fav-filter"
                      onClick={() => {
                        setFavoritesOnly((v) => !v);
                        setAssetPage(0);
                      }}
                    >
                      {t('imageStudio.workbench.batch.favoritesOnly')}
                    </Button>
                    {activeVisualAssets.length > CANDIDATE_PAGE_SIZE && (
                      <Button
                        size="small"
                        appearance={showAllAssets ? 'secondary' : 'subtle'}
                        aria-pressed={showAllAssets}
                        data-testid="vs-candidate-pool-show-all"
                        onClick={() => setShowAllAssets((v) => !v)}
                      >
                        {showAllAssets
                          ? t('imageStudio.workbench.batch.showPaged')
                          : t('imageStudio.workbench.batch.showAll', {
                              count: activeVisualAssets.length,
                            })}
                      </Button>
                    )}
                  </div>
                </div>

                {displayedAssets.length === 0 ? (
                  <p className="vs-muted">{t('imageStudio.workbench.batch.candidatePoolEmpty')}</p>
                ) : (
                  <div className="vs-three-col">
                    {displayedAssets.map((asset) => {
                      const isFavorite =
                        favoriteOverrides[asset.assetId] ?? Boolean(asset.favorite);
                      return (
                        <div
                          key={asset.assetId}
                          className="vs-surface-subtle"
                          data-testid={`vs-candidate-card-${asset.assetId}`}
                        >
                          <SafeVisualImage
                            src={studioMediaUrl(projectPath, asset.relativePath)}
                            alt={asset.assetId}
                            rail={asset.rail}
                            blurOverride={asset.blurOverride}
                            scopeKey={asset.assetId}
                            t={t}
                          />
                          <div className="vs-row-between">
                            <span className="vs-muted">{`${asset.width}×${asset.height}`}</span>
                            <div className="vs-row">
                              <Button
                                size="small"
                                appearance={isFavorite ? 'secondary' : 'subtle'}
                                aria-pressed={isFavorite}
                                disabled={Boolean(favoritePendingIds[asset.assetId])}
                                icon={<FluentIcon name="sparkle" filled={isFavorite} />}
                                data-testid={`vs-asset-favorite-${asset.assetId}`}
                                onClick={() => void handleToggleFavorite(asset)}
                              >
                                {isFavorite
                                  ? t('imageStudio.workbench.batch.favorited')
                                  : t('imageStudio.workbench.batch.favorite')}
                              </Button>
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<FluentIcon name="delete" />}
                                data-testid={`vs-asset-delete-${asset.assetId}`}
                                onClick={() => setDeleteTarget(asset)}
                              >
                                {t('imageStudio.workbench.batch.deleteAsset')}
                              </Button>
                              <Button
                                size="small"
                                appearance="subtle"
                                onClick={() => onSelectAssetForDetail?.(asset.assetId)}
                              >
                                {t('imageStudio.workbench.detail.openButton')}
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {!showAllAssets && totalPages > 1 && (
                  <div className="vs-row-between" data-testid="vs-candidate-pool-pagination">
                    <Button
                      size="small"
                      appearance="subtle"
                      disabled={safeAssetPage <= 0}
                      onClick={() => setAssetPage((p) => Math.max(0, p - 1))}
                    >
                      {t('imageStudio.workbench.batch.prevPage')}
                    </Button>
                    <span className="vs-muted">
                      {t('imageStudio.workbench.batch.pageIndicator', {
                        current: safeAssetPage + 1,
                        total: totalPages,
                      })}
                    </span>
                    <Button
                      size="small"
                      appearance="subtle"
                      disabled={safeAssetPage >= totalPages - 1}
                      onClick={() => setAssetPage((p) => Math.min(totalPages - 1, p + 1))}
                    >
                      {t('imageStudio.workbench.batch.nextPage')}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
        </ContentTransition>
      </div>

      {/* Mandatory Explicit Authorization & stopAnlas Breaker Dialog (unified AppDialog + modalStackStore) */}
      {authRetained.mounted && authRetained.value && (
        <AppDialog
          modalId="visual-batch-auth-dialog"
          open={authRetained.open}
          priority="dialog"
          showCloseButton={false}
          closeOnBackdropClick={!authBusy}
          closeOnEscape={!authBusy}
          onClose={dismissAuthDialog}
          title={t('imageStudio.workbench.batch.confirmDialogTitle')}
          footerClassName="vs-dialog-actions"
          data-testid="vs-batch-auth-dialog"
          footer={
            <>
              <Button
                appearance="secondary"
                className="vs-nowrap-btn"
                disabled={authBusy}
                onClick={dismissAuthDialog}
              >
                {t('imageStudio.atlas.cancel')}
              </Button>
              <Button
                appearance={isReadOnly ? 'secondary' : 'primary'}
                className="vs-nowrap-btn"
                disabled={authBusy || isReadOnly}
                disabledFocusable={isReadOnly}
                data-testid="vs-auth-confirm-btn"
                onClick={() => void handleConfirmApproveAndRun()}
              >
                {t('imageStudio.workbench.batch.confirmApproveRun')}
              </Button>
            </>
          }
        >
          <div className="vs-stack">
            <p className="vs-muted">{t('imageStudio.workbench.batch.confirmDialogWarning')}</p>
            <div className="vs-row-between">
              <span>{t('imageStudio.workbench.batch.confirmTotalImages')}</span>
              <strong>
                {t('imageStudio.workbench.batch.imageCountValue', {
                  count: authRetained.value.totalImages,
                })}
              </strong>
            </div>
            <div className="vs-row-between">
              <span>{t('imageStudio.workbench.batch.confirmEstimatedAnlas')}</span>
              <div className="vs-row">
                <strong data-testid="vs-auth-estimated-anlas">
                  {t('imageStudio.workbench.director.estimatedPointsShort', {
                    count: authRetained.value.estimatedAnlas,
                  })}
                </strong>
              </div>
            </div>
            {authRetained.value.compiledPrompt && (
              <div className="vs-stack-sm">
                <span className="vs-capsule-label">
                  {t('imageStudio.workbench.batch.compiledPromptSample')}
                </span>
                <pre className="vs-code-block" data-testid="vs-auth-prompt-preview">
                  {authRetained.value.compiledPrompt}
                </pre>
              </div>
            )}
            <Field label={t('imageStudio.workbench.batch.confirmStopAnlas')}>
              <Input
                type="number"
                min={0}
                value={stopAnlasInput}
                data-testid="vs-auth-stop-anlas-input"
                onChange={(_, data) => setStopAnlasInput(data.value)}
              />
            </Field>
          </div>
        </AppDialog>
      )}

      {/* Asset Delete Secondary Confirmation Dialog (unified AppDialog + modalStackStore) */}
      {deleteRetained.mounted && deleteRetained.value && (
        <AppDialog
          modalId="visual-batch-delete-dialog"
          open={deleteRetained.open}
          priority="confirm"
          tone="danger"
          showCloseButton={false}
          closeOnBackdropClick={!deleteBusy}
          closeOnEscape={!deleteBusy}
          onClose={dismissDeleteDialog}
          title={t('imageStudio.workbench.batch.deleteDialogTitle')}
          footerClassName="vs-dialog-actions"
          data-testid="vs-asset-delete-dialog"
          footer={
            <>
              <Button
                appearance="secondary"
                className="vs-nowrap-btn"
                disabled={deleteBusy}
                onClick={dismissDeleteDialog}
              >
                {t('imageStudio.atlas.cancel')}
              </Button>
              <Button
                appearance={isReadOnly ? 'secondary' : 'primary'}
                className="vs-nowrap-btn"
                disabled={deleteBusy || isReadOnly}
                disabledFocusable={isReadOnly}
                data-testid="vs-asset-delete-confirm-btn"
                onClick={() => void handleConfirmDeleteAsset()}
              >
                {t('imageStudio.workbench.batch.deleteDialogConfirm')}
              </Button>
            </>
          }
        >
          <p className="vs-muted">
            {t('imageStudio.workbench.batch.deleteDialogBody', {
              assetId: deleteRetained.value.assetId,
            })}
          </p>
        </AppDialog>
      )}
    </div>
  );
}
