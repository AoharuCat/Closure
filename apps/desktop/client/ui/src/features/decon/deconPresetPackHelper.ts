import type { DeconJob, DeconProductRow, DeconReportMeta } from '@closure/shared-contracts';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { resolveUiAllowAdult } from '../craft/craftHubNavigation';
import type { DeconDetailData, DeconTranslateFn } from './DeconCanonBrowserView';
import { deconTierLabelKey, isDeconStylePayloadLike, isDeconStyleStatsLike } from './deconView';

export async function saveDeconPresetPack(params: {
  job: DeconJob;
  activeDetail: DeconDetailData;
  materialName: string;
  craftCount: number | null;
  reportMetas: readonly DeconReportMeta[];
  currentProject:
    | (NonNullable<Parameters<typeof resolveUiAllowAdult>[0]> & { name?: string })
    | null;
  projectWritingRulesByPath: Parameters<typeof resolveUiAllowAdult>[1];
  fetchDeconProducts: (jobId: string, filter?: { pass?: string }) => Promise<DeconProductRow[]>;
  showToast: (message: string, level: 'success' | 'error' | 'warning' | 'info') => void;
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
  }
}
