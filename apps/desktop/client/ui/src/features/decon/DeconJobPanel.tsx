import { DeconCostSummary } from './DeconCostSummary';
/**
 * 拆解会话面板（E10.3b W6，design §8 ③④⑤——右列详情 PanelShell）。
 *
 * 结构（自上而下）：
 * - 固定头行（PanelHeader）：材料名 + 档位 chip + 语义状态徽章 + 实际成本 + 主次分层动作排；
 * - 独立滚动主体（PanelBody）：
 *   · 状态横幅（running / gate-paused / paused / capped / stale / failed / done / cancelled）；
 *   · 人审闸门卡（dictionary / canon / craft）；
 *   · 阶段进度卡（进行中/暂停/失败默认展开；已完成默认折叠为单行摘要条，阶段明细保持挂载可展开，
 *     消除完成态首屏倒挂）；
 *   · 产出阅读五 tab（带条目计数徽标）+ 自适应单栏全书书页 / 双栏章评目录阅读器 + 设定域筛选双列卡片；
 *   · 手艺卡审阅与风格卡导出尾部行动卡。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  parseDeconMaterialRef,
  type DeconReportKind,
  type DeconReportMeta,
  type DeconReportRow,
  type DeconReviewCheckpoint,
  type MaterialDetail,
} from '@closure/shared-contracts';
import { Button, Input } from '../../shared/components/fluent';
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
import { useToastStore } from '../../shared/store/toastStore';
import { renderMarkdown } from '../../shared/utils/markdown';
import { normalizePath } from '../../shared/utils/paths';
import { readFile } from '../../shared/api/filesystem';
import { listCraftCards } from '../../shared/api/craft';
import { copyMaterialPath, getMaterialDetail } from '../../shared/api/materials';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { resolveUiAllowAdult } from '../craft/craftHubNavigation';
import {
  deconBannerKind,
  deconChapterUnitLabel,
  deconPassEtaMs,
  deconPassLabel,
  deconPendingReview,
  deconReportUnitLabel,
  deconResumeNextChapter,
  deconStatusBadgeClass,
  deconStatusKey,
  deconTierLabelKey,
  deconUnitLabel,
  isDeconCanonPayloadLike,
  isDeconFindingsLike,
  isDeconStylePayloadLike,
  isDeconStyleStatsLike,
  summarizeDeconPassStates,
  type DeconUnitLabel,
} from './deconView';
import {
  DeconJobHeaderActions,
  DeconProgressCard,
  DeconReviewGateCard,
  DeconStatusBanner,
  type DeconCraftFindingGroup,
} from './DeconGateAndProgressView';
import { DeconOutputReaderView } from './DeconOutputReaderView';

const EMPTY_REPORT_CACHE: Record<string, DeconReportRow> = {};

/** 产出 tab × 报告 kind 映射（canon tab 走 detail.canon 非 report 面）。 */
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
  const setActivePage = useAppStore((s) => s.setActivePage);
  const jobId = useAppStore((s) => s.deconSelectedJobId);
  const detail = useAppStore((s) => s.deconDetail);
  const detailLoading = useAppStore((s) => s.deconDetailLoading);
  const detailError = useAppStore((s) => s.deconDetailError);
  const loadDeconJobDetail = useAppStore((s) => s.loadDeconJobDetail);
  const loadDeconReportMetas = useAppStore((s) => s.loadDeconReportMetas);
  const progressMap = useAppStore((s) => s.deconProgress);
  const startDeconJob = useAppStore((s) => s.startDeconJob);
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
  const [donePassesExpanded, setDonePassesExpanded] = useState(false);

  /** 按 `${jobId}:${tab}` 记住各会话各阅读 tab 当前选中的 unit（切 tab / 切卡往返恢复记忆）。 */
  const selectedUnitByJobTabRef = useRef<Record<string, string>>({});
  /** 防回包为 null 时在同一 `(jobId, tab, kind:unit, updatedAt)` 上重复发起自动 IPC 请求。 */
  const autoFetchedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setDonePassesExpanded(false);
    setBudgetOpen(false);
    setUnitFilter('');
    setCanonDomainFilter('all');
  }, [jobId]);

  useEffect(() => {
    setUnitFilter('');
  }, [outputTab]);

  // 详情/报告 meta 装载（selectDeconJob 主路径之外的自取数兜底）。
  useEffect(() => {
    if (jobId === null) return;
    void loadDeconJobDetail(jobId, false);
    void loadDeconReportMetas(jobId, false);
  }, [jobId, loadDeconJobDetail, loadDeconReportMetas]);

  // 仅当 detail 归属当前选中的 jobId 时消费，杜绝切卡瞬间渲染旧卡状态。
  const activeDetail = detail !== null && detail.job.jobId === jobId ? detail : null;
  const job = activeDetail?.job ?? null;
  const reviews = activeDetail?.reviews ?? [];
  const banner = job !== null ? deconBannerKind(job, reviews) : null;
  const pendingReview = deconPendingReview(reviews);
  const liveEvent = jobId !== null ? progressMap[jobId] : undefined;

  const materialId =
    job !== null ? (parseDeconMaterialRef(job.materialRef)?.materialId ?? null) : null;
  const materialName =
    materialId !== null ? (materialNames[materialId] ?? `${materialId.slice(0, 8)}…`) : '';

  // ── craft 闸门 findings：p4:* products ──
  const gateProductsKey = `${jobId ?? ''}:p4`;
  const gateProducts = productsCache[gateProductsKey];
  useEffect(() => {
    if (jobId === null || pendingReview?.checkpoint !== 'craft') return;
    if (gateProducts !== undefined) return;
    void fetchDeconProducts(jobId, { passStem: 'p4' }).catch(() => {
      // 拉取失败闸门卡呈空态——确认按钮仍在（服务端数据为准）。
    });
  }, [jobId, pendingReview?.checkpoint, gateProducts, fetchDeconProducts]);

  const craftFindings = useMemo(() => {
    const rows = gateProducts ?? [];
    const byDim = new Map<string, DeconCraftFindingGroup>();
    for (const row of rows) {
      if (!row.pass.startsWith('p4:') || row.pass === 'p4:style') continue;
      if (!isDeconFindingsLike(row.payload)) continue;
      const dim = row.pass.slice(3);
      const group = byDim.get(dim) ?? { dim, findings: [] };
      group.findings.push(...row.payload.findings);
      byDim.set(dim, group);
    }
    return [...byDim.values()];
  }, [gateProducts]);

  // ── 手艺卡跳转区：job done 后查本书材料的手艺卡数 ──
  const [craftCount, setCraftCount] = useState<number | null>(null);
  useEffect(() => {
    if (job?.status !== 'done' || materialId === null) {
      setCraftCount(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const cards = await listCraftCards({ materialId });
        if (!cancelled) setCraftCount(cards.length);
      } catch {
        if (!cancelled) setCraftCount(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [job?.status, materialId]);

  // ── 动作 ──
  const runTransition = async (
    fn: () => Promise<{ ok: boolean; message?: string; error?: string }>,
  ) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const result = await fn();
      if (!result.ok) {
        showToast(
          t('decon.toast.transitionFailed', { message: result.message ?? result.error ?? '' }),
          'error',
        );
      }
    } catch (err) {
      showToast(
        t('decon.toast.transitionFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleDelete = async () => {
    if (job === null) return;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('decon.deleteConfirmTitle'),
      message: t('decon.deleteConfirmMessage'),
      confirmLabel: t('decon.deleteConfirmLabel'),
      variant: 'danger',
    });
    if (!confirmed) return;
    await runTransition(async () => {
      const result = await deleteDeconJob(job.jobId);
      if (result.ok) showToast(t('decon.toast.deleted'), 'success');
      else
        showToast(
          t('decon.toast.deleteFailed', { message: result.message ?? result.error }),
          'error',
        );
      return result;
    });
  };

  const handleApprove = async (checkpoint: DeconReviewCheckpoint) => {
    if (job === null || actionBusy) return;
    setActionBusy(true);
    try {
      const result = await approveDeconReview(job.jobId, checkpoint);
      if (result.ok) {
        showToast(t('decon.toast.gateApproved'), 'success');
      } else {
        showToast(t('decon.toast.gateApproveFailed', { message: result.message }), 'error');
      }
    } catch (err) {
      showToast(
        t('decon.toast.gateApproveFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleResumeWithBudget = async () => {
    if (job === null) return;
    const parsed = Number(budgetInput.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    setBudgetOpen(false);
    await runTransition(() => startDeconJob(job.jobId, { totalTokens: Math.round(parsed) }));
  };

  const handleConfirmRerun = async () => {
    if (job === null) return;
    setActionBusy(true);
    try {
      const result = await confirmRerunDecon(job.jobId);
      if (result.ok) {
        showToast(t('decon.toast.confirmRerunStarted'), 'success');
      } else {
        showToast(t('decon.toast.confirmRerunFailed', { message: result.message }), 'error');
      }
    } catch (err) {
      showToast(
        t('decon.toast.confirmRerunFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleStart = async () => {
    if (job === null) return;
    await runTransition(async () => {
      const result = await startDeconJob(job.jobId);
      if (result.ok)
        showToast(result.noop ? t('decon.toast.startNoop') : t('decon.toast.started'), 'success');
      return result;
    });
  };

  const handleExportStyle = async () => {
    const projectId = currentProject?.projectId;
    if (job === null || projectId === undefined || projectId === null) return;
    try {
      const rows = await fetchDeconProducts(job.jobId, { pass: 'p4:style' });
      const styleRow = rows.find((r) => r.unit === 'all');
      if (styleRow === undefined || !isDeconStylePayloadLike(styleRow.payload)) {
        showToast(
          t('decon.output.styleExportFailed', { message: t('decon.output.styleEmpty') }),
          'warning',
        );
        return;
      }
      const sections = Object.keys(styleRow.payload.sections);
      const confirmed = await useConfirmStore.getState().requestConfirm({
        title: t('decon.output.styleExportConfirmTitle'),
        message: `${t('decon.output.styleExportConfirmBody', { count: sections.length })}\n${sections.join('、')}`,
        confirmLabel: t('decon.output.styleExport'),
      });
      if (!confirmed) return;
      const result = await exportDeconStyle(job.jobId, projectId);
      if (result.ok) {
        showToast(
          t('decon.output.styleExportDone', { count: result.writtenSections.length }),
          'success',
        );
      } else {
        showToast(
          t('decon.output.styleExportFailed', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      showToast(
        t('decon.output.styleExportFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    }
  };

  const [savingPack, setSavingPack] = useState(false);

  const handleSavePresetPack = async () => {
    if (job === null || activeDetail === null || savingPack) return;
    setSavingPack(true);
    try {
      const styleRows = await fetchDeconProducts(job.jobId, { pass: 'p4:style' }).catch(() => []);
      const styleRow = styleRows.find((r) => r.unit === 'all');
      const styleSections =
        styleRow !== undefined && isDeconStylePayloadLike(styleRow.payload)
          ? styleRow.payload.sections
          : null;
      const styleStatsRow = styleRows.find((r) => r.unit === 'stats');
      const styleStats =
        styleStatsRow !== undefined && isDeconStyleStatsLike(styleStatsRow.payload)
          ? styleStatsRow.payload
          : null;

      const safeBookName = materialName || job.jobId;
      const tierLabel = t(deconTierLabelKey(job.tier));
      const dims = Array.isArray(job.dimensions) ? job.dimensions : [];
      const canonEntries = activeDetail.canon ?? [];
      const canonByDomain: Record<string, number> = {};
      for (const entry of canonEntries) {
        canonByDomain[entry.domain] = (canonByDomain[entry.domain] ?? 0) + 1;
      }
      const allowAdult = resolveUiAllowAdult(currentProject, projectWritingRulesByPath);
      const packName = t('decon.output.savePackDefaultName', { name: safeBookName });
      const description = t('decon.output.savePackDesc', {
        name: safeBookName,
        tier: tierLabel,
        dims: dims.length,
        canon: canonEntries.length,
      });
      const res = await presetHubApi.savePack({
        kind: 'decon_bundle',
        name: packName,
        description,
        genreTags: [],
        ratingScope: allowAdult ? 'adult_only' : 'general',
        sourceProjectName: currentProject?.name ?? safeBookName,
        payload: {
          bundleOrigin: 'decon_bundle',
          deconJobId: job.jobId,
          materialRef: job.materialRef,
          materialName: safeBookName,
          tier: job.tier,
          dimensions: dims,
          canonCount: canonEntries.length,
          canonByDomain,
          craftCardCount: craftCount ?? 0,
          reportKinds: [...new Set((reportMetas ?? []).map((m) => m.kind))],
          styleSections,
          styleStats,
        },
      });
      if (res.ok) {
        showToast(t('decon.output.savePackDone', { name: res.pack?.name ?? packName }), 'success');
      } else {
        showToast(t('decon.output.savePackFailed', { message: res.error ?? '' }), 'error');
      }
    } catch (err) {
      showToast(
        t('decon.output.savePackFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      setSavingPack(false);
    }
  };

  // ── pass 进度聚合 ──
  const passSummaries = useMemo(
    () => (activeDetail !== null ? summarizeDeconPassStates(activeDetail.passStates) : []),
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

  const passText = (pass: string): string => {
    const label = deconPassLabel(pass);
    return [t(label.stemKey), ...label.suffixKeys.map((k) => t(k))].join('·');
  };

  const chapterLabels = activeDetail?.chapterLabels;

  const chapterText = (chapterIndex: number): string => {
    const label = deconChapterUnitLabel(chapterIndex, chapterLabels);
    return 'literal' in label
      ? label.literal
      : label.index !== undefined
        ? t(label.key, { index: label.index })
        : t(label.key);
  };

  const unitLabelText = (parsed: DeconUnitLabel): string =>
    'literal' in parsed
      ? parsed.literal
      : parsed.index !== undefined
        ? t(parsed.key, { index: parsed.index })
        : t(parsed.key);

  const unitText = (unit: string): string => {
    const parsed = deconUnitLabel(unit, chapterLabels);
    if (parsed === null) return unit;
    return unitLabelText(parsed);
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
      if (kind === undefined) return [];
      return activeMetas.filter((m) => m.kind === kind);
    },
    [activeMetas],
  );

  const openReport = useCallback(
    (meta: DeconReportMeta, force = false) => {
      if (jobId === null) return;
      const tabSlot = KIND_TABS[meta.kind];
      selectedUnitByJobTabRef.current[`${jobId}:${tabSlot}`] = meta.unit;
      void fetchDeconReport(jobId, meta.kind, meta.unit, force).catch(() => {
        showToast(t('decon.output.reportFailed', { message: meta.unit }), 'error');
      });
    },
    [jobId, fetchDeconReport, showToast, t],
  );

  // 当前 tab 的有效报告正文：校验 jobId 与 kind 一致，避免切 tab / 切卡时清空缓存或闪现异类内容。
  const activeKind = TAB_KINDS[outputTab];
  const activeTabReport =
    reportContent !== null &&
    reportContent.jobId === jobId &&
    (activeKind === undefined || reportContent.kind === activeKind)
      ? reportContent
      : null;

  // ── 统一 tab / 会话卡往返恢复与已完成会话首报告自动展示 ──
  useEffect(() => {
    if (jobId === null || activeKind === undefined) return;

    // 若当前 store 已持有本 (jobId, activeKind) 的有效报告（含测试直接预植态），同步记入槽位并保持不重拉。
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

    const cacheKey = `${jobId}:${targetKey}`;
    if (reportCache[cacheKey] !== undefined) {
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

  // ── U34：完成横幅「打开读法」——显式动作传 force=true 强刷首份书级读法 ──
  const handleOpenReading = useCallback(() => {
    setOutputTab('reading');
    const first = activeMetas.find((m) => m.kind === 'book_reading');
    if (first !== undefined) {
      openReport(first, true);
    } else {
      clearDeconReportContent();
    }
  }, [setOutputTab, activeMetas, openReport, clearDeconReportContent]);

  // ── F18：风格 tab 无 style_report 时回落 p3b stats 行摘要 ──
  const styleMetas = tabMetas('style');
  const styleStatsKey = `${jobId ?? ''}:p3b`;
  const styleStatsRows = productsCache[styleStatsKey];
  useEffect(() => {
    if (jobId === null || outputTab !== 'style') return;
    if (styleMetas.length > 0 || styleStatsRows !== undefined) return;
    void fetchDeconProducts(jobId, { pass: 'p3b' }).catch(() => {
      // 拉取失败回落 styleEmpty 空态。
    });
  }, [jobId, outputTab, styleMetas.length, styleStatsRows, fetchDeconProducts]);

  const styleStats = useMemo(() => {
    if (styleMetas.length > 0) return null;
    const statsRow = (styleStatsRows ?? []).find((row) => row.unit === 'stats');
    if (statsRow === undefined) return null;
    if (!isDeconCanonPayloadLike(statsRow.payload)) return null;
    return isDeconStyleStatsLike(statsRow.payload.styleStats) ? statsRow.payload.styleStats : null;
  }, [styleMetas.length, styleStatsRows]);

  const tabCounts = useMemo(
    () => ({
      reading: tabMetas('reading').length,
      chapters: tabMetas('chapters').length,
      scenes: tabMetas('scenes').length,
      style: styleMetas.length > 0 ? styleMetas.length : styleStats !== null ? 1 : 0,
      canon: activeDetail?.canon.length ?? 0,
    }),
    [tabMetas, styleMetas.length, styleStats, activeDetail?.canon.length],
  );

  const reportHtml = useMemo(
    () => (activeTabReport !== null ? renderMarkdown(activeTabReport.contentMd) : null),
    [activeTabReport],
  );

  // ── F8 锚点来源跳转 ──
  const handleAnchorJump = async (anchor: DeconReportRow['anchors'][number]) => {
    if (materialId === null) {
      showToast(t('decon.output.anchorMissing'), 'warning');
      return;
    }
    let matDetail: MaterialDetail | null = null;
    try {
      matDetail = await getMaterialDetail(materialId);
    } catch {
      matDetail = null;
    }
    const abs = matDetail?.derivedAbsPath ?? null;
    if (abs === null) {
      showToast(t('decon.output.anchorMissing'), 'warning');
      return;
    }
    const quote = (anchor as { quote?: unknown }).quote;
    const quoteText = typeof quote === 'string' && quote.length > 0 ? quote : undefined;
    if (matDetail !== null && matDetail.material.scope === 'project' && currentProject !== null) {
      try {
        const content = await readFile(abs);
        if (content === null) {
          showToast(t('decon.output.anchorMissing'), 'warning');
          return;
        }
        const normalized = normalizePath(abs);
        openFile(normalized, normalized.split('/').pop() ?? 'material.md', content, {
          reveal: { line: 1, ...(quoteText !== undefined ? { text: quoteText } : {}) },
        });
        showToast(
          t('decon.output.anchorOpened', { para: `${anchor.paraStart}–${anchor.paraEnd}` }),
          'success',
        );
      } catch {
        showToast(t('decon.output.anchorOpenFailed'), 'error');
      }
      return;
    }
    const copied = await copyMaterialPath(abs);
    if (copied) {
      showToast(t('decon.output.anchorPathCopied', { path: abs }), 'info');
    } else {
      showToast(t('decon.output.anchorOpenFailed'), 'error');
    }
  };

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
                {t(deconTierLabelKey(job.tier))}
              </span>
              <span
                className={`materials-badge ${deconStatusBadgeClass(job.status)}`}
                data-decon-status={job.status}
              >
                {t(deconStatusKey(job.status))}
              </span>
              <DeconCostSummary
                cost={job.cost}
                verificationFailed={Boolean(job.error)}
                locale={resolvedLocale}
              />
            </span>
          ) : undefined
        }
        extra={
          <DeconJobHeaderActions
            job={job}
            actionBusy={actionBusy}
            resumeNextChapter={resumeNextChapter}
            chapterText={chapterText}
            onPause={() => {
              if (job) void runTransition(() => pauseDeconJob(job.jobId));
            }}
            onStart={() => {
              void handleStart();
            }}
            onToggleBudget={() => setBudgetOpen((v) => !v)}
            onCancel={() => {
              if (job) void runTransition(() => cancelDeconJob(job.jobId));
            }}
            onConfirmRerun={() => {
              void handleConfirmRerun();
            }}
            onDelete={() => {
              void handleDelete();
            }}
            t={t}
          />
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
                onClick={() => {
                  void handleResumeWithBudget();
                }}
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
                onApprove={(checkpoint) => {
                  void handleApprove(checkpoint);
                }}
                t={t}
              />
            )}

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
              onOpenReport={openReport}
              onAnchorJump={(anchor) => {
                void handleAnchorJump(anchor);
              }}
              chapterText={chapterText}
              reportText={reportText}
              kindText={kindText}
              canon={activeDetail.canon}
              canonDomainFilter={canonDomainFilter}
              onSelectCanonDomainFilter={setCanonDomainFilter}
              canonAiView={canonAiView}
              onToggleCanonAiView={() => setCanonAiView((v) => !v)}
              currentProjectName={currentProject?.name ?? null}
              onExportStyle={() => {
                void handleExportStyle();
              }}
              craftCount={craftCount}
              materialId={materialId}
              onJumpCraft={() => {
                if (materialId === null) return;
                openCraftForMaterial(materialId);
                setActivePage('craft');
              }}
              savingPack={savingPack}
              onSavePresetPack={() => {
                void handleSavePresetPack();
              }}
              t={t}
            />
          </>
        )}
      </PanelBody>
    </PanelShell>
  );
}
