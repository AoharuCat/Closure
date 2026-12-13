import type {
  DiagnosticAttachmentView,
  ObservationFailureKind,
  ObservationIncident,
  ObservationUploadView,
  UploadState,
} from '@closure/shared-contracts';

export type Translator = (key: string, vars?: Record<string, string | number>) => string;

function safeLookup(
  t: Translator,
  key: string,
  fallbackKey: string,
  vars?: Record<string, string | number>,
): string {
  const translated = t(key, vars);
  if (translated && translated !== key) return translated;
  const fallback = t(fallbackKey, vars);
  return fallback !== fallbackKey ? fallback : '';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB`;
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function formatRelativeTime(isoOrMs: string | number, locale?: string): string {
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return '';
  const diff = Date.now() - ts;
  if (diff >= 0 && diff < 60_000) return '<1m';
  if (diff >= 0 && diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff >= 0 && diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return new Date(ts).toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatFutureOrDateTime(iso: string | null | undefined, locale?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const KNOWN_CODES = new Set([
  'unexpected_error',
  'unhandled_rejection',
  'renderer_error',
  'renderer_crash',
  'storage_failed',
  'provider_failed',
  'network_failed',
  'background_failed',
  'operation_failed',
  'log_write_failed',
]);

export function formatObservationCode(
  t: Translator,
  code?: ObservationIncident['code'] | string,
): string {
  if (code === 'enhanced_generation_failed') {
    return safeLookup(
      t,
      'enhancedRuntime.globalStatus.observabilityCodeEnhanced',
      'observability.codes.unknown',
    );
  }
  const safeCode = code && KNOWN_CODES.has(code) ? code : 'unknown';
  return safeLookup(t, `observability.codes.${safeCode}`, 'observability.codes.unknown');
}

export function formatEnhancedRuntimeObservabilitySummary(
  t: Translator,
  counts: { running: number; paused: number; mode: string },
): string {
  if (counts.running <= 0 && counts.paused <= 0) {
    return safeLookup(
      t,
      'enhancedRuntime.globalStatus.observabilityStandby',
      'enhancedRuntime.capsule.standby',
      {
        mode: counts.mode,
      },
    );
  }
  return safeLookup(
    t,
    'enhancedRuntime.globalStatus.observabilityActive',
    'enhancedRuntime.capsule.standby',
    {
      mode: counts.mode,
      running: counts.running,
      paused: counts.paused,
    },
  );
}

const KNOWN_SOURCES = new Set(['main', 'renderer', 'agent', 'storage', 'provider', 'background']);

export function formatObservationSource(
  t: Translator,
  source?: ObservationIncident['source'] | string,
): string {
  const safeSource = source && KNOWN_SOURCES.has(source) ? source : 'unknown';
  return safeLookup(t, `observability.sources.${safeSource}`, 'observability.sources.unknown');
}

const KNOWN_FAILURE_KINDS = new Set<string>([
  'auth',
  'quota',
  'timeout',
  'network',
  'server',
  'storage',
  'bug',
  'unknown',
]);

export function shouldShowFailureKind(kind?: ObservationFailureKind | string): boolean {
  return Boolean(kind && kind !== 'unknown' && KNOWN_FAILURE_KINDS.has(kind));
}

export function formatFailureKind(t: Translator, kind?: ObservationFailureKind | string): string {
  const safeKind = kind && KNOWN_FAILURE_KINDS.has(kind) ? kind : 'unknown';
  return safeLookup(
    t,
    `observability.failureKinds.${safeKind}`,
    'observability.failureKinds.unknown',
  );
}

export function formatAttachmentKind(
  t: Translator,
  kind?: DiagnosticAttachmentView['kind'] | string,
): string {
  switch (kind) {
    case 'screenshot':
      return safeLookup(t, 'observability.dialog.kindScreenshot', 'observability.dialog.kindOther');
    case 'text':
      return safeLookup(t, 'observability.dialog.kindText', 'observability.dialog.kindOther');
    case 'safe_logs':
      return safeLookup(t, 'observability.dialog.kindSafeLogs', 'observability.dialog.kindOther');
    case 'environment':
      return safeLookup(
        t,
        'observability.dialog.kindEnvironment',
        'observability.dialog.kindOther',
      );
    default:
      return safeLookup(t, 'observability.dialog.kindOther', 'observability.dialog.kindOther');
  }
}

export function formatUploadPurpose(
  t: Translator,
  upload: Pick<ObservationUploadView, 'purpose' | 'trigger'>,
): string {
  if (upload.purpose === 'basic') {
    return safeLookup(t, 'observability.upload.purposeBasic', 'observability.upload.purposeBasic');
  }
  return upload.trigger === 'automatic'
    ? safeLookup(
        t,
        'observability.upload.purposeDiagnosticsAuto',
        'observability.upload.purposeDiagnosticsManual',
      )
    : safeLookup(
        t,
        'observability.upload.purposeDiagnosticsManual',
        'observability.upload.purposeDiagnosticsManual',
      );
}

const KNOWN_UPLOAD_STATES = new Set<string>([
  'queued',
  'sending',
  'received',
  'available',
  'uploaded_unverified',
  'failed',
  'cancelled',
  'delete_pending',
  'deleted',
  'expired',
  'rejected',
]);

export function formatUploadState(t: Translator, state?: UploadState | string): string {
  const safeState = state && KNOWN_UPLOAD_STATES.has(state) ? state : 'unknown';
  return safeLookup(
    t,
    `observability.upload.states.${safeState}`,
    'observability.upload.states.unknown',
  );
}

export function formatAttachmentState(t: Translator, state?: UploadState | string): string {
  const safeState = state && KNOWN_UPLOAD_STATES.has(state) ? state : 'unknown';
  return safeLookup(
    t,
    `observability.upload.attachmentStates.${safeState}`,
    'observability.upload.attachmentStates.unknown',
  );
}

/**
 * Silent `basic` usage telemetry stays in PrivacySettingsPage unless it failed or a remote delete
 * failed/is pending retry; user-initiated diagnostic/attachment uploads remain visible in the bell.
 */
export function isBellVisibleUpload(upload: ObservationUploadView): boolean {
  if (upload.dismissed) return false;
  if (upload.purpose !== 'basic') return true;
  return (
    upload.state === 'failed' ||
    upload.state === 'rejected' ||
    upload.state === 'delete_pending' ||
    upload.attachmentState === 'failed' ||
    upload.attachmentState === 'rejected'
  );
}

export function effectiveUploadState(upload: ObservationUploadView): UploadState {
  if (
    (upload.state === 'received' || upload.state === 'available') &&
    upload.attachmentCount > 0 &&
    upload.attachmentState
  ) {
    if (upload.attachmentState === 'failed' || upload.attachmentState === 'rejected') {
      return 'failed';
    }
    if (upload.attachmentState === 'sending' || upload.attachmentState === 'uploaded_unverified') {
      return 'sending';
    }
    if (upload.attachmentState === 'queued') {
      return 'queued';
    }
  }
  return upload.state;
}

export function shouldShowUploadReason(upload: ObservationUploadView): boolean {
  const merged = effectiveUploadState(upload);
  return (
    merged === 'failed' ||
    merged === 'rejected' ||
    (merged === 'queued' && upload.reason === 'network-unavailable')
  );
}

export function uploadStateBadgeColor(
  state?: UploadState | string,
  hasPendingAttachments = false,
): 'success' | 'warning' | 'danger' | 'informative' | 'subtle' {
  switch (state) {
    case 'available':
      return 'success';
    case 'received':
      return hasPendingAttachments ? 'informative' : 'success';
    case 'sending':
    case 'uploaded_unverified':
      return 'informative';
    case 'queued':
    case 'delete_pending':
      return 'warning';
    case 'failed':
    case 'rejected':
      return 'danger';
    case 'cancelled':
    case 'deleted':
    case 'expired':
    default:
      return 'subtle';
  }
}

const DIRECT_REASON_KEYS = new Set([
  'unconfigured',
  'network-unavailable',
  'interrupted',
  'verification-pending',
  'attachment-unconfirmed',
  'attachment-missing',
  'invalid-offset',
  'invalid-response',
  'deletion-requested',
  'delete-pending',
  'permission-revoked',
  'cancelled',
  'retention-expired',
  'local-storage-failed',
  'http-408',
  'http-429',
]);

export function formatUploadReason(
  t: Translator,
  reason: string | null | undefined,
): string | null {
  if (!reason) return null;
  if (DIRECT_REASON_KEYS.has(reason)) {
    return safeLookup(t, `observability.reasons.${reason}`, 'observability.reasons.fallback');
  }
  if (/^http-4\d\d$/.test(reason)) {
    return safeLookup(t, 'observability.reasons.http-4xx', 'observability.reasons.fallback');
  }
  if (/^http-5\d\d$/.test(reason)) {
    return safeLookup(t, 'observability.reasons.http-5xx', 'observability.reasons.fallback');
  }
  return safeLookup(t, 'observability.reasons.fallback', 'observability.reasons.fallback');
}

const KNOWN_ERROR_KEYS = new Set([
  'invalid-input',
  'not-found',
  'notice-required',
  'approval-mismatch',
  'file-limit',
  'unsupported-file',
  'storage-failed',
  'queue-full',
  'invalid-state',
  'cancelled',
  'unavailable',
]);

export function formatCommandError(t: Translator, error: string | null | undefined): string {
  const safeErr = error && KNOWN_ERROR_KEYS.has(error) ? error : 'fallback';
  return safeLookup(t, `observability.errors.${safeErr}`, 'observability.errors.fallback');
}

function isNonRetryableHttp4xx(reason: string | null): boolean {
  if (!reason || !reason.startsWith('http-4')) return false;
  return reason !== 'http-408' && reason !== 'http-429';
}

export function hasPendingChildAttachments(upload: ObservationUploadView): boolean {
  return (
    (upload.state === 'received' || upload.state === 'available') &&
    upload.attachmentCount > 0 &&
    (upload.attachmentState === 'queued' ||
      upload.attachmentState === 'sending' ||
      upload.attachmentState === 'failed' ||
      upload.attachmentState === 'uploaded_unverified')
  );
}

export function isUploadRetryable(upload: ObservationUploadView): boolean {
  if (isNonRetryableHttp4xx(upload.reason)) return false;
  if (upload.state === 'delete_pending') return true;
  if (upload.state === 'failed' || upload.state === 'queued') return true;
  if (
    (upload.state === 'received' || upload.state === 'available') &&
    upload.attachmentCount > 0 &&
    (upload.attachmentState === 'queued' ||
      upload.attachmentState === 'failed' ||
      upload.attachmentState === 'uploaded_unverified')
  ) {
    return true;
  }
  return false;
}
export const canRetryUpload = isUploadRetryable;

export function uploadRetryActionKind(
  upload: ObservationUploadView,
): 'verify-attachments' | 'retry-attachments' | 'retry' {
  if ((upload.state === 'received' || upload.state === 'available') && upload.attachmentCount > 0) {
    if (upload.attachmentState === 'uploaded_unverified') return 'verify-attachments';
    if (upload.attachmentState === 'failed' || upload.attachmentState === 'queued')
      return 'retry-attachments';
  }
  return 'retry';
}

export function isUploadCancellable(upload: ObservationUploadView): boolean {
  return upload.state === 'queued' || upload.state === 'sending' || upload.state === 'failed';
}

export function isUploadDeletable(upload: ObservationUploadView): boolean {
  if (upload.state === 'deleted' || upload.state === 'delete_pending') {
    return false;
  }
  if (upload.state === 'queued') {
    return Boolean(upload.receipt) || upload.attempts > 0;
  }
  return true;
}
export const canDeleteUpload = isUploadDeletable;
