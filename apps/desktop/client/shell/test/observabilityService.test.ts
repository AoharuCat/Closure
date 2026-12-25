import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalObservabilityJson,
  safeLogPackageSchema,
  type DiagnosticDraft,
  type SafeLogRecord,
} from '@closure/shared-contracts';
import { ObservationService } from '../main/observability/service';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { sha256 } from '../main/observability/files';

const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const roots: string[] = [],
  connections: Database.Database[] = [],
  services: ObservationService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const db of connections.splice(0)) db.close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(
  options: {
    endpoint?: string;
    offline?: boolean;
    initialBasic?: boolean;
    fetch?: typeof fetch;
    readSafeLogs?: () => unknown[];
  } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-observation-'));
  roots.push(root);
  const db = new Database(path.join(root, 'registry.db'));
  connections.push(db);
  let now = Date.parse('2026-11-12T08:00:00.000Z');
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (options.fetch) return options.fetch(url, init);
    if (init.method === 'DELETE') return json({ state: 'deleted' });
    if (url.includes('/v1/basic/'))
      return json({ state: 'available', storedRevision: JSON.parse(init.body as string).revision });
    return json({ state: 'available', receipt: 'synthetic-receipt' });
  });
  const make = (offline = options.offline ?? false, buildId = 'af7ac4df') => {
    const service = new ObservationService({
      db,
      cacheDirectory: path.join(root, 'cache'),
      environment: {
        schemaVersion: 1,
        release: '0.5.0',
        buildId,
        platform: 'windows',
        arch: 'x64',
      },
      endpoint: options.endpoint ?? 'https://diagnostics.invalid',
      fetch: fetcher,
      online: () => !offline,
      now: () => now,
      initialPreferences: { basicEnabled: options.initialBasic ?? false },
      readSafeLogs: options.readSafeLogs,
    });
    services.push(service);
    return service;
  };
  const service = make();
  return {
    service,
    make,
    db,
    calls,
    root,
    fetcher,
    advance: (ms: number) => {
      now += ms;
    },
    acknowledge: () => service.command({ type: 'acknowledge-notice', policyVersion: 1 }),
  };
}
async function draft(
  service: ObservationService,
  attachmentIds: string[] = [],
): Promise<DiagnosticDraft> {
  const result = await service.command({
    type: 'prepare-report',
    attachmentIds,
    includeSafeEvents: true,
  });
  expect(result.ok).toBe(true);
  if (!result.ok || !result.draft) throw new Error('missing draft');
  return result.draft;
}
async function approve(service: ObservationService, value: DiagnosticDraft) {
  return service.command({
    type: 'approve-report',
    draftId: value.draftId,
    digest: value.digest,
    manifestDigest: value.manifestDigest,
  });
}
describe('durable desktop observability', () => {
  it('defaults basic on, diagnostics off; notice gates all sending and an explicit false survives restart', async () => {
    const f = fixture({ initialBasic: true });
    expect(f.service.read().preferences).toEqual({
      basicEnabled: true,
      diagnosticsEnabled: false,
      noticeSeenVersion: 0,
    });
    f.service.recordOperation('save', 'succeeded');
    await f.service.pump();
    expect(f.calls).toHaveLength(0);
    await f.service.command({ type: 'set-preferences', basicEnabled: false });
    await f.acknowledge();
    await f.service.pump();
    expect(f.calls).toHaveLength(0);
    f.service.dispose();
    const restarted = f.make();
    expect(restarted.read().preferences.basicEnabled).toBe(false);
    await restarted.pump();
    expect(f.calls).toHaveLength(0);
  });
  it('keeps a sealed manual grant independent of ongoing permission and never rebuilds its approved bytes', async () => {
    const f = fixture();
    await f.acknowledge();
    await f.service.command({ type: 'set-preferences', diagnosticsEnabled: true });
    f.service.capture({
      code: 'unexpected_error',
      source: 'main',
      severity: 'error',
      outcome: 'unknown',
      failureKind: 'bug',
    });
    const value = await draft(f.service);
    await approve(f.service, value);
    const sealed = f.service.repo.object(value.report.reportId)!;
    await f.service.command({ type: 'set-preferences', diagnosticsEnabled: false });
    expect(f.service.repo.object(value.report.reportId)!.state).toBe('queued');
    expect(
      f.service
        .read()
        .uploads.some((row) => row.trigger === 'automatic' && row.state === 'cancelled'),
    ).toBe(true);
    f.service.capture({
      code: 'renderer_error',
      source: 'renderer',
      severity: 'fatal',
      outcome: 'failed',
    });
    f.service.dispose();
    const restarted = f.make();
    await restarted.pump();
    const sent = f.calls.find(
      (call) => call.init.method === 'POST' && call.url.endsWith('/v1/reports'),
    )!;
    expect(sent.init.body).toBe(sealed.payload);
    expect(sha256(canonicalObservabilityJson(JSON.parse(sent.init.body as string).report))).toBe(
      value.digest,
    );
    expect(restarted.repo.object(value.report.reportId)!.state).toBe('available');
    expect(JSON.stringify(restarted.read())).not.toContain(sealed.capability);
    expect(sealed.capability).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it('projects automatic fields without raw error/message/stack/path/key/model content', async () => {
    const f = fixture();
    const secret = 'SECRET_SENTINEL_private_path_API_KEY_model_reply';
    f.service.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'auth',
      message: secret,
      stack: secret,
      content: secret,
      keyId: secret,
      path: secret,
      modelId: secret,
    } as never);
    const value = await draft(f.service);
    expect(JSON.stringify(f.service.read()) + value.payloadPreview).not.toContain(secret);
    await f.acknowledge();
    await f.service.command({ type: 'set-preferences', diagnosticsEnabled: true });
    f.service.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'warning',
      outcome: 'failed',
      failureKind: 'quota',
    });
    expect(f.service.repo.objects()).toHaveLength(0);
    await f.service.command({ type: 'stage-safe-logs' });
    const item = f.service.read().stagedAttachments[0]!;
    expect(item.kind).toBe('safe_logs');
    expect(item.previewText).not.toContain(secret);
  });
  it('binds approval to exact report and manifest digests, with immutable main-owned file copies', async () => {
    let received = Buffer.alloc(0),
      attachmentId = '';
    const f = fixture({
      fetch: async (url, init) => {
        const route = String(url);
        if (route.endsWith('/v1/reports')) return json({ state: 'received' });
        if (route.includes('/upload-sessions/') && init?.method === 'PUT') {
          received = Buffer.concat([received, Buffer.from(init.body as Uint8Array)]);
          return json({ offset: received.length });
        }
        if (route.includes('/upload-sessions/')) return json({ offset: received.length });
        if (route.endsWith('/attachment-status'))
          return json({ items: [{ attachmentId, state: 'available', offset: received.length }] });
        return json({ state: 'reserved' });
      },
    });
    await f.acknowledge();
    const source = path.join(f.root, 'private-author-note.txt');
    writeFileSync(source, 'approved-original');
    allowPath(source);
    expect(f.service.stageSelectedFiles([source]).ok).toBe(true);
    attachmentId = f.service.read().stagedAttachments[0]!.attachmentId;
    const value = await draft(f.service, [attachmentId]);
    writeFileSync(source, 'changed-after-preview');
    const wrong = await f.service.command({
      type: 'approve-report',
      draftId: value.draftId,
      digest: '0'.repeat(64),
      manifestDigest: value.manifestDigest,
    });
    expect(wrong).toMatchObject({ ok: false, error: 'approval-mismatch' });
    expect((await approve(f.service, value)).ok).toBe(true);
    await f.service.pump();
    expect(received.toString()).toBe('approved-original');
    const wire = f.calls
      .filter((call) => typeof call.init.body === 'string')
      .map((call) => call.init.body)
      .join('');
    expect(wire).not.toContain('private-author-note');
    expect(wire).not.toContain(f.root);
    expect(f.service.read().uploads[0]!.attachmentState).toBe('available');
  });
  it('caps text previews at 32KiB but hashes and exports the whole copied file', async () => {
    const f = fixture(),
      source = path.join(f.root, 'large.txt');
    const content = 'x'.repeat(40 * 1024);
    writeFileSync(source, content);
    allowPath(source);
    f.service.stageSelectedFiles([source]);
    const item = f.service.read().stagedAttachments[0]!;
    expect(item.previewTruncated).toBe(true);
    expect(Buffer.byteLength(item.previewText!)).toBe(32 * 1024);
    expect(item.sha256).toBe(sha256(content));
    const value = await draft(f.service, [item.attachmentId]);
    expect(JSON.parse(f.service.exportContents(value.draftId)).attachments[0].base64).toBe(
      Buffer.from(content).toString('base64'),
    );
  });
  it('seals selected safe-log bytes and useful application frames without selecting an attachment or sharing later logs', async () => {
    const record: SafeLogRecord = {
      at: '2026-11-12T07:59:00.000Z',
      source: 'main',
      level: 'error',
      event: 'uncaughtException',
      error: { type: 'TypeError', frames: [{ file: 'main/index.js', line: 10, column: 2 }] },
    };
    let records: unknown[] = [
      record,
      { ...record, meta: 'SECRET_SENTINEL_raw_key_model_reply' },
      { ...record, event: 'SECRET_SENTINEL' },
    ];
    const f = fixture({ readSafeLogs: () => records });
    const without = await f.service.command({
      type: 'prepare-report',
      attachmentIds: [],
      includeSafeEvents: false,
    });
    expect(without.ok && without.draft?.report.logs).toBeUndefined();
    expect((await f.service.command({ type: 'stage-safe-logs' })).ok).toBe(true);
    const selected = f.service.repo.files()[0]!,
      bytes = f.service.files.bytes(selected);
    const logPackage = safeLogPackageSchema.parse(JSON.parse(bytes.toString('utf8')));
    expect(logPackage.records).toEqual([record]);
    expect(selected.value.previewText).toBe(bytes.toString('utf8'));
    expect(selected.value.sha256).toBe(sha256(bytes));
    const value = await draft(f.service);
    expect(value.report.logs).toEqual([record]);
    expect(value.attachments).toHaveLength(0);
    expect(value.payloadPreview).not.toContain('SECRET_SENTINEL');
    await f.acknowledge();
    await approve(f.service, value);
    records = [{ ...record, at: '2026-11-12T08:01:00.000Z', level: 'fatal' }];
    expect(f.service.files.bytes(selected)).toEqual(bytes);
    await f.service.pump();
    const sent = JSON.parse(
      f.calls.find((call) => call.url.endsWith('/v1/reports'))!.init.body as string,
    );
    expect(sent.report.logs).toEqual([record]);
    expect(sha256(canonicalObservabilityJson(sent.report))).toBe(value.digest);
    expect(sent.report.logs[0].error.frames[0]).toEqual(record.error!.frames[0]);
    expect(f.calls.some((call) => call.url.includes('/attachment-bundles'))).toBe(false);
  });
  it('bounds safe logs to the newest 64 records and forty total frames while respecting ongoing permission', async () => {
    const records: SafeLogRecord[] = Array.from({ length: 80 }, (_, i) => ({
      at: new Date(Date.parse('2026-11-12T07:00:00Z') + i * 1000).toISOString(),
      source: 'agent',
      level: 'error',
      event: 'uncaughtException',
      error: {
        type: 'Error',
        frames: Array.from({ length: 40 }, (_, frame) => ({
          file: 'agent/src/logger.ts',
          line: frame + 1,
          column: 1,
        })),
      },
    }));
    const f = fixture({ readSafeLogs: () => records });
    await f.acknowledge();
    f.service.capture({
      code: 'unexpected_error',
      source: 'main',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'bug',
    });
    expect(f.service.repo.objects()).toHaveLength(0);
    await f.service.command({ type: 'set-preferences', diagnosticsEnabled: true });
    f.service.capture({
      code: 'unexpected_error',
      source: 'main',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'bug',
    });
    const envelope = JSON.parse(f.service.repo.objects()[0]!.payload!);
    expect(envelope.report.logs).toHaveLength(64);
    expect(envelope.report.logs.at(-1)).toEqual(records.at(-1));
    expect(
      envelope.report.logs.reduce(
        (n: number, record: SafeLogRecord) => n + (record.error?.frames.length ?? 0),
        0,
      ),
    ).toBe(40);
    expect(f.service.repo.objects()[0]!.manifest).toBeUndefined();
    await f.service.command({ type: 'stage-safe-logs' });
    const file = f.service.repo.files()[0]!,
      bytes = f.service.files.bytes(file);
    expect(safeLogPackageSchema.safeParse(JSON.parse(bytes.toString('utf8'))).success).toBe(true);
    expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
    expect(file.value.previewText).toBe(bytes.subarray(0, 32 * 1024).toString('utf8'));
  });
  it('keeps image bytes in the private FS copy, with on-demand preview rather than SQLite base64 bodies', async () => {
    const f = fixture(),
      source = path.join(f.root, 'selected.png');
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/gd0AAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(source, bytes);
    allowPath(source);
    expect(f.service.stageSelectedFiles([source]).ok).toBe(true);
    const item = f.service.read().stagedAttachments[0]!;
    expect(item.previewDataUrl).toBe(`data:image/png;base64,${bytes.toString('base64')}`);
    const value = await draft(f.service, [item.attachmentId]);
    const files = f.db.prepare('SELECT value FROM closure_observation_files').get() as {
      value: string;
    };
    const drafts = f.db
      .prepare('SELECT value FROM closure_diagnostic_drafts WHERE id=?')
      .get(value.draftId) as { value: string };
    expect(files.value + drafts.value).not.toContain(bytes.toString('base64'));
  });
  it('recovers interrupted sends, bounds retries, and keeps delete control live after disabling all uploads', async () => {
    let deletion = false;
    const f = fixture({
      offline: true,
      fetch: async (_url, init) => {
        if (init?.method === 'DELETE') {
          deletion = true;
          return json({ state: 'deleted' });
        }
        throw new TypeError('SECRET_SENTINEL never persists');
      },
    });
    await f.acknowledge();
    const value = await draft(f.service);
    await approve(f.service, value);
    await f.service.pump();
    expect(f.calls).toHaveLength(0);
    const row = f.service.repo.object(value.report.reportId)!;
    row.state = 'sending';
    f.service.repo.putObject(row);
    f.service.dispose();
    const restarted = f.make(false);
    expect(restarted.read().uploads[0]!.state).toBe('queued');
    for (let i = 0; i < 8; i++) {
      await restarted.pump();
      f.advance(86400_000 / 2);
    }
    expect(f.calls).toHaveLength(5);
    expect(restarted.read().uploads[0]!.attempts).toBe(5);
    expect(JSON.stringify(restarted.read())).not.toContain('SECRET_SENTINEL');
    await restarted.command({ type: 'disable-all-uploads' });
    await restarted.command({ type: 'delete', objectId: value.report.reportId });
    restarted.dispose();
    const deleting = f.make(false);
    await deleting.pump();
    expect(deletion).toBe(true);
    expect(deleting.read().uploads[0]!.state).toBe('deleted');
  });
  it('cancels an in-flight upload without late receipt resurrecting it, then deletes independently', async () => {
    let resolve!: (value: Response) => void;
    const f = fixture({
      fetch: async (_url, init) =>
        init?.method === 'DELETE'
          ? json({ state: 'deleted' })
          : new Promise<Response>((ready) => {
              resolve = ready;
            }),
    });
    await f.acknowledge();
    const value = await draft(f.service);
    await approve(f.service, value);
    const sending = f.service.pump();
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    await f.service.command({ type: 'cancel', objectId: value.report.reportId });
    resolve(json({ state: 'available' }));
    await sending;
    expect(f.service.read().uploads[0]!.state).toBe('cancelled');
    expect(f.service.repo.object(value.report.reportId)!.payload).toBeNull();
    await f.service.command({ type: 'disable-all-uploads' });
    await f.service.command({ type: 'delete', objectId: value.report.reportId });
    await f.service.pump();
    expect(f.service.read().uploads[0]!.state).toBe('deleted');
  });
  it('expires every retained attachment after seven days and keeps deletion credentials without bytes', async () => {
    const f = fixture({ offline: true });
    await f.acknowledge();
    const source = path.join(f.root, 'pending.txt');
    writeFileSync(source, 'selected-content');
    allowPath(source);
    f.service.stageSelectedFiles([source]);
    const value = await draft(f.service, [f.service.read().stagedAttachments[0]!.attachmentId]);
    await approve(f.service, value);
    const capability = f.service.repo.object(value.report.reportId)!.capability;
    f.advance(7 * 86400_000 + 1);
    await f.service.pump();
    expect(f.service.repo.files()).toHaveLength(0);
    expect(f.service.repo.object(value.report.reportId)).toMatchObject({
      state: 'expired',
      payload: null,
      capability,
    });
    await f.service.command({ type: 'delete', objectId: value.report.reportId });
    expect(f.service.read().uploads[0]!.state).toBe('delete_pending');
  });
  it.each(['bundle-absent', 'cleanup-pending'] as const)(
    'deletes the parent body immediately when %s, using only parent authority',
    async (situation) => {
      let reportBodyPresent = false,
        cleaned = false,
        attachmentId = '';
      const f = fixture({
        fetch: async (url, init) => {
          const route = String(url);
          if (init?.method === 'DELETE' && route.includes('/v2/attachment-bundles/')) {
            return situation === 'bundle-absent'
              ? new Response(null, { status: 404 })
              : json({ state: 'delete_pending' });
          }
          if (init?.method === 'DELETE' && route.includes('/v1/reports/')) {
            reportBodyPresent = false;
            return json({
              state: situation === 'cleanup-pending' && !cleaned ? 'delete_pending' : 'deleted',
            });
          }
          if (route.endsWith('/v1/reports')) {
            reportBodyPresent = true;
            return json({ state: 'available' });
          }
          if (route.endsWith('/attachment-bundles') && situation === 'bundle-absent')
            return new Response(null, { status: 503 });
          if (route.includes('/upload-sessions/'))
            return json({ offset: init?.method === 'PUT' ? 3 : 0 });
          if (route.endsWith('/attachment-status'))
            return json({ items: [{ attachmentId, state: 'available', offset: 3 }] });
          return json({ state: 'reserved' });
        },
      });
      await f.acknowledge();
      const source = path.join(f.root, 'reproduction.txt');
      writeFileSync(source, 'abc');
      allowPath(source);
      f.service.stageSelectedFiles([source]);
      attachmentId = f.service.read().stagedAttachments[0]!.attachmentId;
      const value = await draft(f.service, [attachmentId]);
      await approve(f.service, value);
      await f.service.pump();
      expect(reportBodyPresent).toBe(true);
      // Existing durable rows from the earlier client can retain this now-ignored field.
      const oldRow = f.service.repo.object(value.report.reportId)!;
      f.service.repo.putObject(Object.assign(oldRow, { deleteStage: 'bundle' }));
      const token = oldRow.capability;
      await f.service.command({ type: 'disable-all-uploads' });
      await f.service.command({ type: 'delete', objectId: value.report.reportId });
      await f.service.pump();
      expect(reportBodyPresent).toBe(false);
      expect(
        f.calls.filter((call) => call.init.method === 'DELETE').map((call) => call.url),
      ).toEqual([`https://diagnostics.invalid/v1/reports/${value.report.reportId}`]);
      expect(f.calls.find((call) => call.init.method === 'DELETE')!.init.headers).toMatchObject({
        Authorization: `Bearer ${token}`,
      });
      if (situation === 'cleanup-pending') {
        expect(f.service.read().uploads[0]).toMatchObject({
          state: 'delete_pending',
          attachmentState: 'delete_pending',
          attempts: 0,
        });
        f.service.dispose();
        const restarted = f.make();
        cleaned = true;
        f.advance(6 * 3600_000);
        await restarted.pump();
        expect(restarted.read().uploads[0]).toMatchObject({
          state: 'deleted',
          attachmentState: 'deleted',
        });
      } else expect(f.service.read().uploads[0]!.state).toBe('deleted');
    },
  );
  it('keeps a parent capability rejection visible and never treats it as deletion success', async () => {
    const f = fixture({ fetch: async () => new Response(null, { status: 403 }) });
    await f.acknowledge();
    const value = await draft(f.service);
    await approve(f.service, value);
    const token = f.service.repo.object(value.report.reportId)!.capability;
    await f.service.command({ type: 'delete', objectId: value.report.reportId });
    await f.service.pump();
    expect(f.service.read().uploads[0]).toMatchObject({
      state: 'delete_pending',
      reason: 'http-403',
      nextAttemptAt: null,
    });
    expect(f.service.repo.object(value.report.reportId)!.capability).toBe(token);
    await f.service.pump();
    expect(f.calls).toHaveLength(1);
  });
  it.each(['received', 'available'] as const)(
    'durably preserves a %s parent through bounded child failures, restart and user retry',
    async (parentState) => {
      let failChild = true,
        attachmentId = '',
        service!: ObservationService;
      const f = fixture({
        fetch: async (url, init) => {
          const route = String(url);
          if (route.endsWith('/v1/reports'))
            return json({ state: parentState, receipt: 'durable-parent-receipt' });
          if (route.endsWith('/attachment-bundles')) {
            // This is the first child request: the parent receipt must already be in SQLite.
            expect(service.repo.objects()[0]).toMatchObject({
              state: parentState,
              receipt: 'durable-parent-receipt',
              attachmentState: 'sending',
            });
            return failChild ? new Response(null, { status: 503 }) : json({ state: 'reserved' });
          }
          if (route.includes('/upload-sessions/'))
            return json({ offset: init?.method === 'PUT' ? 3 : 0 });
          if (route.endsWith('/attachment-status'))
            return json({ items: [{ attachmentId, state: 'available', offset: 3 }] });
          return json({ state: 'reserved' });
        },
      });
      service = f.service;
      await f.acknowledge();
      const source = path.join(f.root, 'child.txt');
      writeFileSync(source, 'abc');
      allowPath(source);
      service.stageSelectedFiles([source]);
      attachmentId = service.read().stagedAttachments[0]!.attachmentId;
      const value = await draft(service, [attachmentId]);
      await approve(service, value);
      const sealed = service.repo.object(value.report.reportId)!;
      await service.pump();
      expect(service.read().uploads[0]).toMatchObject({
        state: parentState,
        receipt: 'durable-parent-receipt',
        attachmentState: 'failed',
        attempts: 1,
        reason: 'http-503',
      });
      expect(service.read().uploads[0]!.nextAttemptAt).not.toBeNull();
      service.dispose();
      service = f.make();
      expect(service.read().uploads[0]).toMatchObject({
        state: parentState,
        attachmentState: 'failed',
      });
      for (let i = 0; i < 5; i++) {
        f.advance(6 * 3600_000);
        await service.pump();
      }
      expect(service.read().uploads[0]).toMatchObject({
        state: parentState,
        attachmentState: 'failed',
        attempts: 5,
        nextAttemptAt: null,
      });
      expect(f.calls.filter((call) => call.url.endsWith('/v1/reports'))).toHaveLength(1);
      expect(f.calls.filter((call) => call.url.endsWith('/attachment-bundles'))).toHaveLength(5);
      expect(
        f.calls.some((call) => call.init.method === 'GET' && call.url.includes('/v1/reports/')),
      ).toBe(false);
      expect((await service.command({ type: 'retry', objectId: value.report.reportId })).ok).toBe(
        true,
      );
      expect(service.read().uploads[0]).toMatchObject({
        state: parentState,
        attachmentState: 'queued',
        attempts: 0,
      });
      failChild = false;
      await service.pump();
      expect(service.read().uploads[0]).toMatchObject({
        state: parentState,
        attachmentState: 'available',
        receipt: 'durable-parent-receipt',
      });
      expect(service.repo.object(value.report.reportId)).toMatchObject({
        objectId: sealed.objectId,
        payload: sealed.payload,
        digest: sealed.digest,
        capability: sealed.capability,
        manifestDigest: sealed.manifestDigest,
      });
      expect(service.repo.files()).toHaveLength(0);
    },
  );
  it('expires an unfinished child grant after seven days without erasing its accepted parent', async () => {
    const f = fixture({
      fetch: async (url) =>
        String(url).endsWith('/v1/reports')
          ? json({ state: 'available', receipt: 'parent-receipt' })
          : new Response(null, { status: 503 }),
    });
    await f.acknowledge();
    const source = path.join(f.root, 'expiry.txt');
    writeFileSync(source, 'abc');
    allowPath(source);
    f.service.stageSelectedFiles([source]);
    const value = await draft(f.service, [f.service.read().stagedAttachments[0]!.attachmentId]);
    await approve(f.service, value);
    await f.service.pump();
    const calls = f.calls.length;
    f.advance(7 * 86400_000 + 1);
    await f.service.pump();
    expect(f.service.read().uploads[0]).toMatchObject({
      state: 'available',
      receipt: 'parent-receipt',
      attachmentState: 'expired',
      reason: 'retention-expired',
    });
    expect(f.service.repo.object(value.report.reportId)).toMatchObject({
      payload: null,
      grant: { active: false },
    });
    expect(f.service.repo.files()).toHaveLength(0);
    expect(f.calls).toHaveLength(calls);
    expect(
      await f.service.command({ type: 'retry', objectId: value.report.reportId }),
    ).toMatchObject({ ok: false, error: 'invalid-state' });
  });
  it('polls child verification across restart without changing an available parent or consuming failure attempts', async () => {
    let statusReads = 0,
      attachmentId = '';
    const f = fixture({
      fetch: async (url, init) => {
        const route = String(url);
        if (route.endsWith('/v1/reports'))
          return json({ state: 'available', receipt: 'verification-receipt' });
        if (route.includes('/upload-sessions/'))
          return json({ offset: init?.method === 'PUT' ? 3 : 0 });
        if (route.endsWith('/attachment-status'))
          return json({
            items: [
              {
                attachmentId,
                offset: 3,
                state: ++statusReads < 7 ? 'uploaded_unverified' : 'available',
              },
            ],
          });
        return json({ state: 'reserved' });
      },
    });
    await f.acknowledge();
    const source = path.join(f.root, 'verification.txt');
    writeFileSync(source, 'abc');
    allowPath(source);
    f.service.stageSelectedFiles([source]);
    attachmentId = f.service.read().stagedAttachments[0]!.attachmentId;
    const value = await draft(f.service, [attachmentId]);
    await approve(f.service, value);
    await f.service.pump();
    expect(f.service.read().uploads[0]).toMatchObject({
      state: 'available',
      attachmentState: 'uploaded_unverified',
      attempts: 0,
    });
    expect(f.service.read().uploads[0]!.nextAttemptAt).not.toBeNull();
    f.service.dispose();
    const restarted = f.make();
    for (let i = 0; i < 6; i++) {
      f.advance(60_000);
      await restarted.pump();
    }
    expect(restarted.read().uploads[0]).toMatchObject({
      state: 'available',
      receipt: 'verification-receipt',
      attachmentState: 'available',
      attempts: 0,
    });
    expect(f.calls.filter((call) => call.url.endsWith('/v1/reports'))).toHaveLength(1);
    expect(f.calls.filter((call) => call.url.endsWith('/attachment-bundles'))).toHaveLength(1);
    expect(restarted.repo.files()).toHaveLength(0);
  });
  it('recovers an interrupted child and an older receipt-bearing failed row without resending the parent', async () => {
    const f = fixture({ offline: true });
    await f.acknowledge();
    const source = path.join(f.root, 'interrupted.txt');
    writeFileSync(source, 'abc');
    allowPath(source);
    f.service.stageSelectedFiles([source]);
    const value = await draft(f.service, [f.service.read().stagedAttachments[0]!.attachmentId]);
    await approve(f.service, value);
    const row = f.service.repo.object(value.report.reportId)!;
    row.state = 'available';
    row.receipt = 'saved-receipt';
    row.attachmentState = 'sending';
    f.service.repo.putObject(row);
    f.service.dispose();
    const restarted = f.make(true);
    expect(restarted.read().uploads[0]).toMatchObject({
      state: 'available',
      receipt: 'saved-receipt',
      attachmentState: 'queued',
      reason: 'interrupted',
    });
    row.state = 'failed';
    row.attachmentState = 'queued';
    f.service.repo.putObject(row);
    restarted.dispose();
    const migrated = f.make(true);
    expect(migrated.read().uploads[0]).toMatchObject({
      state: 'received',
      receipt: 'saved-receipt',
      attachmentState: 'failed',
    });
    expect(f.calls).toHaveLength(0);
  });
  it('rejects the server-unsupported C0 text set before preview or sealing, without changing source bytes', () => {
    const f = fixture(),
      source = path.join(f.root, 'control.txt');
    allowPath(source);
    for (let code = 0; code < 32; code++) {
      if ([9, 10, 13].includes(code)) continue;
      const bytes = Buffer.from(`before${String.fromCharCode(code)}after`, 'utf8');
      writeFileSync(source, bytes);
      expect(
        f.service.stageSelectedFiles([source], 'text'),
        `control U+${code.toString(16)}`,
      ).toMatchObject({ ok: false, error: 'unsupported-file' });
      expect(readFileSync(source)).toEqual(bytes);
      expect(f.service.repo.files()).toHaveLength(0);
      expect(f.service.repo.drafts()).toHaveLength(0);
    }
    const suffix = Buffer.from('x'.repeat(40 * 1024) + '\u001b[31m');
    writeFileSync(source, suffix);
    expect(f.service.stageSelectedFiles([source], 'text')).toMatchObject({
      ok: false,
      error: 'unsupported-file',
    });
    expect(f.service.repo.files()).toHaveLength(0);
    expect(readFileSync(source)).toEqual(suffix);
  });
  it('preserves supported UTF-8, TAB, LF and CR byte-for-byte instead of sanitizing the selected copy', () => {
    const f = fixture(),
      source = path.join(f.root, 'supported.txt');
    allowPath(source);
    const bytes = Buffer.from('第一行\t列\r\n第二行\nDEL:\u007f', 'utf8');
    writeFileSync(source, bytes);
    expect(f.service.stageSelectedFiles([source], 'text').ok).toBe(true);
    const file = f.service.repo.files()[0]!;
    expect(f.service.files.bytes(file)).toEqual(bytes);
    expect(file.value.sha256).toBe(sha256(bytes));
    expect(file.value.previewText).toBe(bytes.toString('utf8'));
  });
  it('clears notification incidents and durably dismisses feed uploads without cancelling sends or breaking remote deletion', async () => {
    const f = fixture({ offline: true, initialBasic: true });
    await f.acknowledge();
    f.service.recordOperation('save', 'succeeded');
    await f.service.pump();

    // Capture two incidents: mark one read and keep one unread.
    f.service.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'server',
    });
    f.service.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'server',
    });
    f.service.capture({
      code: 'network_failed',
      source: 'provider',
      severity: 'warning',
      outcome: 'failed',
      failureKind: 'network',
    });
    const readIncidentId = f.service
      .read()
      .incidents.find((item) => item.code === 'provider_failed')!.incidentId;
    await f.service.command({ type: 'mark-read', incidentId: readIncidentId });
    expect(f.service.read().incidents).toHaveLength(2);
    expect(
      f.service.read().incidents.find((item) => item.incidentId === readIncidentId)?.read,
    ).toBe(true);

    // Queue a manual diagnostic upload alongside the queued daily basic upload.
    const manualDraft = await draft(f.service);
    await approve(f.service, manualDraft);
    expect(f.service.read().uploads).toHaveLength(2);
    expect(f.service.read().uploads.every((u) => u.dismissed === undefined)).toBe(true);

    // 1) Scope 'incidents': removes both read and unread incidents while keeping uploads undismissed.
    const clearIncRes = await f.service.command({
      type: 'clear-notifications',
      scope: 'incidents',
    });
    expect(clearIncRes.ok).toBe(true);
    expect(f.service.read().incidents).toEqual([]);
    expect(f.service.read().uploads.every((u) => u.dismissed === undefined)).toBe(true);

    // A subsequent fault of the same family starts fresh at count=1 and unread.
    f.service.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'server',
    });
    expect(f.service.read().incidents).toHaveLength(1);
    expect(f.service.read().incidents[0]).toMatchObject({
      code: 'provider_failed',
      count: 1,
      read: false,
    });

    // 2) Scope 'all' (default): clears incidents AND marks uploads dismissed without cancelling or revoking grants.
    const clearAllRes = await f.service.command({ type: 'clear-notifications' });
    expect(clearAllRes.ok).toBe(true);
    expect(f.service.read().incidents).toEqual([]);
    expect(f.service.read().uploads).toHaveLength(2);
    expect(
      f.service.read().uploads.every((u) => u.dismissed === true && u.state === 'queued'),
    ).toBe(true);

    // Same-day basic snapshot revisions keep dismissed=true instead of re-popping into the notification feed.
    f.advance(7 * 3600_000);
    f.service.recordOperation('open', 'succeeded');
    await f.service.pump();
    expect(f.service.read().uploads.find((u) => u.purpose === 'basic')?.dismissed).toBe(true);

    // Survives restart AND still delivers normally + supports remote deletion in PrivacySettingsPage!
    f.service.dispose();
    const online = f.make(false);
    expect(online.read().uploads.every((u) => u.dismissed === true)).toBe(true);
    await online.pump();
    const deliveredManual = online
      .read()
      .uploads.find((u) => u.objectId === manualDraft.report.reportId)!;
    expect(deliveredManual).toMatchObject({
      state: 'available',
      receipt: 'synthetic-receipt',
      dismissed: true,
    });

    expect(
      (await online.command({ type: 'delete', objectId: manualDraft.report.reportId })).ok,
    ).toBe(true);
    await online.pump();
    expect(
      online.read().uploads.find((u) => u.objectId === manualDraft.report.reportId)?.state,
    ).toBe('deleted');
  });
  it('preserves dismissed=true when clear-notifications runs while an upload is actively in-flight', async () => {
    let resolveSend!: (value: Response) => void;
    const f = fixture({
      fetch: async () =>
        new Promise<Response>((ready) => {
          resolveSend = ready;
        }),
    });
    await f.acknowledge();
    const inFlightDraft = await draft(f.service);
    await approve(f.service, inFlightDraft);

    const pumping = f.service.pump();
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf('function'));
    expect(f.service.read().uploads[0]).toMatchObject({ state: 'sending' });

    const clearRes = await f.service.command({ type: 'clear-notifications', scope: 'uploads' });
    expect(clearRes.ok).toBe(true);
    expect(f.service.read().uploads[0]).toMatchObject({ state: 'sending', dismissed: true });

    resolveSend(json({ state: 'available', receipt: 'inflight-receipt' }));
    await pumping;
    expect(f.service.read().uploads[0]).toMatchObject({
      state: 'available',
      receipt: 'inflight-receipt',
      dismissed: true,
    });
  });

  it('auto-archives legacy no-buildId, cross-buildId, and >7d incidents so stale red dots never persist across builds', async () => {
    const f = fixture({ offline: true });

    // Seed two legacy incident rows without buildId (simulating pre-fix 12-08/12-09 DB rows).
    const legacyRows = [
      {
        incidentId: '00000000-0000-4000-8000-000000000101',
        code: 'provider_failed',
        source: 'provider',
        severity: 'error',
        outcome: 'failed',
        failureKind: 'unknown',
        count: 3,
        at: '2026-11-08T10:00:00.000Z',
        firstAt: '2026-11-08T09:00:00.000Z',
        read: false,
      },
      {
        incidentId: '00000000-0000-4000-8000-000000000102',
        code: 'unhandled_rejection',
        source: 'main',
        severity: 'error',
        outcome: 'unknown',
        failureKind: 'unknown',
        count: 1,
        at: '2026-11-09T11:00:00.000Z',
        firstAt: '2026-11-09T11:00:00.000Z',
        read: false,
      },
    ];
    for (const row of legacyRows) {
      f.db
        .prepare(
          'INSERT INTO closure_observation_incidents(id,fingerprint,value,updated_at) VALUES(?,?,?,?)',
        )
        .run(row.incidentId, `legacy:${row.incidentId}`, JSON.stringify(row), Date.parse(row.at));
    }

    // Starting on a new build auto-archives legacy rows without buildId.
    f.service.dispose();
    const buildA = f.make(true, 'aaaa1111');
    expect(buildA.read().incidents).toEqual([]);
    expect(buildA.repo.rawIncidents().every((r) => r.read === true && r.archived === true)).toBe(
      true,
    );

    // Capturing on buildA stays active and unread on buildA within 7 days.
    buildA.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'server',
    });
    expect(buildA.read().incidents).toHaveLength(1);
    expect(buildA.read().incidents[0]).toMatchObject({ read: false, count: 1 });

    // Upgrading to buildB auto-archives buildA's unread incident and resets count on recurrence.
    buildA.dispose();
    const buildB = f.make(true, 'bbbb2222');
    expect(buildB.read().incidents).toEqual([]);
    buildB.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'server',
    });
    expect(buildB.read().incidents).toHaveLength(1);
    expect(buildB.read().incidents[0]).toMatchObject({ read: false, count: 1 });

    // Advancing past the 7-day window auto-expires same-build incidents on read and archives on pump.
    f.advance(7 * 86400_000 + 1);
    expect(buildB.read().incidents).toEqual([]);
    await buildB.pump();
    expect(buildB.repo.rawIncidents().every((r) => r.read === true && r.archived === true)).toBe(
      true,
    );
  });

  it('supports single-item clear-notifications(scope:incidents, incidentId) and mark-read clearing all unread', async () => {
    const f = fixture({ offline: true, initialBasic: true });
    await f.acknowledge();
    f.service.recordOperation('save', 'succeeded');
    await f.service.pump();

    f.service.capture({
      code: 'provider_failed',
      source: 'provider',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'server',
    });
    f.service.capture({
      code: 'network_failed',
      source: 'provider',
      severity: 'warning',
      outcome: 'failed',
      failureKind: 'network',
    });
    const before = f.service.read();
    expect(before.incidents).toHaveLength(2);
    expect(before.uploads).toHaveLength(1);

    const targetId = before.incidents.find((item) => item.code === 'provider_failed')!.incidentId;
    const keptId = before.incidents.find((item) => item.code === 'network_failed')!.incidentId;

    // Single-item dismissal removes only targetId and keeps the other incident + uploads untouched.
    const singleRes = await f.service.command({
      type: 'clear-notifications',
      scope: 'incidents',
      incidentId: targetId,
    });
    expect(singleRes.ok).toBe(true);
    expect(f.service.read().incidents.map((item) => item.incidentId)).toEqual([keptId]);
    expect(f.service.read().uploads[0]!.dismissed).toBeUndefined();

    // Re-add another unread incident, then mark-read (without incidentId) clears all unread badges.
    f.service.capture({
      code: 'storage_failed',
      source: 'storage',
      severity: 'error',
      outcome: 'failed',
      failureKind: 'storage',
    });
    expect(f.service.read().incidents.filter((item) => !item.read)).toHaveLength(2);
    const markAllRes = await f.service.command({ type: 'mark-read' });
    expect(markAllRes.ok).toBe(true);
    expect(f.service.read().incidents).toHaveLength(2);
    expect(f.service.read().incidents.every((item) => item.read === true)).toBe(true);
  });
});
