import { sealedAttachmentManifestSchema } from '../../../packages/shared-contracts/src/contracts/observability';
import { DriveClient, MAX_CHUNK } from './drive';
import { verifyFormat, validateFileDeclaration } from './formats';
import { fail, Fault, readBounded, sha256, timingSafeEqualHex } from './platform';
import { DAY, REPLAY, type ItemRow, Store } from './store';

const STALE_RESERVATION_MS = 3600_000;

export class Attachments {
  constructor(
    private store: Store,
    private drive: DriveClient,
    private now: () => number,
  ) {}
  private async assertBundleLive(bundleId: string, cap: string): Promise<void> {
    const tomb = await this.store.tomb('bundle', bundleId);
    if (tomb && !timingSafeEqualHex(tomb.cap_hash, cap)) fail(403, 'wrong_capability');
    if (tomb) fail(410, 'attachment_revoked');
  }
  async create(
    reportId: string,
    cap: string,
    input: unknown,
    canonical: (v: unknown) => string,
    admit: () => Promise<void> = async () => {},
  ): Promise<unknown> {
    const envelope = sealedAttachmentManifestSchema.safeParse(input);
    if (!envelope.success) fail(400, 'invalid_manifest');
    const { digest, manifest } = envelope.data!;
    if (
      manifest.reportId !== reportId ||
      !timingSafeEqualHex(await sha256(canonical(manifest)), digest)
    )
      fail(400, 'manifest_digest_mismatch');
    const now = this.now(),
      parent = await this.store.authorize('report', reportId, cap, now);
    await this.assertBundleLive(manifest.bundleId, cap);
    const date = Date.parse(manifest.createdAt);
    if (date < now - 7 * DAY || date > now + 300000) fail(400, 'manifest_date');
    for (const item of manifest.items)
      validateFileDeclaration(item.kind, item.mediaType, item.bytes);
    const expiry = Math.min(now + 7 * DAY, parent!.expires_at);
    const db = this.store.db;
    // Revocation/capability outcomes take precedence over an unavailable provider.
    // A live new manifest still requires configured Drive before reserving storage.
    await admit();
    await db.batch([
      db
        .prepare(`INSERT INTO attachment_bundles(id,report_id,digest,body,expires_at,created_at)
        SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM diagnostic_reports WHERE id=? AND cap_hash=? AND expires_at>?)
        AND NOT EXISTS(SELECT 1 FROM deleted_keys WHERE scope='bundle' AND id=?)
        ON CONFLICT(id) DO NOTHING`)
        .bind(
          manifest.bundleId,
          reportId,
          digest,
          canonical(manifest),
          expiry,
          now,
          reportId,
          cap,
          now,
          manifest.bundleId,
        ),
      ...manifest.items.map((item) =>
        db
          .prepare(`INSERT INTO attachment_items(id,bundle_id,kind,mime,size,digest)
        SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM attachment_bundles b JOIN diagnostic_reports r ON r.id=b.report_id
          WHERE b.id=? AND b.report_id=? AND b.digest=? AND b.revoked_at IS NULL AND b.expires_at>? AND r.cap_hash=? AND r.expires_at>?)
        ON CONFLICT(id) DO NOTHING`)
          .bind(
            item.attachmentId,
            manifest.bundleId,
            item.kind,
            item.mediaType,
            item.bytes,
            item.sha256,
            manifest.bundleId,
            reportId,
            digest,
            now,
            cap,
            now,
          ),
      ),
    ]);
    await this.assertBundleLive(manifest.bundleId, cap);
    const bundle = await db
      .prepare('SELECT * FROM attachment_bundles WHERE id=?')
      .bind(manifest.bundleId)
      .first<{ digest: string; report_id: string; revoked_at: number | null }>();
    if (!bundle || bundle.revoked_at !== null) fail(410, 'attachment_revoked');
    if (!timingSafeEqualHex(bundle!.digest, digest) || bundle!.report_id !== reportId)
      fail(409, 'manifest_conflict');
    const rows = (
      await db
        .prepare('SELECT id,bundle_id FROM attachment_items WHERE bundle_id=?')
        .bind(manifest.bundleId)
        .all<{ id: string }>()
    ).results;
    if (rows.length !== manifest.items.length) fail(409, 'attachment_id_conflict');
    return {
      bundleId: manifest.bundleId,
      state: 'reserved',
      expiresAt: new Date(expiry).toISOString(),
    };
  }
  async authorize(id: string, cap: string, allowRevoked = false): Promise<ItemRow> {
    const item = await this.store.item(id);
    if (!item) fail(404, 'not_found');
    await this.store.authorize('report', item!.report_id, cap, this.now(), allowRevoked);
    if (!allowRevoked) await this.store.active(item!, this.now());
    return item!;
  }
  private async withLease<T>(
    id: string,
    cap: string,
    run: (item: ItemRow, lease: string) => Promise<T>,
    access: 'public' | 'admin' = 'public',
  ): Promise<T> {
    await this.authorize(id, cap);
    const { item, lease } = await this.store.lease(id, cap, this.now(), access);
    try {
      return await run(item, lease);
    } finally {
      await this.store.release(id, lease);
    }
  }
  private async recordProgress(
    id: string,
    lease: string,
    offset: number,
    complete: boolean,
  ): Promise<void> {
    const result = await this.store.db
      .prepare(`UPDATE attachment_items SET offset=?,state=? WHERE id=? AND lease=?
      AND state NOT IN ('delete_pending','deleted','rejected','available')`)
      .bind(offset, complete ? 'uploaded_unverified' : 'uploading', id, lease)
      .run();
    if (!result.meta.changes) fail(410, 'attachment_inactive');
    await this.store.active((await this.store.item(id))!, this.now());
  }
  private async query(
    item: ItemRow,
    lease: string,
  ): Promise<{ offset: number; complete: boolean }> {
    if (!item.session_uri) fail(409, 'session_required');
    await this.store.touch(item.id, lease, this.now());
    try {
      return await this.drive.status(item.session_uri!, item.size);
    } catch (error) {
      if (error instanceof Fault && error.code === 'drive_session_expired') {
        await this.store.db
          .prepare('UPDATE attachment_items SET session_uri=NULL WHERE id=? AND lease=?')
          .bind(item.id, lease)
          .run();
      }
      throw error;
    }
  }
  async session(id: string, cap: string): Promise<unknown> {
    return this.withLease(id, cap, async (item, lease) => {
      if (item.state === 'available')
        return { handle: id, offset: item.size, state: 'available', chunkBytes: MAX_CHUNK };
      await this.drive.assertPrivateFolder();
      if (!item.file_id) {
        const fileId = await this.drive.generateId();
        await this.store.db
          .prepare('UPDATE attachment_items SET file_id=COALESCE(file_id,?) WHERE id=? AND lease=?')
          .bind(fileId, id, lease)
          .run();
        item = (await this.store.item(id))!;
      }
      if (item.session_uri) {
        try {
          const progress = await this.query(item, lease);
          await this.recordProgress(id, lease, progress.offset, progress.complete);
          return {
            handle: id,
            offset: progress.offset,
            state: progress.complete ? 'uploaded_unverified' : 'uploading',
            chunkBytes: MAX_CHUNK,
          };
        } catch (error) {
          if (!(error instanceof Fault) || error.code !== 'drive_session_expired') throw error;
        }
      }
      await this.store.touch(id, lease, this.now());
      const existing = await this.drive.metadata(item.file_id!);
      if (existing) {
        await this.recordProgress(id, lease, item.size, true);
        return {
          handle: id,
          offset: item.size,
          state: 'uploaded_unverified',
          chunkBytes: MAX_CHUNK,
        };
      }
      await this.store.touch(id, lease, this.now());
      const uri = await this.drive.createSession(item.file_id!, `${id}.bin`, item.mime, item.size);
      // Persist an upstream session even if revocation raced its creation, so cleanup
      // retains every possible writer. It never grants the client that URI.
      await this.store.db
        .prepare('UPDATE attachment_items SET session_uri=? WHERE id=? AND lease=?')
        .bind(uri, id, lease)
        .run();
      await this.store.active((await this.store.item(id))!, this.now());
      await this.recordProgress(id, lease, uri ? 0 : item.size, !uri);
      return {
        handle: id,
        offset: uri ? 0 : item.size,
        state: uri ? 'uploading' : 'uploaded_unverified',
        chunkBytes: MAX_CHUNK,
      };
    });
  }
  async status(id: string, cap: string): Promise<unknown> {
    return this.withLease(id, cap, async (item, lease) => {
      if (item.state === 'available') return { handle: id, offset: item.size, state: 'available' };
      const progress = await this.query(item, lease);
      await this.recordProgress(id, lease, progress.offset, progress.complete);
      return {
        handle: id,
        offset: progress.offset,
        state: progress.complete ? 'uploaded_unverified' : 'uploading',
      };
    });
  }
  async chunk(id: string, cap: string, request: Request): Promise<unknown> {
    return this.withLease(id, cap, async (item, lease) => {
      if (item.state === 'available') fail(409, 'attachment_immutable');
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(request.headers.get('content-range') ?? '');
      if (!match || Number(match[3]) !== item.size) fail(400, 'invalid_content_range');
      const start = Number(match![1]),
        end = Number(match![2]);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end < start ||
        end - start + 1 > MAX_CHUNK ||
        end >= item.size
      )
        fail(400, 'invalid_content_range');
      const data = await readBounded(request.body, MAX_CHUNK);
      if (data.length !== end - start + 1) fail(400, 'invalid_chunk_length');
      const progress = await this.query(item, lease);
      if (progress.complete) {
        await this.recordProgress(id, lease, item.size, true);
        return { handle: id, offset: item.size, state: 'uploaded_unverified' };
      }
      if (progress.offset !== start) {
        await this.recordProgress(id, lease, progress.offset, false);
        fail(409, 'offset_mismatch');
      }
      const now = this.now();
      await this.store.spend(
        `upload:${new Date(now).toISOString().slice(0, 7)}`,
        data.length,
        1024 * 1024 * 1024,
        now + 40 * DAY,
      );
      await this.store.touch(id, lease, now);
      const result = await this.drive.chunk(item.session_uri!, data, start, item.size);
      await this.recordProgress(id, lease, result.offset, result.complete);
      return {
        handle: id,
        offset: result.offset,
        state: result.complete ? 'uploaded_unverified' : 'uploading',
      };
    });
  }
  private assertMetadata(item: ItemRow, file: Awaited<ReturnType<DriveClient['metadata']>>): void {
    if (
      !file ||
      file.id !== item.file_id ||
      file.trashed ||
      file.mimeType !== item.mime ||
      file.size !== String(item.size) ||
      file.parents?.length !== 1 ||
      file.parents[0] !== this.folderId ||
      !file.version ||
      !file.sha256Checksum ||
      !timingSafeEqualHex(file.sha256Checksum, item.digest)
    )
      fail(422, 'attachment_metadata_mismatch');
    this.drive.assertPrivate(file!);
  }
  // The configured folder ID is supplied once by the Worker, never by a request.
  folderId = '';
  async complete(id: string, cap: string, download = false): Promise<unknown | Uint8Array> {
    const existing = await this.authorize(id, cap);
    if (!download && existing.state === 'available')
      return { attachmentId: id, state: 'available', offset: existing.size };
    return this.withLease(
      id,
      cap,
      async (item, lease) => {
        // Another completion may have published between authorization and the lease.
        if (!download && item.state === 'available')
          return { attachmentId: id, state: 'available', offset: item.size };
        if (!item.file_id) fail(409, 'upload_incomplete');
        try {
          await this.drive.assertPrivateFolder();
          await this.store.touch(id, lease, this.now());
          const file = await this.drive.metadata(item.file_id!);
          this.assertMetadata(item, file);
          if (item.state === 'available' && item.version !== file!.version)
            fail(422, 'attachment_version_changed');
          const now = this.now();
          await this.store.spendEgress(download ? 'admin' : 'verify', item.size, now);
          await this.store.touch(id, lease, now);
          const bytes = await this.drive.content(item.file_id!, item.size);
          if (!timingSafeEqualHex(await sha256(bytes), item.digest))
            fail(422, 'attachment_checksum_mismatch');
          verifyFormat(item.kind, item.mime, bytes);
          const after = await this.drive.metadata(item.file_id!);
          this.assertMetadata(item, after);
          if (after!.version !== file!.version) fail(422, 'attachment_version_changed');
          const finalNow = this.now();
          const r = await this.store.db
            .prepare(`UPDATE attachment_items SET state='available',offset=size,version=? WHERE id=? AND lease=? AND lease_until>?
          AND state NOT IN ('delete_pending','deleted','rejected') AND EXISTS(SELECT 1 FROM attachment_bundles b JOIN diagnostic_reports r ON r.id=b.report_id
          WHERE b.id=attachment_items.bundle_id AND b.revoked_at IS NULL AND b.expires_at>? AND r.expires_at>?)`)
            .bind(file!.version, id, lease, finalNow, finalNow, finalNow)
            .run();
          if (!r.meta.changes) fail(410, 'attachment_inactive');
          return download ? bytes : { attachmentId: id, state: 'available', offset: item.size };
        } catch (error) {
          if (error instanceof Fault && error.status === 422) {
            await this.store.db
              .prepare(
                `UPDATE attachment_items SET state='rejected',failure_code=? WHERE id=? AND lease=? AND state NOT IN ('delete_pending','deleted')`,
              )
              .bind(error.code, id, lease)
              .run();
          }
          throw error;
        }
      },
      download ? 'admin' : 'public',
    );
  }
  async revoke(bundleId: string, cap: string, bucket = 'direct'): Promise<unknown> {
    const db = this.store.db,
      now = this.now();
    // Unknown IDs follow the same first-claim model as reports, bounded by predelete budgets.
    // The SQL predicate rechecks an existing bundle's parent/tombstone capability atomically,
    // including a concurrent create that was absent when this request began.
    await db.batch([
      ...this.store.predeleteCharges('attachment_bundles', 'bundle', bundleId, now, bucket),
      db
        .prepare(`INSERT INTO deleted_keys(scope,id,cap_hash,deleted_at,retain_until)
        SELECT 'bundle',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM attachment_bundles b WHERE b.id=? AND
          COALESCE((SELECT cap_hash FROM diagnostic_reports WHERE id=b.report_id),
            (SELECT cap_hash FROM deleted_keys WHERE scope='report' AND id=b.report_id)) IS NOT ?)
        ON CONFLICT(scope,id) DO NOTHING`)
        .bind(bundleId, cap, now, now + REPLAY, bundleId, cap),
      db
        .prepare(`UPDATE attachment_bundles SET revoked_at=COALESCE(revoked_at,?) WHERE id=?
        AND EXISTS(SELECT 1 FROM deleted_keys WHERE scope='bundle' AND id=? AND cap_hash=?)`)
        .bind(now, bundleId, bundleId, cap),
      db
        .prepare(`UPDATE attachment_items SET state='delete_pending',attempts=0 WHERE bundle_id=? AND state NOT IN ('deleted','delete_pending')
        AND EXISTS(SELECT 1 FROM attachment_bundles b JOIN deleted_keys d ON d.id=b.id AND d.scope='bundle'
          WHERE b.id=? AND b.revoked_at IS NOT NULL AND d.cap_hash=?)`)
        .bind(bundleId, bundleId, cap),
    ]);
    const tomb = await this.store.tomb('bundle', bundleId);
    if (!tomb || !timingSafeEqualHex(tomb.cap_hash, cap)) fail(403, 'wrong_capability');
    const pending = await db
      .prepare(`SELECT count(*) AS n FROM attachment_items WHERE bundle_id=? AND state!='deleted'`)
      .bind(bundleId)
      .first<{ n: number }>();
    return {
      bundleId,
      accessRevoked: true,
      storageDeletion: pending!.n ? 'delete_pending' : 'deleted',
      state: pending!.n ? 'delete_pending' : 'deleted',
    };
  }
  async cleanup(
    driveReady: () => Promise<void> = async () => {},
  ): Promise<{ processed: number; pending: number; deferred: number }> {
    const db = this.store.db,
      now = this.now(),
      staleBefore = now - STALE_RESERVATION_MS;
    // Revoke expired parents/bundles and 1h-stale unverified reservations before contacting Drive;
    // failed OAuth cannot turn access back on. Bounded batches are safe to resume after restart.
    await db.batch([
      db
        .prepare(`UPDATE attachment_bundles SET revoked_at=COALESCE(revoked_at,?) WHERE id IN
        (SELECT b.id FROM attachment_bundles b LEFT JOIN diagnostic_reports r ON r.id=b.report_id
        WHERE b.revoked_at IS NULL AND (b.expires_at<=? OR r.id IS NULL OR r.expires_at<=?
          OR (b.created_at<=? AND EXISTS(SELECT 1 FROM attachment_items i WHERE i.bundle_id=b.id AND i.state IN ('reserved','uploading'))
            AND NOT EXISTS(SELECT 1 FROM attachment_items i WHERE i.bundle_id=b.id
              AND (i.state IN ('uploaded_unverified','available') OR i.lease_until>=? OR i.last_activity>?))))
        LIMIT 50)`)
        .bind(now, now, now, staleBefore, now, staleBefore),
      db
        .prepare(`UPDATE attachment_items SET state='delete_pending',attempts=0 WHERE state NOT IN ('deleted','delete_pending')
        AND (state='rejected' OR bundle_id IN(SELECT id FROM attachment_bundles WHERE revoked_at IS NOT NULL)
          OR (state IN ('reserved','uploading') AND lease_until<? AND last_activity<=?
            AND bundle_id IN(SELECT id FROM attachment_bundles WHERE created_at<=?)))`)
        .bind(now, staleBefore, staleBefore),
      // No upstream file was ever assigned; no Drive permission is needed to finish.
      // Wait out active local leases before allowing a generated ID to race cleanup.
      db
        .prepare(`UPDATE attachment_items SET state='deleted',session_uri=NULL,failure_code=NULL WHERE id IN
        (SELECT id FROM attachment_items WHERE state='delete_pending' AND file_id IS NULL AND lease_until<? LIMIT 50)`)
        .bind(now),
    ]);
    const rows = (
      await db
        .prepare(`SELECT id FROM attachment_items WHERE state='delete_pending' AND file_id IS NOT NULL
      AND next_cleanup<=? AND lease_until<? ORDER BY next_cleanup,id LIMIT 10`)
        .bind(now, now)
        .all<{ id: string }>()
    ).results;
    let processed = 0,
      deferred = 0;
    for (const row of rows) {
      const lease = crypto.randomUUID();
      const held = await db
        .prepare(`UPDATE attachment_items SET lease=?,lease_until=?,next_cleanup=? WHERE id=? AND state='delete_pending' AND lease_until<?
        AND (SELECT count(*) FROM attachment_items WHERE lease_until>?)<3`)
        .bind(lease, now + 150000, now + 3600000, row.id, now, now)
        .run();
      if (!held.meta.changes) continue;
      let prevAttempts = 0;
      try {
        const item = (await this.store.item(row.id))!;
        prevAttempts = item.attempts;
        await driveReady();
        if (item.file_id) await this.drive.delete(item.file_id);
        // A Drive resumable session can outlive a files.delete / one 404. Re-delete
        // after the tracked inactivity window; time alone never proves absence.
        const absent = !item.file_id || !(await this.drive.metadata(item.file_id));
        const done = absent && item.cleanup_after <= this.now();
        await db
          .prepare(`UPDATE attachment_items SET state=?,next_cleanup=?,attempts=0,failure_code=NULL,session_uri=CASE WHEN ? THEN NULL ELSE session_uri END
          WHERE id=? AND lease=?`)
          .bind(done ? 'deleted' : 'delete_pending', this.now() + DAY, done ? 1 : 0, row.id, lease)
          .run();
        processed++;
      } catch (error) {
        const code = error instanceof Fault ? error.code : 'cleanup_unavailable';
        // Account-wide failures pause remote cleanup, after the independent D1 work
        // above. Per-file permission/permanent/transient failures increment attempts
        // with exponential backoff (capped at 24h) so poison entries cannot block the queue.
        if (code === 'drive_reauthorization_required' || code === 'drive_unconfigured') {
          await db
            .prepare('UPDATE attachment_items SET failure_code=? WHERE id=? AND lease=?')
            .bind(code, row.id, lease)
            .run();
          throw error;
        }
        const nextAttempts = prevAttempts + 1;
        const permanent =
          code === 'drive_permission_or_quota' ||
          code === 'drive_delete_pending' ||
          (error instanceof Fault && error.status === 502);
        const backoff = Math.min(
          DAY,
          3600_000 * 2 ** Math.min(permanent ? nextAttempts : nextAttempts - 1, 5),
        );
        await db
          .prepare(
            'UPDATE attachment_items SET failure_code=?,attempts=?,next_cleanup=? WHERE id=? AND lease=?',
          )
          .bind(code, nextAttempts, this.now() + backoff, row.id, lease)
          .run();
        deferred++;
      } finally {
        await this.store.release(row.id, lease);
      }
    }
    return {
      processed,
      deferred,
      pending: (await db
        .prepare(`SELECT count(*) AS n FROM attachment_items WHERE state='delete_pending'`)
        .first<{ n: number }>())!.n,
    };
  }
}
