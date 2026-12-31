import type { ToolExecuteResponse } from './types';

export const FAILED_NO_EFFECT_DISPOSITION = {
  nativeLeafDisposition: { status: 'failed-no-effect' as const },
} as const;

/** Build a pre-write refusal response carrying `failed-no-effect` metadata when `autoApply` is active. */
export function preWriteRefusal(
  title: string,
  output: string,
  autoApply: boolean,
  reason?: string,
  opts?: { readonly isError?: boolean; readonly extraMetadata?: Record<string, unknown> },
): ToolExecuteResponse {
  const isError = opts?.isError ?? autoApply;
  const hasMeta = autoApply || opts?.extraMetadata !== undefined;
  return {
    title,
    output,
    ...(isError ? { isError: true } : {}),
    ...(hasMeta
      ? {
          metadata: {
            ok: false,
            applied: false,
            ...(reason ? { reason } : {}),
            ...opts?.extraMetadata,
            ...(autoApply ? FAILED_NO_EFFECT_DISPOSITION : {}),
          },
        }
      : {}),
  };
}

/** Dual-track / guard refusal (always `isError: true` with `{ ok: false, applied: false, reason }`). */
export const guardRefusal = (
  title: string,
  output: string,
  autoApply: boolean,
  reason?: string,
): ToolExecuteResponse =>
  preWriteRefusal(title, output, autoApply, reason, { isError: true, extraMetadata: {} });

/** Catch-block disposition for `autoApply` handlers: uncertain if writer started, else `failed-no-effect` under native occurrence. */
export const autoApplyCatchDisposition = (writerStarted: boolean, hasNativeContext: boolean) =>
  writerStarted
    ? { nativeChapterSourceMutationUncertain: true }
    : hasNativeContext
      ? FAILED_NO_EFFECT_DISPOSITION
      : {};
