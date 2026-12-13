import type {
  DeconDeleteResult,
  DeconJob,
  DeconJobDetail,
  DeconListInput,
  DeconProgressEvent,
  DeconTransitionResult,
} from '@closure/shared-contracts';
import { bindDesktop, getDesktopNamespace } from './callDesktop';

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
export const getDecon = (jobId: string): Promise<DeconJobDetail | null> => deconGet({ jobId });
export const listDeconJobs = (input: DeconListInput = {}): Promise<DeconJob[]> => deconList(input);
export const approveDeconReview = bindDesktop('decon', 'deconApproveReview', UNAVAILABLE);
export const confirmRerunDecon = bindDesktop('decon', 'deconConfirmRerun', UNAVAILABLE);
export const fetchDeconProducts = bindDesktop('decon', 'deconProducts', UNAVAILABLE);
export const fetchDeconReports = bindDesktop('decon', 'deconReports', UNAVAILABLE);
export const exportDeconStyle = bindDesktop('decon', 'deconExportStyle', UNAVAILABLE);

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
