import {
  MANAGED_LOCAL_DECISION_KEY_ID,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  RECOMMENDED_LOCAL_DECISION_QUANT,
  localLlamaActionResultSchema,
  localLlamaDownloadProgressSchema,
  localLlamaResourceStatusSchema,
  type LocalLlamaActionResult,
  type LocalLlamaBindOptions,
  type LocalLlamaDownloadProgress,
  type LocalLlamaResourceStatus,
  type LocalLlamaResourcesDesktopApi,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

export function createDefaultLocalLlamaStatus(): LocalLlamaResourceStatus {
  return {
    state: 'missing',
    modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    displayName: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
    quantization: RECOMMENDED_LOCAL_DECISION_QUANT,
    keyId: MANAGED_LOCAL_DECISION_KEY_ID,
    serverAvailable: null,
    weightsPresent: false,
    operationId: null,
    boundAsDefaultDecision: false,
    boundAsClassifier: false,
    boundAsEvaluator: false,
  };
}

function resolveBridge(): LocalLlamaResourcesDesktopApi | undefined {
  if (typeof window === 'undefined') return undefined;
  const ml = getDesktopNamespace('localMl');
  if (ml && typeof ml.llamaGetStatus === 'function') {
    return {
      getStatus: () => ml.llamaGetStatus!(),
      download: () => ml.llamaDownload!(),
      downloadRuntime: () => ml.llamaDownloadRuntime!(),
      cancelDownload: (input) => ml.llamaCancelDownload!(input),
      load: () => ml.llamaLoad!(),
      unload: () => ml.llamaUnload!(),
      bindDefault: (options) => ml.llamaBindDefault!(options),
      onProgress: (listener) => ml.llamaOnProgress!(listener),
    };
  }
  return (window as unknown as { localLlamaResources?: LocalLlamaResourcesDesktopApi })
    .localLlamaResources;
}

async function invokeAction(
  call: (bridge: LocalLlamaResourcesDesktopApi) => Promise<LocalLlamaActionResult>,
): Promise<LocalLlamaActionResult> {
  const bridge = resolveBridge();
  if (!bridge) return { ok: false, error: 'integration-unavailable' };
  try {
    const parsed = localLlamaActionResultSchema.safeParse(await call(bridge));
    return parsed.success ? parsed.data : { ok: false, error: 'invalid-response' };
  } catch {
    return { ok: false, error: 'operation-failed' };
  }
}

export async function getLocalLlamaStatus(): Promise<LocalLlamaResourceStatus> {
  const bridge = resolveBridge();
  if (!bridge?.getStatus) return createDefaultLocalLlamaStatus();
  try {
    const parsed = localLlamaResourceStatusSchema.safeParse(await bridge.getStatus());
    return parsed.success ? parsed.data : createDefaultLocalLlamaStatus();
  } catch {
    return createDefaultLocalLlamaStatus();
  }
}

export const downloadLocalLlamaWeights = (): Promise<LocalLlamaActionResult> =>
  invokeAction((b) => b.download());
export const downloadLocalLlamaRuntime = (): Promise<LocalLlamaActionResult> =>
  invokeAction((b) =>
    typeof b.downloadRuntime === 'function'
      ? b.downloadRuntime()
      : Promise.resolve({ ok: false, error: 'integration-unavailable' }),
  );
export const cancelLocalLlamaDownload = (input?: {
  operationId?: string;
}): Promise<LocalLlamaActionResult> => invokeAction((b) => b.cancelDownload(input));
export const loadLocalLlamaRuntime = (): Promise<LocalLlamaActionResult> =>
  invokeAction((b) => b.load());
export const unloadLocalLlamaRuntime = (): Promise<LocalLlamaActionResult> =>
  invokeAction((b) => b.unload());
export const bindLocalLlamaDefault = (
  options?: Partial<LocalLlamaBindOptions>,
): Promise<LocalLlamaActionResult> => invokeAction((b) => b.bindDefault(options));

export function onLocalLlamaProgress(
  listener: (progress: LocalLlamaDownloadProgress) => void,
): () => void {
  const bridge = resolveBridge();
  if (!bridge?.onProgress) return () => {};
  try {
    const unsub = bridge.onProgress((raw) => {
      const parsed = localLlamaDownloadProgressSchema.safeParse(raw);
      if (parsed.success) listener(parsed.data);
    });
    return typeof unsub === 'function' ? unsub : () => {};
  } catch {
    return () => {};
  }
}

export const localLlamaResourcesApi: LocalLlamaResourcesDesktopApi = {
  getStatus: getLocalLlamaStatus,
  download: downloadLocalLlamaWeights,
  downloadRuntime: downloadLocalLlamaRuntime,
  cancelDownload: cancelLocalLlamaDownload,
  load: loadLocalLlamaRuntime,
  unload: unloadLocalLlamaRuntime,
  bindDefault: bindLocalLlamaDefault,
  onProgress: onLocalLlamaProgress,
};
