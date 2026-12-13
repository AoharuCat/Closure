import { afterEach, describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import {
  safeLogPackageSchema,
  canonicalObservabilityJson,
  type SafeLogPackage,
} from '../../../packages/shared-contracts/src/contracts/observability';
import { LOCAL_LOG_EVENT_NAMES } from '../../../packages/shared-contracts/src/logging/eventNames';
import { createPinoLogSanitizer } from '../../../packages/shared-contracts/src/logging/sanitize';
import { createRecentSafeLogBuffer } from '../../../packages/shared-contracts/src/logging/recentRecords';
import { verifyFormat } from '../src/formats';
import { sha256 } from '../src/platform';
import { Store } from '../src/store';
import { fixture, CAP, ADMIN, encoder } from './fixture';

const sentinel = 'PRIVATE_NOVEL_KEY_SENTINEL_9f3ca';
function safePackage(): SafeLogPackage {
  return safeLogPackageSchema.parse({
    schemaVersion: 1,
    generatedAt: '2026-11-12T12:00:00.000Z',
    records: [
      {
        at: '2026-11-12T12:00:00.000Z',
        source: 'main',
        level: 'error',
        event: LOCAL_LOG_EVENT_NAMES[0],
        error: {
          type: 'TypeError',
          frames: [{ file: 'main/observability/service.ts', line: 42, column: 3 }],
        },
      },
    ],
    events: [
      {
        at: '2026-11-12T12:00:00.000Z',
        code: 'storage_failed',
        source: 'storage',
        severity: 'error',
        outcome: 'failed',
        count: 1,
      },
    ],
  });
}
const forbiddenPackages = () => {
  const p = safePackage(),
    record = p.records[0],
    error = record.error!,
    frame = error.frames[0];
  return [
    { ...p, message: sentinel },
    { ...p, records: [{ ...record, message: sentinel }] },
    { ...p, records: [{ ...record, meta: { novel: sentinel } }] },
    { ...p, records: [{ ...record, event: sentinel }] },
    { ...p, records: [{ ...record, error: { ...error, message: sentinel } }] },
    { ...p, records: [{ ...record, error: { ...error, type: sentinel } }] },
    {
      ...p,
      records: [
        {
          ...record,
          error: { ...error, frames: [{ ...frame, file: `C:/Users/${sentinel}/draft.ts` }] },
        },
      ],
    },
    {
      ...p,
      records: [
        {
          ...record,
          error: { ...error, frames: [{ ...frame, file: `/Users/${sentinel}/draft.ts` }] },
        },
      ],
    },
    {
      ...p,
      records: [
        { ...record, error: { ...error, frames: [{ ...frame, file: 'main/../private.ts' }] } },
      ],
    },
    {
      ...p,
      records: [
        {
          ...record,
          error: { ...error, frames: [{ ...frame, file: 'main/node_modules/private.ts' }] },
        },
      ],
    },
    {
      ...p,
      records: [{ ...record, error: { ...error, frames: [{ ...frame, content: sentinel }] } }],
    },
    { ...p, events: [{ ...p.events[0], apiKey: sentinel }] },
    { ...p, records: new Array(65).fill(record) },
    { ...p, records: [{ ...record, error: { ...error, frames: new Array(41).fill(frame) } }] },
  ];
};
let f: ReturnType<typeof fixture>;
afterEach(() => f?.close());
describe('shared strict safe log package boundary', () => {
  it.each(['main', 'agent'] as const)(
    'accepts actual %s Pino → sanitizer → bounded production projection without raw metadata',
    (producer) => {
      // Resolve the already-installed desktop dependency; no new workspace link,
      // install, production logger singleton or filesystem destination is required.
      const pino = createRequire(
        new URL('../../desktop/client/shell/package.json', import.meta.url),
      )('pino') as (
        options: unknown,
        destination: { write(line: string): void },
      ) => { error(fields: unknown, message: string): void };
      const buffer = createRecentSafeLogBuffer();
      const sanitizer = createPinoLogSanitizer({
        appRoots: ['C:/closure-synthetic-app'],
        eventNames: LOCAL_LOG_EVENT_NAMES,
      });
      const sanitizeWrite = sanitizer.hooks.streamWrite;
      const serialized: string[] = [];
      sanitizer.hooks.streamWrite = (line) => {
        const safe = sanitizeWrite(line);
        buffer.record(JSON.parse(safe) as unknown, producer);
        return safe;
      };
      const logger = pino(
        {
          base: null,
          level: 'trace',
          ...sanitizer,
          ...(producer === 'agent'
            ? { formatters: { level: (label: string) => ({ level: label }) } }
            : {}),
        },
        {
          write: (line) => {
            serialized.push(line);
          },
        },
      );
      const error = new TypeError(sentinel);
      const relative =
        producer === 'main'
          ? 'apps/desktop/client/shell/main/observability/service.ts'
          : 'apps/desktop/agent/src/agent/index.ts';
      error.stack = `TypeError: ${sentinel}\n    at synthetic (C:/closure-synthetic-app/${relative}:42:3)\n    at private (C:/Users/${sentinel}/novel.ts:1:1)`;
      logger.error(
        {
          err: error,
          apiKey: sentinel,
          projectPath: `C:/Users/${sentinel}/novel.txt`,
          rawMessage: sentinel,
        },
        LOCAL_LOG_EVENT_NAMES[0],
      );
      const records = buffer.read();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        source: producer,
        level: 'error',
        event: LOCAL_LOG_EVENT_NAMES[0],
        error: {
          type: 'TypeError',
          frames: [
            {
              file: producer === 'main' ? 'main/observability/service.ts' : 'agent/agent/index.ts',
              line: 42,
              column: 3,
            },
          ],
        },
      });
      const pkg = safeLogPackageSchema.parse({ ...safePackage(), records });
      expect(() =>
        verifyFormat(
          'safe_logs',
          'application/json',
          encoder.encode(canonicalObservabilityJson(pkg)),
        ),
      ).not.toThrow();
      expect(canonicalObservabilityJson(pkg)).not.toContain(sentinel);
      expect(canonicalObservabilityJson(pkg)).not.toContain('apiKey');
      expect(canonicalObservabilityJson(pkg)).not.toContain('rawMessage');
      expect(serialized).toHaveLength(1);
      expect((JSON.parse(serialized[0]) as { level: unknown }).level).toBe(
        producer === 'agent' ? 'error' : 50,
      );
    },
  );
  it('accepts the shared package and rejects unknown fields, private paths, unregistered events and resource overflow', () => {
    const p = safePackage();
    expect(() =>
      verifyFormat('safe_logs', 'application/json', encoder.encode(canonicalObservabilityJson(p))),
    ).not.toThrow();
    for (const bad of forbiddenPackages())
      expect(() =>
        verifyFormat('safe_logs', 'application/json', encoder.encode(JSON.stringify(bad))),
      ).toThrow('unsafe_log_shape');
  });
  it('uploads the exact approved package, verifies bytes/hash/format and serves it only through admin proxy', async () => {
    f = fixture();
    const report = await f.publish(),
      data = encoder.encode(canonicalObservabilityJson(safePackage()));
    const b = await f.bundle(report.reportId, data, 'safe_logs', 'application/json'),
      base = `/v2/attachment-bundles/${b.manifest.bundleId}`;
    expect(b.response.status).toBe(201);
    expect(
      (await f.request(`${base}/items/${b.item.attachmentId}/upload-session`, 'POST')).status,
    ).toBe(200);
    expect(
      (
        await f.request(`/v2/upload-sessions/${b.item.attachmentId}`, 'PUT', data, CAP, {
          'content-range': `bytes 0-${data.length - 1}/${data.length}`,
        })
      ).status,
    ).toBe(200);
    expect((await f.request(`${base}/complete`, 'POST')).status).toBe(200);
    expect((await new Store(f.db).item(b.item.attachmentId))!.state).toBe('available');
    const downloaded = await f.request(
      `/admin/attachments/${b.item.attachmentId}/content`,
      'GET',
      undefined,
      ADMIN,
    );
    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(data);
    expect(await sha256(data)).toBe(b.item.sha256);
  });
  it('rejects a sealed package carrying raw text and never echoes its sentinel in worker responses or logs', async () => {
    f = fixture();
    const report = await f.publish(),
      data = encoder.encode(JSON.stringify({ ...safePackage(), rawMessage: sentinel }));
    const b = await f.bundle(report.reportId, data, 'safe_logs', 'application/json'),
      base = `/v2/attachment-bundles/${b.manifest.bundleId}`;
    await f.request(`${base}/items/${b.item.attachmentId}/upload-session`, 'POST');
    await f.request(`/v2/upload-sessions/${b.item.attachmentId}`, 'PUT', data, CAP, {
      'content-range': `bytes 0-${data.length - 1}/${data.length}`,
    });
    const result = await f.request(`${base}/complete`, 'POST');
    expect(result.status).toBe(422);
    expect(await result.text()).not.toContain(sentinel);
    expect(JSON.stringify(f.logs)).not.toContain(sentinel);
    expect((await new Store(f.db).item(b.item.attachmentId))!.state).toBe('rejected');
    expect(
      (
        await f.request(
          `/admin/attachments/${b.item.attachmentId}/content`,
          'GET',
          undefined,
          ADMIN,
        )
      ).status,
    ).toBe(404);
  });
  it('persists optional report logs with identical shared canonical bytes and rejects nested sentinels at intake', async () => {
    f = fixture();
    const p = { ...f.report(), logs: safePackage().records },
      sealed = await f.seal(p);
    expect((await f.request('/v1/reports', 'POST', sealed)).status).toBe(201);
    const row = await new Store(f.db).report(p.reportId);
    expect(row!.body).toBe(canonicalObservabilityJson(p));
    expect(row!.digest).toBe(await sha256(row!.body));
    const stored = (await (
      await f.request(`/admin/reports/${p.reportId}`, 'GET', undefined, ADMIN)
    ).json()) as { report: { logs: unknown } };
    expect(stored.report.logs).toEqual(p.logs);
    for (const bad of forbiddenPackages().slice(1, 11)) {
      const report = { ...f.report(), logs: bad.records };
      const response = await f.request('/v1/reports', 'POST', await f.seal(report));
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(sentinel);
    }
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()?.n).toBe(1);
    expect(JSON.stringify(f.logs)).not.toContain(sentinel);
  });
});
