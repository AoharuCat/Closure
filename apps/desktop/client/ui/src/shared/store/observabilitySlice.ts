import type { StateCreator } from 'zustand';
import type {
  ObservationIncident,
  ObservabilityCommand,
  ObservabilityCommandResult,
  ObservabilitySnapshot,
} from '@closure/shared-contracts';
import {
  canUseObservability,
  commandObservability,
  onObservabilityChanged,
  readObservability,
  captureRendererFault,
  logRendererDiagnosticError,
} from '../api/observability';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from './storage';

export type ObservabilitySlice = {
  observabilitySnapshot: ObservabilitySnapshot | null;
  observabilityLoading: boolean;
  observabilityError: string | null;
  reportDialogOpen: boolean;
  reportIncidentId: string | undefined;
  initObservability(): () => void;
  refreshObservability(): Promise<void>;
  runObservabilityCommand(command: ObservabilityCommand): Promise<ObservabilityCommandResult>;
  openDiagnosticReport(incidentId?: string): void;
  closeDiagnosticReport(): void;
};

/** Machine-scoped. Project subscriptions deliberately do not reset this slice. */
export const createObservabilitySlice: StateCreator<
  ObservabilitySlice,
  [],
  [],
  ObservabilitySlice
> = (set, get) => {
  let users = 0,
    generation = 0,
    updateVersion = 0,
    off: (() => void) | undefined;
  const apply = (snapshot: ObservabilitySnapshot) => {
    updateVersion++;
    set({ observabilitySnapshot: snapshot, observabilityError: null });
  };
  return {
    observabilitySnapshot: null,
    observabilityLoading: false,
    observabilityError: null,
    reportDialogOpen: false,
    reportIncidentId: undefined,
    initObservability: () => {
      users++;
      if (users === 1) {
        generation++;
        off = onObservabilityChanged(apply);
        window.addEventListener('error', captureError);
        window.addEventListener('unhandledrejection', captureRejection);
        void get().refreshObservability();
      }
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (--users === 0) {
          generation++;
          off?.();
          off = undefined;
          window.removeEventListener('error', captureError);
          window.removeEventListener('unhandledrejection', captureRejection);
          set({ observabilityLoading: false });
        }
      };
    },
    refreshObservability: async () => {
      if (!canUseObservability()) {
        set({ observabilityError: 'unavailable', observabilityLoading: false });
        return;
      }
      const token = generation,
        before = updateVersion;
      set({ observabilityLoading: true });
      try {
        const snapshot = await readObservability();
        if (token === generation && before === updateVersion) apply(snapshot);
      } catch {
        if (token === generation) set({ observabilityError: 'unavailable' });
      } finally {
        if (token === generation) set({ observabilityLoading: false });
      }
    },
    runObservabilityCommand: async (command) => {
      const token = generation,
        before = updateVersion;
      try {
        const result = await commandObservability(command);
        if (token === generation) {
          if (result.snapshot && before === updateVersion) apply(result.snapshot);
          set({ observabilityError: result.ok ? null : result.error });
        }
        return result;
      } catch {
        set({ observabilityError: 'unavailable' });
        return { ok: false, error: 'unavailable' };
      }
    },
    openDiagnosticReport: (incidentId) =>
      set({ reportDialogOpen: true, reportIncidentId: incidentId }),
    closeDiagnosticReport: () => set({ reportDialogOpen: false, reportIncidentId: undefined }),
  };
};
const BENIGN_RESIZE_OBSERVER_ERROR_RE =
  /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i;

function readSafeProp(target: unknown, key: string): unknown {
  if (target == null || (typeof target !== 'object' && typeof target !== 'function')) {
    return undefined;
  }
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isBenignResizeObserverMessage(value: unknown): boolean {
  return typeof value === 'string' && BENIGN_RESIZE_OBSERVER_ERROR_RE.test(value);
}

function sanitizeDiagnosticFilename(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  const withoutQuery = trimmed.replace(/[?#][\s\S]*$/, '').replace(/\\/g, '/');
  if (!withoutQuery) return undefined;

  if (/^https?:\/\//i.test(withoutQuery)) {
    try {
      const pathname = decodeURIComponent(new URL(withoutQuery).pathname).replace(/\\/g, '/');
      const devRelMatch = /^\/((?:renderer|src|assets)\/[A-Za-z0-9_./@-]+)$/.exec(pathname);
      if (devRelMatch?.[1] && !devRelMatch[1].split('/').includes('..')) {
        return devRelMatch[1].slice(0, 256);
      }
      const base = pathname.split('/').filter(Boolean).pop();
      if (!base || base === '.' || base === '..') return undefined;
      return /^[A-Za-z0-9_.-]{1,128}$/.test(base) ? base : '[redacted-file]';
    } catch {
      return undefined;
    }
  }

  let pathname = withoutQuery;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(withoutQuery)) {
    try {
      pathname = decodeURIComponent(new URL(withoutQuery).pathname).replace(/\\/g, '/');
    } catch {
      pathname = withoutQuery.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
    }
  }
  const packagedRelMatch = /(?:app\.asar\/(?:dist\/)?|\/dist\/)(renderer\/[A-Za-z0-9_./@-]+)$/.exec(
    pathname,
  );
  if (packagedRelMatch?.[1] && !packagedRelMatch[1].split('/').includes('..')) {
    return packagedRelMatch[1].slice(0, 256);
  }
  const base = pathname.split('/').filter(Boolean).pop();
  if (!base || base === '.' || base === '..') return undefined;
  return /^[A-Za-z0-9_.-]{1,128}$/.test(base) ? base : '[redacted-file]';
}

function sanitizeErrorName(errorValue: unknown, rawMessage: unknown): string {
  const rawName = readSafeProp(errorValue, 'name');
  if (typeof rawName === 'string') {
    const trimmed = rawName.trim();
    if (/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(trimmed)) return trimmed;
  }
  if (typeof rawMessage === 'string') {
    const prefix = /^(?:Uncaught\s+)?([A-Z][A-Za-z0-9_]{0,62}(?:Error|Exception)):/.exec(
      rawMessage.trim(),
    );
    if (prefix?.[1]) return prefix[1];
  }
  return 'Error';
}

function captureError(event?: Event): void {
  const rawMessage = readSafeProp(event, 'message');
  const errorValue = readSafeProp(event, 'error');
  const rawErrorMessage =
    typeof errorValue === 'string' ? errorValue : readSafeProp(errorValue, 'message');

  if (isBenignResizeObserverMessage(rawMessage) || isBenignResizeObserverMessage(rawErrorMessage)) {
    return;
  }

  const hasMessage = typeof rawMessage === 'string' && rawMessage.trim().length > 0;
  const hasError = errorValue !== undefined && errorValue !== null;
  if (hasMessage || hasError) {
    const filename = sanitizeDiagnosticFilename(readSafeProp(event, 'filename'));
    const rawLineno = readSafeProp(event, 'lineno');
    const rawColno = readSafeProp(event, 'colno');
    const lineno =
      typeof rawLineno === 'number' && Number.isFinite(rawLineno) && rawLineno >= 0
        ? Math.floor(rawLineno)
        : undefined;
    const colno =
      typeof rawColno === 'number' && Number.isFinite(rawColno) && rawColno >= 0
        ? Math.floor(rawColno)
        : undefined;
    const name = sanitizeErrorName(errorValue, rawMessage);
    logRendererDiagnosticError('Unhandled renderer error', {
      ...(filename !== undefined ? { filename } : {}),
      ...(lineno !== undefined ? { lineno } : {}),
      ...(colno !== undefined ? { colno } : {}),
      name,
    });
  }

  captureRendererFault('renderer_error');
}

function captureRejection(event?: Event): void {
  const reason = readSafeProp(event, 'reason');
  const reasonMessage = typeof reason === 'string' ? reason : readSafeProp(reason, 'message');
  if (isBenignResizeObserverMessage(reasonMessage)) {
    return;
  }
  captureRendererFault('unhandled_rejection');
}

/** Local prompting only, once per fixed family per UTC day. No device identity. */
export function claimDiagnosticPrompt(incident: ObservationIncident): boolean {
  if (incident.read || ['auth', 'quota', 'timeout', 'network'].includes(incident.failureKind ?? ''))
    return false;
  const day = new Date().toISOString().slice(0, 10),
    key = STORAGE_KEYS.diagnosticPrompts;
  try {
    const value: unknown = JSON.parse(readTypedStorage(key, { throwOnError: true }) ?? '{}');
    const previous =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const family = `${incident.code}:${incident.source}:${incident.failureKind ?? 'unknown'}`;
    if (
      previous.day === day &&
      Array.isArray(previous.families) &&
      previous.families.includes(family)
    )
      return false;
    const families =
      previous.day === day && Array.isArray(previous.families)
        ? previous.families.filter((item) => typeof item === 'string').slice(-63)
        : [];
    writeTypedStorage(key, JSON.stringify({ day, families: [...families, family] }), {
      throwOnError: true,
    });
    return true;
  } catch {
    return false;
  }
}
