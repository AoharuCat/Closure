import type {
  DeconDeleteResult,
  DeconJob,
  DeconJobDetail,
  DeconListInput,
  DeconProgressEvent,
  DeconTransitionResult,
} from '@closure/shared-contracts';
import { bindDesktop, getDesktopNamespace, hasDesktopMethod } from './callDesktop';

const UNAVAILABLE = 'desktop bridge unavailable';
const deconPause = bindDesktop('decon', 'deconPause', UNAVAILABLE);
const deconCancel = bindDesktop('decon', 'deconCancel', UNAVAILABLE);
const deconDelete = bindDesktop('decon', 'deconDelete', UNAVAILABLE);
const deconGet = bindDesktop('decon', 'deconGet', UNAVAILABLE);
const deconList = bindDesktop('decon', 'deconList', UNAVAILABLE);

export const createDecon = bindDesktop('decon', 'deconCreate', UNAVAILABLE);
export const startDecon = bindDesktop('decon', 'deconStart', UNAVAILABLE);
export const pauseDecon = (jobId: string): Promise<DeconTransitionResult> => deconPause({ jobId });
export const cancelDecon = (jobId: string): Promise<DeconTransitionResult> =>
  deconCancel({ jobId });
export const deleteDecon = (jobId: string): Promise<DeconDeleteResult> => deconDelete({ jobId });
export const getDecon = (
  jobId: string,
  view?: 'summary' | 'full',
): Promise<DeconJobDetail | null> => deconGet(view ? { jobId, view } : { jobId });
export const listDeconJobs = (input: DeconListInput = {}): Promise<DeconJob[]> => deconList(input);
export const approveDeconReview = bindDesktop('decon', 'deconApproveReview', UNAVAILABLE);
export const confirmRerunDecon = bindDesktop('decon', 'deconConfirmRerun', UNAVAILABLE);
export const fetchDeconProducts = bindDesktop('decon', 'deconProducts', UNAVAILABLE);
export const fetchDeconReports = bindDesktop('decon', 'deconReports', UNAVAILABLE);
export const exportDeconStyle = bindDesktop('decon', 'deconExportStyle', UNAVAILABLE);
export const deconQuerySlice = bindDesktop('decon', 'deconQuerySlice', UNAVAILABLE);
export const deconMutateEntityOverride = bindDesktop(
  'decon',
  'deconMutateEntityOverride',
  UNAVAILABLE,
);
export const deconExportLocal = bindDesktop('decon', 'deconExportLocal', UNAVAILABLE);
export const deconExportPlotRuler = bindDesktop('decon', 'deconExportPlotRuler', UNAVAILABLE);

export const hasDeconQuerySlice = (): boolean => hasDesktopMethod('decon', 'deconQuerySlice');
export const hasDeconMutateEntityOverride = (): boolean =>
  hasDesktopMethod('decon', 'deconMutateEntityOverride');
export const hasDeconExportLocal = (): boolean => hasDesktopMethod('decon', 'deconExportLocal');
export const hasDeconExportPlotRuler = (): boolean =>
  hasDesktopMethod('decon', 'deconExportPlotRuler');

export function subscribeDeconProgress(
  callback: (event: DeconProgressEvent) => void,
): (() => void) | null {
  const fn = getDesktopNamespace('decon')?.onDeconProgress;
  if (typeof fn !== 'function') return null;
  try {
    return fn(callback);
  } catch {
    return null;
  }
}
