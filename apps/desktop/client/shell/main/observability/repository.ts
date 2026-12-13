import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  OBSERVABILITY_LIMITS,
  type AttachmentManifest,
  type BasicSnapshot,
  type DiagnosticDraft,
  type ObservabilityPreferences,
  type SafeDiagnosticEvent,
  type UploadState,
} from '@closure/shared-contracts';

export const INCIDENT_STALE_WINDOW_MS = OBSERVABILITY_LIMITS.retentionMs;

export type StoredObservationIncident = SafeDiagnosticEvent & {
  incidentId: string;
  firstAt: string;
  read: boolean;
  buildId?: string;
  release?: string;
  archived?: boolean;
};

export function isObservationIncidentExpired(
  incident: StoredObservationIncident,
  currentBuildId: string,
  now: number,
): boolean {
  if (incident.archived === true) return true;
  if (!incident.buildId || incident.buildId !== currentBuildId) return true;
  const atMs = Date.parse(incident.at);
  return !Number.isFinite(atMs) || now - atMs >= INCIDENT_STALE_WINDOW_MS;
}

export type Policy = ObservabilityPreferences & {
  allEpoch: number;
  diagnosticsEpoch: number;
  basicEpoch: number;
};
const epoch = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const policySchema = z
  .object({
    basicEnabled: z.boolean(),
    diagnosticsEnabled: z.boolean(),
    noticeSeenVersion: epoch,
    allEpoch: epoch,
    diagnosticsEpoch: epoch,
    basicEpoch: epoch,
  })
  .strict();
export type Grant = {
  grantId: string;
  mode: 'once' | 'ongoing';
  digest: string;
  manifestDigest?: string;
  allEpoch: number;
  diagnosticsEpoch: number;
  expiresAt: number;
  active: boolean;
};
export type QueuedObject = {
  objectId: string;
  purpose: 'basic' | 'diagnostics';
  operation: 'upload' | 'delete';
  code?: SafeDiagnosticEvent['code'];
  payload: string | null;
  digest: string;
  capability: string;
  grant: Grant | null;
  basicEpoch: number;
  state: UploadState;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  expiresAt: number;
  reason: string | null;
  receipt?: string;
  manifest?: AttachmentManifest;
  manifestDigest?: string;
  attachmentState?: UploadState;
  dismissed?: boolean;
};
export type CachedFile = {
  attachmentId: string;
  value: DiagnosticDraft['attachments'][number];
  privatePath: string;
  createdAt: number;
  reportId?: string;
};
export type BasicDay = {
  objectId: string;
  segment: string;
  capability: string;
  payload: BasicSnapshot;
  lastQueuedAt: number;
  retired: boolean;
};

/** These tables use the existing registry connection and its close/WAL lifecycle. */
export class ObservationRepository {
  constructor(
    readonly db: Database.Database,
    private readonly currentBuildId?: string,
    private readonly nowFn?: () => number,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS closure_observation_settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS closure_observation_incidents (id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL,
        value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS closure_basic_days (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS closure_diagnostic_drafts (id TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS closure_upload_outbox (id TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS closure_observation_files (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
  policy(seed: Partial<ObservabilityPreferences> = {}): Policy {
    const row = this.db
      .prepare('SELECT value FROM closure_observation_settings WHERE id=1')
      .get() as { value: string } | undefined;
    if (row) return policySchema.parse(JSON.parse(row.value));
    const value = {
      basicEnabled: seed.basicEnabled ?? true,
      diagnosticsEnabled: seed.diagnosticsEnabled ?? false,
      noticeSeenVersion: seed.noticeSeenVersion ?? 0,
      allEpoch: 0,
      diagnosticsEpoch: 0,
      basicEpoch: 0,
    };
    this.savePolicy(value);
    return value;
  }
  savePolicy(policy: Policy): void {
    this.db
      .prepare(
        'INSERT INTO closure_observation_settings(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(JSON.stringify(policy));
  }
  private list<T>(table: string): T[] {
    return (this.db.prepare(`SELECT value FROM ${table}`).all() as { value: string }[]).map(
      (row) => JSON.parse(row.value) as T,
    );
  }
  objects(): QueuedObject[] {
    return this.list('closure_upload_outbox');
  }
  object(id: string): QueuedObject | undefined {
    return this.objects().find((row) => row.objectId === id);
  }
  putObject(row: QueuedObject): void {
    this.db
      .prepare(
        'INSERT INTO closure_upload_outbox(id,value,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(row.objectId, JSON.stringify(row), row.createdAt);
  }
  removeObject(id: string): void {
    this.db.prepare('DELETE FROM closure_upload_outbox WHERE id=?').run(id);
  }
  days(): BasicDay[] {
    return this.list('closure_basic_days');
  }
  putDay(row: BasicDay): void {
    this.db
      .prepare(
        'INSERT INTO closure_basic_days(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(row.objectId, JSON.stringify(row));
  }
  removeDay(id: string): void {
    this.db.prepare('DELETE FROM closure_basic_days WHERE id=?').run(id);
  }
  drafts(): DiagnosticDraft[] {
    return this.list('closure_diagnostic_drafts');
  }
  putDraft(row: DiagnosticDraft, now: number): void {
    const value = {
      ...row,
      attachments: row.attachments.map(({ previewDataUrl: _image, ...item }) => item),
    };
    this.db
      .prepare('INSERT INTO closure_diagnostic_drafts(id,value,created_at) VALUES(?,?,?)')
      .run(row.draftId, JSON.stringify(value), now);
  }
  removeDraft(id: string): void {
    this.db.prepare('DELETE FROM closure_diagnostic_drafts WHERE id=?').run(id);
  }
  files(): CachedFile[] {
    return this.list('closure_observation_files');
  }
  putFile(row: CachedFile): void {
    const { previewDataUrl: _image, ...metadata } = row.value;
    this.db
      .prepare(
        'INSERT INTO closure_observation_files(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(row.attachmentId, JSON.stringify({ ...row, value: metadata }));
  }
  removeFile(id: string): void {
    this.db.prepare('DELETE FROM closure_observation_files WHERE id=?').run(id);
  }
  rawIncidents(): StoredObservationIncident[] {
    return this.list('closure_observation_incidents');
  }
  incidents(): StoredObservationIncident[] {
    const active = this.rawIncidents().filter((row) => row.archived !== true);
    if (!this.currentBuildId) return active;
    const now = this.nowFn?.() ?? Date.now();
    return active.filter((row) => !isObservationIncidentExpired(row, this.currentBuildId!, now));
  }
  expireStaleIncidents(now = this.nowFn?.() ?? Date.now()): number {
    if (!this.currentBuildId) return 0;
    let archived = 0;
    for (const incident of this.rawIncidents()) {
      if (incident.archived === true) continue;
      if (isObservationIncidentExpired(incident, this.currentBuildId, now)) {
        const updated: StoredObservationIncident = { ...incident, read: true, archived: true };
        this.db
          .prepare('UPDATE closure_observation_incidents SET value=? WHERE id=?')
          .run(JSON.stringify(updated), incident.incidentId);
        archived += 1;
      }
    }
    return archived;
  }
  capture(
    event: SafeDiagnosticEvent,
    incidentId: string,
    now: number,
    buildId = this.currentBuildId,
  ): string {
    const fingerprint = `${event.code}:${event.source}:${event.severity}:${event.outcome}:${event.failureKind ?? 'unknown'}`;
    const row = this.db
      .prepare('SELECT value FROM closure_observation_incidents WHERE fingerprint=?')
      .get(fingerprint) as { value: string } | undefined;
    const previous = row ? (JSON.parse(row.value) as StoredObservationIncident) : undefined;
    const reusable =
      previous !== undefined &&
      (!buildId
        ? previous.archived !== true
        : !isObservationIncidentExpired(previous, buildId, now));
    const value: StoredObservationIncident = {
      ...event,
      incidentId: previous?.incidentId ?? incidentId,
      firstAt: reusable ? previous.firstAt : event.at,
      count: reusable ? Math.min(1_000_000, previous.count + 1) : 1,
      read: false,
      ...(buildId ? { buildId } : {}),
    };
    this.db
      .prepare(
        'INSERT INTO closure_observation_incidents(id,fingerprint,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(fingerprint) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
      )
      .run(value.incidentId, fingerprint, JSON.stringify(value), now);
    this.db
      .prepare(
        'DELETE FROM closure_observation_incidents WHERE updated_at < ? OR id NOT IN (SELECT id FROM closure_observation_incidents ORDER BY updated_at DESC LIMIT 200)',
      )
      .run(now - 30 * 86400_000);
    return value.incidentId;
  }
  markRead(id?: string): void {
    for (const incident of this.rawIncidents())
      if ((!id || incident.incidentId === id) && !incident.read) {
        incident.read = true;
        this.db
          .prepare('UPDATE closure_observation_incidents SET value=? WHERE id=?')
          .run(JSON.stringify(incident), incident.incidentId);
      }
  }
  clearIncidents(id?: string): void {
    if (id) {
      this.db.prepare('DELETE FROM closure_observation_incidents WHERE id=?').run(id);
      return;
    }
    this.db.prepare('DELETE FROM closure_observation_incidents').run();
  }
  dismissUploads(id?: string): void {
    for (const row of this.objects())
      if ((!id || row.objectId === id) && !row.dismissed) {
        row.dismissed = true;
        this.putObject(row);
      }
  }
  clearNotifications(
    scope?: 'all' | 'incidents' | 'uploads',
    incidentId?: string,
    objectId?: string,
  ): void {
    const resolvedScope =
      scope ??
      (incidentId && !objectId ? 'incidents' : objectId && !incidentId ? 'uploads' : 'all');
    this.transaction(() => {
      if (resolvedScope === 'all' || resolvedScope === 'incidents') this.clearIncidents(incidentId);
      if (resolvedScope === 'all' || resolvedScope === 'uploads') this.dismissUploads(objectId);
    });
  }
}
