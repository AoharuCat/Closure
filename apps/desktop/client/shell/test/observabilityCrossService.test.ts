import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { SafeLogRecord } from '@closure/shared-contracts';
import { ObservationService } from '../main/observability/service';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { createWorker } from '../../../../diagnostics-worker/src/index';
import type {
  Database as D1Database,
  Env,
  Result,
  Statement,
} from '../../../../diagnostics-worker/src/platform';
import { FakeDrive } from '../../../../diagnostics-worker/test/fixture';

/** Real SQLite executes the production D1 SQL; only the HTTP/provider boundary is synthetic. */
class SqliteStatement implements Statement {
  private values: unknown[] = [];
  constructor(
    private db: Database.Database,
    private sql: string,
  ) {}
  bind(...values: unknown[]): Statement {
    this.values = values;
    return this;
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.values) as T) ?? null;
  }
  execute<T = Record<string, unknown>>(): Result<T> {
    const statement = this.db.prepare(this.sql);
    if (statement.reader)
      return { success: true, results: statement.all(...this.values) as T[], meta: { changes: 0 } };
    const result = statement.run(...this.values);
    return { success: true, results: [], meta: { changes: result.changes } };
  }
  async all<T>(): Promise<Result<T>> {
    return this.execute<T>();
  }
  async run(): Promise<Result> {
    return this.execute();
  }
}

class SqliteD1 implements D1Database {
  readonly sqlite = new Database(':memory:');
  constructor() {
    this.sqlite.exec(
      readFileSync(
        new URL('../../../../diagnostics-worker/migrations/0001_intake.sql', import.meta.url),
        'utf8',
      ),
    );
  }
  prepare(sql: string): Statement {
    return new SqliteStatement(this.sqlite, sql);
  }
  async batch(statements: Statement[]): Promise<Result[]> {
    return this.sqlite.transaction(() =>
      statements.map((statement) => (statement as SqliteStatement).execute()),
    )();
  }
}

const disposers: (() => void)[] = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
});

function fixture(drive?: FakeDrive, auth?: { workerIngestKey?: string; clientIngestKey?: string }) {
  const cache = mkdtempSync(path.join(os.tmpdir(), 'closure-observation-contract-'));
  const local = new Database(':memory:');
  const cloud = new SqliteD1();
  let timestamp = Date.parse('2026-11-12T12:00:00Z');
  const logs: Record<string, unknown>[] = [];
  const safeRecords: SafeLogRecord[] = [];
  const requests: {
    url: string;
    method: string;
    authorization: string;
    clientTimestamp?: string;
    clientSignature?: string;
    body?: string;
  }[] = [];
  const worker = createWorker({
    now: () => timestamp,
    log: (entry) => logs.push(entry),
    fetcher: drive?.fetch,
  });
  const env: Env = {
    DB: cloud,
    ENABLED: 'true',
    RATE_SECRET: 'synthetic-rate-secret-for-local-contract-only',
    ...(auth?.workerIngestKey ? { INGEST_CLIENT_KEY: auth.workerIngestKey } : {}),
    ...(drive
      ? {
          DRIVE_ENABLED: 'true',
          DRIVE_CLIENT_ID: 'synthetic-client',
          DRIVE_CLIENT_SECRET: 'synthetic-secret',
          DRIVE_REFRESH_TOKEN: 'synthetic-refresh',
          DRIVE_FOLDER_ID: drive.folder().id,
        }
      : {}),
  };
  let online = true;
  const options = {
    db: local,
    cacheDirectory: cache,
    environment: {
      schemaVersion: 1 as const,
      release: '0.5.0',
      buildId: 'af7ac4df',
      platform: 'windows' as const,
      arch: 'x64' as const,
    },
    endpoint: 'https://diagnostics.invalid',
    ingestKey: auth?.clientIngestKey,
    now: () => timestamp,
    online: () => online,
    readSafeLogs: () => safeRecords,
    fetch: async (url: string, init: RequestInit) => {
      const request = new Request(url, init);
      const clientTimestamp = request.headers.get('X-Closure-Client-Timestamp') ?? undefined;
      const clientSignature = request.headers.get('X-Closure-Client-Signature') ?? undefined;
      requests.push({
        url,
        method: request.method,
        authorization: request.headers.get('Authorization') ?? '',
        ...(clientTimestamp ? { clientTimestamp } : {}),
        ...(clientSignature ? { clientSignature } : {}),
        ...(typeof init.body === 'string' ? { body: init.body } : {}),
      });
      return worker.fetch(request, env);
    },
  };
  let service: ObservationService;
  disposers.push(() => {
    service?.dispose();
    local.close();
    cloud.sqlite.close();
    rmSync(cache, { recursive: true, force: true });
  });
  service = new ObservationService(options);
  return {
    get service() {
      return service;
    },
    cloud: cloud.sqlite,
    env,
    logs,
    safeRecords,
    requests,
    cache,
    setOnline(value: boolean) {
      online = value;
    },
    setDriveEnabled(value: boolean) {
      env.DRIVE_ENABLED = String(value);
    },
    advance(ms: number) {
      timestamp += ms;
    },
    cleanup: () => worker.scheduled({}, env),
    restart() {
      service.dispose();
      service = new ObservationService(options);
    },
    replay: (request: {
      url: string;
      method: string;
      authorization: string;
      clientTimestamp?: string;
      clientSignature?: string;
      body?: string;
    }) =>
      worker.fetch(
        new Request(request.url, {
          method: request.method,
          headers: {
            Authorization: request.authorization,
            'Content-Type': 'application/json',
            ...(request.clientTimestamp
              ? { 'X-Closure-Client-Timestamp': request.clientTimestamp }
              : {}),
            ...(request.clientSignature
              ? { 'X-Closure-Client-Signature': request.clientSignature }
              : {}),
          },
          body: request.body,
        }),
        env,
      ),
  };
}

describe('desktop service → real intake Worker → D1 SQL contract', () => {
  it('sends the actual basic snapshot only after notice, replacing rather than accumulating revisions', async () => {
    const f = fixture();
    expect(f.service.read().preferences).toMatchObject({
      basicEnabled: true,
      diagnosticsEnabled: false,
    });
    f.service.recordOperation('save', 'started');
    f.service.recordOperation('save', 'succeeded', 200);
    await f.service.pump();
    expect(f.requests).toHaveLength(0);
    expect(await f.service.command({ type: 'acknowledge-notice', policyVersion: 1 })).toMatchObject(
      { ok: true },
    );
    await f.service.pump();
    const rows = f.cloud.prepare('SELECT revision,body FROM basic_day_snapshots').all() as {
      revision: number;
      body: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].body).operations.save).toMatchObject({
      started: 1,
      succeeded: 1,
      failed: 0,
    });
    const sent = f.requests.find(
      (request) => request.method === 'PUT' && request.url.includes('/v1/basic/'),
    )!;
    expect(sent).toBeDefined();
    expect((await f.replay(sent)).ok).toBe(true);
    expect(f.cloud.prepare('SELECT count(*) AS n FROM basic_day_snapshots').get()).toEqual({
      n: 1,
    });
  });

  it('preserves exactly approved report bytes across restart, then deletes with uploads disabled and rejects replay', async () => {
    const f = fixture();
    f.setOnline(false);
    await f.service.command({ type: 'set-preferences', basicEnabled: false });
    await f.service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    await f.service.command({
      type: 'capture',
      code: 'storage_failed',
      source: 'storage',
      severity: 'error',
      outcome: 'failed',
    });
    f.safeRecords.push({
      at: '2026-11-12T12:00:00.000Z',
      source: 'main',
      level: 'error',
      event: 'diagnostic local operation failed',
      error: {
        type: 'TypeError',
        frames: [{ file: 'main/observability/service.ts', line: 42, column: 7 }],
      },
    });
    const prepared = await f.service.command({
      type: 'prepare-report',
      attachmentIds: [],
      includeSafeEvents: true,
      userDescription: 'Synthetic reproduction explicitly shared by the user.',
    });
    if (!prepared.ok || !prepared.draft) throw new Error('report draft was not prepared');
    const draft = prepared.draft;
    expect(draft.report.logs).toEqual(f.safeRecords);
    expect(createHash('sha256').update(draft.payloadPreview).digest('hex')).toBe(draft.digest);
    expect(
      await f.service.command({
        type: 'approve-report',
        draftId: draft.draftId,
        digest: draft.digest,
      }),
    ).toMatchObject({ ok: true });
    expect(f.service.read().preferences.diagnosticsEnabled).toBe(false);
    // Later log activity and even mutation of the producer's original object
    // cannot silently alter the diagnostic context that was previewed.
    f.safeRecords[0].error!.frames[0].line = 99;
    f.safeRecords.push({
      at: '2026-11-12T12:00:01.000Z',
      source: 'agent',
      level: 'warn',
      event: 'diagnostic local operation failed',
    });
    await f.service.command({
      type: 'capture',
      code: 'network_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'unknown',
    });
    f.restart();
    f.setOnline(true);
    await f.service.pump();
    const stored = f.cloud.prepare('SELECT id,body,digest FROM diagnostic_reports').get() as {
      id: string;
      body: string;
      digest: string;
    };
    expect(stored).toEqual({
      id: draft.report.reportId,
      body: draft.payloadPreview,
      digest: draft.digest,
    });
    expect(JSON.parse(stored.body).logs).toEqual([
      {
        at: '2026-11-12T12:00:00.000Z',
        source: 'main',
        level: 'error',
        event: 'diagnostic local operation failed',
        error: {
          type: 'TypeError',
          frames: [{ file: 'main/observability/service.ts', line: 42, column: 7 }],
        },
      },
    ]);
    expect(f.service.read().uploads.find((row) => row.objectId === stored.id)?.state).toBe(
      'available',
    );
    const sent = f.requests.find(
      (request) => request.url.endsWith('/v1/reports') && request.method === 'POST',
    )!;
    expect((await f.replay(sent)).ok).toBe(true);
    expect(f.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()).toEqual({ n: 1 });
    await f.service.command({ type: 'disable-all-uploads' });
    await f.service.command({ type: 'delete', objectId: stored.id });
    await f.service.pump();
    expect(f.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()).toEqual({ n: 0 });
    expect(f.service.read().uploads.find((row) => row.objectId === stored.id)?.state).toBe(
      'deleted',
    );
    expect((await f.replay(sent)).status).toBe(410);
    const emitted = JSON.stringify(f.logs);
    expect(emitted).not.toContain(sent.authorization);
    expect(emitted).not.toContain('Synthetic reproduction');
  });

  it('resumes the sealed attachment through the real desktop transport and keeps deletion pending until upstream cleanup', async () => {
    const drive = new FakeDrive();
    const f = fixture(drive);
    f.setOnline(false);
    await f.service.command({ type: 'set-preferences', basicEnabled: false });
    await f.service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    const content = 'Synthetic selected attachment.\n'.repeat(10_000);
    const source = path.join(f.cache, 'selected-reproduction.txt');
    writeFileSync(source, content);
    // The main-process file picker grants only this explicitly selected input.
    expect(f.service.stageSelectedFiles([source])).toMatchObject({ ok: false });
    allowPath(source);
    try {
      expect(f.service.stageSelectedFiles([source])).toMatchObject({ ok: true });
    } finally {
      revokePath(source);
    }
    const item = f.service.read().stagedAttachments[0];
    const prepared = await f.service.command({
      type: 'prepare-report',
      attachmentIds: [item.attachmentId],
      includeSafeEvents: false,
    });
    if (!prepared.ok || !prepared.draft?.manifestDigest)
      throw new Error('attachment draft was not prepared');
    const draft = prepared.draft;
    await f.service.command({
      type: 'approve-report',
      draftId: draft.draftId,
      digest: draft.digest,
      manifestDigest: draft.manifestDigest,
    });
    // A later source edit cannot change the approved copy or the transmitted hash.
    writeFileSync(source, 'A different file after approval.');
    drive.failAfterCommit = true;
    f.setOnline(true);
    await f.service.pump();
    expect(
      f.service.read().uploads.find((row) => row.objectId === draft.report.reportId),
    ).toMatchObject({
      state: 'available',
      attachmentState: 'failed',
      receipt: draft.report.reportId,
    });
    f.restart();
    expect(
      await f.service.command({ type: 'retry', objectId: draft.report.reportId }),
    ).toMatchObject({ ok: true });
    await f.service.pump();
    const uploaded = f.service
      .read()
      .uploads.find((row) => row.objectId === draft.report.reportId)!;
    expect(uploaded).toMatchObject({
      state: 'available',
      attachmentState: 'available',
      attachmentCount: 1,
    });
    expect(drive.sequence).toBe(1);
    expect(drive.files.size).toBe(1);
    expect(Buffer.from([...drive.files.values()][0].data).toString('utf8')).toBe(content);
    const outbound = JSON.stringify(f.requests);
    expect(outbound).not.toContain('upload_id=');
    expect(outbound).not.toContain('synthetic-access-token');
    await f.service.command({ type: 'disable-all-uploads' });
    await f.service.command({ type: 'delete', objectId: draft.report.reportId });
    await f.service.pump();
    expect(
      f.service.read().uploads.find((row) => row.objectId === draft.report.reportId)?.state,
    ).toBe('delete_pending');
    // Access revocation must remove the report text immediately, independently
    // of the longer physical-cleanup confirmation for uploaded files.
    expect(f.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()).toEqual({ n: 0 });
    await f.cleanup();
    expect(drive.files.size).toBe(0);
    // Pending physical cleanup is a normal multi-day protocol state, not five
    // failed uploads. Periodic checks must still converge without a manual retry.
    for (let check = 0; check < 6; check++) {
      f.advance(6 * 3600_000);
      await f.service.pump();
    }
    f.restart();
    f.advance(9 * 86400_000);
    await f.cleanup();
    await f.service.pump();
    expect(
      f.service.read().uploads.find((row) => row.objectId === draft.report.reportId)?.state,
    ).toBe('deleted');
    expect(f.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()).toEqual({ n: 0 });
  });

  it('deletes a received report when Drive was disabled before its manifest arrived, and blocks a late manifest', async () => {
    const f = fixture(new FakeDrive());
    f.setOnline(false);
    await f.service.command({ type: 'set-preferences', basicEnabled: false });
    await f.service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    const source = path.join(f.cache, 'selected-before-maintenance.txt');
    writeFileSync(source, 'A synthetic user-selected reproduction.');
    allowPath(source);
    try {
      expect(f.service.stageSelectedFiles([source])).toMatchObject({ ok: true });
    } finally {
      revokePath(source);
    }
    const prepared = await f.service.command({
      type: 'prepare-report',
      attachmentIds: [f.service.read().stagedAttachments[0].attachmentId],
      includeSafeEvents: false,
      userDescription: 'Explicitly shared synthetic report text.',
    });
    if (!prepared.ok || !prepared.draft?.manifestDigest)
      throw new Error('attachment draft was not prepared');
    const draft = prepared.draft;
    await f.service.command({
      type: 'approve-report',
      draftId: draft.draftId,
      digest: draft.digest,
      manifestDigest: draft.manifestDigest,
    });
    f.setDriveEnabled(false);
    f.setOnline(true);
    await f.service.pump();
    expect(f.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()).toEqual({ n: 1 });
    expect(f.cloud.prepare('SELECT count(*) AS n FROM attachment_bundles').get()).toEqual({ n: 0 });
    const lateManifest = f.requests.find(
      (request) => request.method === 'POST' && request.url.endsWith('/attachment-bundles'),
    )!;
    expect(lateManifest).toBeDefined();
    await f.service.command({ type: 'delete', objectId: draft.report.reportId });
    await f.service.pump();
    expect(f.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()).toEqual({ n: 0 });
    expect(
      f.service.read().uploads.find((row) => row.objectId === draft.report.reportId)?.state,
    ).toBe('deleted');
    f.setDriveEnabled(true);
    expect((await f.replay(lateManifest)).status).toBe(410);
    expect(f.cloud.prepare('SELECT count(*) AS n FROM attachment_bundles').get()).toEqual({ n: 0 });
  });

  it('accepts deletion before the first report or manifest arrives and never resurrects the sealed upload', async () => {
    const f = fixture(new FakeDrive());
    f.setOnline(false);
    await f.service.command({ type: 'set-preferences', basicEnabled: false });
    await f.service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    await f.service.command({ type: 'stage-safe-logs' });
    const attachmentId = f.service.read().stagedAttachments[0].attachmentId;
    const prepared = await f.service.command({
      type: 'prepare-report',
      attachmentIds: [attachmentId],
      includeSafeEvents: false,
    });
    if (!prepared.ok || !prepared.draft?.manifestDigest)
      throw new Error('attachment draft was not prepared');
    const draft = prepared.draft;
    await f.service.command({
      type: 'approve-report',
      draftId: draft.draftId,
      digest: draft.digest,
      manifestDigest: draft.manifestDigest,
    });
    const sealed = f.service.repo.object(draft.report.reportId)!;
    const authorization = `Bearer ${sealed.capability}`;
    const lateReport = {
      url: 'https://diagnostics.invalid/v1/reports',
      method: 'POST',
      authorization,
      body: sealed.payload!,
    };
    const lateManifest = {
      url: `https://diagnostics.invalid/v2/reports/${draft.report.reportId}/attachment-bundles`,
      method: 'POST',
      authorization,
      body: JSON.stringify({ digest: draft.manifestDigest, manifest: draft.manifest }),
    };
    await f.service.command({ type: 'delete', objectId: draft.report.reportId });
    f.setOnline(true);
    await f.service.pump();
    expect(
      f.service.read().uploads.find((row) => row.objectId === draft.report.reportId)?.state,
    ).toBe('deleted');
    expect((await f.replay(lateReport)).status).toBe(410);
    expect((await f.replay(lateManifest)).status).toBe(410);
    expect(f.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()).toEqual({ n: 0 });
    expect(f.cloud.prepare('SELECT count(*) AS n FROM attachment_bundles').get()).toEqual({ n: 0 });
  });

  it('closes the end-to-end HMAC-SHA256 client admission loop, rejects unsigned fork traffic with zero budget spend, and preserves DELETE across key rotation', async () => {
    const sharedKey = 'abcdef0123456789'.repeat(4);

    // 1. Unsigned client against INGEST_CLIENT_KEY-protected Worker fails 403 non-retryably without charging any D1 budget.
    const unsignedClient = fixture(undefined, { workerIngestKey: sharedKey });
    await unsignedClient.service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    unsignedClient.service.recordOperation('open', 'succeeded');
    const unsignedDraft = await unsignedClient.service.command({
      type: 'prepare-report',
      attachmentIds: [],
      includeSafeEvents: false,
    });
    if (!unsignedDraft.ok || !unsignedDraft.draft) throw new Error('unsigned draft missing');
    await unsignedClient.service.command({
      type: 'approve-report',
      draftId: unsignedDraft.draft.draftId,
      digest: unsignedDraft.draft.digest,
    });
    await unsignedClient.service.pump();
    expect(
      unsignedClient.service
        .read()
        .uploads.find((row) => row.objectId === unsignedDraft.draft!.report.reportId),
    ).toMatchObject({ state: 'rejected', reason: 'http-403' });
    expect(unsignedClient.cloud.prepare('SELECT count(*) AS n FROM budgets').get()).toEqual({
      n: 0,
    });
    expect(
      unsignedClient.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get(),
    ).toEqual({ n: 0 });

    // 2. Official signed client uploads basic snapshot, report, and attachment bundle end-to-end, then deletes after key rotation.
    const drive = new FakeDrive();
    const signedClient = fixture(drive, { workerIngestKey: sharedKey, clientIngestKey: sharedKey });
    await signedClient.service.command({ type: 'acknowledge-notice', policyVersion: 1 });
    signedClient.service.recordOperation('save', 'succeeded', 120);
    const attachmentPath = path.join(signedClient.cache, 'hmac-verified.txt');
    writeFileSync(attachmentPath, 'Signed attachment payload.\n');
    allowPath(attachmentPath);
    try {
      expect(signedClient.service.stageSelectedFiles([attachmentPath])).toMatchObject({ ok: true });
    } finally {
      revokePath(attachmentPath);
    }
    const item = signedClient.service.read().stagedAttachments[0]!;
    const prepared = await signedClient.service.command({
      type: 'prepare-report',
      attachmentIds: [item.attachmentId],
      includeSafeEvents: false,
    });
    if (!prepared.ok || !prepared.draft?.manifestDigest)
      throw new Error('signed attachment draft missing');
    await signedClient.service.command({
      type: 'approve-report',
      draftId: prepared.draft.draftId,
      digest: prepared.draft.digest,
      manifestDigest: prepared.draft.manifestDigest,
    });
    await signedClient.service.pump();

    expect(
      signedClient.cloud.prepare('SELECT count(*) AS n FROM basic_day_snapshots').get(),
    ).toEqual({ n: 1 });
    expect(
      signedClient.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get(),
    ).toEqual({ n: 1 });
    expect(
      signedClient.service
        .read()
        .uploads.find((row) => row.objectId === prepared.draft!.report.reportId),
    ).toMatchObject({ state: 'available', attachmentState: 'available' });

    // Replaying a signed request outside the ±600s replay window fails 403 unauthorized_client.
    const capturedReportPost = signedClient.requests.find(
      (r) => r.method === 'POST' && r.url.endsWith('/v1/reports'),
    )!;
    expect(capturedReportPost.clientSignature).toMatch(/^[a-f0-9]{64}$/);
    signedClient.advance(601_000);
    const expiredReplay = await signedClient.replay(capturedReportPost);
    expect(expiredReplay.status).toBe(403);
    expect(await expiredReplay.json()).toMatchObject({ error: 'unauthorized_client' });

    // Rotate INGEST_CLIENT_KEY on Worker -> client DELETE still succeeds using only Bearer capability!
    signedClient.env.INGEST_CLIENT_KEY = '9988776655443322'.repeat(4);
    await signedClient.service.command({
      type: 'delete',
      objectId: prepared.draft.report.reportId,
    });
    await signedClient.service.pump();
    expect(
      signedClient.cloud.prepare('SELECT count(*) AS n FROM diagnostic_reports').get(),
    ).toEqual({ n: 0 });
    expect(
      signedClient.service
        .read()
        .uploads.find((row) => row.objectId === prepared.draft!.report.reportId)?.state,
    ).toBe('delete_pending');
  });
});
