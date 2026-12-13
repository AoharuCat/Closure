import { z } from 'zod';
import { LOCAL_LOG_EVENT_NAMES } from '../logging/eventNames';
import { OBSERVABILITY_LIMITS, OBSERVABILITY_POLICY_VERSION } from './observability-constants';
export { OBSERVABILITY_LIMITS, OBSERVABILITY_POLICY_VERSION } from './observability-constants';

/** Wire digests cover the schema-parsed payload (report/manifest/basic snapshot),
 * excluding envelope.digest. UTF-8, recursively sorted object keys, array order preserved. */
export function canonicalObservabilityJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : item,
  );
}

const id = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().min(0).max(1_000_000);
export const observationReleaseSchema = z
  .string()
  .regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[a-z0-9.]{1,24})?$/);
export const observationBuildSchema = z.string().regex(/^(?:[a-f0-9]{7,40}|development|unknown)$/);
const observationPlatformSchema = z.enum(['windows', 'macos', 'linux', 'unknown']);
const observationArchSchema = z.enum(['x64', 'arm64', 'unknown']);
export const observationEnvironmentSchema = z
  .object({
    schemaVersion: z.literal(1),
    release: observationReleaseSchema,
    buildId: observationBuildSchema,
    platform: observationPlatformSchema,
    arch: observationArchSchema,
  })
  .strict();
export const observationCodeSchema = z.enum([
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
export const observationSourceSchema = z.enum([
  'main',
  'renderer',
  'agent',
  'storage',
  'provider',
  'background',
]);
export const observationFailureKindSchema = z.enum([
  'auth',
  'quota',
  'timeout',
  'network',
  'server',
  'storage',
  'bug',
  'unknown',
]);
export type ObservationFailureKind = z.infer<typeof observationFailureKindSchema>;
export const safeDiagnosticEventSchema = z
  .object({
    at: z.string().datetime(),
    code: observationCodeSchema,
    source: observationSourceSchema,
    severity: z.enum(['warning', 'error', 'fatal']),
    outcome: z.enum(['failed', 'unknown', 'recovered']),
    failureKind: observationFailureKindSchema.optional(),
    count: count,
  })
  .strict();
export type SafeDiagnosticEvent = z.infer<typeof safeDiagnosticEventSchema>;
/** Only producer-qualified application roots may be mapped to these aliases.
 * This syntax check does not turn an arbitrary user directory into trusted code. */
export const safeApplicationFrameSchema = z
  .object({
    file: z
      .string()
      .max(240)
      .regex(/^(?:main|agent|renderer|preload)\/[A-Za-z0-9_./@-]+\.(?:[cm]?js|tsx?)$/)
      .refine(
        (file) =>
          !file.split('/').some((part) => ['.', '..', 'node_modules', 'vendor', ''].includes(part)),
      ),
    line: z.number().int().min(1).max(1_000_000),
    column: z.number().int().min(1).max(1_000_000),
  })
  .strict();
export type SafeApplicationFrame = z.infer<typeof safeApplicationFrameSchema>;
export const safeLogErrorSchema = z
  .object({
    type: z.enum([
      'Error',
      'TypeError',
      'RangeError',
      'ReferenceError',
      'SyntaxError',
      'URIError',
      'EvalError',
      'AggregateError',
      'AbortError',
      'TimeoutError',
    ]),
    frames: z.array(safeApplicationFrameSchema).max(OBSERVABILITY_LIMITS.applicationFrames),
  })
  .strict();
const registeredLogEvents = new Set<string>(LOCAL_LOG_EVENT_NAMES);
export const safeLogRecordSchema = z
  .object({
    at: z.string().datetime(),
    source: z.enum(['main', 'agent', 'renderer']),
    level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']),
    event: z
      .string()
      .max(256)
      .refine((event) => registeredLogEvents.has(event)),
    error: safeLogErrorSchema.optional(),
  })
  .strict();
export type SafeLogRecord = z.infer<typeof safeLogRecordSchema>;
export const safeLogRecordsSchema = z
  .array(safeLogRecordSchema)
  .max(OBSERVABILITY_LIMITS.safeLogRecords)
  .refine(
    (records) =>
      records.reduce((n, record) => n + (record.error?.frames.length ?? 0), 0) <=
      OBSERVABILITY_LIMITS.applicationFrames,
    { message: 'application-frame-limit' },
  );
export const safeLogPackageSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: z.string().datetime(),
    records: safeLogRecordsSchema,
    events: z.array(safeDiagnosticEventSchema).max(64),
  })
  .strict()
  .refine(
    (value) =>
      new TextEncoder().encode(canonicalObservabilityJson(value)).byteLength <=
      OBSERVABILITY_LIMITS.safeLogBytes,
    { message: 'safe-log-byte-limit' },
  );
export type SafeLogPackage = z.infer<typeof safeLogPackageSchema>;
export const basicOperationSchema = z.enum([
  'open',
  'save',
  'import',
  'export',
  'index',
  'generate',
  'background_task',
]);
export type BasicOperation = z.infer<typeof basicOperationSchema>;
const operationCounts = z
  .object({ started: count, succeeded: count, failed: count, cancelled: count, unknown: count })
  .strict();
export const basicSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    policyVersion: z.literal(1),
    metricsVersion: z.literal(1),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    revision: count,
    release: observationReleaseSchema,
    buildId: observationBuildSchema,
    channel: z.enum(['stable', 'development']),
    platform: z.enum(['windows', 'macos', 'linux', 'unknown']),
    arch: z.enum(['x64', 'arm64', 'unknown']),
    launchCount: count,
    activeSessionCount: count,
    operations: z.partialRecord(basicOperationSchema, operationCounts),
    latencyBuckets: z.partialRecord(
      basicOperationSchema,
      z.tuple([count, count, count, count, count, count]),
    ),
    failureFamilies: z
      .object({
        storage: count.optional(),
        ui: count.optional(),
        provider: count.optional(),
        network: count.optional(),
        other: count.optional(),
        unknown: count.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BasicSnapshot = z.infer<typeof basicSnapshotSchema>;
export const diagnosticReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    policyVersion: z.literal(1),
    reportId: id,
    createdAt: z.string().datetime(),
    release: observationReleaseSchema,
    buildId: observationBuildSchema,
    platform: z.enum(['windows', 'macos', 'linux', 'unknown']),
    grantMode: z.enum(['once', 'ongoing']),
    trigger: z.enum(['manual', 'automatic']),
    code: observationCodeSchema,
    source: observationSourceSchema,
    severity: z.enum(['warning', 'error', 'fatal']),
    outcome: z.enum(['failed', 'unknown', 'recovered']),
    failureKind: observationFailureKindSchema.optional(),
    events: z.array(safeDiagnosticEventSchema).max(64),
    logs: safeLogRecordsSchema.optional(),
    userDescription: z.string().max(4096).optional(),
  })
  .strict();
export type DiagnosticReport = z.infer<typeof diagnosticReportSchema>;
export const sealedReportEnvelopeSchema = z
  .object({ reportId: id, digest, report: diagnosticReportSchema })
  .strict()
  .refine((value) => value.reportId === value.report.reportId, { message: 'report-id-mismatch' });
export type SealedReportEnvelope = z.infer<typeof sealedReportEnvelopeSchema>;
export const attachmentItemSchema = z
  .object({
    attachmentId: id,
    kind: z.enum(['screenshot', 'text', 'safe_logs', 'environment', 'native_dump']),
    mediaType: z.enum([
      'image/png',
      'image/jpeg',
      'text/plain',
      'application/json',
      'application/octet-stream',
    ]),
    bytes: z.number().int().min(1).max(OBSERVABILITY_LIMITS.fileBytes),
    sha256: digest,
  })
  .strict()
  .refine(
    (item) => {
      if (item.kind === 'screenshot')
        return (
          ['image/png', 'image/jpeg'].includes(item.mediaType) && item.bytes <= 2 * 1024 * 1024
        );
      if (item.kind === 'text') return item.mediaType === 'text/plain' && item.bytes <= 1024 * 1024;
      if (item.kind === 'safe_logs')
        return item.mediaType === 'application/json' && item.bytes <= 5 * 1024 * 1024;
      if (item.kind === 'environment')
        return item.mediaType === 'application/json' && item.bytes <= 256 * 1024;
      return item.mediaType === 'application/octet-stream';
    },
    { message: 'attachment-kind-media-limit' },
  );
export type AttachmentItem = z.infer<typeof attachmentItemSchema>;
export const attachmentManifestSchema = z
  .object({
    schemaVersion: z.literal(2),
    policyVersion: z.literal(1),
    bundleId: id,
    reportId: id,
    createdAt: z.string().datetime(),
    items: z.array(attachmentItemSchema).min(1).max(5),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.items.map((item) => item.attachmentId)).size === value.items.length &&
      value.items.filter((item) => item.kind === 'native_dump').length <= 1 &&
      value.items.reduce((n, item) => n + item.bytes, 0) <= OBSERVABILITY_LIMITS.bundleBytes,
    { message: 'invalid-bundle' },
  );
export type AttachmentManifest = z.infer<typeof attachmentManifestSchema>;
export const sealedAttachmentManifestSchema = z
  .object({ digest, manifest: attachmentManifestSchema })
  .strict();
export type SealedAttachmentManifest = z.infer<typeof sealedAttachmentManifestSchema>;

export type ObservabilityPreferences = {
  basicEnabled: boolean;
  diagnosticsEnabled: boolean;
  noticeSeenVersion: number;
};
export type ObservationIncident = SafeDiagnosticEvent & {
  incidentId: string;
  firstAt: string;
  read: boolean;
};
export type DiagnosticAttachmentView = AttachmentItem & {
  displayName: string;
  previewText?: string;
  previewTruncated?: boolean;
  previewDataUrl?: string;
};
export type DiagnosticDraft = {
  draftId: string;
  digest: string;
  report: DiagnosticReport;
  payloadPreview: string;
  attachments: DiagnosticAttachmentView[];
  manifest?: AttachmentManifest;
  manifestDigest?: string;
};
export type UploadState =
  | 'queued'
  | 'sending'
  | 'received'
  | 'available'
  | 'uploaded_unverified'
  | 'failed'
  | 'cancelled'
  | 'delete_pending'
  | 'deleted'
  | 'expired'
  | 'rejected';
// state/receipt describe the parent report; attachmentState describes its child
// transfer independently. attempts/nextAttemptAt/reason refer to the pending work,
// including child retries after a report has already been received/available.
export type ObservationUploadView = {
  objectId: string;
  purpose: 'basic' | 'diagnostics';
  state: UploadState;
  attempts: number;
  nextAttemptAt: string | null;
  reason: string | null;
  createdAt: string;
  expiresAt: string;
  trigger: 'manual' | 'automatic';
  code?: SafeDiagnosticEvent['code'];
  attachmentCount: number;
  attachmentBytes: number;
  attachmentState?: UploadState;
  receipt?: string;
  dismissed?: boolean;
};
export type ObservabilitySnapshot = {
  preferences: ObservabilityPreferences;
  policyVersion: number;
  noticeRequired: boolean;
  connection: 'unconfigured' | 'offline' | 'ready';
  incidents: ObservationIncident[];
  uploads: ObservationUploadView[];
  stagedAttachments: DiagnosticAttachmentView[];
  localFault: 'storage-failed' | null;
};
export const observabilityCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('acknowledge-notice'), policyVersion: z.literal(1) }).strict(),
  z
    .object({
      type: z.literal('set-preferences'),
      basicEnabled: z.boolean().optional(),
      diagnosticsEnabled: z.boolean().optional(),
    })
    .strict(),
  z.object({ type: z.literal('stop-all-diagnostics') }).strict(),
  z.object({ type: z.literal('disable-all-uploads') }).strict(),
  z
    .object({
      type: z.literal('select-files'),
      kind: z.enum(['screenshot', 'text', 'native_dump']).optional(),
      acknowledgeSensitive: z.boolean().optional(),
    })
    .strict(),
  z.object({ type: z.literal('add-environment') }).strict(),
  z.object({ type: z.literal('add-safe-logs') }).strict(),
  z.object({ type: z.literal('stage-safe-logs') }).strict(),
  z.object({ type: z.literal('remove-file'), attachmentId: id }).strict(),
  z
    .object({
      type: z.literal('prepare-report'),
      incidentId: id.optional(),
      attachmentIds: z.array(id).max(5),
      includeSafeEvents: z.boolean(),
      userDescription: z.string().max(4096).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('approve-report'),
      draftId: id,
      digest,
      manifestDigest: digest.optional(),
    })
    .strict(),
  z.object({ type: z.literal('discard-draft'), draftId: id }).strict(),
  z.object({ type: z.literal('retry'), objectId: id }).strict(),
  z.object({ type: z.literal('cancel'), objectId: id }).strict(),
  z.object({ type: z.literal('delete'), objectId: id }).strict(),
  z.object({ type: z.literal('delete-all') }).strict(),
  z.object({ type: z.literal('mark-read'), incidentId: id.optional() }).strict(),
  z
    .object({
      type: z.literal('clear-notifications'),
      scope: z.enum(['all', 'incidents', 'uploads']).optional(),
      incidentId: id.optional(),
      objectId: id.optional(),
    })
    .strict(),
  z.object({ type: z.literal('export-draft'), draftId: id }).strict(),
  z
    .object({
      type: z.literal('capture'),
      code: observationCodeSchema,
      source: observationSourceSchema,
      severity: z.enum(['warning', 'error', 'fatal']),
      outcome: z.enum(['failed', 'unknown', 'recovered']),
      failureKind: observationFailureKindSchema.optional(),
    })
    .strict(),
]);
export type ObservabilityCommand = z.infer<typeof observabilityCommandSchema>;
export type ObservabilityCommandResult =
  | { ok: true; snapshot: ObservabilitySnapshot; draft?: DiagnosticDraft; exported?: boolean }
  | {
      ok: false;
      error:
        | 'invalid-input'
        | 'not-found'
        | 'notice-required'
        | 'approval-mismatch'
        | 'file-limit'
        | 'unsupported-file'
        | 'storage-failed'
        | 'queue-full'
        | 'invalid-state'
        | 'cancelled'
        | 'unavailable';
      snapshot?: ObservabilitySnapshot;
    };
export interface ObservabilityDesktopApi {
  read(): Promise<ObservabilitySnapshot>;
  command(command: ObservabilityCommand): Promise<ObservabilityCommandResult>;
  onChanged(listener: (snapshot: ObservabilitySnapshot) => void): () => void;
}
