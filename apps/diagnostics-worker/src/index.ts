import {
  basicSnapshotSchema,
  sealedReportEnvelopeSchema,
  canonicalObservabilityJson,
} from '../../../packages/shared-contracts/src/contracts/observability';
import { Attachments } from './attachments';
import { DriveClient } from './drive';
import {
  fail,
  Fault,
  hmacSha256Hex,
  json,
  readBounded,
  sha256,
  timingSafeEqualHex,
  type Env,
  type Fetcher,
} from './platform';
import { DAY, REPLAY, Store } from './store';

export const canonical = canonicalObservabilityJson;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function bearer(request: Request): string {
  const token = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(
    request.headers.get('authorization') ?? '',
  )?.[1];
  if (!token) fail(401, 'capability_required');
  return token!;
}
async function isAdmin(request: Request, env: Env): Promise<void> {
  if (!env.ADMIN_SECRET || env.ADMIN_SECRET.length < 43) fail(503, 'admin_unconfigured');
  const received = request.headers.get('authorization') ?? '';
  const [actual, expected] = await Promise.all([
    sha256(received),
    sha256(`Bearer ${env.ADMIN_SECRET}`),
  ]);
  if (!timingSafeEqualHex(actual, expected)) fail(403, 'admin_required');
}
function uuid(value: string): string {
  if (!UUID_RE.test(value)) fail(400, 'invalid_id');
  return value;
}
function parseJsonBytes(request: Request, bytes: Uint8Array): unknown {
  if (
    request.headers.get('content-type')?.split(';')[0] !== 'application/json' ||
    request.headers.has('content-encoding')
  )
    fail(415, 'json_required');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return fail(400, 'invalid_json');
  }
}
async function body(request: Request, max: number): Promise<unknown> {
  if (
    request.headers.get('content-type')?.split(';')[0] !== 'application/json' ||
    request.headers.has('content-encoding')
  )
    fail(415, 'json_required');
  return parseJsonBytes(request, await readBounded(request.body, max));
}
function intakeMaxBytes(method: string, path: string): number | undefined {
  if (method === 'POST' && path === '/v1/reports') return 65536;
  if (method === 'PUT' && /^\/v1\/basic\/[^/]+$/.test(path)) return 4096;
  if (method === 'POST' && /^\/v2\/reports\/[^/]+\/attachment-bundles$/.test(path)) return 8192;
  return undefined;
}
function dateValid(date: string, now: number): void {
  const n = Date.parse(date);
  if (!Number.isFinite(n) || n < now - 7 * DAY || n > now + 300000) fail(400, 'invalid_date');
}
function versionValid(release: string, build: string): void {
  if (!/^[0-9A-Za-z._+-]{1,64}$/.test(release) || !/^[0-9A-Za-z._+-]{1,64}$/.test(build))
    fail(400, 'invalid_version');
}
type Route = 'report' | 'basic' | 'attachment' | 'admin' | 'unknown';
export function createWorker(
  options: {
    fetcher?: Fetcher;
    now?: () => number;
    log?: (entry: Record<string, unknown>) => void;
  } = {},
) {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  async function driveReady(store: Store, env: Env): Promise<void> {
    if (
      env.DRIVE_ENABLED !== 'true' ||
      !env.DRIVE_CLIENT_ID ||
      !env.DRIVE_CLIENT_SECRET ||
      !env.DRIVE_REFRESH_TOKEN ||
      !env.DRIVE_FOLDER_ID
    )
      fail(503, 'drive_unconfigured');
    const paused = await store.db
      .prepare("SELECT value FROM service_state WHERE key='drive_paused'")
      .first<{ value: string }>();
    if (paused) fail(503, 'drive_reauthorization_required');
  }
  function attachmentService(store: Store, env: Env): Attachments {
    const result = new Attachments(store, new DriveClient(env, options.fetcher), now);
    result.folderId = env.DRIVE_FOLDER_ID!;
    return result;
  }
  async function attachments(store: Store, env: Env): Promise<Attachments> {
    await driveReady(store, env);
    return attachmentService(store, env);
  }
  async function cleanup(store: Store, env: Env) {
    await retention(store);
    return attachmentService(store, env).cleanup(() => driveReady(store, env));
  }
  async function retention(store: Store): Promise<void> {
    const t = now();
    await store.db.batch([
      store.db
        .prepare(`INSERT INTO deleted_keys(scope,id,cap_hash,deleted_at,retain_until)
        SELECT 'report',id,cap_hash,?,? FROM diagnostic_reports WHERE expires_at<=? LIMIT 50 ON CONFLICT(scope,id) DO NOTHING`)
        .bind(t, t + REPLAY, t),
      store.db.prepare(
        `DELETE FROM diagnostic_reports WHERE id IN(SELECT id FROM deleted_keys WHERE scope='report')`,
      ),
      store.db
        .prepare(`INSERT INTO deleted_keys(scope,id,cap_hash,deleted_at,retain_until)
        SELECT 'basic',id,cap_hash,?,? FROM basic_day_snapshots WHERE expires_at<=? LIMIT 50 ON CONFLICT(scope,id) DO NOTHING`)
        .bind(t, t + REPLAY, t),
      store.db.prepare(
        `DELETE FROM basic_day_snapshots WHERE id IN(SELECT id FROM deleted_keys WHERE scope='basic')`,
      ),
      store.db
        .prepare(
          `DELETE FROM budgets WHERE key IN(SELECT key FROM budgets WHERE expires_at<? LIMIT 200)`,
        )
        .bind(t),
      // Tombstones for parents with residual attachment writers remain until cleanup.
      store.db
        .prepare(`DELETE FROM deleted_keys WHERE rowid IN (SELECT rowid FROM deleted_keys WHERE retain_until<? AND NOT EXISTS
        (SELECT 1 FROM attachment_bundles b JOIN attachment_items i ON i.bundle_id=b.id
        WHERE (b.report_id=deleted_keys.id OR b.id=deleted_keys.id) AND i.state!='deleted') LIMIT 500)`)
        .bind(t),
    ]);
  }
  async function process(request: Request, env: Env, store: Store): Promise<Response> {
    const url = new URL(request.url),
      path = url.pathname,
      method = request.method,
      t = now();
    if (url.search && !path.startsWith('/admin/')) fail(400, 'query_not_allowed');
    if (path.startsWith('/admin/')) {
      await isAdmin(request, env);
      await store.spend(`admin:${Math.floor(t / 60000)}`, 1, 60, t + DAY);
      if (path === '/admin/health' && method === 'GET')
        return json({
          drivePaused: !!(await store.db
            .prepare("SELECT value FROM service_state WHERE key='drive_paused'")
            .first()),
          budgets: (
            await store.db
              .prepare(
                'SELECT key,used,ceiling,expires_at FROM budgets WHERE expires_at>? ORDER BY key LIMIT 100',
              )
              .bind(t)
              .all()
          ).results,
        });
      if (path === '/admin/drive/resume' && method === 'POST') {
        // Operator explicitly acknowledges replaced/repaired credentials. Verify the
        // private target first; never silently erase a failed reauthorization pause.
        const drive = new DriveClient(env, options.fetcher);
        await drive.assertPrivateFolder();
        await store.db.batch([
          store.db.prepare("DELETE FROM service_state WHERE key='drive_paused'"),
          store.db.prepare(
            "UPDATE attachment_items SET next_cleanup=0 WHERE state='delete_pending' AND failure_code='drive_reauthorization_required'",
          ),
        ]);
        return json({ state: 'ready' });
      }
      if (path === '/admin/cleanup' && method === 'POST') {
        return json(await cleanup(store, env));
      }
      if (path === '/admin/reports' && method === 'GET') {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? 20)));
        const before = Number(url.searchParams.get('before') ?? t);
        if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(before))
          fail(400, 'invalid_query');
        return json({
          reports: (
            await store.db
              .prepare(`SELECT id,digest,created_at,expires_at,
          json_extract(body,'$.code') AS code,json_extract(body,'$.release') AS release FROM diagnostic_reports
          WHERE created_at<? AND expires_at>? ORDER BY created_at DESC,id LIMIT ?`)
              .bind(before, t, limit)
              .all()
          ).results,
        });
      }
      let match = /^\/admin\/reports\/([^/]+)$/.exec(path);
      if (match && method === 'GET') {
        const row = await store.report(uuid(match[1]));
        if (!row || row.expires_at <= t) fail(404, 'not_found');
        return json({ report: JSON.parse(row!.body), digest: row!.digest });
      }
      if (path === '/admin/basic' && method === 'GET') {
        const day = url.searchParams.get('day') ?? new Date(t).toISOString().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(400, 'invalid_day');
        // Aggregate authoritative latest contributions in SQL. No second mutable rollup.
        const rows = await store.db
          .prepare(`SELECT release,platform,count(*) AS observedInstanceDays,
          sum(json_extract(body,'$.launchCount')) AS launchCount,sum(json_extract(body,'$.activeSessionCount')) AS activeSessionCount
          FROM basic_day_snapshots WHERE day=? AND expires_at>? GROUP BY release,platform`)
          .bind(day, t)
          .all();
        const operations = await store.db
          .prepare(`SELECT s.release,s.platform,o.key AS operation,
          sum(json_extract(o.value,'$.started')) AS started,sum(json_extract(o.value,'$.succeeded')) AS succeeded,
          sum(json_extract(o.value,'$.failed')) AS failed,sum(json_extract(o.value,'$.cancelled')) AS cancelled,
          sum(json_extract(o.value,'$.unknown')) AS unknown
          FROM basic_day_snapshots s,json_each(s.body,'$.operations') o WHERE s.day=? AND s.expires_at>?
          GROUP BY s.release,s.platform,o.key`)
          .bind(day, t)
          .all();
        return json({
          day,
          groups: rows.results,
          operations: operations.results,
          unit: 'observed_instance_day',
          untrusted: true,
        });
      }
      match = /^\/admin\/attachments\/([^/]+)\/content$/.exec(path);
      if (match && method === 'GET') {
        const id = uuid(match[1]),
          item = await store.item(id);
        if (!item || item.state !== 'available') fail(404, 'not_available');
        await store.active(item!, t);
        const report = await store.report(item!.report_id);
        const bytes = (await (
          await attachments(store, env)
        ).complete(id, report!.cap_hash, true)) as Uint8Array;
        return new Response(bytes as BodyInit, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${id}.bin"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Content-Length': String(bytes.length),
          },
        });
      }
      return fail(404, 'not_found');
    }
    const intakeLimit = intakeMaxBytes(method, path);
    const ingestKey = env.INGEST_CLIENT_KEY?.trim();
    let verifiedIntakeBytes: Uint8Array | undefined;
    if (intakeLimit !== undefined && ingestKey) {
      const tsHeader = request.headers.get('x-closure-client-timestamp') ?? '';
      const sigHeader = request.headers.get('x-closure-client-signature') ?? '';
      if (!/^\d{1,12}$/.test(tsHeader) || !/^[a-f0-9]{64}$/.test(sigHeader))
        fail(403, 'unauthorized_client');
      const tsSec = Number(tsHeader),
        nowSec = Math.floor(t / 1000);
      if (!Number.isSafeInteger(tsSec) || Math.abs(nowSec - tsSec) > 600)
        fail(403, 'unauthorized_client');
      verifiedIntakeBytes = await readBounded(request.body, intakeLimit);
      const bodySha = await sha256(verifiedIntakeBytes);
      const expectedSig = await hmacSha256Hex(
        ingestKey,
        `${method.toUpperCase()}\n${path}\n${tsHeader}\n${bodySha}`,
      );
      if (!timingSafeEqualHex(sigHeader, expectedSig)) fail(403, 'unauthorized_client');
    }
    const readIntakeJson = (max: number) =>
      verifiedIntakeBytes !== undefined
        ? Promise.resolve(parseJsonBytes(request, verifiedIntakeBytes))
        : body(request, max);
    const token = bearer(request);
    const ip = request.headers.get('CF-Connecting-IP') ?? 'local-unattributed';
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(env.RATE_SECRET!),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const bucket = [
      ...new Uint8Array(
        await crypto.subtle.sign(
          'HMAC',
          key,
          new TextEncoder().encode(`${Math.floor(t / DAY)}:${ip}`),
        ),
      ),
    ]
      .map((x) => x.toString(16).padStart(2, '0'))
      .join('');
    const deleteTarget =
      method === 'DELETE'
        ? (/^\/v1\/(?:reports|basic)\/([^/]+)$/.exec(path) ??
            /^\/v2\/attachment-bundles\/([^/]+)$/.exec(path))?.[1]
        : undefined;
    await store.admit(bucket, t, !!deleteTarget && UUID_RE.test(deleteTarget));
    let match = /^\/v1\/reports\/([^/]+)$/.exec(path);
    if (path === '/v1/reports' && method === 'POST') {
      const parsed = sealedReportEnvelopeSchema.safeParse(await readIntakeJson(65536));
      if (!parsed.success) fail(400, 'invalid_report');
      const value = parsed.data!,
        report = value.report;
      dateValid(report.createdAt, t);
      versionValid(report.release, report.buildId);
      if (
        report.trigger === 'automatic' &&
        (report.grantMode !== 'ongoing' || report.userDescription !== undefined)
      )
        fail(400, 'invalid_automatic_report');
      const content = canonical(report);
      if (!timingSafeEqualHex(await sha256(content), value.digest))
        fail(400, 'report_digest_mismatch');
      const row = await store.putReport(
        value.reportId,
        await sha256(`report:${token}`),
        value.digest,
        content,
        report.trigger,
        t,
      );
      return json(
        {
          reportId: row.id,
          state: 'available',
          receipt: row.id,
          digest: row.digest,
          expiresAt: new Date(row.expires_at).toISOString(),
        },
        201,
      );
    }
    if (match && (method === 'GET' || method === 'DELETE')) {
      const id = uuid(match[1]),
        cap = await sha256(`report:${token}`);
      if (method === 'DELETE') {
        await store.remove('report', id, cap, t, bucket);
        const pending = await store.db
          .prepare(
            `SELECT count(*) AS n FROM attachment_items i JOIN attachment_bundles b ON b.id=i.bundle_id WHERE b.report_id=? AND i.state!='deleted'`,
          )
          .bind(id)
          .first<{ n: number }>();
        return json({
          reportId: id,
          accessRevoked: true,
          storageDeletion: pending!.n ? 'delete_pending' : 'deleted',
          state: pending!.n ? 'delete_pending' : 'deleted',
        });
      }
      const row = await store.authorize('report', id, cap, t);
      return json({
        reportId: id,
        state: 'available',
        digest: row!.digest,
        expiresAt: new Date(row!.expires_at).toISOString(),
      });
    }
    match = /^\/v1\/basic\/([^/]+)$/.exec(path);
    if (match) {
      const id = uuid(match[1]),
        cap = await sha256(`basic:${token}`);
      if (method === 'DELETE') {
        await store.remove('basic', id, cap, t, bucket);
        return json({ dayId: id, state: 'deleted' });
      }
      if (method === 'GET') {
        const row = await store.authorize('basic', id, cap, t);
        return json({ dayId: id, state: 'available', digest: row!.digest });
      }
      if (method === 'PUT') {
        const parsed = basicSnapshotSchema.safeParse(await readIntakeJson(4096));
        if (!parsed.success) fail(400, 'invalid_snapshot');
        const snapshot = parsed.data!;
        dateValid(snapshot.day + 'T00:00:00.000Z', t);
        if (
          new Date(snapshot.day).toISOString().slice(0, 10) !== snapshot.day ||
          snapshot.revision < 1
        )
          fail(400, 'invalid_snapshot');
        versionValid(snapshot.release, snapshot.buildId);
        const content = canonical(snapshot);
        const digest = await sha256(content);
        const row = await store.putBasic(
          id,
          cap,
          digest,
          content,
          snapshot.revision,
          snapshot.day,
          snapshot.release,
          snapshot.platform,
          t,
        );
        return json({
          dayId: id,
          state: 'available',
          storedRevision: row.revision,
          revision: row.revision,
          digest: row.digest,
          stale: row.revision > snapshot.revision,
        });
      }
    }
    match = /^\/v2\/reports\/([^/]+)\/attachment-bundles$/.exec(path);
    if (match && method === 'POST') {
      return json(
        await attachmentService(store, env).create(
          uuid(match[1]),
          await sha256(`report:${token}`),
          await readIntakeJson(8192),
          canonical,
          () => driveReady(store, env),
        ),
        201,
      );
    }
    match = /^\/v2\/reports\/([^/]+)\/attachment-status$/.exec(path);
    if (match && method === 'GET') {
      const id = uuid(match[1]);
      await store.authorize('report', id, await sha256(`report:${token}`), t, true);
      const rows = (
        await store.db
          .prepare(`SELECT i.id AS attachmentId,i.offset,i.state,i.failure_code AS failureCode,b.expires_at AS expiresAt,
        i.cleanup_after AS cleanupAfter,b.revoked_at AS revokedAt FROM attachment_items i JOIN attachment_bundles b ON b.id=i.bundle_id WHERE b.report_id=? LIMIT 25`)
          .bind(id)
          .all()
      ).results;
      return json({
        reportId: id,
        items: rows.map((r) => ({
          ...r,
          state: Number(r.expiresAt) <= t && r.state !== 'deleted' ? 'expired' : r.state,
        })),
      });
    }
    match = /^\/v2\/attachment-bundles\/([^/]+)\/items\/([^/]+)\/(upload-session|complete)$/.exec(
      path,
    );
    if (match && method === 'POST') {
      const service = await attachments(store, env),
        id = uuid(match[2]),
        cap = await sha256(`report:${token}`);
      const item = await service.authorize(id, cap);
      if (item.bundle_id !== uuid(match[1])) fail(404, 'not_found');
      return json(
        match[3] === 'upload-session'
          ? await service.session(id, cap)
          : await service.complete(id, cap),
      );
    }
    match = /^\/v2\/attachment-bundles\/([^/]+)\/complete$/.exec(path);
    if (match && method === 'POST') {
      const bundleId = uuid(match[1]),
        service = await attachments(store, env),
        cap = await sha256(`report:${token}`);
      const bundle = await store.db
        .prepare('SELECT report_id FROM attachment_bundles WHERE id=?')
        .bind(bundleId)
        .first<{ report_id: string }>();
      if (!bundle) fail(404, 'not_found');
      await store.authorize('report', bundle!.report_id, cap, t);
      const items = (
        await store.db
          .prepare('SELECT id FROM attachment_items WHERE bundle_id=? LIMIT 5')
          .bind(bundleId)
          .all<{ id: string }>()
      ).results;
      for (const item of items) await service.complete(item.id, cap);
      return json({ bundleId, state: 'available' });
    }
    match = /^\/v2\/upload-sessions\/([^/]+)$/.exec(path);
    if (match && (method === 'GET' || method === 'PUT')) {
      const service = await attachments(store, env),
        id = uuid(match[1]),
        cap = await sha256(`report:${token}`);
      return json(
        method === 'GET' ? await service.status(id, cap) : await service.chunk(id, cap, request),
      );
    }
    match = /^\/v2\/attachment-bundles\/([^/]+)$/.exec(path);
    if (match && method === 'DELETE') {
      // Revocation is a D1 operation and remains possible while Google is paused.
      const service = new Attachments(store, new DriveClient(env, options.fetcher), now);
      return json(await service.revoke(uuid(match[1]), await sha256(`report:${token}`), bucket));
    }
    return fail(404, 'not_found');
  }
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const started = now(),
        requestId = crypto.randomUUID();
      const path = new URL(request.url).pathname;
      const route: Route = path.startsWith('/admin/')
        ? 'admin'
        : path.startsWith('/v1/reports')
          ? 'report'
          : path.startsWith('/v1/basic')
            ? 'basic'
            : path.startsWith('/v2/')
              ? 'attachment'
              : 'unknown';
      let response: Response,
        code = 'ok';
      try {
        if (env.ENABLED !== 'true' || !env.DB || !env.RATE_SECRET || env.RATE_SECRET.length < 32)
          fail(503, 'service_unconfigured');
        response = await process(request, env, new Store(env.DB!));
      } catch (error) {
        const fault = error instanceof Fault ? error : null;
        // D1 surfaces SQLite CHECK failures as a sanitized budget refusal. Never
        // return or log SQL, provider bodies, request paths, tokens or raw exceptions.
        code =
          fault?.code ??
          (error instanceof Error && /CHECK constraint failed|bundle_limit/.test(error.message)
            ? 'budget_exhausted'
            : error instanceof Error && /attachment_id_conflict/.test(error.message)
              ? 'attachment_id_conflict'
              : 'service_unavailable');
        if (code === 'drive_reauthorization_required' && env.DB)
          await env.DB.prepare(
            "INSERT INTO service_state VALUES('drive_paused','reauthorization_required') ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          ).run();
        response = json(
          { error: code, requestId },
          fault?.status ??
            (code === 'budget_exhausted' ? 429 : code === 'attachment_id_conflict' ? 409 : 503),
        );
      }
      response.headers.set('X-Request-Id', requestId);
      if (response.status === 429 || response.status === 503)
        response.headers.set('Retry-After', '60');
      log({
        event: 'http_completed',
        requestId,
        route,
        status: response.status,
        code,
        durationBucketMs: Math.min(120000, Math.ceil((now() - started) / 100) * 100),
      });
      return response;
    },
    async scheduled(_event: unknown, env: Env): Promise<void> {
      if (!env.DB || env.ENABLED !== 'true') return;
      try {
        log({ event: 'cleanup_completed', ...(await cleanup(new Store(env.DB), env)) });
      } catch (error) {
        const code = error instanceof Fault ? error.code : 'cleanup_unavailable';
        if (code === 'drive_reauthorization_required')
          await env.DB.prepare(
            "INSERT INTO service_state VALUES('drive_paused','reauthorization_required') ON CONFLICT(key) DO NOTHING",
          ).run();
        log({ event: 'cleanup_deferred', code });
      }
    },
  };
}
export default createWorker();
