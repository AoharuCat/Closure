import { afterEach, describe, it, expect } from 'vitest';
import { canonical } from '../src/index';
import { sha256 } from '../src/platform';
import { DAY, Store } from '../src/store';
import { fixture, CAP, WRONG, ADMIN, encoder } from './fixture';

let f: ReturnType<typeof fixture>;
afterEach(() => f?.close());
const GIB = 1024 * 1024 * 1024;
async function uploaded(data = encoder.encode('review regression')) {
  const report = await f.publish(),
    bundle = await f.bundle(report.reportId, data);
  expect(bundle.response.status).toBe(201);
  const base = `/v2/attachment-bundles/${bundle.manifest.bundleId}`;
  expect(
    (await f.request(`${base}/items/${bundle.item.attachmentId}/upload-session`, 'POST')).status,
  ).toBe(200);
  expect(
    (
      await f.request(`/v2/upload-sessions/${bundle.item.attachmentId}`, 'PUT', data, CAP, {
        'content-range': `bytes 0-${data.length - 1}/${data.length}`,
      })
    ).status,
  ).toBe(200);
  return { ...bundle, report, base };
}
const contentCalls = () =>
  f.drive.calls.filter(
    (c) =>
      c.method === 'GET' &&
      c.url.includes('/files/') &&
      c.url !== `/drive/v3/files/${f.drive.folder().id}`,
  );

describe('Carbon review F4–F7 regressions', () => {
  it('F4 binds unknown bundle pre-deletion to its capability and rejects late create or another capability', async () => {
    f = fixture();
    const report = await f.publish();
    const bundleId = crypto.randomUUID();
    const route = `/v2/attachment-bundles/${bundleId}`;
    expect(((await (await f.request(route, 'DELETE')).json()) as { state: string }).state).toBe(
      'deleted',
    );
    expect((await f.request(route, 'DELETE')).status).toBe(200);
    expect((await f.request(route, 'DELETE', undefined, WRONG)).status).toBe(403);
    const manifest = {
      schemaVersion: 2,
      policyVersion: 1,
      bundleId,
      reportId: report.reportId,
      createdAt: new Date(f.time()).toISOString(),
      items: [
        {
          attachmentId: crypto.randomUUID(),
          kind: 'text',
          mediaType: 'text/plain',
          bytes: 1,
          sha256: await sha256('x'),
        },
      ],
    };
    const sealed = { manifest, digest: await sha256(canonical(manifest)) };
    f.env.DRIVE_ENABLED = 'false';
    expect(
      (await f.request(`/v2/reports/${report.reportId}/attachment-bundles`, 'POST', sealed)).status,
    ).toBe(410);
    // A different report owner cannot claim a bundle ID reserved by another capability.
    const other = f.report();
    expect((await f.request('/v1/reports', 'POST', await f.seal(other), WRONG)).status).toBe(201);
    const otherManifest = { ...manifest, reportId: other.reportId };
    expect(
      (
        await f.request(
          `/v2/reports/${other.reportId}/attachment-bundles`,
          'POST',
          { manifest: otherManifest, digest: await sha256(canonical(otherManifest)) },
          WRONG,
        )
      ).status,
    ).toBe(403);
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM attachment_bundles').get()?.n).toBe(0);
    const liveManifest = { ...manifest, bundleId: crypto.randomUUID() };
    expect(
      (
        await f.request(`/v2/reports/${report.reportId}/attachment-bundles`, 'POST', {
          manifest: liveManifest,
          digest: await sha256(canonical(liveManifest)),
        })
      ).status,
    ).toBe(503);
    await f.request(`/v1/reports/${report.reportId}`, 'DELETE');
    expect(
      (
        await f.request(`/v2/reports/${report.reportId}/attachment-bundles`, 'POST', {
          manifest: liveManifest,
          digest: await sha256(canonical(liveManifest)),
        })
      ).status,
    ).toBe(410);
  });
  it('F4 keeps concurrent create/delete revoked and denies a wrong capability against an existing bundle', async () => {
    f = fixture();
    const report = await f.publish(),
      bundle = await f.bundle(report.reportId);
    expect(
      (
        await f.request(
          `/v2/attachment-bundles/${bundle.manifest.bundleId}`,
          'DELETE',
          undefined,
          WRONG,
        )
      ).status,
    ).toBe(403);
    expect((await new Store(f.db).item(bundle.item.attachmentId))!.revoked_at).toBeNull();
    const manifest = {
      ...bundle.manifest,
      bundleId: crypto.randomUUID(),
      items: [{ ...bundle.item, attachmentId: crypto.randomUUID() }],
    };
    await Promise.all([
      f.request(`/v2/reports/${report.reportId}/attachment-bundles`, 'POST', {
        manifest,
        digest: await sha256(canonical(manifest)),
      }),
      f.request(`/v2/attachment-bundles/${manifest.bundleId}`, 'DELETE'),
    ]);
    const row = await f.db
      .prepare('SELECT revoked_at FROM attachment_bundles WHERE id=?')
      .bind(manifest.bundleId)
      .first<{ revoked_at: number | null }>();
    expect(!row || row.revoked_at !== null).toBe(true);
    expect(await new Store(f.db).tomb('bundle', manifest.bundleId)).not.toBeNull();
  });
  it('F5 makes completed retries free of provider IO, egress charges and public lease attempts while enforcing capability/expiry', async () => {
    f = fixture();
    const b = await uploaded();
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(200);
    const before = await new Store(f.db).item(b.item.attachmentId),
      calls = f.drive.calls.length;
    const bytes = f.db.sql
      .prepare("SELECT used FROM budgets WHERE key='egress:2026-11'")
      .get()?.used;
    for (let i = 0; i < 3; i++)
      expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(200);
    expect(f.drive.calls.length).toBe(calls);
    expect(
      f.db.sql.prepare("SELECT used FROM budgets WHERE key='egress:2026-11'").get()?.used,
    ).toBe(bytes);
    expect((await new Store(f.db).item(b.item.attachmentId))!.attempts).toBe(before!.attempts);
    expect((await f.request(`${b.base}/complete`, 'POST', undefined, WRONG)).status).toBe(403);
    f.advance(8 * DAY);
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(410);
  });
  it('F5 retries a partially verified bundle without rereading already available items', async () => {
    f = fixture();
    const b = await uploaded();
    const second = { ...b.item, attachmentId: crypto.randomUUID() };
    // Use a second two-item bundle to exercise the production bundle-complete loop.
    const manifest = {
      ...b.manifest,
      bundleId: crypto.randomUUID(),
      items: [{ ...b.item, attachmentId: crypto.randomUUID() }, second],
    };
    const base = `/v2/attachment-bundles/${manifest.bundleId}`;
    expect(
      (
        await f.request(`/v2/reports/${b.report.reportId}/attachment-bundles`, 'POST', {
          manifest,
          digest: await sha256(canonical(manifest)),
        })
      ).status,
    ).toBe(201);
    for (const item of manifest.items) {
      expect(
        (await f.request(`${base}/items/${item.attachmentId}/upload-session`, 'POST')).status,
      ).toBe(200);
      expect(
        (
          await f.request(`/v2/upload-sessions/${item.attachmentId}`, 'PUT', b.data, CAP, {
            'content-range': `bytes 0-${b.data.length - 1}/${b.data.length}`,
          })
        ).status,
      ).toBe(200);
    }
    const secondFileId = (await new Store(f.db).item(second.attachmentId))!.file_id;
    let contentCount = 0;
    f.drive.onContent = async () => {
      if (++contentCount === 2) throw new Error('synthetic provider outage');
    };
    expect((await f.request(`${base}/complete`, 'POST')).status).toBe(503);
    expect((await new Store(f.db).item(manifest.items[0].attachmentId))!.state).toBe('available');
    const before = f.drive.calls.length;
    f.drive.onContent = undefined;
    expect((await f.request(`${base}/complete`, 'POST')).status).toBe(200);
    expect(
      f.drive.calls
        .slice(before)
        .filter((c) => c.url.includes('/files/syntheticFile'))
        .every((c) => c.url.endsWith(secondFileId!)),
    ).toBe(true);
  });
  it('F5 preserves administrator verification after public budget/attempt exhaustion without increasing total egress', async () => {
    f = fixture();
    const b = await uploaded();
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(200);
    f.db.sql
      .prepare('UPDATE attachment_items SET attempts=500 WHERE id=?')
      .run(b.item.attachmentId);
    f.db.sql
      .prepare(
        'INSERT INTO budgets VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET used=excluded.used',
      )
      .run('egress:verify:2026-11', GIB, GIB, f.time() + DAY);
    f.db.sql.prepare("UPDATE budgets SET used=? WHERE key='egress:2026-11'").run(GIB);
    const store = new Store(f.db),
      held: { id: string; lease: string }[] = [];
    const capHash = await sha256(`report:${CAP}`);
    for (let i = 0; i < 3; i++) {
      const pending = await f.bundle(b.report.reportId);
      const lease = await store.lease(pending.item.attachmentId, capHash, f.time());
      held.push({ id: pending.item.attachmentId, lease: lease.lease });
    }
    await expect(store.lease(b.item.attachmentId, capHash, f.time())).rejects.toMatchObject({
      code: 'attachment_busy_or_inactive',
    });
    const before = contentCalls().length;
    expect(
      (
        await f.request(
          `/admin/attachments/${b.item.attachmentId}/content`,
          'GET',
          undefined,
          ADMIN,
        )
      ).status,
    ).toBe(200);
    expect(contentCalls().length).toBeGreaterThan(before);
    expect((await new Store(f.db).item(b.item.attachmentId))!.attempts).toBe(500);
    expect(
      f.db.sql.prepare("SELECT used FROM budgets WHERE key='egress:admin:2026-11'").get()?.used,
    ).toBe(b.data.length);
    for (const entry of held) await store.release(entry.id, entry.lease);
    f.db.sql.prepare("UPDATE budgets SET used=ceiling WHERE key='egress:2026-11'").run();
    const charged = f.db.sql
      .prepare("SELECT used FROM budgets WHERE key='egress:admin:2026-11'")
      .get()?.used;
    expect(
      (
        await f.request(
          `/admin/attachments/${b.item.attachmentId}/content`,
          'GET',
          undefined,
          ADMIN,
        )
      ).status,
    ).toBe(429);
    expect(
      f.db.sql.prepare("SELECT used FROM budgets WHERE key='egress:admin:2026-11'").get()?.used,
    ).toBe(charged);
  });
  it('F6 rejects padded JPEG EOI as 422/rejected instead of a retryable DataView exception', async () => {
    f = fixture();
    const jpeg = new Uint8Array([0xff, 0xd8, ...new Array(12).fill(0xff), 0xd9]);
    const report = await f.publish(),
      b = await f.bundle(report.reportId, jpeg, 'screenshot', 'image/jpeg');
    const base = `/v2/attachment-bundles/${b.manifest.bundleId}`;
    await f.request(`${base}/items/${b.item.attachmentId}/upload-session`, 'POST');
    await f.request(`/v2/upload-sessions/${b.item.attachmentId}`, 'PUT', jpeg, CAP, {
      'content-range': `bytes 0-${jpeg.length - 1}/${jpeg.length}`,
    });
    const result = await f.request(`${base}/complete`, 'POST');
    expect(result.status).toBe(422);
    expect(((await result.json()) as { error: string }).error).toBe('invalid_jpeg');
    expect((await new Store(f.db).item(b.item.attachmentId))!.state).toBe('rejected');
  });
  it.each(['disabled', 'paused'])(
    'F7 revokes expired unstarted attachments and releases storage while Drive is %s',
    async (mode) => {
      f = fixture();
      const report = await f.publish(),
        b = await f.bundle(report.reportId);
      if (mode === 'disabled') f.env.DRIVE_ENABLED = 'false';
      else
        f.db.sql
          .prepare("INSERT INTO service_state VALUES('drive_paused','reauthorization_required')")
          .run();
      f.advance(8 * DAY);
      const calls = f.drive.calls.length;
      const response = await f.request('/admin/cleanup', 'POST', undefined, ADMIN);
      expect(response.status).toBe(200);
      expect(f.drive.calls.length).toBe(calls);
      const row = await new Store(f.db).item(b.item.attachmentId);
      expect(row!.revoked_at).not.toBeNull();
      expect(row!.state).toBe('deleted');
      expect(f.db.sql.prepare("SELECT used FROM budgets WHERE key='storage'").get()?.used).toBe(0);
    },
  );
  it.each([403, 503])(
    'F7 defers a Drive delete returning %s and still cleans the following file',
    async (status) => {
      f = fixture();
      const first = await uploaded(),
        second = await uploaded();
      await f.request(first.base, 'DELETE');
      await f.request(second.base, 'DELETE');
      const firstFile = (await new Store(f.db).item(first.item.attachmentId))!.file_id!;
      const secondFile = (await new Store(f.db).item(second.item.attachmentId))!.file_id!;
      // Make processing order deterministic, then fail only that file, never the account.
      f.db.sql
        .prepare('UPDATE attachment_items SET next_cleanup=? WHERE id=?')
        .run(f.time() - 2, first.item.attachmentId);
      f.db.sql
        .prepare('UPDATE attachment_items SET next_cleanup=? WHERE id=?')
        .run(f.time() - 1, second.item.attachmentId);
      const worker = (await import('../src/index')).createWorker({
        now: f.time,
        log: () => {},
        fetcher: async (input, init) =>
          init?.method === 'DELETE' && String(input).includes(firstFile)
            ? new Response(null, { status })
            : f.drive.fetch(input, init),
      });
      const response = await worker.fetch(
        new Request('https://synthetic.invalid/admin/cleanup', {
          method: 'POST',
          headers: { authorization: `Bearer ${ADMIN}` },
        }),
        f.env,
      );
      expect(response.status).toBe(200);
      expect(((await response.json()) as { deferred: number }).deferred).toBe(1);
      const failed = await new Store(f.db).item(first.item.attachmentId);
      expect(failed!.state).toBe('delete_pending');
      expect(failed!.next_cleanup).toBeGreaterThan(f.time());
      expect(failed!.failure_code).toBe(
        status === 403 ? 'drive_permission_or_quota' : 'drive_retry_later',
      );
      expect(f.drive.files.has(firstFile)).toBe(true);
      expect(f.drive.files.has(secondFile)).toBe(false);
    },
  );
});
