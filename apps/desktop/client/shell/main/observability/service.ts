import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  OBSERVABILITY_LIMITS,
  OBSERVABILITY_POLICY_VERSION,
  attachmentManifestSchema,
  basicSnapshotSchema,
  canonicalObservabilityJson,
  diagnosticReportSchema,
  observationEnvironmentSchema,
  safeDiagnosticEventSchema,
  safeLogPackageSchema,
  safeLogRecordSchema,
  type BasicOperation,
  type DiagnosticDraft,
  type ObservabilityCommand,
  type ObservabilityCommandResult,
  type ObservabilityPreferences,
  type ObservabilitySnapshot,
  type SafeDiagnosticEvent,
  type SafeLogPackage,
  type SafeLogRecord,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { ObservationFiles, ObservationFault, sha256 } from './files';
import { ObservationRepository, type BasicDay, type QueuedObject } from './repository';
import { ObservationTransport, TransportFault, type ObservationFetch } from './transport';

type Environment = ReturnType<typeof observationEnvironmentSchema.parse>;
export type ObservationServiceOptions = {
  db: Database.Database;
  cacheDirectory: string;
  environment: Environment;
  endpoint?: string;
  ingestKey?: string;
  fetch: ObservationFetch;
  online: () => boolean;
  now?: () => number;
  initialPreferences?: Partial<ObservabilityPreferences>;
  readSafeLogs?: () => unknown[];
};
type Capture = Omit<SafeDiagnosticEvent, 'at' | 'count'>;
const capability = () => randomBytes(32).toString('base64url');
const completed = new Set(['received', 'available', 'deleted', 'cancelled', 'expired', 'rejected']);
const backoffs = [60_000, 300_000, 1800_000, 7200_000, 21600_000];
const reportAccepted = (row: QueuedObject) => row.state === 'received' || row.state === 'available';
const pendingAttachments = (row: QueuedObject) =>
  !!row.manifest &&
  ['queued', 'sending', 'failed', 'uploaded_unverified'].includes(row.attachmentState ?? '');

export class ObservationService {
  readonly repo: ObservationRepository;
  readonly files: ObservationFiles;
  private transport: ObservationTransport;
  private environment: Environment;
  private now: () => number;
  private listeners = new Set<(snapshot: ObservabilitySnapshot) => void>();
  private controllers = new Map<string, AbortController>();
  private pumping?: Promise<void>;
  private disposed = false;
  private fault: 'storage-failed' | null = null;
  private lastSnapshot?: ObservabilitySnapshot;
  private activeDays = new Set<string>();
  constructor(private options: ObservationServiceOptions) {
    this.now = options.now ?? Date.now;
    this.environment = observationEnvironmentSchema.parse(options.environment);
    this.repo = new ObservationRepository(options.db, this.environment.buildId, this.now);
    this.files = new ObservationFiles(options.cacheDirectory, this.repo, this.now);
    this.transport = new ObservationTransport(
      options.endpoint,
      options.fetch,
      options.ingestKey,
      this.now,
    );
    this.repo.policy(options.initialPreferences);
    this.repo.transaction(() => {
      for (const row of this.repo.objects()) {
        const previousState = row.state,
          previousAttachmentState = row.attachmentState;
        // Recover earlier clients that persisted a receipt but let a child failure
        // overwrite the accepted parent state. Cancelled/expired grants stay revoked.
        if (
          row.purpose === 'diagnostics' &&
          row.operation === 'upload' &&
          row.receipt &&
          row.grant?.active &&
          ['queued', 'sending', 'failed', 'rejected'].includes(row.state)
        ) {
          row.state = 'received';
          if (row.manifest && ['failed', 'rejected'].includes(previousState))
            row.attachmentState = previousState;
        }
        if (row.state === 'sending') {
          row.state = row.operation === 'delete' ? 'delete_pending' : 'queued';
          row.reason = 'interrupted';
        }
        if (row.attachmentState === 'sending' && reportAccepted(row)) {
          row.attachmentState = 'queued';
          row.reason = 'interrupted';
        }
        if (row.state !== previousState || row.attachmentState !== previousAttachmentState)
          this.repo.putObject(row);
      }
      this.ensureDay(true);
    });
    this.prune();
    this.read();
  }
  subscribe(listener: (snapshot: ObservabilitySnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  read(): ObservabilitySnapshot {
    try {
      const policy = this.repo.policy();
      const snapshot: ObservabilitySnapshot = {
        preferences: {
          basicEnabled: policy.basicEnabled,
          diagnosticsEnabled: policy.diagnosticsEnabled,
          noticeSeenVersion: policy.noticeSeenVersion,
        },
        policyVersion: OBSERVABILITY_POLICY_VERSION,
        noticeRequired: policy.noticeSeenVersion < OBSERVABILITY_POLICY_VERSION,
        connection: !this.transport.endpoint
          ? 'unconfigured'
          : !this.options.online()
            ? 'offline'
            : 'ready',
        incidents: this.repo.incidents().sort((a, b) => b.at.localeCompare(a.at)),
        uploads: this.repo
          .objects()
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((row) => ({
            objectId: row.objectId,
            purpose: row.purpose,
            state: row.state,
            attempts: row.attempts,
            nextAttemptAt:
              (['queued', 'failed', 'delete_pending'].includes(row.state) ||
                pendingAttachments(row)) &&
              row.nextAttemptAt !== Number.MAX_SAFE_INTEGER
                ? new Date(row.nextAttemptAt).toISOString()
                : null,
            reason: row.reason,
            createdAt: new Date(row.createdAt).toISOString(),
            expiresAt: new Date(row.expiresAt).toISOString(),
            trigger: row.grant?.mode === 'once' ? ('manual' as const) : ('automatic' as const),
            ...(row.code
              ? { code: row.code }
              : row.purpose === 'diagnostics' && row.payload
                ? { code: (JSON.parse(row.payload) as { report: SafeDiagnosticEvent }).report.code }
                : {}),
            attachmentCount: row.manifest?.items.length ?? 0,
            attachmentBytes: row.manifest?.items.reduce((n, item) => n + item.bytes, 0) ?? 0,
            ...(row.receipt ? { receipt: row.receipt } : {}),
            ...(row.attachmentState ? { attachmentState: row.attachmentState } : {}),
            ...(row.dismissed ? { dismissed: true } : {}),
          })),
        stagedAttachments: this.repo
          .files()
          .filter((file) => !file.reportId)
          .map((file) => this.files.view(file)),
        localFault: this.fault,
      };
      this.lastSnapshot = snapshot;
      return snapshot;
    } catch {
      this.fault = 'storage-failed';
      if (this.lastSnapshot) return { ...this.lastSnapshot, localFault: 'storage-failed' };
      throw new ObservationFault('storage-failed');
    }
  }
  private changed(): void {
    if (this.disposed) return;
    let snapshot: ObservabilitySnapshot;
    try {
      snapshot = this.read();
    } catch {
      this.fault = 'storage-failed';
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        /* A destroyed renderer cannot prevent persistence. */
      }
    }
  }
  private ensureDay(launch = false): BasicDay | undefined {
    const policy = this.repo.policy();
    if (!policy.basicEnabled) return undefined;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const segment = `${day}:${this.environment.release}:${this.environment.buildId}:${policy.basicEpoch}`;
    let row = this.repo.days().find((item) => item.segment === segment && !item.retired);
    if (!row) {
      row = {
        objectId: randomUUID(),
        capability: capability(),
        segment,
        lastQueuedAt: 0,
        retired: false,
        payload: basicSnapshotSchema.parse({
          ...this.environment,
          schemaVersion: 1,
          policyVersion: 1,
          metricsVersion: 1,
          day,
          revision: 0,
          channel: this.environment.buildId === 'development' ? 'development' : 'stable',
          launchCount: 0,
          activeSessionCount: 0,
          operations: {},
          latencyBuckets: {},
        }),
      };
    }
    if (launch) row.payload.launchCount = Math.min(1_000_000, row.payload.launchCount + 1);
    this.repo.putDay(row);
    return row;
  }
  /** Fixed operation/outcome only. No labels, paths, model IDs, usage or content. */
  recordOperation(
    operation: BasicOperation,
    outcome: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown',
    elapsedMs?: number,
  ): void {
    if (this.disposed) return;
    try {
      this.repo.transaction(() => {
        const day = this.ensureDay();
        if (!day) return;
        if (!this.activeDays.has(day.objectId)) {
          day.payload.activeSessionCount++;
          this.activeDays.add(day.objectId);
        }
        const counts = day.payload.operations[operation] ?? {
          started: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          unknown: 0,
        };
        counts[outcome] = Math.min(1_000_000, counts[outcome] + 1);
        day.payload.operations[operation] = counts;
        if (outcome !== 'started' && Number.isFinite(elapsedMs) && elapsedMs! >= 0) {
          const buckets = day.payload.latencyBuckets[operation] ?? [0, 0, 0, 0, 0, 0];
          const bucket = [100, 500, 2000, 10000, 60000, Infinity].findIndex(
            (limit) => elapsedMs! <= limit,
          );
          buckets[bucket] = Math.min(1_000_000, buckets[bucket]! + 1);
          day.payload.latencyBuckets[operation] = buckets;
        }
        this.repo.putDay(day);
      });
    } catch {
      this.fault = 'storage-failed';
      this.changed();
    }
  }
  private queueBasic(force = false): void {
    const policy = this.repo.policy();
    if (!policy.basicEnabled || policy.noticeSeenVersion < 1) return;
    this.repo.transaction(() => {
      for (const day of this.repo.days()) {
        if (day.retired || !day.segment.endsWith(`:${policy.basicEpoch}`)) continue;
        const current = this.repo.object(day.objectId);
        if (current?.operation === 'delete' || current?.state === 'sending') continue;
        if (!force && day.lastQueuedAt && this.now() - day.lastQueuedAt < 6 * 3600_000) continue;
        const unchanged =
          current?.payload &&
          canonicalObservabilityJson({ ...day.payload, revision: 0 }) ===
            canonicalObservabilityJson({ ...JSON.parse(current.payload), revision: 0 });
        if (unchanged) continue;
        this.assertQueueCapacity(!!current);
        day.payload.revision++;
        const payload = canonicalObservabilityJson(basicSnapshotSchema.parse(day.payload));
        this.repo.putObject({
          objectId: day.objectId,
          purpose: 'basic',
          operation: 'upload',
          payload,
          digest: sha256(payload),
          capability: day.capability,
          grant: null,
          basicEpoch: policy.basicEpoch,
          state: 'queued',
          attempts: 0,
          nextAttemptAt: this.now(),
          createdAt: current?.createdAt ?? this.now(),
          expiresAt: this.now() + OBSERVABILITY_LIMITS.retentionMs,
          reason: null,
          ...(current?.dismissed ? { dismissed: true } : {}),
        });
        day.lastQueuedAt = this.now();
        this.repo.putDay(day);
      }
    });
  }
  private assertQueueCapacity(replacing = false): void {
    if (!replacing && this.repo.objects().length >= OBSERVABILITY_LIMITS.queue)
      throw new ObservationFault('queue-full');
  }
  /** Boundary projection intentionally selects fields; an Error's enumerable properties never enter storage. */
  capture(input: Capture): void {
    if (this.disposed) return;
    try {
      const event = safeDiagnosticEventSchema.parse({
        at: new Date(this.now()).toISOString(),
        count: 1,
        code: input.code,
        source: input.source,
        severity: input.severity,
        outcome: input.outcome,
        ...(input.failureKind ? { failureKind: input.failureKind } : {}),
      });
      this.repo.capture(event, randomUUID(), this.now());
      if (event.outcome === 'failed')
        this.repo.transaction(() => {
          const day = this.ensureDay();
          if (!day) return;
          const family =
            event.failureKind === 'unknown'
              ? 'unknown'
              : event.failureKind === 'network'
                ? 'network'
                : event.source === 'renderer'
                  ? 'ui'
                  : event.source === 'provider'
                    ? 'provider'
                    : event.failureKind === 'storage'
                      ? 'storage'
                      : 'other';
          const families = day.payload.failureFamilies ?? {};
          families[family] = Math.min(1_000_000, (families[family] ?? 0) + 1);
          day.payload.failureFamilies = families;
          this.repo.putDay(day);
        });
      const policy = this.repo.policy();
      if (
        policy.diagnosticsEnabled &&
        policy.noticeSeenVersion >= 1 &&
        (['bug', 'server', 'storage'].includes(event.failureKind ?? '') ||
          ['unexpected_error', 'renderer_error', 'renderer_crash'].includes(event.code)) &&
        event.code !== 'log_write_failed'
      ) {
        const already = this.repo
          .objects()
          .some(
            (row) =>
              row.purpose === 'diagnostics' &&
              row.grant?.mode === 'ongoing' &&
              new Date(row.createdAt).toISOString().slice(0, 10) === event.at.slice(0, 10) &&
              row.payload &&
              (JSON.parse(row.payload) as { report: { code: string; source: string } }).report
                .code === event.code &&
              (JSON.parse(row.payload) as { report: { source: string } }).report.source ===
                event.source,
          );
        if (!already) {
          const draft = this.prepare(
            { type: 'prepare-report', attachmentIds: [], includeSafeEvents: true },
            event,
            true,
          );
          this.approve(draft.draftId, draft.digest, undefined, true);
        }
      }
    } catch {
      this.fault = 'storage-failed';
    }
    this.changed();
  }
  private safeEvents(): SafeDiagnosticEvent[] {
    const events: SafeDiagnosticEvent[] = this.repo
      .incidents()
      .slice(-64)
      .map(({ at, count, code, source, severity, outcome, failureKind }) =>
        safeDiagnosticEventSchema.parse({
          at,
          count,
          code,
          source,
          severity,
          outcome,
          ...(failureKind ? { failureKind } : {}),
        }),
      );
    return events.sort((a, b) => a.at.localeCompare(b.at)).slice(-64);
  }
  private safeLogPackage(): SafeLogPackage {
    const records: SafeLogRecord[] = [];
    let remainingFrames = OBSERVABILITY_LIMITS.applicationFrames;
    // The production seam is already a safe, bounded projection. Strict parsing
    // also prevents accidental raw logger metadata from crossing this boundary.
    for (const raw of (this.options.readSafeLogs?.() ?? [])
      .slice(-OBSERVABILITY_LIMITS.safeLogRecords)
      .reverse()) {
      const parsed = safeLogRecordSchema.safeParse(raw);
      if (!parsed.success) continue;
      const record = parsed.data;
      if (record.error) {
        record.error.frames = record.error.frames.slice(0, remainingFrames);
        remainingFrames -= record.error.frames.length;
      }
      records.unshift(record);
    }
    const value: SafeLogPackage = {
      schemaVersion: 1,
      generatedAt: new Date(this.now()).toISOString(),
      records,
      events: this.safeEvents(),
    };
    while (
      Buffer.byteLength(canonicalObservabilityJson(value)) > OBSERVABILITY_LIMITS.safeLogBytes &&
      records.length
    )
      records.shift();
    return safeLogPackageSchema.parse(value);
  }
  private prepare(
    command: Extract<ObservabilityCommand, { type: 'prepare-report' }>,
    supplied?: SafeDiagnosticEvent,
    automatic = false,
  ): DiagnosticDraft {
    if (this.repo.drafts().length >= 20) throw new ObservationFault('queue-full');
    const incident =
      supplied ??
      (command.incidentId
        ? this.repo.incidents().find((item) => item.incidentId === command.incidentId)
        : undefined);
    if (command.incidentId && !incident) throw new ObservationFault('not-found');
    const files = command.attachmentIds.map((id) => {
      const file = this.repo.files().find((item) => item.attachmentId === id && !item.reportId);
      if (!file) throw new ObservationFault('not-found');
      this.files.bytes(file);
      return file;
    });
    if (new Set(command.attachmentIds).size !== command.attachmentIds.length)
      throw new ObservationFault('invalid-state');
    const reportId = randomUUID();
    const safeLogs = command.includeSafeEvents ? this.safeLogPackage() : undefined;
    const report = diagnosticReportSchema.parse({
      schemaVersion: 1,
      policyVersion: 1,
      reportId,
      createdAt: new Date(this.now()).toISOString(),
      release: this.environment.release,
      buildId: this.environment.buildId,
      platform: this.environment.platform,
      grantMode: automatic ? 'ongoing' : 'once',
      trigger: automatic ? 'automatic' : 'manual',
      code: incident?.code ?? 'unexpected_error',
      source: incident?.source ?? 'main',
      severity: incident?.severity ?? 'error',
      outcome: incident?.outcome ?? 'unknown',
      ...(incident?.failureKind ? { failureKind: incident.failureKind } : {}),
      events: safeLogs?.events ?? [],
      ...(safeLogs?.records.length ? { logs: safeLogs.records } : {}),
      ...(command.userDescription ? { userDescription: command.userDescription } : {}),
    });
    let payloadPreview = canonicalObservabilityJson(report);
    // Select the newest useful records before presenting the exact approval
    // bytes. Later buffer changes never rebuild an approved report.
    while (
      Buffer.byteLength(payloadPreview) > OBSERVABILITY_LIMITS.reportBytes &&
      report.logs?.length
    ) {
      report.logs.shift();
      payloadPreview = canonicalObservabilityJson(report);
    }
    if (Buffer.byteLength(payloadPreview) > OBSERVABILITY_LIMITS.reportBytes)
      throw new ObservationFault('file-limit');
    const manifest = files.length
      ? attachmentManifestSchema.parse({
          schemaVersion: 2,
          policyVersion: 1,
          bundleId: randomUUID(),
          reportId,
          createdAt: report.createdAt,
          items: files.map((file) => {
            const { attachmentId, kind, mediaType, bytes, sha256 } = file.value;
            return { attachmentId, kind, mediaType, bytes, sha256 };
          }),
        })
      : undefined;
    const draft: DiagnosticDraft = {
      draftId: randomUUID(),
      report,
      digest: sha256(payloadPreview),
      payloadPreview,
      attachments: files.map((file) => this.files.view(file)),
      ...(manifest
        ? { manifest, manifestDigest: sha256(canonicalObservabilityJson(manifest)) }
        : {}),
    };
    this.repo.putDraft(draft, this.now());
    return draft;
  }
  private approve(id: string, digest: string, manifestDigest?: string, automatic = false): void {
    this.repo.transaction(() => {
      const policy = this.repo.policy();
      if (policy.noticeSeenVersion < 1) throw new ObservationFault('notice-required');
      const draft = this.repo.drafts().find((item) => item.draftId === id);
      if (!draft) throw new ObservationFault('not-found');
      if (
        draft.digest !== digest ||
        draft.manifestDigest !== manifestDigest ||
        sha256(draft.payloadPreview) !== digest ||
        canonicalObservabilityJson(diagnosticReportSchema.parse(draft.report)) !==
          draft.payloadPreview ||
        (draft.manifest &&
          sha256(canonicalObservabilityJson(attachmentManifestSchema.parse(draft.manifest))) !==
            manifestDigest)
      )
        throw new ObservationFault('approval-mismatch');
      if (
        draft.report.grantMode !== (automatic ? 'ongoing' : 'once') ||
        (automatic && !policy.diagnosticsEnabled)
      )
        throw new ObservationFault('invalid-state');
      for (const item of draft.attachments) {
        const file = this.repo
          .files()
          .find((file) => file.attachmentId === item.attachmentId && !file.reportId);
        if (!file) throw new ObservationFault('not-found');
        this.files.bytes(file);
        file.reportId = draft.report.reportId;
        this.repo.putFile(file);
      }
      this.assertQueueCapacity();
      const payload = canonicalObservabilityJson({
        reportId: draft.report.reportId,
        digest,
        report: draft.report,
      });
      this.repo.putObject({
        objectId: draft.report.reportId,
        purpose: 'diagnostics',
        operation: 'upload',
        payload,
        digest,
        code: draft.report.code,
        capability: capability(),
        grant: {
          grantId: randomUUID(),
          mode: automatic ? 'ongoing' : 'once',
          digest,
          ...(manifestDigest ? { manifestDigest } : {}),
          allEpoch: policy.allEpoch,
          diagnosticsEpoch: policy.diagnosticsEpoch,
          expiresAt: this.now() + OBSERVABILITY_LIMITS.retentionMs,
          active: true,
        },
        basicEpoch: policy.basicEpoch,
        state: 'queued',
        attempts: 0,
        nextAttemptAt: this.now(),
        createdAt: this.now(),
        expiresAt: this.now() + OBSERVABILITY_LIMITS.retentionMs,
        reason: null,
        ...(draft.manifest
          ? { manifest: draft.manifest, manifestDigest, attachmentState: 'queued' as const }
          : {}),
      });
      this.repo.removeDraft(id);
    });
  }
  private permitted(row: QueuedObject): boolean {
    if (row.operation === 'delete') return true;
    const policy = this.repo.policy();
    if (policy.noticeSeenVersion < 1 || row.expiresAt <= this.now()) return false;
    if (row.purpose === 'basic')
      return (
        policy.basicEnabled &&
        row.basicEpoch === policy.basicEpoch &&
        !!row.payload &&
        sha256(row.payload) === row.digest
      );
    const grant = row.grant;
    if (!row.payload) return false;
    try {
      const body = JSON.parse(row.payload) as { report?: unknown };
      if (
        sha256(canonicalObservabilityJson(diagnosticReportSchema.parse(body.report))) !==
          row.digest ||
        (row.manifest &&
          sha256(canonicalObservabilityJson(attachmentManifestSchema.parse(row.manifest))) !==
            row.manifestDigest)
      )
        return false;
    } catch (err) {
      getLogger().warn(
        {
          objectId: row.objectId,
          purpose: row.purpose,
          err: err instanceof Error ? err.message : String(err),
        },
        'observability: queued diagnostic payload/manifest validation failed',
      );
      return false;
    }
    return (
      grant?.active === true &&
      grant.expiresAt > this.now() &&
      grant.digest === row.digest &&
      grant.manifestDigest === row.manifestDigest &&
      grant.allEpoch === policy.allEpoch &&
      (grant.mode === 'once' ||
        (policy.diagnosticsEnabled && grant.diagnosticsEpoch === policy.diagnosticsEpoch))
    );
  }
  private revoke(row: QueuedObject, removeRemote = false): void {
    if (row.state === 'deleted') return;
    this.controllers.get(row.objectId)?.abort();
    if (row.grant) row.grant.active = false;
    row.payload = null;
    row.state = removeRemote
      ? 'delete_pending'
      : completed.has(row.state) && ['received', 'available'].includes(row.state)
        ? row.state
        : 'cancelled';
    row.reason = removeRemote ? 'deletion-requested' : 'permission-revoked';
    if (row.manifest && (removeRemote || row.attachmentState !== 'available'))
      row.attachmentState = removeRemote ? 'delete_pending' : 'cancelled';
    if (removeRemote) {
      row.operation = 'delete';
      row.nextAttemptAt = this.now();
      row.attempts = 0;
    }
    this.repo.putObject(row);
    for (const day of this.repo.days())
      if (day.objectId === row.objectId) {
        day.retired = true;
        this.repo.putDay(day);
      }
    for (const file of this.repo.files())
      if (file.reportId === row.objectId) {
        try {
          this.files.remove(file.attachmentId);
        } catch (err) {
          getLogger().warn(
            {
              objectId: row.objectId,
              attachmentId: file.attachmentId,
              err: err instanceof Error ? err.message : String(err),
            },
            'observability: failed removing attachment file during revoke',
          );
          this.fault = 'storage-failed';
        }
      }
  }
  async command(command: ObservabilityCommand): Promise<ObservabilityCommandResult> {
    try {
      let draft: DiagnosticDraft | undefined;
      switch (command.type) {
        case 'acknowledge-notice': {
          const policy = this.repo.policy();
          policy.noticeSeenVersion = command.policyVersion;
          this.repo.savePolicy(policy);
          break;
        }
        case 'set-preferences':
        case 'stop-all-diagnostics':
        case 'disable-all-uploads': {
          this.repo.transaction(() => {
            const policy = this.repo.policy();
            const basic =
              command.type === 'disable-all-uploads'
                ? false
                : command.type === 'set-preferences'
                  ? command.basicEnabled
                  : undefined;
            const diagnostics =
              command.type === 'set-preferences' ? command.diagnosticsEnabled : false;
            if (basic !== undefined && basic !== policy.basicEnabled) {
              policy.basicEpoch++;
              policy.basicEnabled = basic;
            }
            if (diagnostics !== undefined && diagnostics !== policy.diagnosticsEnabled) {
              policy.diagnosticsEpoch++;
              policy.diagnosticsEnabled = diagnostics;
            }
            if (command.type !== 'set-preferences') policy.allEpoch++;
            this.repo.savePolicy(policy);
            for (const row of this.repo.objects())
              if (
                row.operation === 'upload' &&
                ((row.purpose === 'basic' && basic === false) ||
                  (row.purpose === 'diagnostics' &&
                    (command.type !== 'set-preferences' ||
                      (diagnostics === false && row.grant?.mode === 'ongoing'))))
              )
                this.revoke(row);
            if (basic === false)
              for (const day of this.repo.days()) {
                day.retired = true;
                this.repo.putDay(day);
              }
            if (basic === true) this.ensureDay();
          });
          break;
        }
        case 'prepare-report':
          draft = this.prepare(command);
          break;
        case 'approve-report':
          this.approve(command.draftId, command.digest, command.manifestDigest);
          break;
        case 'discard-draft':
          this.repo.removeDraft(command.draftId);
          break;
        case 'remove-file': {
          const file = this.repo.files().find((item) => item.attachmentId === command.attachmentId);
          if (file?.reportId) throw new ObservationFault('invalid-state');
          for (const item of this.repo.drafts())
            if (item.attachments.some((file) => file.attachmentId === command.attachmentId))
              this.repo.removeDraft(item.draftId);
          this.files.remove(command.attachmentId);
          break;
        }
        case 'stage-safe-logs':
        case 'add-safe-logs':
          this.files.generated(
            Buffer.from(canonicalObservabilityJson(this.safeLogPackage())),
            'safe_logs',
          );
          break;
        case 'add-environment':
          this.files.generated(
            Buffer.from(canonicalObservabilityJson(this.environment)),
            'environment',
          );
          break;
        case 'mark-read':
          this.repo.markRead(command.incidentId);
          break;
        case 'clear-notifications':
          this.repo.clearNotifications(command.scope, command.incidentId, command.objectId);
          break;
        case 'capture':
          this.capture(command);
          break;
        case 'cancel':
        case 'delete': {
          const row = this.repo.object(command.objectId);
          if (!row) throw new ObservationFault('not-found');
          if (row.operation === 'delete' && command.type === 'cancel')
            throw new ObservationFault('invalid-state');
          this.revoke(row, command.type === 'delete');
          break;
        }
        case 'delete-all':
          this.repo.transaction(() => {
            for (const row of this.repo.objects()) this.revoke(row, true);
          });
          break;
        case 'retry': {
          const row = this.repo.object(command.objectId);
          if (!row) throw new ObservationFault('not-found');
          if (this.controllers.has(row.objectId)) throw new ObservationFault('invalid-state');
          if (
            row.operation === 'upload' &&
            (!this.permitted(row) ||
              !(
                ['failed', 'queued'].includes(row.state) ||
                (reportAccepted(row) && pendingAttachments(row))
              ))
          )
            throw new ObservationFault('invalid-state');
          if (row.operation === 'delete' && row.state === 'deleted')
            throw new ObservationFault('invalid-state');
          if (row.reason?.startsWith('http-4') && !['http-408', 'http-429'].includes(row.reason))
            throw new ObservationFault('invalid-state');
          row.attempts = 0;
          row.nextAttemptAt = this.now();
          if (row.operation === 'delete') row.state = 'delete_pending';
          else if (reportAccepted(row)) {
            if (row.attachmentState === 'failed') row.attachmentState = 'queued';
          } else row.state = 'queued';
          delete row.dismissed;
          row.reason = null;
          this.repo.putObject(row);
          break;
        }
        default:
          throw new ObservationFault('invalid-state');
      }
      this.changed();
      return { ok: true, snapshot: this.read(), ...(draft ? { draft } : {}) };
    } catch (error) {
      if (!(error instanceof ObservationFault)) this.fault = 'storage-failed';
      this.changed();
      return {
        ok: false,
        error: error instanceof ObservationFault ? error.code : 'storage-failed',
        snapshot: this.read(),
      };
    }
  }
  stageSelectedFiles(
    paths: string[],
    kind?: 'screenshot' | 'text' | 'native_dump',
  ): ObservabilityCommandResult {
    const added: string[] = [];
    try {
      if (paths.length > 5) throw new ObservationFault('file-limit');
      for (const source of paths) added.push(this.files.stage(source, kind).attachmentId);
      const total = this.repo
        .files()
        .filter((item) => !item.reportId)
        .reduce((n, item) => n + item.value.bytes, 0);
      if (total > OBSERVABILITY_LIMITS.bundleBytes) throw new ObservationFault('file-limit');
      this.changed();
      return { ok: true, snapshot: this.read() };
    } catch (error) {
      for (const id of added) this.files.remove(id);
      return {
        ok: false,
        error: error instanceof ObservationFault ? error.code : 'storage-failed',
        snapshot: this.read(),
      };
    }
  }
  exportContents(id: string): string {
    const draft = this.repo.drafts().find((item) => item.draftId === id);
    if (!draft) throw new ObservationFault('not-found');
    return canonicalObservabilityJson({
      report: draft.report,
      digest: draft.digest,
      manifest: draft.manifest,
      manifestDigest: draft.manifestDigest,
      attachments: draft.attachments.map((item) => {
        const file = this.repo.files().find((file) => file.attachmentId === item.attachmentId);
        if (!file) throw new ObservationFault('not-found');
        return {
          attachmentId: item.attachmentId,
          base64: this.files.bytes(file).toString('base64'),
        };
      }),
    });
  }
  private prune(): void {
    const now = this.now();
    this.repo.expireStaleIncidents(now);
    for (const day of this.repo.days()) {
      const dayEnd = Date.parse(`${day.payload.day}T00:00:00.000Z`) + 86400_000;
      if (dayEnd + OBSERVABILITY_LIMITS.retentionMs <= now) {
        day.retired = true;
        this.repo.putDay(day);
        if (!this.repo.object(day.objectId)) this.repo.removeDay(day.objectId);
      }
    }
    for (const draft of this.repo.drafts())
      if (Date.parse(draft.report.createdAt) + OBSERVABILITY_LIMITS.retentionMs <= now)
        this.repo.removeDraft(draft.draftId);
    for (const row of this.repo.objects()) {
      if (
        row.operation === 'upload' &&
        (!completed.has(row.state) || (reportAccepted(row) && pendingAttachments(row))) &&
        row.expiresAt <= now
      ) {
        const accepted = reportAccepted(row);
        this.revoke(row);
        if (accepted) row.attachmentState = 'expired';
        else row.state = 'expired';
        row.reason = 'retention-expired';
        this.repo.putObject(row);
      }
      if (row.operation !== 'delete' && row.createdAt + 30 * 86400_000 <= now) {
        for (const file of this.repo.files())
          if (file.reportId === row.objectId) this.files.remove(file.attachmentId);
        this.repo.removeObject(row.objectId);
        this.repo.removeDay(row.objectId);
      }
    }
    // File bytes have a shorter lifetime than remote deletion capabilities/receipts.
    for (const file of this.repo.files())
      if (file.createdAt + OBSERVABILITY_LIMITS.retentionMs <= now)
        this.files.remove(file.attachmentId);
  }
  async pump(): Promise<void> {
    if (this.disposed) return;
    if (this.pumping) return this.pumping;
    this.pumping = this.drain().finally(() => {
      this.pumping = undefined;
    });
    return this.pumping;
  }
  private async drain(): Promise<void> {
    try {
      this.prune();
      this.queueBasic();
    } catch {
      this.fault = 'storage-failed';
      this.changed();
      return;
    }
    if (!this.transport.endpoint || !this.options.online()) {
      this.changed();
      return;
    }
    for (const candidate of this.repo
      .objects()
      .sort((a, b) => Number(b.operation === 'delete') - Number(a.operation === 'delete'))) {
      if (this.disposed) return;
      if (
        candidate.state === 'deleted' ||
        candidate.nextAttemptAt > this.now() ||
        candidate.attempts >= 5 ||
        (candidate.operation === 'upload' &&
          completed.has(candidate.state) &&
          !(reportAccepted(candidate) && pendingAttachments(candidate))) ||
        candidate.state === 'rejected' ||
        candidate.state === 'expired'
      )
        continue;
      if (!this.permitted(candidate)) {
        this.revoke(candidate);
        continue;
      }
      const controller = new AbortController();
      this.controllers.set(candidate.objectId, controller);
      const pollAttachments = candidate.attachmentState === 'uploaded_unverified';
      if (candidate.operation === 'delete') candidate.state = 'delete_pending';
      else if (reportAccepted(candidate)) {
        if (!pollAttachments) candidate.attachmentState = 'sending';
      } else candidate.state = 'sending';
      candidate.attempts++;
      this.repo.putObject(candidate);
      this.changed();
      const assertPermission = () => {
        controller.signal.throwIfAborted();
        const current = this.repo.object(candidate.objectId);
        if (!current || current.operation !== candidate.operation || !this.permitted(current))
          throw new TransportFault('permission-revoked', false);
      };
      try {
        if (candidate.operation === 'delete') {
          // Parent deletion atomically removes the report and revokes every child.
          // Attachment availability/Drive cleanup must never delay that revocation.
          const pending =
            (await this.transport.deleteReport(candidate, controller.signal)) === 'delete_pending';
          assertPermission();
          if (pending) {
            // Accepted control operation, not a failed send. Drive's residual-session
            // cleanup can span days; persist a bounded cadence across restarts.
            candidate.state = 'delete_pending';
            candidate.attempts = 0;
            candidate.reason = 'delete-pending';
            candidate.nextAttemptAt = this.now() + 6 * 3600_000;
          } else {
            if (candidate.manifest) candidate.attachmentState = 'deleted';
            candidate.state = 'deleted';
            candidate.capability = '';
            candidate.manifest = undefined;
            candidate.reason = null;
            candidate.nextAttemptAt = Number.MAX_SAFE_INTEGER;
          }
        } else {
          if (!reportAccepted(candidate)) {
            const receipt = await this.transport.upload(candidate, controller.signal);
            assertPermission();
            candidate.state = receipt.state;
            candidate.receipt = receipt.receipt;
            candidate.attempts = candidate.manifest ? 1 : 0;
            if (candidate.manifest) candidate.attachmentState = 'sending';
            // The report is already durable remotely. Persist its receipt before
            // any child request can fail or the process can restart.
            if (this.repo.object(candidate.objectId)?.dismissed) candidate.dismissed = true;
            this.repo.putObject(candidate);
            this.changed();
          }
          if (candidate.manifest) {
            if (!pollAttachments) {
              candidate.attachmentState = await this.transport.attachments(
                candidate,
                this.repo,
                this.files,
                controller.signal,
                assertPermission,
              );
              assertPermission();
            } else {
              candidate.attachmentState = await this.transport.attachmentStatus(
                candidate,
                controller.signal,
              );
              assertPermission();
            }
          }
          candidate.attempts = 0;
          if (candidate.attachmentState === 'available')
            for (const file of this.repo.files())
              if (file.reportId === candidate.objectId) {
                try {
                  this.files.remove(file.attachmentId);
                } catch {
                  this.fault = 'storage-failed';
                }
              }
          candidate.nextAttemptAt =
            candidate.attachmentState === 'uploaded_unverified'
              ? this.now() + 60_000
              : Number.MAX_SAFE_INTEGER;
          candidate.reason =
            candidate.attachmentState === 'uploaded_unverified' ? 'verification-pending' : null;
        }
        if (!this.disposed && !controller.signal.aborted) {
          if (this.repo.object(candidate.objectId)?.dismissed) candidate.dismissed = true;
          this.repo.putObject(candidate);
        }
      } catch (error) {
        if (this.disposed) return;
        const current = this.repo.object(candidate.objectId);
        if (
          controller.signal.aborted ||
          !current ||
          current.operation !== candidate.operation ||
          current.state === 'cancelled'
        )
          continue;
        if (current.dismissed) candidate.dismissed = true;
        const fault =
          error instanceof TransportFault
            ? error
            : new TransportFault(
                error instanceof ObservationFault ? error.code : 'local-storage-failed',
                false,
              );
        if (candidate.operation === 'delete') candidate.state = 'delete_pending';
        else if (reportAccepted(candidate))
          candidate.attachmentState = fault.retryable ? 'failed' : 'rejected';
        else candidate.state = fault.retryable ? 'failed' : 'rejected';
        candidate.reason = fault.reason;
        candidate.nextAttemptAt =
          fault.retryable && candidate.attempts < 5
            ? this.now() + Math.max(fault.retryAfterMs, backoffs[candidate.attempts - 1]!)
            : Number.MAX_SAFE_INTEGER;
        this.repo.putObject(candidate);
      } finally {
        this.controllers.delete(candidate.objectId);
        if (!this.disposed) this.changed();
      }
    }
  }
  dispose(): void {
    this.disposed = true;
    for (const controller of this.controllers.values()) controller.abort();
    this.listeners.clear();
  }
}
