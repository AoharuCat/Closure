import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { canonicalObservabilityJson, safeLogPackageSchema } from '@closure/shared-contracts';
import { ObservationService } from '../main/observability/service';
import { sha256 } from '../main/observability/files';

const oldDirectory = process.env.CLOSURE_LOG_DIR;
let root: string | undefined,
  db: Database.Database | undefined,
  service: ObservationService | undefined;
let logs: typeof import('@closure/shell-core/logger') | undefined;
afterEach(async () => {
  service?.dispose();
  db?.close();
  await logs?.closeDesktopLogs();
  if (oldDirectory === undefined) delete process.env.CLOSURE_LOG_DIR;
  else process.env.CLOSURE_LOG_DIR = oldDirectory;
  vi.resetModules();
  if (root) rmSync(root, { recursive: true, force: true });
});

it('takes real Pino safe breadcrumbs into a sealed report and an explicitly selected immutable log package', async () => {
  root = mkdtempSync(path.join(os.tmpdir(), 'closure-safe-log-flow-'));
  process.env.CLOSURE_LOG_DIR = path.join(root, 'logs');
  vi.resetModules();
  logs = await import('@closure/shell-core/logger');
  const secret = 'SECRET_SENTINEL_raw_message_key_model_reply';
  const error = new TypeError(secret);
  const applicationFile = fileURLToPath(
    new URL('../main/observability/service.ts', import.meta.url),
  );
  error.stack = `TypeError: ${secret}\n    at operation (${applicationFile}:10:2)\n    at user (C:/Users/private/${secret}.js:30:4)\n    at dependency (node:internal/task_queues:1:1)`;
  logs
    .getLogger()
    .error({ err: error, content: secret, path: `C:/private/${secret}` }, 'uncaughtException');
  logs.getLogger().error({ content: secret }, secret);
  const recent = logs.readRecentSafeLogRecords();
  const useful = recent.find((record) => record.event === 'uncaughtException')!;
  expect(useful).toMatchObject({
    source: 'main',
    level: 'error',
    error: {
      type: 'TypeError',
      frames: [{ file: 'main/observability/service.ts', line: 10, column: 2 }],
    },
  });
  expect(JSON.stringify(recent)).not.toContain(secret);
  expect(JSON.stringify(recent)).not.toContain('node:');

  const calls: { url: string; init: RequestInit }[] = [];
  const received: Buffer[] = [];
  let offset = 0,
    attachmentId = '';
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
  db = new Database(':memory:');
  service = new ObservationService({
    db,
    cacheDirectory: path.join(root, 'attachments'),
    environment: {
      schemaVersion: 1,
      release: '0.5.0',
      buildId: 'af7ac4df',
      platform: 'windows',
      arch: 'x64',
    },
    endpoint: 'https://diagnostics.invalid',
    online: () => true,
    initialPreferences: { basicEnabled: false },
    readSafeLogs: logs.readRecentSafeLogRecords,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/v1/reports'))
        return json({ state: 'available', receipt: 'safe-log-report-receipt' });
      if (url.includes('/upload-sessions/')) {
        if (init.method === 'PUT') {
          const bytes = Buffer.from(init.body as Uint8Array);
          received.push(bytes);
          offset += bytes.length;
        }
        return json({ offset });
      }
      if (url.endsWith('/attachment-status'))
        return json({ items: [{ attachmentId, offset, state: 'available' }] });
      return json({ state: 'reserved' });
    },
  });
  await service.command({ type: 'acknowledge-notice', policyVersion: 1 });
  expect((await service.command({ type: 'stage-safe-logs' })).ok).toBe(true);
  const candidate = service.repo.files()[0]!,
    sealedBytes = service.files.bytes(candidate);
  attachmentId = candidate.attachmentId;
  expect(
    safeLogPackageSchema.parse(JSON.parse(sealedBytes.toString('utf8'))).records,
  ).toContainEqual(useful);
  expect(candidate.value.previewText).toBe(sealedBytes.toString('utf8'));
  const prepared = await service.command({
    type: 'prepare-report',
    attachmentIds: [attachmentId],
    includeSafeEvents: true,
  });
  expect(prepared.ok).toBe(true);
  if (!prepared.ok || !prepared.draft) throw new Error('missing draft');
  const draft = prepared.draft;
  expect(draft.report.logs).toContainEqual(useful);
  expect(
    (
      await service.command({
        type: 'approve-report',
        draftId: draft.draftId,
        digest: draft.digest,
        manifestDigest: draft.manifestDigest,
      })
    ).ok,
  ).toBe(true);
  logs.getLogger().warn('desktop main starting');
  await service.pump();
  expect(Buffer.concat(received)).toEqual(sealedBytes);
  expect(draft.manifest!.items[0]!.sha256).toBe(sha256(sealedBytes));
  const report = JSON.parse(
    calls.find((call) => call.url.endsWith('/v1/reports'))!.init.body as string,
  ).report;
  expect(sha256(canonicalObservabilityJson(report))).toBe(draft.digest);
  expect(report.logs).toEqual(draft.report.logs);
  expect(JSON.stringify(report) + sealedBytes.toString('utf8')).not.toContain(secret);
  expect(service.read().uploads[0]).toMatchObject({
    state: 'available',
    attachmentState: 'available',
  });
});
