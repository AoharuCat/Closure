import type { ObservabilitySnapshot } from '@closure/shared-contracts';
import {
  bindDesktop,
  callDesktopOptional,
  getDesktopNamespace,
  subscribeDesktopEvent,
} from './callDesktop';

export const canUseObservability = (): boolean => Boolean(getDesktopNamespace('observability'));
export const readObservability = bindDesktop('observability', 'read', 'observability-unavailable');
export const commandObservability = bindDesktop(
  'observability',
  'command',
  'observability-unavailable',
);
export const onObservabilityChanged = (
  listener: (snapshot: ObservabilitySnapshot) => void,
): (() => void) => subscribeDesktopEvent('observability', 'onChanged', listener);

export type RendererDiagnosticErrorMeta = {
  filename?: string;
  lineno?: number;
  colno?: number;
  name?: string;
};

export function captureRendererFault(
  kind: 'renderer_error' | 'unhandled_rejection' = 'renderer_error',
): void {
  try {
    void Promise.resolve(
      callDesktopOptional('observability', 'command', {
        type: 'capture',
        code: kind,
        source: 'renderer',
        severity: 'error',
        outcome: 'unknown',
      }),
    ).catch(() => {});
  } catch {
    /* Never throw from global fault listener. */
  }
}

export function logRendererDiagnosticError(
  message: string,
  meta?: RendererDiagnosticErrorMeta,
): void {
  try {
    void Promise.resolve(
      callDesktopOptional('observability', 'writeLog', {
        level: 'error',
        message,
        ...(meta ? { meta } : {}),
      }),
    ).catch(() => {});
  } catch {
    /* Never throw from global error listener. */
  }
}
