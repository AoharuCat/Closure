import { afterEach, describe, it, expect } from 'vitest';
import { canonical, createWorker } from '../src/index';
import { sha256 } from '../src/platform';
import { DAY, Store } from '../src/store';
import { fixture, CAP, WRONG, ADMIN } from './fixture';

let f: ReturnType<typeof fixture>;
afterEach(() => f?.close());
const basic = (revision = 1) => ({
  schemaVersion: 1,
  policyVersion: 1,
  metricsVersion: 1,
  day: '2026-11-12',
  revision,
  release: '0.5.0',
  buildId: 'af7ac4df',
  channel: 'stable',
  platform: 'windows',
  arch: 'x64',
  launchCount: revision,
  activeSessionCount: 1,
  operations: {
    save: { started: revision, succeeded: revision, failed: 0, cancelled: 0, unknown: 0 },
  },
  latencyBuckets: {},
});
const sealedBasic = async (snapshot: unknown) => snapshot;
describe('public intake with actual SQLite migrations', () => {
  it('seals idempotently without charging duplicate admissions; rejects changed digest and wrong capabilities', async () => {
    f = fixture();
    const p = f.report(),
      sealed = await f.seal(p);
    const results = await Promise.all([
      f.request('/v1/reports', 'POST', sealed),
      f.request('/v1/reports', 'POST', sealed),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(f.db.sql.prepare("SELECT used FROM budgets WHERE key LIKE 'report:%'").get()?.used).toBe(
      1,
    );
    expect((await f.request(`/v1/reports/${p.reportId}`, 'GET', undefined, WRONG)).status).toBe(
      403,
    );
    const altered = await f.seal({ ...p, severity: 'fatal' });
    expect((await f.request('/v1/reports', 'POST', altered)).status).toBe(409);
    expect((await f.request('/admin/reports', 'GET', undefined, CAP)).status).toBe(403);
    expect((await f.request(`/admin/reports/${p.reportId}`, 'GET', undefined, ADMIN)).status).toBe(
      200,
    );
  });
  it('checks exact bytes, nested keys, controlled metadata and single-purpose permissions', async () => {
    f = fixture();
    const p = f.report();
    for (const extra of [
      { stack: 'secret raw path' },
      { apiKey: 'sk-secret' },
      { project: 'private novel' },
    ]) {
      expect(
        (await f.request('/v1/reports', 'POST', await f.seal({ ...p, ...extra }))).status,
      ).toBe(400);
    }
    expect(
      (
        await f.request(
          '/v1/reports',
          'POST',
          await f.seal({
            ...p,
            events: [
              {
                at: p.createdAt,
                code: 'storage_failed',
                source: 'storage',
                severity: 'error',
                outcome: 'failed',
                count: 1,
                message: 'secret',
              },
            ],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await f.request('/v1/reports', 'POST', await f.seal({ ...p, trigger: 'automatic' }))).status,
    ).toBe(400);
    expect(
      (await f.request('/v1/reports', 'POST', await f.seal({ ...p, release: 'C:/Users/private' })))
        .status,
    ).toBe(400);
    const bad = await f.seal(p);
    bad.digest = '0'.repeat(64);
    expect((await f.request('/v1/reports', 'POST', bad)).status).toBe(400);
    expect((await f.request('/v1/reports', 'POST', ' '.repeat(65537))).status).toBe(413);
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()?.n).toBe(0);
  });
  it('uses monotone atomic snapshot replacements and aggregates the latest contribution', async () => {
    f = fixture();
    const id = crypto.randomUUID();
    const inputs = await Promise.all([1, 3, 2, 3].map((n) => sealedBasic(basic(n))));
    const results = await Promise.all(inputs.map((v) => f.request(`/v1/basic/${id}`, 'PUT', v)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(f.db.sql.prepare('SELECT revision FROM basic_day_snapshots').get()?.revision).toBe(3);
    expect(f.db.sql.prepare("SELECT used FROM budgets WHERE key LIKE 'basic:%'").get()?.used).toBe(
      1,
    );
    expect(
      (
        await f.request(
          `/v1/basic/${id}`,
          'PUT',
          await sealedBasic({ ...basic(3), launchCount: 8 }),
        )
      ).status,
    ).toBe(409);
    expect(
      (await f.request(`/v1/basic/${id}`, 'PUT', await sealedBasic(basic(4)), WRONG)).status,
    ).toBe(403);
    expect(
      (
        await f.request(
          `/v1/basic/${id}`,
          'PUT',
          await sealedBasic({ ...basic(4), release: '0.5.1' }),
        )
      ).status,
    ).toBe(409);
    const totals = (await (
      await f.request('/admin/basic?day=2026-11-12', 'GET', undefined, ADMIN)
    ).json()) as { groups: { launchCount: number }[]; operations: { succeeded: number }[] };
    expect(totals.groups[0].launchCount).toBe(3);
    expect(totals.operations[0].succeeded).toBe(3);
    await f.request(`/v1/basic/${id}`, 'DELETE');
    const deleted = (await (
      await f.request('/admin/basic?day=2026-11-12', 'GET', undefined, ADMIN)
    ).json()) as { groups: unknown[] };
    expect(deleted.groups).toEqual([]);
  });
  it('preserves delete-before-create and concurrent in-flight tombstones with bound ownership', async () => {
    f = fixture();
    const p = f.report(),
      sealed = await f.seal(p);
    expect((await f.request(`/v1/reports/${p.reportId}`, 'DELETE')).status).toBe(200);
    expect((await f.request(`/v1/reports/${p.reportId}`, 'DELETE', undefined, WRONG)).status).toBe(
      403,
    );
    expect((await f.request('/v1/reports', 'POST', sealed)).status).toBe(410);
    const next = f.report();
    await Promise.all([
      f.request('/v1/reports', 'POST', await f.seal(next)),
      f.request(`/v1/reports/${next.reportId}`, 'DELETE'),
    ]);
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()?.n).toBe(0);
    const id = crypto.randomUUID();
    await f.request(`/v1/basic/${id}`, 'DELETE');
    expect((await f.request(`/v1/basic/${id}`, 'PUT', await sealedBasic(basic()))).status).toBe(
      410,
    );
  });
  it('rolls admission and payload back when SQL budget constraints fail', async () => {
    f = fixture();
    f.db.sql
      .prepare('INSERT INTO budgets VALUES(?,?,?,?)')
      .run('report:manual:2026-11', 2000, 2000, f.time() + DAY);
    const p = f.report();
    const r = await f.request('/v1/reports', 'POST', await f.seal(p));
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: string }).error).toBe('budget_exhausted');
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM diagnostic_reports').get()?.n).toBe(0);
    expect(
      f.db.sql.prepare("SELECT used FROM budgets WHERE key='report:manual:2026-11'").get()?.used,
    ).toBe(2000);
  });
  it('fails unconfigured services explicitly and emits only safe structured log fields', async () => {
    f = fixture();
    const worker = createWorker({ log: (e) => f.logs.push(e) });
    const r = await worker.fetch(
      new Request('https://synthetic.invalid/v1/reports?key=secret'),
      {},
    );
    expect(r.status).toBe(503);
    expect(f.drive.calls).toHaveLength(0);
    const serialized = JSON.stringify(f.logs);
    expect(serialized).not.toContain('key=');
    expect(serialized).not.toContain('synthetic.invalid');
    expect(Object.keys(f.logs[0]).sort()).toEqual([
      'code',
      'durationBucketMs',
      'event',
      'requestId',
      'route',
      'status',
    ]);
  });
  it('expires report access immediately and persists replay tombstones before retention deletion', async () => {
    f = fixture();
    const p = await f.publish();
    f.advance(31 * DAY);
    expect((await f.request(`/v1/reports/${p.reportId}`)).status).toBe(410);
    await f.request('/admin/cleanup', 'POST', undefined, ADMIN);
    expect(await new Store(f.db).report(p.reportId)).toBeNull();
    expect(await new Store(f.db).tomb('report', p.reportId)).not.toBeNull();
  });
});
