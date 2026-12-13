import { afterEach, describe, expect, it } from 'vitest';
import { canonical, createWorker } from '../src/index';
import { CHUNK } from '../src/drive';
import { hmacSha256Hex, sha256, timingSafeEqualHex } from '../src/platform';
import { DAY, REPLAY, Store } from '../src/store';
import { ADMIN, CAP, encoder, fixture, WRONG } from './fixture';

let f: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  f?.close();
  f = undefined;
});

const basicSnapshot = (revision = 1) => ({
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

describe('diagnostics-worker security hardening', () => {
  it('prevents a single-IP flood from draining global requests:${day} and bounds distinct IP buckets', async () => {
    f = fixture();
    const day = Math.floor(f.time() / DAY);
    const report = await f.publish();

    // Flood 120 requests in one minute from attacker IP 198.51.100.10 (60 succeed, 60 hit 429).
    for (let i = 0; i < 120; i++) {
      const r = await f.request(`/v1/reports/${report.reportId}`, 'GET', undefined, CAP, {
        'CF-Connecting-IP': '198.51.100.10',
      });
      expect(r.status).toBe(i < 60 ? 200 : 429);
    }
    // 1 initial publish (local-unattributed) + 60 accepted from 198.51.100.10 = 61; 60 rejected requests rolled back!
    expect(
      f.db.sql.prepare('SELECT used FROM budgets WHERE key=?').get(`requests:${day}`)?.used,
    ).toBe(61);

    // Another legitimate user IP is completely unaffected.
    const legit = f.report();
    expect(
      (
        await f.request('/v1/reports', 'POST', await f.seal(legit), CAP, {
          'CF-Connecting-IP': '203.0.113.5',
        })
      ).status,
    ).toBe(201);

    // Single-IP daily limit (2000/day) also rolls back without incrementing global requests:${day}.
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(f.env.RATE_SECRET!),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const bucketBytes = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode(`${day}:198.51.100.99`),
    );
    const attackerBucket = [...new Uint8Array(bucketBytes)]
      .map((x) => x.toString(16).padStart(2, '0'))
      .join('');
    f.db.sql
      .prepare('INSERT INTO budgets VALUES(?,?,?,?)')
      .run(`ipday:${attackerBucket}`, 2000, 2000, f.time() + 2 * DAY);
    const usedBefore = Number(
      f.db.sql.prepare('SELECT used FROM budgets WHERE key=?').get(`requests:${day}`)?.used,
    );
    expect(
      (
        await f.request(`/v1/reports/${report.reportId}`, 'GET', undefined, CAP, {
          'CF-Connecting-IP': '198.51.100.99',
        })
      ).status,
    ).toBe(429);
    expect(
      f.db.sql.prepare('SELECT used FROM budgets WHERE key=?').get(`requests:${day}`)?.used,
    ).toBe(usedBefore);

    // High-water ip_buckets:${day} cap (20,000) blocks new spoofed IPs while allowing existing IP buckets.
    f.db.sql
      .prepare(
        'INSERT INTO budgets VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET used=excluded.used',
      )
      .run(`ip_buckets:${day}`, 20000, 20000, f.time() + 2 * DAY);
    const budgetRowsBefore = Number(f.db.sql.prepare('SELECT count(*) AS n FROM budgets').get()?.n);
    expect(
      (
        await f.request(`/v1/reports/${report.reportId}`, 'GET', undefined, CAP, {
          'CF-Connecting-IP': '192.0.2.250',
        })
      ).status,
    ).toBe(429);
    expect(Number(f.db.sql.prepare('SELECT count(*) AS n FROM budgets').get()?.n)).toBe(
      budgetRowsBefore,
    );
    // Existing IP 203.0.113.5 already has ipday:${bucket} and still succeeds.
    expect(
      (
        await f.request(`/v1/reports/${legit.reportId}`, 'GET', undefined, CAP, {
          'CF-Connecting-IP': '203.0.113.5',
        })
      ).status,
    ).toBe(200);
  });

  it('exempts legitimate DELETE routes from public requests:${day} when upload quota is exhausted', async () => {
    f = fixture();
    const day = Math.floor(f.time() / DAY);
    const report = await f.publish();
    const b = await f.bundle(report.reportId);
    expect(b.response.status).toBe(201);
    const basicId = crypto.randomUUID();
    expect((await f.request(`/v1/basic/${basicId}`, 'PUT', basicSnapshot(1))).status).toBe(200);

    // Exhaust global requests:${day} (5000/5000).
    f.db.sql
      .prepare(
        'INSERT INTO budgets VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET used=excluded.used',
      )
      .run(`requests:${day}`, 5000, 5000, f.time() + 2 * DAY);

    // Non-DELETE routes are refused with 429.
    expect((await f.request('/v1/reports', 'POST', await f.seal(f.report()))).status).toBe(429);
    expect((await f.request(`/v1/reports/${report.reportId}`, 'GET')).status).toBe(429);

    // All three DELETE endpoints succeed with 200 via independent deletes:${day} budget.
    expect(
      (await f.request(`/v2/attachment-bundles/${b.manifest.bundleId}`, 'DELETE')).status,
    ).toBe(200);
    expect((await f.request(`/v1/reports/${report.reportId}`, 'DELETE')).status).toBe(200);
    expect((await f.request(`/v1/basic/${basicId}`, 'DELETE')).status).toBe(200);
    expect(
      f.db.sql.prepare('SELECT used FROM budgets WHERE key=?').get(`deletes:${day}`)?.used,
    ).toBe(3);
  });

  it('bounds random-UUID pre-delete tombstones while keeping real and idempotent deletes unrestricted', async () => {
    f = fixture();
    const day = Math.floor(f.time() / DAY);
    const existingReport = await f.publish();
    const existingBundle = await f.bundle(existingReport.reportId);
    const existingBasicId = crypto.randomUUID();
    expect((await f.request(`/v1/basic/${existingBasicId}`, 'PUT', basicSnapshot(1))).status).toBe(
      200,
    );

    // Send 60 random pre-deletes in minute 1, advance 1 minute, send 40 more = 100 per-IP predelete ceiling.
    const firstPredeletedId = crypto.randomUUID();
    expect(
      (
        await f.request(`/v1/reports/${firstPredeletedId}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '198.51.100.77',
        })
      ).status,
    ).toBe(200);
    for (let i = 1; i < 55; i++) {
      expect(
        (
          await f.request(`/v1/reports/${crypto.randomUUID()}`, 'DELETE', undefined, CAP, {
            'CF-Connecting-IP': '198.51.100.77',
          })
        ).status,
      ).toBe(200);
    }
    f.advance(60_000);
    for (let i = 55; i < 100; i++) {
      const route =
        i % 2 === 0
          ? `/v1/basic/${crypto.randomUUID()}`
          : `/v2/attachment-bundles/${crypto.randomUUID()}`;
      expect(
        (await f.request(route, 'DELETE', undefined, CAP, { 'CF-Connecting-IP': '198.51.100.77' }))
          .status,
      ).toBe(200);
    }

    // 101st unknown UUID from same IP hits 429 and does not create a tombstone or increment predelete_global.
    const blockedId = crypto.randomUUID();
    expect(
      (
        await f.request(`/v1/reports/${blockedId}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '198.51.100.77',
        })
      ).status,
    ).toBe(429);
    expect(await new Store(f.db).tomb('report', blockedId)).toBeNull();
    expect(
      f.db.sql.prepare('SELECT used FROM budgets WHERE key=?').get(`predelete_global:${day}`)?.used,
    ).toBe(100);

    // Exhaust predelete_global:${day} (1000/1000) as well.
    f.db.sql.prepare('UPDATE budgets SET used=1000 WHERE key=?').run(`predelete_global:${day}`);
    expect(
      (
        await f.request(`/v1/reports/${crypto.randomUUID()}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '203.0.113.88',
        })
      ).status,
    ).toBe(429);
    expect(
      (
        await f.request(`/v1/basic/${crypto.randomUUID()}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '203.0.113.88',
        })
      ).status,
    ).toBe(429);
    expect(
      (
        await f.request(`/v2/attachment-bundles/${crypto.randomUUID()}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '203.0.113.88',
        })
      ).status,
    ).toBe(429);

    // Wrong capability against existing record still returns 403 (not 429), and real deletes + idempotent re-deletes succeed with 200!
    expect(
      (
        await f.request(`/v1/reports/${existingReport.reportId}`, 'DELETE', undefined, WRONG, {
          'CF-Connecting-IP': '198.51.100.77',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request(
          `/v2/attachment-bundles/${existingBundle.manifest.bundleId}`,
          'DELETE',
          undefined,
          CAP,
          { 'CF-Connecting-IP': '198.51.100.77' },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await f.request(`/v1/reports/${existingReport.reportId}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '198.51.100.77',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.request(`/v1/basic/${existingBasicId}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '198.51.100.77',
        })
      ).status,
    ).toBe(200);
    // Idempotent re-deletes with same capability also bypass predelete quota.
    expect(
      (
        await f.request(`/v1/reports/${existingReport.reportId}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '198.51.100.77',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.request(`/v1/reports/${firstPredeletedId}`, 'DELETE', undefined, CAP, {
          'CF-Connecting-IP': '198.51.100.77',
        })
      ).status,
    ).toBe(200);
  });

  it('bounds retention tombstone pruning to LIMIT 500 per cleanup pass while preserving active attachment parents', async () => {
    f = fixture();
    const activeReport = await f.publish();
    const activeBundle = await f.bundle(activeReport.reportId);
    expect(activeBundle.response.status).toBe(201);
    await f.request(`/v1/reports/${activeReport.reportId}`, 'DELETE');
    // Force activeReport's tombstone past retain_until while its attachment item is still delete_pending -> must NOT be deleted.
    // Wait: make item have a file_id so cleanup doesn't immediately transition it to deleted before retention runs!
    // Note: retention(store) runs BEFORE attachmentService.cleanup() inside cleanup()!
    f.db.sql
      .prepare('UPDATE deleted_keys SET retain_until=? WHERE id=?')
      .run(f.time() - 1000, activeReport.reportId);

    const stmt = f.db.sql.prepare(
      'INSERT INTO deleted_keys(scope,id,cap_hash,deleted_at,retain_until) VALUES(?,?,?,?,?)',
    );
    const capHash = await sha256(`report:${CAP}`);
    for (let i = 0; i < 620; i++) {
      stmt.run('report', crypto.randomUUID(), capHash, f.time() - REPLAY - 2000, f.time() - 1000);
    }
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM deleted_keys').get()?.n).toBe(621);

    // Pass 1: deletes exactly 500 expired tombstones; preserves the remaining 120 + 1 active attachment parent = 121.
    expect((await f.request('/admin/cleanup', 'POST', undefined, ADMIN)).status).toBe(200);
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM deleted_keys').get()?.n).toBe(121);
    expect(await new Store(f.db).tomb('report', activeReport.reportId)).not.toBeNull();

    // Pass 2: activeBundle's unstarted item converged to 'deleted' during Pass 1's attachment cleanup,
    // so Pass 2 deletes the remaining 120 + activeReport's now-safe tombstone = 121 -> 0 left!
    expect((await f.request('/admin/cleanup', 'POST', undefined, ADMIN)).status).toBe(200);
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM deleted_keys').get()?.n).toBe(0);
  });

  it('reclaims 1-hour zombie attachment reservations and backs off permanent Drive delete errors exponentially', async () => {
    f = fixture();
    const report = await f.publish();
    // Create an unuploaded manifest reserving 20 MiB * 3 = 60 MiB.
    const itemId = crypto.randomUUID(),
      bundleId = crypto.randomUUID();
    const manifest = {
      schemaVersion: 2,
      policyVersion: 1,
      bundleId,
      reportId: report.reportId,
      createdAt: new Date(f.time()).toISOString(),
      items: [
        {
          attachmentId: itemId,
          kind: 'native_dump' as const,
          mediaType: 'application/octet-stream' as const,
          bytes: 20 * 1024 * 1024,
          sha256: 'a'.repeat(64),
        },
      ],
    };
    const res = await f.request(`/v2/reports/${report.reportId}/attachment-bundles`, 'POST', {
      manifest,
      digest: await sha256(canonical(manifest)),
    });
    expect(res.status).toBe(201);
    expect(f.db.sql.prepare("SELECT used FROM budgets WHERE key='storage'").get()?.used).toBe(
      60 * 1024 * 1024,
    );

    //Also start an active slow resumable upload on a second bundle to verify recent chunk activity protects it across 1 hour.
    const slowData = encoder.encode('x'.repeat(CHUNK + 32));
    const slow = await f.bundle(report.reportId, slowData);
    const slowBase = `/v2/attachment-bundles/${slow.manifest.bundleId}`;
    expect(
      (await f.request(`${slowBase}/items/${slow.item.attachmentId}/upload-session`, 'POST'))
        .status,
    ).toBe(200);

    // At 45 minutes: slow upload sends first chunk; cleanup must NOT revoke either bundle yet.
    f.advance(45 * 60_000);
    expect(
      (
        await f.request(
          `/v2/upload-sessions/${slow.item.attachmentId}`,
          'PUT',
          slowData.subarray(0, CHUNK),
          CAP,
          { 'content-range': `bytes 0-${CHUNK - 1}/${slowData.length}` },
        )
      ).status,
    ).toBe(200);
    await f.request('/admin/cleanup', 'POST', undefined, ADMIN);
    expect((await new Store(f.db).item(itemId))!.state).toBe('reserved');

    // Advance another 20 minutes (total 65m since creation; zombie idle 65m >= 1h, slow upload idle only 20m < 1h).
    f.advance(20 * 60_000);
    await f.request('/admin/cleanup', 'POST', undefined, ADMIN);
    const reclaimed = await new Store(f.db).item(itemId);
    expect(reclaimed!.state).toBe('deleted');
    expect(reclaimed!.revoked_at).not.toBeNull();
    // 60 MiB zombie reservation released; only slow's reservation remains!
    expect(f.db.sql.prepare("SELECT used FROM budgets WHERE key='storage'").get()?.used).toBe(
      slowData.length * 3,
    );

    // Slow upload finishes its final chunk and completes successfully!
    expect(
      (
        await f.request(
          `/v2/upload-sessions/${slow.item.attachmentId}`,
          'PUT',
          slowData.subarray(CHUNK),
          CAP,
          { 'content-range': `bytes ${CHUNK}-${slowData.length - 1}/${slowData.length}` },
        )
      ).status,
    ).toBe(200);
    expect((await f.request(`${slowBase}/complete`, 'POST')).status).toBe(200);
    expect((await new Store(f.db).item(slow.item.attachmentId))!.state).toBe('available');

    // Revoke slow item and simulate permanent 403 Drive delete error across multiple cleanup runs -> exponential backoff up to 24h.
    await f.request(slowBase, 'DELETE');
    const slowFileId = (await new Store(f.db).item(slow.item.attachmentId))!.file_id!;
    const fx = f;
    const failingWorker = createWorker({
      now: fx.time,
      log: () => {},
      fetcher: async (input, init) =>
        init?.method === 'DELETE' && String(input).includes(slowFileId)
          ? new Response(null, { status: 403 })
          : fx.drive.fetch(input, init),
    });
    const expectedHours = [2, 4, 8, 16, 24, 24];
    for (let i = 0; i < expectedHours.length; i++) {
      const r = await failingWorker.fetch(
        new Request('https://synthetic.invalid/admin/cleanup', {
          method: 'POST',
          headers: { authorization: `Bearer ${ADMIN}` },
        }),
        f.env,
      );
      expect(r.status).toBe(200);
      const row = (await new Store(f.db).item(slow.item.attachmentId))!;
      expect(row.attempts).toBe(i + 1);
      expect(row.next_cleanup - f.time()).toBe(expectedHours[i]! * 3600_000);
      f.advance(expectedHours[i]! * 3600_000 + 1000);
    }

    // Verify 502 permanent metadata error (malformed file_id) also increments attempts with exponential backoff.
    const badMeta = await f.bundle(report.reportId);
    await f.request(`/v2/attachment-bundles/${badMeta.manifest.bundleId}`, 'DELETE');
    f.db.sql
      .prepare('UPDATE attachment_items SET file_id=?,next_cleanup=0 WHERE id=?')
      .run('bad!', badMeta.item.attachmentId);
    expect((await f.request('/admin/cleanup', 'POST', undefined, ADMIN)).status).toBe(200);
    const badRow = (await new Store(f.db).item(badMeta.item.attachmentId))!;
    expect(badRow.failure_code).toBe('drive_invalid_metadata');
    expect(badRow.attempts).toBe(1);
    expect(badRow.next_cleanup - f.time()).toBe(2 * 3600_000);
  });

  it('compares hex digests in constant time with both WebCrypto and bytewise XOR fallback', async () => {
    const a = await sha256('alpha'),
      b = await sha256('beta');
    expect(timingSafeEqualHex(a, a)).toBe(true);
    expect(timingSafeEqualHex(a, a.toUpperCase())).toBe(true);
    expect(timingSafeEqualHex(a, b)).toBe(false);
    expect(timingSafeEqualHex('', '')).toBe(false);
    expect(timingSafeEqualHex('abc', 'abc')).toBe(false);
    expect(timingSafeEqualHex(a.slice(0, 62), a)).toBe(false);
    expect(timingSafeEqualHex('z'.repeat(64), 'z'.repeat(64))).toBe(false);

    // Exercise bytewise XOR fallback when crypto.subtle.timingSafeEqual is absent.
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: unknown };
    const original = subtle.timingSafeEqual;
    try {
      subtle.timingSafeEqual = undefined;
      expect(timingSafeEqualHex(a, a)).toBe(true);
      expect(timingSafeEqualHex(a, b)).toBe(false);
    } finally {
      subtle.timingSafeEqual = original;
    }
  });

  it('enforces HMAC-SHA256 client admission on intake routes before charging budgets while keeping DELETE capability-only', async () => {
    f = fixture();
    const ingestKey = '0123456789abcdef'.repeat(4);
    f.env.INGEST_CLIENT_KEY = ingestKey;
    const fx = f;

    const signHeaders = async (
      method: string,
      path: string,
      payload: unknown,
      tsSec = Math.floor(fx.time() / 1000),
      key = ingestKey,
    ) => {
      const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const bodySha = await sha256(raw);
      const sig = await hmacSha256Hex(
        key,
        `${method.toUpperCase()}\n${path}\n${tsSec}\n${bodySha}`,
      );
      return {
        'X-Closure-Client-Timestamp': String(tsSec),
        'X-Closure-Client-Signature': sig,
      };
    };

    const reportPayload = await f.seal(f.report());
    const basicId = crypto.randomUUID();
    const otherBasicId = crypto.randomUUID();
    const snapshot = basicSnapshot(1);

    // 1. Unsigned requests across all three intake endpoints fail 403 unauthorized_client.
    for (const [path, method, body] of [
      ['/v1/reports', 'POST', reportPayload],
      [`/v1/basic/${basicId}`, 'PUT', snapshot],
      [
        `/v2/reports/${reportPayload.reportId}/attachment-bundles`,
        'POST',
        { digest: 'a'.repeat(64), manifest: {} },
      ],
    ] as const) {
      const res = await f.request(path, method, body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'unauthorized_client' });
    }

    // 2. Wrong key, uppercase signature, expired (>600s) and future (>600s) timestamps, tampered path, and tampered body all fail 403.
    const wrongKeyHeaders = await signHeaders(
      'POST',
      '/v1/reports',
      reportPayload,
      Math.floor(f.time() / 1000),
      'f'.repeat(64),
    );
    expect(
      (await f.request('/v1/reports', 'POST', reportPayload, CAP, wrongKeyHeaders)).status,
    ).toBe(403);

    const validReportHeaders = await signHeaders('POST', '/v1/reports', reportPayload);
    expect(
      (
        await f.request('/v1/reports', 'POST', reportPayload, CAP, {
          ...validReportHeaders,
          'X-Closure-Client-Signature':
            validReportHeaders['X-Closure-Client-Signature'].toUpperCase(),
        })
      ).status,
    ).toBe(403);

    const nowSec = Math.floor(f.time() / 1000);
    expect(
      (
        await f.request(
          '/v1/reports',
          'POST',
          reportPayload,
          CAP,
          await signHeaders('POST', '/v1/reports', reportPayload, nowSec - 601),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request(
          '/v1/reports',
          'POST',
          reportPayload,
          CAP,
          await signHeaders('POST', '/v1/reports', reportPayload, nowSec + 601),
        )
      ).status,
    ).toBe(403);

    // Tampered path: signed for basicId, sent to otherBasicId.
    const basicHeaders = await signHeaders('PUT', `/v1/basic/${basicId}`, snapshot);
    expect(
      (await f.request(`/v1/basic/${otherBasicId}`, 'PUT', snapshot, CAP, basicHeaders)).status,
    ).toBe(403);

    // Tampered body: signed for revision 1, sent with revision 2.
    expect(
      (await f.request(`/v1/basic/${basicId}`, 'PUT', basicSnapshot(2), CAP, basicHeaders)).status,
    ).toBe(403);

    // CRITICAL: Zero global/monthly/IP budget rows were created or charged by any of the rejected requests!
    expect(f.db.sql.prepare('SELECT count(*) AS n FROM budgets').get()).toEqual({ n: 0 });

    // 3. Valid signatures within ±600s window succeed for POST /v1/reports (201), PUT /v1/basic/:dayId (200), and POST /v2/.../attachment-bundles (201).
    const boundaryReportHeaders = await signHeaders(
      'POST',
      '/v1/reports',
      reportPayload,
      nowSec - 600,
    );
    expect(
      (await f.request('/v1/reports', 'POST', reportPayload, CAP, boundaryReportHeaders)).status,
    ).toBe(201);
    expect(
      (await f.request(`/v1/basic/${basicId}`, 'PUT', snapshot, CAP, basicHeaders)).status,
    ).toBe(200);

    const item = {
      attachmentId: crypto.randomUUID(),
      kind: 'text' as const,
      mediaType: 'text/plain' as const,
      bytes: 5,
      sha256: await sha256('hello'),
    };
    const manifest = {
      schemaVersion: 2,
      policyVersion: 1,
      bundleId: crypto.randomUUID(),
      reportId: reportPayload.reportId,
      createdAt: new Date(f.time()).toISOString(),
      items: [item],
    };
    const sealedManifest = { digest: await sha256(canonical(manifest)), manifest };
    const bundlePath = `/v2/reports/${reportPayload.reportId}/attachment-bundles`;
    expect(
      (
        await f.request(
          bundlePath,
          'POST',
          sealedManifest,
          CAP,
          await signHeaders('POST', bundlePath, sealedManifest),
        )
      ).status,
    ).toBe(201);

    // 4. Even after rotating INGEST_CLIENT_KEY, unsigned DELETE requests succeed using only per-record Bearer capability!
    f.env.INGEST_CLIENT_KEY = 'fedcba9876543210'.repeat(4);
    const delBundle = await f.request(
      `/v2/attachment-bundles/${manifest.bundleId}`,
      'DELETE',
      undefined,
      CAP,
    );
    expect(delBundle.status).toBe(200);
    const delReport = await f.request(
      `/v1/reports/${reportPayload.reportId}`,
      'DELETE',
      undefined,
      CAP,
    );
    expect(delReport.status).toBe(200);
    const delBasic = await f.request(`/v1/basic/${basicId}`, 'DELETE', undefined, CAP);
    expect(delBasic.status).toBe(200);
    expect(await delBasic.json()).toMatchObject({ dayId: basicId, state: 'deleted' });

    // 5. Self-hosters leaving INGEST_CLIENT_KEY empty/unset bypass client HMAC checks cleanly.
    f.env.INGEST_CLIENT_KEY = '   ';
    expect((await f.request('/v1/reports', 'POST', await f.seal(f.report()), CAP)).status).toBe(
      201,
    );
  });
});
