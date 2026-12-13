import { afterEach, describe, it, expect } from 'vitest';
import { DriveClient, CHUNK } from '../src/drive';
import { DAY, Store } from '../src/store';
import { sha256 } from '../src/platform';
import { fixture, CAP, WRONG, ADMIN, encoder } from './fixture';

let f: ReturnType<typeof fixture>;
afterEach(() => f?.close());
async function prepared(data?: Uint8Array) {
  const p = await f.publish(),
    b = await f.bundle(p.reportId, data);
  expect(b.response.status).toBe(201);
  const base = `/v2/attachment-bundles/${b.manifest.bundleId}`;
  const session = await f.request(`${base}/items/${b.item.attachmentId}/upload-session`, 'POST');
  expect(session.status).toBe(200);
  return { ...b, p, base, handle: `/v2/upload-sessions/${b.item.attachmentId}` };
}
async function transfer(b: Awaited<ReturnType<typeof prepared>>, start = 0) {
  let response: Response | undefined;
  for (let at = start; at < b.data.length; at += CHUNK) {
    const end = Math.min(at + CHUNK, b.data.length);
    response = await f.request(b.handle, 'PUT', b.data.subarray(at, end), CAP, {
      'content-range': `bytes ${at}-${end - 1}/${b.data.length}`,
    });
    if (!response.ok) break;
  }
  return response!;
}
describe('Drive attachment lifecycle with synthetic fetch and real SQLite', () => {
  it('uploads resumable chunks, verifies metadata/hash/format, permits only controlled download, and separates physical cleanup', async () => {
    f = fixture();
    const data = encoder.encode('x'.repeat(CHUNK + 19)),
      b = await prepared(data);
    const session = await f.request(b.handle);
    expect(((await session.json()) as { offset: number }).offset).toBe(0);
    expect((await transfer(b)).status).toBe(200);
    const before = await f.request(
      `/admin/attachments/${b.item.attachmentId}/content`,
      'GET',
      undefined,
      ADMIN,
    );
    expect(before.status).toBe(404);
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(200);
    const status = (await (
      await f.request(`/v2/reports/${b.p.reportId}/attachment-status`)
    ).json()) as { items: { state: string }[] };
    expect(status.items[0].state).toBe('available');
    const download = await f.request(
      `/admin/attachments/${b.item.attachmentId}/content`,
      'GET',
      undefined,
      ADMIN,
    );
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(data);
    expect(download.headers.get('cache-control')).toBe('no-store');
    expect((await f.request(`/admin/attachments/${b.item.attachmentId}/content`)).status).toBe(403);
    const deleted = await f.request(b.base, 'DELETE');
    expect(((await deleted.json()) as { state: string }).state).toBe('delete_pending');
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(410);
    await f.request('/admin/cleanup', 'POST', undefined, ADMIN);
    expect(f.drive.files.size).toBe(0);
    expect((await new Store(f.db).item(b.item.attachmentId))?.state).toBe('delete_pending');
    f.advance(9 * DAY);
    await f.request('/admin/cleanup', 'POST', undefined, ADMIN);
    expect((await new Store(f.db).item(b.item.attachmentId))?.state).toBe('deleted');
    expect(((await (await f.request(b.base, 'DELETE')).json()) as { state: string }).state).toBe(
      'deleted',
    );
    expect(f.db.sql.prepare("SELECT used FROM budgets WHERE key='storage'").get()?.used).toBe(0);
    const logged = JSON.stringify(f.logs);
    for (const secret of [
      CAP,
      'upload_id',
      'synthetic-refresh',
      'synthetic-access-token',
      'x'.repeat(32),
    ])
      expect(logged).not.toContain(secret);
  });
  it('recovers ambiguous committed chunks by querying Range and preserves the same generated file ID', async () => {
    f = fixture();
    const b = await prepared();
    const id = (await new Store(f.db).item(b.item.attachmentId))!.file_id;
    f.drive.failAfterCommit = true;
    expect((await transfer(b)).status).toBe(503);
    expect((await new Store(f.db).item(b.item.attachmentId))!.offset).toBe(0);
    const status = await f.request(b.handle);
    expect(((await status.json()) as { offset: number }).offset).toBe(b.data.length);
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(200);
    expect((await new Store(f.db).item(b.item.attachmentId))!.file_id).toBe(id);
    expect(f.drive.files.size).toBe(1);
    expect(f.drive.sequence).toBe(1);
  });
  it('uses upstream Range rather than sent bytes and refuses malformed/non-multiple chunks', async () => {
    f = fixture();
    const b = await prepared(encoder.encode('x'.repeat(CHUNK + 1)));
    expect(
      (
        await f.request(b.handle, 'PUT', encoder.encode('bad'), CAP, {
          'content-range': `bytes 0-2/${b.data.length}`,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.request(b.handle, 'PUT', b.data.subarray(0, CHUNK), CAP, {
          'content-range': `bytes 1-${CHUNK}/${b.data.length}`,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await f.request(b.handle, 'PUT', b.data.subarray(0, CHUNK), WRONG, {
          'content-range': `bytes 0-${CHUNK - 1}/${b.data.length}`,
        })
      ).status,
    ).toBe(403);
    f.drive.retryChunk = true;
    expect((await transfer(b)).status).toBe(503);
    expect(((await (await f.request(b.handle)).json()) as { offset: number }).offset).toBe(0);
    expect((await transfer(b)).status).toBe(200);
  });
  it('never marks available without SHA-256, private parent, stable version and actual content verification', async () => {
    f = fixture();
    const b = await prepared();
    await transfer(b);
    f.drive.missingChecksum = true;
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(422);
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
  it('rejects changed owner metadata and content on an otherwise completed file', async () => {
    f = fixture();
    const b = await prepared();
    await transfer(b);
    f.drive.wrongParent = true;
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(422);
    f.drive.wrongParent = false;
    const b2 = await prepared();
    await transfer(b2);
    const file = f.drive.files.get((await new Store(f.db).item(b2.item.attachmentId))!.file_id!)!;
    file.data = encoder.encode('y'.repeat(b2.data.length));
    expect((await f.request(`${b2.base}/complete`, 'POST')).status).toBe(422);
  });
  it('blocks late completion after parent deletion even if Drive accepted the final chunk', async () => {
    f = fixture();
    const b = await prepared();
    f.drive.beforeChunkReturn = async () => {
      await f.request(`/v1/reports/${b.p.reportId}`, 'DELETE');
    };
    expect((await transfer(b)).status).toBe(410);
    expect(f.drive.files.size).toBe(1);
    expect((await new Store(f.db).item(b.item.attachmentId))!.state).toBe('delete_pending');
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(410);
    await f.request('/admin/cleanup', 'POST', undefined, ADMIN);
    expect(f.drive.files.size).toBe(0);
    expect(
      (
        (await (await f.request(`/v1/reports/${b.p.reportId}`, 'DELETE')).json()) as {
          state: string;
        }
      ).state,
    ).toBe('delete_pending');
  });
  it('blocks verification publication if deletion occurs during content read', async () => {
    f = fixture();
    const b = await prepared();
    await transfer(b);
    f.drive.onContent = async () => {
      await f.request(b.base, 'DELETE');
    };
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(410);
    expect((await new Store(f.db).item(b.item.attachmentId))!.state).toBe('delete_pending');
  });
  it('persists OAuth pause across requests and retains delete jobs until explicit repaired authorization', async () => {
    f = fixture();
    const b = await prepared();
    await transfer(b);
    f.drive.revoked = true;
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(503);
    expect(
      f.db.sql.prepare("SELECT value FROM service_state WHERE key='drive_paused'").get()?.value,
    ).toBe('reauthorization_required');
    expect((await f.request(b.base, 'DELETE')).status).toBe(200);
    const calls = f.drive.calls.length;
    expect((await f.request('/admin/cleanup', 'POST', undefined, ADMIN)).status).toBe(503);
    expect(f.drive.calls.length).toBe(calls);
    expect((await new Store(f.db).item(b.item.attachmentId))!.state).toBe('delete_pending');
    f.drive.revoked = false;
    expect((await f.request('/admin/drive/resume', 'POST', undefined, ADMIN)).status).toBe(200);
    expect((await f.request('/admin/cleanup', 'POST', undefined, ADMIN)).status).toBe(200);
    expect(f.drive.files.size).toBe(0);
  });
  it('does not expose Drive service when unconfigured and still permits D1-only revocation', async () => {
    f = fixture();
    const b = await prepared();
    f.env.DRIVE_ENABLED = 'false';
    expect((await f.request(b.handle)).status).toBe(503);
    expect((await f.request(b.base, 'DELETE')).status).toBe(200);
  });
  it('refuses a shared folder before creating an upstream session', async () => {
    f = fixture();
    const p = await f.publish(),
      b = await f.bundle(p.reportId);
    f.drive.privateFolder = false;
    expect(
      (
        await f.request(
          `/v2/attachment-bundles/${b.manifest.bundleId}/items/${b.item.attachmentId}/upload-session`,
          'POST',
        )
      ).status,
    ).toBe(503);
    expect(f.drive.sessions.size).toBe(0);
  });
  it('rolls a duplicate item ID and capacity reservation back atomically across bundle admission', async () => {
    f = fixture();
    const p = await f.publish(),
      b = await f.bundle(p.reportId);
    expect(b.response.status).toBe(201);
    const manifest = { ...b.manifest, bundleId: crypto.randomUUID() };
    const digest = await sha256((await import('../src/index')).canonical(manifest));
    const response = await f.request(`/v2/reports/${p.reportId}/attachment-bundles`, 'POST', {
      digest,
      manifest,
    });
    expect(response.status).toBe(409);
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM attachment_bundles').get()?.n).toBe(1);
    expect(f.db.sql.prepare("SELECT used FROM budgets WHERE key='storage'").get()?.used).toBe(
      b.data.length * 3,
    );
  });
  it('rebuilds expired upload sessions on the same file ID and only publishes verified bytes', async () => {
    f = fixture();
    const b = await prepared(),
      id = (await new Store(f.db).item(b.item.attachmentId))!.file_id;
    f.drive.sessions.clear();
    expect((await f.request(b.handle)).status).toBe(409);
    expect(
      (await f.request(`${b.base}/items/${b.item.attachmentId}/upload-session`, 'POST')).status,
    ).toBe(200);
    expect((await new Store(f.db).item(b.item.attachmentId))!.file_id).toBe(id);
    await transfer(b);
    expect((await f.request(`${b.base}/complete`, 'POST')).status).toBe(200);
    expect(f.drive.sequence).toBe(1);
  });
});

describe('Drive protocol details', () => {
  it('uses empty PUT, validates Range including no-Range zero, and handles expired and completed sessions', async () => {
    f = fixture();
    let response = new Response(null, { status: 308, headers: { range: 'bytes=0-42' } });
    const calls: RequestInit[] = [];
    const drive = new DriveClient(f.env, async (input, init) => {
      if (String(input).includes('oauth2.googleapis.com'))
        return Response.json({ access_token: 'synthetic' });
      calls.push(init!);
      return response;
    });
    const uri = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=synthetic';
    expect(await drive.status(uri, 100)).toEqual({ offset: 43, complete: false });
    expect(calls[0].method).toBe('PUT');
    expect(new Headers(calls[0].headers).get('content-range')).toBe('bytes */100');
    expect(calls[0].body).toBeUndefined();
    response = new Response(null, { status: 308 });
    expect((await drive.status(uri, 100)).offset).toBe(0);
    response = new Response(null, { status: 201 });
    expect(await drive.status(uri, 100)).toEqual({ offset: 100, complete: true });
    response = new Response(null, { status: 404 });
    await expect(drive.status(uri, 100)).rejects.toMatchObject({ code: 'drive_session_expired' });
    response = new Response(null, { status: 308, headers: { range: 'bytes=9-42' } });
    await expect(drive.status(uri, 100)).rejects.toMatchObject({ code: 'drive_invalid_offset' });
  });
});
