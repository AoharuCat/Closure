import {
  DECON_STYLE_EXEMPLARS_DIM,
  DEFAULT_DECON_SCOPE,
  type DeconCreateInput,
  type DeconCreateResult,
  type DeconExportLocalFormat,
  type DeconJob,
  type DeconProductRow,
  type DeconReportMeta,
  type DeconReportRow,
  type DeconStartResult,
  type MaterialDetail,
} from '@closure/shared-contracts';
import {
  deconExportLocal,
  deconExportPlotRuler,
  deconQuerySlice,
  hasDeconExportLocal,
  hasDeconExportPlotRuler,
  hasDeconQuerySlice,
} from '../../shared/api/decon';
import { readFile } from '../../shared/api/filesystem';
import { copyMaterialPath, getMaterialDetail } from '../../shared/api/materials';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { mutateStyleExemplars } from '../../shared/api/styleExemplarsApi';
import type { ToastLevel } from '../../shared/store/toastStore';
import { normalizePath } from '../../shared/utils/paths';
import { resolveUiAllowAdult } from '../craft/craftHubNavigation';
import { useCocreationModalStore } from '../cocreation/cocreationModalStore';
import type { DeconDetailData, DeconTranslateFn } from './DeconCanonBrowserView';
import { deconTierLabelKey, isDeconStylePayloadLike, isDeconStyleStatsLike } from './deconView';
import { useConfirmStore } from '../../shared/store/confirmStore';
import type { DeconExportStyleResult } from '@closure/shared-contracts';

export async function runExportDeconStyle(params: {
  jobId: string;
  projectId: string | undefined | null;
  fetchDeconProducts: (jobId: string, filter?: { pass?: string }) => Promise<DeconProductRow[]>;
  exportDeconStyle: (jobId: string, projectId: string) => Promise<DeconExportStyleResult>;
  showToast: ShowToastFn;
  t: DeconTranslateFn;
}): Promise<void> {
  const { jobId, projectId, fetchDeconProducts, exportDeconStyle, showToast, t } = params;
  if (projectId == null) return;
  try {
    const rows = await fetchDeconProducts(jobId, { pass: 'p4:style' });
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
    const result = await exportDeconStyle(jobId, projectId);
    showToast(
      result.ok
        ? t('decon.output.styleExportDone', { count: result.writtenSections.length })
        : t('decon.output.styleExportFailed', { message: result.message ?? result.error }),
      result.ok ? 'success' : 'error',
    );
  } catch (err) {
    showToast(
      t('decon.output.styleExportFailed', {
        message: err instanceof Error ? err.message : String(err),
      }),
      'error',
    );
  }
}

type ShowToastFn = (
  message: string,
  level?: ToastLevel,
  duration?: number,
  action?: { label: string; onClick: () => void },
) => void;

type ProjectRef =
  | (NonNullable<Parameters<typeof resolveUiAllowAdult>[0]> & { name?: string })
  | null;

export async function runDeconAnchorJump(params: {
  anchor: DeconReportRow['anchors'][number];
  materialId: string | null;
  currentProject: { path?: string } | null;
  openFile: (
    path: string,
    name: string,
    content: string,
    opts?: { reveal?: { line: number; text?: string } },
  ) => void;
  showToast: ShowToastFn;
  t: DeconTranslateFn;
}): Promise<void> {
  const { anchor, materialId, currentProject, openFile, showToast, t } = params;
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
  if (matDetail?.material.scope === 'project' && currentProject !== null) {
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
  showToast(
    copied ? t('decon.output.anchorPathCopied', { path: abs }) : t('decon.output.anchorOpenFailed'),
    copied ? 'info' : 'error',
  );
}

export async function runSaveDeconPresetPack(params: {
  job: DeconJob;
  activeDetail: DeconDetailData;
  materialName: string;
  craftCount: number | null;
  reportMetas: readonly DeconReportMeta[];
  currentProject: ProjectRef;
  projectWritingRulesByPath: Parameters<typeof resolveUiAllowAdult>[1];
  fetchDeconProducts: (jobId: string, filter?: { pass?: string }) => Promise<DeconProductRow[]>;
  showToast: ShowToastFn;
  t: DeconTranslateFn;
}): Promise<void> {
  const {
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
  } = params;
  const allowAdult = resolveUiAllowAdult(currentProject, projectWritingRulesByPath);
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
  let plotRulerProfile: Record<string, unknown> | null = null;
  if (hasDeconExportPlotRuler()) {
    try {
      const pr = await deconExportPlotRuler({
        jobId: job.jobId,
        ...(currentProject?.path ? { projectDir: currentProject.path } : {}),
        allowAdult,
      });
      if (pr.ok) plotRulerProfile = pr.profile as Record<string, unknown>;
    } catch {
      plotRulerProfile = null;
    }
  }
  const safeBookName = materialName || job.jobId;
  const dims = Array.isArray(job.dimensions) ? job.dimensions : [];
  const canonEntries = activeDetail.canon ?? [];
  const canonByDomain: Record<string, number> = {};
  if (canonEntries.length > 0) {
    for (const e of canonEntries) canonByDomain[e.domain] = (canonByDomain[e.domain] ?? 0) + 1;
  } else if (activeDetail.summary?.canonCountsByDomain) {
    Object.assign(canonByDomain, activeDetail.summary.canonCountsByDomain);
  }
  const canonCount =
    canonEntries.length > 0
      ? canonEntries.length
      : Object.values(canonByDomain).reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
  const packName = t('decon.output.savePackDefaultName', { name: safeBookName });
  try {
    const res = await presetHubApi.savePack({
      kind: 'decon_bundle',
      name: packName,
      description: t('decon.output.savePackDesc', {
        name: safeBookName,
        tier: t(deconTierLabelKey(job.tier)),
        dims: dims.length,
        canon: canonCount,
      }),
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
        canonCount,
        canonByDomain,
        craftCardCount: craftCount ?? 0,
        reportKinds: [...new Set((reportMetas ?? []).map((m) => m.kind))],
        styleSections,
        styleStats,
        ...(plotRulerProfile !== null ? { plotRulerProfile } : {}),
      },
    });
    showToast(
      res.ok
        ? t('decon.output.savePackDone', { name: res.pack?.name ?? packName })
        : t('decon.output.savePackFailed', { message: res.error ?? '' }),
      res.ok ? 'success' : 'error',
    );
  } catch (err) {
    showToast(
      t('decon.output.savePackFailed', {
        message: err instanceof Error ? err.message : String(err),
      }),
      'error',
    );
  }
}

export async function runExportDeconLocal(params: {
  jobId: string;
  format: DeconExportLocalFormat;
  projectPath?: string;
  projectId?: string;
  showToast: ShowToastFn;
  t: DeconTranslateFn;
}): Promise<void> {
  const { jobId, format, projectPath, projectId, showToast, t } = params;
  if (!hasDeconExportLocal()) return;
  try {
    const res = await deconExportLocal({
      jobId,
      format,
      ...(projectPath ? { projectPath } : {}),
      ...(projectId ? { projectId } : {}),
    });
    if (!res.ok) {
      showToast(t('decon.exportLocal.failed', { message: res.message || res.error }), 'error');
    } else if (res.outcome === 'saved') {
      showToast(t('decon.exportLocal.saved'), 'success');
    }
  } catch (err) {
    showToast(
      t('decon.exportLocal.failed', { message: err instanceof Error ? err.message : String(err) }),
      'error',
    );
  }
}

export async function runPromoteDeconScene(params: {
  jobId: string;
  unit: string;
  projectPath: string;
  onOpenWritingRules: () => void;
  showToast: ShowToastFn;
  t: DeconTranslateFn;
}): Promise<void> {
  const { jobId, unit, projectPath, onOpenWritingRules, showToast, t } = params;
  const res = await mutateStyleExemplars({
    action: 'promote_decon_scene',
    jobId,
    unit,
    projectPath,
  });
  if (res.ok) {
    showToast(t('decon.scene.promoteDone'), 'success', undefined, {
      label: t('decon.style.openWritingRules'),
      onClick: onOpenWritingRules,
    });
  } else {
    showToast(t('decon.scene.promoteFailed', { message: res.error ?? '' }), 'error');
  }
}

export async function runHandoffOpeningArena(params: {
  jobId: string;
  projectPath: string;
  projectId?: string;
  showToast: ShowToastFn;
  t: DeconTranslateFn;
}): Promise<void> {
  const { jobId, projectPath, projectId, showToast, t } = params;
  if (!hasDeconQuerySlice()) return;
  try {
    const res = await deconQuerySlice({
      jobId,
      slice: 'opening_reference',
      targetProjectPath: projectPath,
      projectPath,
      ...(projectId ? { projectId } : {}),
    });
    if (res.ok && res.slice === 'opening_reference') {
      useCocreationModalStore.getState().openDrawModal({
        mode: 'opening',
        projectPath,
        openingReference: {
          sourceLabel: res.sourceLabel,
          sanitizedSummary: res.sanitizedSummary,
          antiClicheHints: res.antiClicheHints,
        },
      });
    } else if (!res.ok) {
      showToast(res.message || t('decon.openingRef.failed'), 'error');
    }
  } catch {
    showToast(t('decon.openingRef.failed'), 'error');
  }
}

export async function runQuickStyleOnlyJob(params: {
  materialId: string;
  createDeconJob: (input: DeconCreateInput) => Promise<DeconCreateResult>;
  startDeconJob: (jobId: string) => Promise<DeconStartResult>;
  showToast: ShowToastFn;
  t: DeconTranslateFn;
}): Promise<{ ok: boolean; message?: string; error?: string }> {
  const { materialId, createDeconJob, startDeconJob, showToast, t } = params;
  const created = await createDeconJob({
    materialId,
    tier: 'coarse',
    dimensions: [DECON_STYLE_EXEMPLARS_DIM],
    reviewCheckpoints: false,
    scope: DEFAULT_DECON_SCOPE,
  });
  if (!created.ok) return created;
  const started = await startDeconJob(created.job.jobId);
  if (started.ok) showToast(t('decon.toast.started'), 'success');
  return started;
}

export function resolveDeconSummaryView(
  activeDetail: DeconDetailData | null,
  summarizePassStates: (states: DeconDetailData['passStates']) => Array<{
    pass: string;
    total: number;
    done: number;
    running: number;
    failed: number;
    capped: number;
    pending: number;
    skipped_error: number;
  }>,
) {
  if (!activeDetail) return { passSummaries: [], canonCount: 0 };
  const { summary } = activeDetail;
  const passSummaries =
    summary !== undefined
      ? summary.passSummaries.map((s) => ({
          pass: s.pass,
          total: s.total,
          done: s.done,
          running: s.running,
          failed: s.failed,
          capped: s.capped,
          pending: s.pending,
          skipped_error: s.skippedError,
        }))
      : summarizePassStates(activeDetail.passStates);
  const canonCount =
    summary !== undefined
      ? Object.values(summary.canonCountsByDomain ?? {}).reduce(
          (sum, n) => sum + (Number.isFinite(n) ? n : 0),
          0,
        )
      : activeDetail.canon.length;
  return { passSummaries, canonCount };
}
