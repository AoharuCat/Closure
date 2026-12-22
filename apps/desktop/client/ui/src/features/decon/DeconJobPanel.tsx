import { DeconCostSummary } from './DeconCostSummary';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isDeconStyleOnlyJob,
  parseDeconMaterialRef,
  type DeconExportLocalFormat,
  type DeconReportKind,
  type DeconReportMeta,
  type DeconReportRow,
  type DeconReviewCheckpoint,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import {
  PanelBody,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { isShowcaseSandboxProject } from '../../shared/store/projectSlice';
import { useToastStore } from '../../shared/store/toastStore';
import { renderMarkdown } from '../../shared/utils/markdown';
import { listCraftCards } from '../../shared/api/craft';
import { hasDeconExportLocal, hasDeconQuerySlice } from '../../shared/api/decon';
import {
  deconBannerKind,
  deconChapterUnitLabel,
  deconJobTierBadgeKey,
  deconPassEtaMs,
  deconPassLabel,
  deconPendingReview,
  deconReportUnitLabel,
  deconResumeNextChapter,
  deconStatusBadgeClass,
  deconStatusKey,
  deconUnitLabel,
  isDeconCanonPayloadLike,
  isDeconFindingsLike,
  isDeconStyleStatsLike,
  summarizeDeconPassStates,
  type DeconUnitLabel,
} from './deconView';
import { DeconEntityOverrideDrawer } from './DeconEntityOverrideDrawer';
import {
  DeconProgressCard,
  DeconReviewGateCard,
  DeconStatusBanner,
  type DeconCraftFindingGroup,
} from './DeconGateAndProgressView';
import { DeconJobHeaderActions } from './DeconJobHeaderActions';
import { DeconOutputReaderView } from './DeconOutputReaderView';
import {
  resolveDeconSummaryView,
  runDeconAnchorJump,
  runExportDeconLocal,
  runExportDeconStyle,
  runHandoffOpeningArena,
  runPromoteDeconScene,
  runQuickStyleOnlyJob,
  runSaveDeconPresetPack,
} from './deconPanelActions';
import { DeconSkippedUnitsCard } from './DeconSkippedUnitsCard';
import { parseDeconArcOptions, type DeconUnitStatusFilter } from './DeconUnitFilterBar';

const EMPTY_REPORT_CACHE: Record<string, DeconReportRow> = {};
const TAB_KINDS: Partial<Record<string, DeconReportKind>> = {
  reading: 'book_reading',
  chapters: 'chapter_review',
  scenes: 'scene_annotation',
  style: 'style_report',
};
const KIND_TABS: Record<DeconReportKind, 'reading' | 'chapters' | 'scenes' | 'style'> = {
  book_reading: 'reading',
  chapter_review: 'chapters',
  scene_annotation: 'scenes',
  style_report: 'style',
};

export function DeconJobPanel({ materialNames }: { materialNames: Record<string, string> }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const navigateToGlobalOrWorkspacePage = useAppStore((s) => s.navigateToGlobalOrWorkspacePage);
  const jobId = useAppStore((s) => s.deconSelectedJobId);
  const detail = useAppStore((s) => s.deconDetail);
  const detailLoading = useAppStore((s) => s.deconDetailLoading);
  const detailError = useAppStore((s) => s.deconDetailError);
  const loadDeconJobDetail = useAppStore((s) => s.loadDeconJobDetail);
  const loadDeconReportMetas = useAppStore((s) => s.loadDeconReportMetas);
  const progressMap = useAppStore((s) => s.deconProgress);
  const createDeconJob = useAppStore((s) => s.createDeconJob);
  const startDeconJob = useAppStore((s) => s.startDeconJob);
  const retrySkippedDeconUnits = useAppStore((s) => s.retrySkippedDeconUnits);
  const forceSkipDeconUnit = useAppStore((s) => s.forceSkipDeconUnit);
  const pauseDeconJob = useAppStore((s) => s.pauseDeconJob);
  const cancelDeconJob = useAppStore((s) => s.cancelDeconJob);
  const deleteDeconJob = useAppStore((s) => s.deleteDeconJob);
  const approveDeconReview = useAppStore((s) => s.approveDeconReview);
  const confirmRerunDecon = useAppStore((s) => s.confirmRerunDecon);
  const outputTab = useAppStore((s) => s.deconOutputTab);
  const setOutputTab = useAppStore((s) => s.setDeconOutputTab);
  const productsCache = useAppStore((s) => s.deconProducts);
  const fetchDeconProducts = useAppStore((s) => s.fetchDeconProducts);
  const reportMetas = useAppStore((s) => s.deconReportMetas);
  const reportMetasLoadedFor = useAppStore((s) => s.deconReportMetasLoadedFor);
  const reportCache = useAppStore((s) => s.deconReportCache ?? EMPTY_REPORT_CACHE);
  const reportContent = useAppStore((s) => s.deconReportContent);
  const reportContentKey = useAppStore((s) => s.deconReportContentKey);
  const reportContentLoading = useAppStore((s) => s.deconReportContentLoading);
  const fetchDeconReport = useAppStore((s) => s.fetchDeconReport);
  const clearDeconReportContent = useAppStore((s) => s.clearDeconReportContent);
  const exportDeconStyle = useAppStore((s) => s.exportDeconStyle);
  const openCraftForMaterial = useAppStore((s) => s.openCraftForMaterial);
  const openFile = useAppStore((s) => s.openFile);
  const showToast = useToastStore((s) => s.showToast);

  const [actionBusy, setActionBusy] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [budgetInput, setBudgetInput] = useState('');
  const [canonAiView, setCanonAiView] = useState(false);
  const [canonDomainFilter, setCanonDomainFilter] = useState<string>('all');
  const [unitFilter, setUnitFilter] = useState('');
  const [unitStatusFilter, setUnitStatusFilter] = useState<DeconUnitStatusFilter>('all');
  const [unitArcFilter, setUnitArcFilter] = useState('all');
  const [entityDrawerOpen, setEntityDrawerOpen] = useState(false);
  const [promotingScene, setPromotingScene] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [exportingLocal, setExportingLocal] = useState(false);
  const [savingPack, setSavingPack] = useState(false);
  const [donePassesExpanded, setDonePassesExpanded] = useState(false);
  const isSandboxReadOnly = isShowcaseSandboxProject(currentProject);

  const selectedUnitByJobTabRef = useRef<Record<string, string>>({});
  const autoFetchedRef = useRef<Set<string>>(new Set());
  const autoFocusedStyleJobRef = useRef<string | null>(null);

  useEffect(() => {
    setDonePassesExpanded(false);
    setBudgetOpen(false);
    setUnitFilter('');
    setUnitStatusFilter('all');
    setUnitArcFilter('all');
    setCanonDomainFilter('all');
    setEntityDrawerOpen(false);
  }, [jobId]);
  useEffect(() => {
    setUnitFilter('');
    setUnitStatusFilter('all');
    setUnitArcFilter('all');
  }, [outputTab]);
  useEffect(() => {
    if (jobId === null) return;
    void loadDeconJobDetail(jobId, false);
    void loadDeconReportMetas(jobId, false);
  }, [jobId, loadDeconJobDetail, loadDeconReportMetas]);

  const activeDetail = detail !== null && detail.job.jobId === jobId ? detail : null;
  const job = activeDetail?.job ?? null;
  useEffect(() => {
    if (!job || !isDeconStyleOnlyJob(job) || autoFocusedStyleJobRef.current === job.jobId) return;
    autoFocusedStyleJobRef.current = job.jobId;
    setOutputTab('style');
  }, [job, setOutputTab]);
  const reviews = activeDetail?.reviews ?? [];
  const banner = job !== null ? deconBannerKind(job, reviews) : null;
  const pendingReview = deconPendingReview(reviews);
  const liveEvent = jobId !== null ? progressMap[jobId] : undefined;
  const materialId =
    job !== null ? (parseDeconMaterialRef(job.materialRef)?.materialId ?? null) : null;
  const materialName =
    materialId !== null ? (materialNames[materialId] ?? `${materialId.slice(0, 8)}…`) : '';

  const gateProductsKey = `${jobId ?? ''}:p4`;
  const gateProducts = productsCache[gateProductsKey];
  useEffect(() => {
    if (jobId === null || pendingReview?.checkpoint !== 'craft' || gateProducts !== undefined) {
      return;
    }
    void fetchDeconProducts(jobId, { passStem: 'p4' }).catch(() => {});
  }, [jobId, pendingReview?.checkpoint, gateProducts, fetchDeconProducts]);

  const craftFindings = useMemo(() => {
    const byDim = new Map<string, DeconCraftFindingGroup>();
    for (const row of gateProducts ?? []) {
      if (!row.pass.startsWith('p4:') || row.pass === 'p4:style') continue;
      if (!isDeconFindingsLike(row.payload)) continue;
      const dim = row.pass.slice(3);
      const group = byDim.get(dim) ?? { dim, findings: [] };
      group.findings.push(...row.payload.findings);
      byDim.set(dim, group);
    }
    return [...byDim.values()];
  }, [gateProducts]);

  const [craftCount, setCraftCount] = useState<number | null>(null);
  const hasP6Output = Boolean(
    activeDetail?.passStates.some((s) => s.pass === 'p6' && s.status === 'done'),
  );
  const canQueryCraft =
    materialId !== null &&
    (job?.status === 'done' || job?.status === 'paused' || job?.status === 'capped' || hasP6Output);
  useEffect(() => {
    if (!canQueryCraft || materialId === null) {
      setCraftCount(null);
      return;
    }
    let cancelled = false;
    void listCraftCards({ materialId })
      .then((cards) => {
        if (!cancelled) setCraftCount(cards.length);
      })
      .catch(() => {
        if (!cancelled) setCraftCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [canQueryCraft, materialId]);

  const runTransition = async (
    fn: () => Promise<{ ok: boolean; message?: string; error?: string }>,
  ) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const result = await fn();
      if (!result.ok)
        showToast(
          t('decon.toast.transitionFailed', { message: result.message ?? result.error ?? '' }),
          'error',
        );
    } catch (err) {
      showToast(t('decon.toast.transitionFailed', { message: String(err) }), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleDelete = async () => {
    if (job === null) return;
    const ok = await useConfirmStore.getState().requestConfirm({
      title: t('decon.deleteConfirmTitle'),
      message: t('decon.deleteConfirmMessage'),
      confirmLabel: t('decon.deleteConfirmLabel'),
      variant: 'danger',
    });
    if (!ok) return;
    await runTransition(async () => {
      const result = await deleteDeconJob(job.jobId);
      showToast(
        result.ok
          ? t('decon.toast.deleted')
          : t('decon.toast.deleteFailed', { message: result.message ?? result.error }),
        result.ok ? 'success' : 'error',
      );
      return result;
    });
  };
  const handleApprove = async (checkpoint: DeconReviewCheckpoint) => {
    if (!job || actionBusy) return;
    setActionBusy(true);
    try {
      const result = await approveDeconReview(job.jobId, checkpoint);
      showToast(
        result.ok
          ? t('decon.toast.gateApproved')
          : t('decon.toast.gateApproveFailed', { message: result.message }),
        result.ok ? 'success' : 'error',
      );
    } catch (err) {
      showToast(t('decon.toast.gateApproveFailed', { message: String(err) }), 'error');
    } finally {
      setActionBusy(false);
    }
  };
  const handleResumeWithBudget = async () => {
    if (!job) return;
    const parsed = Number(budgetInput.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    setBudgetOpen(false);
    await runTransition(() => startDeconJob(job.jobId, { totalTokens: Math.round(parsed) }));
  };
  const handleConfirmRerun = async () => {
    if (!job) return;
    setActionBusy(true);
    try {
      const result = await confirmRerunDecon(job.jobId);
      showToast(
        result.ok
          ? t('decon.toast.confirmRerunStarted')
          : t('decon.toast.confirmRerunFailed', { message: result.message }),
        result.ok ? 'success' : 'error',
      );
    } catch (err) {
      showToast(t('decon.toast.confirmRerunFailed', { message: String(err) }), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const failedUnit = useMemo(() => {
    if (job?.status !== 'failed' || activeDetail === null) return null;
    return activeDetail.passStates.find((s) => s.status === 'failed' && s.unit !== 'all') ?? null;
  }, [job?.status, activeDetail]);
  const handleRetrySkipped = (units: Array<{ pass: string; unit: string }> | 'all') => {
    if (job) void runTransition(() => retrySkippedDeconUnits(job.jobId, units));
  };
  const handleForceSkip = async () => {
    if (!job || !failedUnit) return;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('decon.quarantine.forceSkipConfirmTitle'),
      message: t('decon.quarantine.forceSkipConfirmMessage', { unit: unitText(failedUnit.unit) }),
      confirmLabel: t('decon.quarantine.forceSkipConfirmLabel'),
    });
    if (!confirmed) return;
    await runTransition(() =>
      forceSkipDeconUnit(job.jobId, { pass: failedUnit.pass, unit: failedUnit.unit }),
    );
  };
  const handleStart = async () => {
    if (job === null) return;
    await runTransition(async () => {
      const result = await startDeconJob(job.jobId);
      if (result.ok) {
        showToast(result.noop ? t('decon.toast.startNoop') : t('decon.toast.started'), 'success');
      }
      return result;
    });
  };
  const handleExportStyle = () => {
    if (!job) return;
    void runExportDeconStyle({
      jobId: job.jobId,
      projectId: currentProject?.projectId,
      fetchDeconProducts,
      exportDeconStyle,
      showToast,
      t,
    });
  };
  const handleSavePresetPack = () => {
    if (!job || !activeDetail || savingPack) return;
    setSavingPack(true);
    void runSaveDeconPresetPack({
      job,
      activeDetail,
      materialName,
      craftCount,
      reportMetas,
      currentProject,
      projectWritingRulesByPath,
      fetchDeconProducts,
      showToast,
      t,
    }).finally(() => setSavingPack(false));
  };
  const handleExportLocal = (format: DeconExportLocalFormat) => {
    if (!job || exportingLocal) return;
    setExportingLocal(true);
    void runExportDeconLocal({
      jobId: job.jobId,
      format,
      projectPath: currentProject?.path ?? undefined,
      projectId: currentProject?.projectId ?? undefined,
      showToast,
      t,
    }).finally(() => setExportingLocal(false));
  };

  const { passSummaries, canonCount: canonCountTotal } = useMemo(
    () => resolveDeconSummaryView(activeDetail, summarizeDeconPassStates),
    [activeDetail],
  );
  const passesCompleted = useMemo(
    () => passSummaries.filter((s) => s.done === s.total).length,
    [passSummaries],
  );
  const currentPassSummary =
    liveEvent !== undefined && liveEvent.status === 'running' && liveEvent.pass !== null
      ? (passSummaries.find((s) => s.pass === liveEvent.pass) ?? null)
      : null;
  const currentPassEtaMs =
    currentPassSummary !== null && activeDetail !== null
      ? deconPassEtaMs(activeDetail.passStates, currentPassSummary.pass)
      : null;
  const resumeNextChapter =
    activeDetail !== null ? deconResumeNextChapter(activeDetail.passStates) : null;
  const chapterLabels = activeDetail?.chapterLabels;
  const passText = (pass: string): string => {
    const label = deconPassLabel(pass);
    return [t(label.stemKey), ...label.suffixKeys.map((k) => t(k))].join('·');
  };
  const unitLabelText = (p: DeconUnitLabel): string =>
    'literal' in p ? p.literal : p.index !== undefined ? t(p.key, { index: p.index }) : t(p.key);
  const chapterText = (chapterIndex: number): string =>
    unitLabelText(deconChapterUnitLabel(chapterIndex, chapterLabels));
  const unitText = (unit: string): string => {
    const parsed = deconUnitLabel(unit, chapterLabels);
    return parsed === null ? unit : unitLabelText(parsed);
  };
  const reportText = (meta: DeconReportMeta): string =>
    unitLabelText(deconReportUnitLabel(meta.unit, chapterLabels));
  const kindText = (kind: string): string => t(`decon.reportKind.${kind}`);

  const activeMetas = useMemo(
    () => (reportMetasLoadedFor === jobId ? reportMetas : []),
    [reportMetas, reportMetasLoadedFor, jobId],
  );
  const tabMetas = useCallback(
    (tab: string): DeconReportMeta[] => {
      const kind = TAB_KINDS[tab];
      return kind === undefined ? [] : activeMetas.filter((m) => m.kind === kind);
    },
    [activeMetas],
  );
  const openReport = useCallback(
    (meta: DeconReportMeta, force = false) => {
      if (jobId === null) return;
      selectedUnitByJobTabRef.current[`${jobId}:${KIND_TABS[meta.kind]}`] = meta.unit;
      void fetchDeconReport(jobId, meta.kind, meta.unit, force).catch(() => {
        showToast(t('decon.output.reportFailed', { message: meta.unit }), 'error');
      });
    },
    [jobId, fetchDeconReport, showToast, t],
  );

  const activeKind = TAB_KINDS[outputTab];
  const activeTabReport =
    reportContent !== null &&
    reportContent.jobId === jobId &&
    (activeKind === undefined || reportContent.kind === activeKind)
      ? reportContent
      : null;

  useEffect(() => {
    if (jobId === null || activeKind === undefined) return;
    if (activeTabReport !== null && reportContentKey === `${activeKind}:${activeTabReport.unit}`) {
      if (selectedUnitByJobTabRef.current[`${jobId}:${outputTab}`] === undefined) {
        selectedUnitByJobTabRef.current[`${jobId}:${outputTab}`] = activeTabReport.unit;
      }
      return;
    }
    if (reportMetasLoadedFor !== jobId || job === null || job.jobId !== jobId) return;
    const metas = activeMetas.filter((m) => m.kind === activeKind);
    if (metas.length === 0) return;
    const savedUnit = selectedUnitByJobTabRef.current[`${jobId}:${outputTab}`];
    const savedMeta = savedUnit !== undefined ? metas.find((m) => m.unit === savedUnit) : undefined;
    const targetMeta = savedMeta ?? (job.status === 'done' ? metas[0] : undefined);
    if (targetMeta === undefined) return;
    const targetKey = `${targetMeta.kind}:${targetMeta.unit}`;
    if (reportContentLoading && reportContentKey === targetKey) return;
    if (reportCache[`${jobId}:${targetKey}`] !== undefined) {
      openReport(targetMeta, false);
      return;
    }
    const autoFetchKey = `${jobId}:${outputTab}:${targetKey}:${targetMeta.updatedAt}`;
    if (autoFetchedRef.current.has(autoFetchKey)) return;
    autoFetchedRef.current.add(autoFetchKey);
    openReport(targetMeta, false);
  }, [
    jobId,
    job,
    outputTab,
    activeKind,
    activeMetas,
    reportMetasLoadedFor,
    activeTabReport,
    reportCache,
    reportContentKey,
    reportContentLoading,
    openReport,
  ]);

  const handleOpenReading = useCallback(() => {
    setOutputTab('reading');
    const first = activeMetas.find((m) => m.kind === 'book_reading');
    if (first !== undefined) openReport(first, true);
    else clearDeconReportContent();
  }, [setOutputTab, activeMetas, openReport, clearDeconReportContent]);

  const styleMetas = tabMetas('style');
  const styleStatsKey = `${jobId ?? ''}:p3b`;
  const styleStatsRows = productsCache[styleStatsKey];
  useEffect(() => {
    if (jobId === null || styleStatsRows !== undefined) return;
    const needForStyle = outputTab === 'style' && styleMetas.length === 0;
    if (!needForStyle && outputTab !== 'chapters' && outputTab !== 'scenes') return;
    void fetchDeconProducts(jobId, { pass: 'p3b' }).catch(() => {});
  }, [jobId, outputTab, styleMetas.length, styleStatsRows, fetchDeconProducts]);
  const deconArcs = useMemo(() => parseDeconArcOptions(styleStatsRows), [styleStatsRows]);
  const skippedUnitSet = useMemo(() => {
    const s = new Set<string>();
    for (const row of activeDetail?.passStates ?? []) {
      if (row.status === 'skipped_error' || row.status === 'failed') s.add(row.unit);
    }
    return s;
  }, [activeDetail?.passStates]);
  const styleStats = useMemo(() => {
    if (styleMetas.length > 0) return null;
    const statsRow = (styleStatsRows ?? []).find((row) => row.unit === 'stats');
    if (statsRow === undefined || !isDeconCanonPayloadLike(statsRow.payload)) return null;
    return isDeconStyleStatsLike(statsRow.payload.styleStats) ? statsRow.payload.styleStats : null;
  }, [styleMetas.length, styleStatsRows]);
  const tabCounts = useMemo(
    () => ({
      reading: tabMetas('reading').length,
      chapters: tabMetas('chapters').length,
      scenes: tabMetas('scenes').length,
      style: styleMetas.length > 0 ? styleMetas.length : styleStats !== null ? 1 : 0,
      canon: canonCountTotal,
    }),
    [tabMetas, styleMetas.length, styleStats, canonCountTotal],
  );
  const reportHtml = useMemo(
    () => (activeTabReport !== null ? renderMarkdown(activeTabReport.contentMd) : null),
    [activeTabReport],
  );

  if (jobId === null) return null;

  return (
    <PanelShell as="div" surface="layer" fill className="decon-jobpanel" data-decon-panel={jobId}>
      <PanelHeader
        className="decon-jobpanel-header"
        titleAs="h3"
        title={materialName}
        subtitle={
          job !== null ? (
            <span className="decon-jobpanel-meta">
              <span className="materials-chip materials-chip--tier">
                {t(deconJobTierBadgeKey(job))}
              </span>
              <span
                className={`materials-badge ${deconStatusBadgeClass(job.status)}`}
                data-decon-status={job.status}
              >
                {t(deconStatusKey(job.status))}
              </span>
              <DeconCostSummary
                cost={
                  liveEvent?.status === 'running' && typeof liveEvent.costTokens === 'number'
                    ? {
                        ...job.cost,
                        totalTokens: Math.max(job.cost.totalTokens, liveEvent.costTokens),
                        calls: Math.max(job.cost.calls, liveEvent.costCalls ?? job.cost.calls),
                      }
                    : job.cost
                }
                verificationFailed={Boolean(job.error)}
                locale={resolvedLocale}
              />
            </span>
          ) : undefined
        }
        extra={
          <span className="decon-jobpanel-actions">
            {job !== null && hasDeconQuerySlice() && (
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="people" />}
                onClick={() => setEntityDrawerOpen(true)}
                data-decon-action="open-entity-drawer"
              >
                {t('decon.entityDrawer.button')}
              </Button>
            )}
            {job !== null && hasDeconExportLocal() && (
              <Menu>
                <MenuTrigger disableButtonEnhancement>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="download" />}
                    disabled={exportingLocal}
                    data-decon-action="export-local-menu"
                  >
                    {t('decon.exportLocal.menu')}
                  </Button>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    <MenuItem onClick={() => void handleExportLocal('markdown_bundle')}>
                      {t('decon.exportLocal.markdown')}
                    </MenuItem>
                    <MenuItem onClick={() => void handleExportLocal('canon_json')}>
                      {t('decon.exportLocal.canonJson')}
                    </MenuItem>
                    <MenuItem onClick={() => void handleExportLocal('full_archive_json')}>
                      {t('decon.exportLocal.fullArchiveJson')}
                    </MenuItem>
                  </MenuList>
                </MenuPopover>
              </Menu>
            )}
            <DeconJobHeaderActions
              job={job}
              actionBusy={actionBusy}
              resumeNextChapter={resumeNextChapter}
              onForceSkipFailed={failedUnit ? () => void handleForceSkip() : undefined}
              chapterText={chapterText}
              onPause={() => job && void runTransition(() => pauseDeconJob(job.jobId))}
              onStart={() => void handleStart()}
              onToggleBudget={() => setBudgetOpen((v) => !v)}
              onCancel={() => job && void runTransition(() => cancelDeconJob(job.jobId))}
              onConfirmRerun={() => void handleConfirmRerun()}
              onDelete={() => void handleDelete()}
              t={t}
            />
          </span>
        }
      />

      <PanelBody className="decon-jobpanel-body" fadeEdges={false}>
        {budgetOpen && job?.status === 'capped' && (
          <div
            className="materials-form materials-form--card decon-budget-bar"
            data-decon-budget-form="true"
          >
            <div className="materials-form-row">
              <label className="materials-form-field decon-budget-field">
                <span className="materials-form-label">{t('decon.budgetPrompt')}</span>
                <Input
                  type="number"
                  size="small"
                  value={budgetInput}
                  onChange={(_e, data) => setBudgetInput(data.value)}
                  input={{ 'data-decon-field': 'resume-budget' } as Record<string, string>}
                />
              </label>
              <Button
                size="small"
                appearance="primary"
                onClick={() => void handleResumeWithBudget()}
                data-decon-action="budget-apply"
              >
                {t('decon.budgetApply')}
              </Button>
            </div>
          </div>
        )}
        {banner !== null && (
          <DeconStatusBanner
            banner={banner}
            job={job}
            liveEvent={liveEvent}
            pendingReview={pendingReview}
            passText={passText}
            unitText={unitText}
            onOpenReading={handleOpenReading}
            t={t}
          />
        )}
        {(detailLoading || activeDetail === null) && detailError === null && (
          <PanelLoading
            className="materials-state"
            rows={4}
            twoLine
            label={t('decon.list.loading')}
          />
        )}
        {detailError !== null && (
          <PanelError
            className="materials-state"
            title={t('decon.list.error', { message: detailError })}
          />
        )}
        {activeDetail !== null && (
          <>
            {banner === 'gate-paused' && pendingReview !== null && (
              <DeconReviewGateCard
                checkpoint={pendingReview.checkpoint}
                activeDetail={activeDetail}
                craftFindings={craftFindings}
                actionBusy={actionBusy}
                onApprove={(checkpoint) => void handleApprove(checkpoint)}
                onOpenEntityDrawer={
                  hasDeconQuerySlice() ? () => setEntityDrawerOpen(true) : undefined
                }
                t={t}
              />
            )}
            <DeconSkippedUnitsCard
              passStates={activeDetail.passStates}
              chapterLabels={chapterLabels}
              actionBusy={actionBusy}
              onRetryAll={() => handleRetrySkipped('all')}
              onRetryUnit={(unit) => handleRetrySkipped([unit])}
              t={t}
            />
            <DeconProgressCard
              job={job}
              passSummaries={passSummaries}
              passesCompleted={passesCompleted}
              currentPassSummary={currentPassSummary}
              currentPassEtaMs={currentPassEtaMs}
              liveEvent={liveEvent}
              donePassesExpanded={donePassesExpanded}
              onToggleDonePassesExpanded={() => setDonePassesExpanded((v) => !v)}
              passText={passText}
              unitText={unitText}
              t={t}
            />
            <DeconOutputReaderView
              job={job}
              outputTab={outputTab}
              onSelectOutputTab={setOutputTab}
              tabCounts={tabCounts}
              tabMetas={tabMetas}
              styleMetas={styleMetas}
              styleStats={styleStats}
              activeTabReport={activeTabReport}
              reportContentKey={reportContentKey}
              reportContentLoading={reportContentLoading}
              reportHtml={reportHtml}
              unitFilter={unitFilter}
              onChangeUnitFilter={setUnitFilter}
              unitStatusFilter={unitStatusFilter}
              onChangeUnitStatusFilter={setUnitStatusFilter}
              unitArcFilter={unitArcFilter}
              onChangeUnitArcFilter={setUnitArcFilter}
              arcs={deconArcs}
              skippedUnits={skippedUnitSet}
              onOpenReport={openReport}
              onAnchorJump={(anchor) =>
                void runDeconAnchorJump({
                  anchor,
                  materialId,
                  currentProject,
                  openFile,
                  showToast,
                  t,
                })
              }
              chapterText={chapterText}
              reportText={reportText}
              kindText={kindText}
              canon={activeDetail.canon}
              canonDomainFilter={canonDomainFilter}
              onSelectCanonDomainFilter={setCanonDomainFilter}
              canonAiView={canonAiView}
              onToggleCanonAiView={() => setCanonAiView((v) => !v)}
              currentProjectName={currentProject?.name ?? null}
              projectPath={currentProject?.path ?? undefined}
              projectId={currentProject?.projectId ?? undefined}
              isSandboxReadOnly={isSandboxReadOnly}
              onExportStyle={() => void handleExportStyle()}
              onQuickStyleOnly={() => {
                if (!materialId || actionBusy || isSandboxReadOnly) return;
                void runTransition(() =>
                  runQuickStyleOnlyJob({
                    materialId,
                    createDeconJob,
                    startDeconJob,
                    showToast,
                    t,
                  }),
                );
              }}
              onPromoteScene={(unit) => {
                if (!job || !currentProject?.path || isSandboxReadOnly || promotingScene) return;
                setPromotingScene(true);
                void runPromoteDeconScene({
                  jobId: job.jobId,
                  unit,
                  projectPath: currentProject.path,
                  onOpenWritingRules: () => useAppStore.getState().setActivePage('writing_rules'),
                  showToast,
                  t,
                }).finally(() => setPromotingScene(false));
              }}
              promotingScene={promotingScene}
              onHandoffOpeningArena={() => {
                if (!job || !currentProject?.path || isSandboxReadOnly || handoffBusy) return;
                setHandoffBusy(true);
                void runHandoffOpeningArena({
                  jobId: job.jobId,
                  projectPath: currentProject.path,
                  projectId: currentProject.projectId ?? undefined,
                  showToast,
                  t,
                }).finally(() => setHandoffBusy(false));
              }}
              handoffBusy={handoffBusy}
              onOpenWritingRules={
                currentProject
                  ? () => useAppStore.getState().setActivePage('writing_rules')
                  : undefined
              }
              craftCount={craftCount}
              materialId={materialId}
              onJumpCraft={() => {
                if (materialId === null) return;
                openCraftForMaterial(materialId);
                navigateToGlobalOrWorkspacePage('craft');
              }}
              savingPack={savingPack}
              onSavePresetPack={() => void handleSavePresetPack()}
              t={t}
            />
          </>
        )}
      </PanelBody>
      <DeconEntityOverrideDrawer
        open={entityDrawerOpen}
        onClose={() => setEntityDrawerOpen(false)}
        jobId={jobId}
        projectPath={currentProject?.path ?? undefined}
        projectId={currentProject?.projectId ?? undefined}
        readOnly={isSandboxReadOnly}
        onMutated={() => {
          if (jobId) void loadDeconJobDetail(jobId, true);
        }}
        t={t}
      />
    </PanelShell>
  );
}
