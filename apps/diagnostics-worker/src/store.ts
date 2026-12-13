import { fail, timingSafeEqualHex, type Database } from './platform';

export const DAY = 86400_000;
export const REPLAY = 37 * DAY;
export const RESIDUAL = 8 * DAY + 120_000;
const GIB = 1024 * 1024 * 1024;
export interface ReportRow {
  id: string;
  cap_hash: string;
  digest: string;
  body: string;
  expires_at: number;
}
export interface BasicRow extends ReportRow {
  revision: number;
  day: string;
}
export interface ItemRow {
  id: string;
  bundle_id: string;
  kind: string;
  mime: string;
  size: number;
  digest: string;
  file_id: string | null;
  session_uri: string | null;
  offset: number;
  state: string;
  version: string | null;
  lease: string | null;
  lease_until: number;
  last_activity: number;
  cleanup_after: number;
  attempts: number;
  next_cleanup: number;
  failure_code: string | null;
  report_id: string;
  expires_at: number;
  revoked_at: number | null;
}
const ITEM_JOIN = `SELECT i.*,b.report_id,b.expires_at,b.revoked_at FROM attachment_items i
  JOIN attachment_bundles b ON b.id=i.bundle_id`;
export class Store {
  constructor(public db: Database) {}
  private charge(key: string, amount: number, ceiling: number, expiry: number) {
    return this.db
      .prepare(`INSERT INTO budgets(key,used,ceiling,expires_at) VALUES(?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET used=used+excluded.used`)
      .bind(key, amount, ceiling, expiry);
  }
  async spend(key: string, amount: number, ceiling: number, expiry: number): Promise<void> {
    await this.charge(key, amount, ceiling, expiry).run();
  }
  async admit(bucket: string, now: number, isDelete = false): Promise<void> {
    const day = Math.floor(now / DAY),
      min = Math.floor(now / 60000),
      expiry = now + 2 * DAY;
    const ipDay = `ipday:${bucket}`;
    // Bound distinct IP buckets and enforce per-IP minute/day ceilings inside the same
    // atomic batch so single-IP floods roll back without draining global request budgets.
    // Legitimate DELETE routes use a dedicated high-water deletes:${day} budget.
    await this.db.batch([
      this.db
        .prepare(`INSERT INTO budgets(key,used,ceiling,expires_at)
        SELECT ?,1,20000,? WHERE NOT EXISTS(SELECT 1 FROM budgets WHERE key=?)
        ON CONFLICT(key) DO UPDATE SET used=used+excluded.used`)
        .bind(`ip_buckets:${day}`, expiry, ipDay),
      this.charge(`ip:${bucket}:${min}`, 1, 60, expiry),
      this.charge(ipDay, 1, 2000, expiry),
      isDelete
        ? this.charge(`deletes:${day}`, 1, 20000, expiry)
        : this.charge(`requests:${day}`, 1, 5000, expiry),
    ]);
  }
  predeleteCharges(
    table: 'diagnostic_reports' | 'basic_day_snapshots' | 'attachment_bundles',
    scope: 'report' | 'basic' | 'bundle',
    id: string,
    now: number,
    bucket: string,
  ) {
    const day = Math.floor(now / DAY),
      expiry = now + 2 * DAY;
    const sql = `INSERT INTO budgets(key,used,ceiling,expires_at)
      SELECT ?,1,?,? WHERE NOT EXISTS(SELECT 1 FROM ${table} WHERE id=?)
      AND NOT EXISTS(SELECT 1 FROM deleted_keys WHERE scope=? AND id=?)
      ON CONFLICT(key) DO UPDATE SET used=used+excluded.used`;
    return [
      this.db.prepare(sql).bind(`predelete:${bucket}`, 100, expiry, id, scope, id),
      this.db.prepare(sql).bind(`predelete_global:${day}`, 1000, expiry, id, scope, id),
    ];
  }
  async spendEgress(kind: 'verify' | 'admin', amount: number, now: number): Promise<void> {
    const month = new Date(now).toISOString().slice(0, 7),
      expiry = now + 40 * DAY;
    // Independent allocations within the ORIGINAL hard total; an exhausted public
    // allocation cannot consume the admin reserve or silently raise total cost.
    await this.db.batch([
      this.charge(`egress:${kind}:${month}`, amount, kind === 'admin' ? 2 * GIB : GIB, expiry),
      this.charge(`egress:${month}`, amount, 3 * GIB, expiry),
    ]);
  }
  async report(id: string): Promise<ReportRow | null> {
    return this.db
      .prepare('SELECT * FROM diagnostic_reports WHERE id=?')
      .bind(id)
      .first<ReportRow>();
  }
  async basic(id: string): Promise<BasicRow | null> {
    return this.db
      .prepare('SELECT * FROM basic_day_snapshots WHERE id=?')
      .bind(id)
      .first<BasicRow>();
  }
  async tomb(scope: string, id: string): Promise<{ cap_hash: string } | null> {
    return this.db
      .prepare('SELECT cap_hash FROM deleted_keys WHERE scope=? AND id=?')
      .bind(scope, id)
      .first<{ cap_hash: string }>();
  }
  async authorize(
    scope: 'report' | 'basic',
    id: string,
    cap: string,
    now: number,
    allowDeleted = false,
  ): Promise<ReportRow | null> {
    const row = scope === 'report' ? await this.report(id) : await this.basic(id);
    const deleted = await this.tomb(scope, id);
    if (
      (row && !timingSafeEqualHex(row.cap_hash, cap)) ||
      (deleted && !timingSafeEqualHex(deleted.cap_hash, cap))
    )
      fail(403, 'wrong_capability');
    if (deleted && !allowDeleted) fail(410, 'deleted');
    if (row && row.expires_at <= now && !allowDeleted) fail(410, 'expired');
    if (!row && !deleted) fail(404, 'not_found');
    return row;
  }
  async putReport(
    id: string,
    cap: string,
    digest: string,
    body: string,
    trigger: string,
    now: number,
  ): Promise<ReportRow> {
    await this.db
      .prepare(`INSERT INTO diagnostic_reports(id,cap_hash,digest,body,trigger_kind,created_at,expires_at)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM deleted_keys WHERE scope='report' AND id=?)
      ON CONFLICT(id) DO NOTHING`)
      .bind(id, cap, digest, body, trigger, now, now + 30 * DAY, id)
      .run();
    const row = await this.authorize('report', id, cap, now);
    if (!row || !timingSafeEqualHex(row.digest, digest)) fail(409, 'sealed_digest_conflict');
    return row!;
  }
  async putBasic(
    id: string,
    cap: string,
    digest: string,
    body: string,
    revision: number,
    day: string,
    release: string,
    platform: string,
    now: number,
  ): Promise<BasicRow> {
    await this.db
      .prepare(`INSERT INTO basic_day_snapshots(id,cap_hash,digest,revision,day,release,platform,body,created_at,expires_at)
      SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM deleted_keys WHERE scope='basic' AND id=?)
      ON CONFLICT(id) DO UPDATE SET digest=excluded.digest,revision=excluded.revision,body=excluded.body
      WHERE basic_day_snapshots.cap_hash=excluded.cap_hash AND excluded.revision>basic_day_snapshots.revision
      AND basic_day_snapshots.day=excluded.day AND basic_day_snapshots.release=excluded.release
      AND basic_day_snapshots.platform=excluded.platform
      AND json_extract(basic_day_snapshots.body,'$.buildId')=json_extract(excluded.body,'$.buildId')
      AND json_extract(basic_day_snapshots.body,'$.arch')=json_extract(excluded.body,'$.arch')
      AND json_extract(basic_day_snapshots.body,'$.channel')=json_extract(excluded.body,'$.channel')`)
      .bind(id, cap, digest, revision, day, release, platform, body, now, now + 30 * DAY, id)
      .run();
    const row = (await this.authorize('basic', id, cap, now)) as BasicRow;
    if (
      (row.revision === revision && !timingSafeEqualHex(row.digest, digest)) ||
      row.revision < revision
    )
      fail(409, 'snapshot_conflict');
    return row;
  }
  async remove(
    scope: 'report' | 'basic',
    id: string,
    cap: string,
    now: number,
    bucket = 'direct',
  ): Promise<void> {
    const table = scope === 'report' ? 'diagnostic_reports' : 'basic_day_snapshots';
    const statements = [
      ...this.predeleteCharges(table, scope, id, now, bucket),
      this.db
        .prepare(`INSERT INTO deleted_keys(scope,id,cap_hash,deleted_at,retain_until)
        SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ${table} WHERE id=? AND cap_hash!=?)
        ON CONFLICT(scope,id) DO NOTHING`)
        .bind(scope, id, cap, now, now + REPLAY, id, cap),
      this.db
        .prepare(`DELETE FROM ${table} WHERE id=? AND cap_hash=?
        AND EXISTS(SELECT 1 FROM deleted_keys WHERE scope=? AND id=? AND cap_hash=?)`)
        .bind(id, cap, scope, id, cap),
    ];
    if (scope === 'report')
      statements.push(
        this.db
          .prepare(`UPDATE attachment_bundles SET revoked_at=COALESCE(revoked_at,?) WHERE report_id=?
        AND EXISTS(SELECT 1 FROM deleted_keys WHERE scope='report' AND id=? AND cap_hash=?)`)
          .bind(now, id, id, cap),
        this.db
          .prepare(`UPDATE attachment_items SET state='delete_pending',attempts=0 WHERE state NOT IN ('deleted','delete_pending')
        AND bundle_id IN (SELECT id FROM attachment_bundles WHERE report_id=? AND revoked_at IS NOT NULL)`)
          .bind(id),
      );
    await this.db.batch(statements);
    const tomb = await this.tomb(scope, id);
    if (!tomb || !timingSafeEqualHex(tomb.cap_hash, cap)) fail(403, 'wrong_capability');
  }
  async item(id: string): Promise<ItemRow | null> {
    return this.db.prepare(`${ITEM_JOIN} WHERE i.id=?`).bind(id).first<ItemRow>();
  }
  async active(item: ItemRow, now: number): Promise<void> {
    if (item.revoked_at !== null || item.state === 'delete_pending' || item.state === 'deleted')
      fail(410, 'attachment_revoked');
    const parent = await this.report(item.report_id);
    if (
      !parent ||
      parent.expires_at <= now ||
      item.expires_at <= now ||
      (await this.tomb('report', item.report_id))
    )
      fail(410, 'expired');
  }
  async lease(
    id: string,
    cap: string,
    now: number,
    access: 'public' | 'admin' = 'public',
  ): Promise<{ item: ItemRow; lease: string }> {
    const lease = crypto.randomUUID();
    const admin = access === 'admin';
    const result = await this.db
      .prepare(`UPDATE attachment_items SET lease=?,lease_until=?,attempts=attempts+?
      WHERE id=? AND lease_until<? AND (? OR attempts<500) AND state IN ('reserved','uploading','uploaded_unverified','available')
      AND (SELECT count(*) FROM attachment_items WHERE lease_until>?)<?
      AND EXISTS(SELECT 1 FROM attachment_bundles b JOIN diagnostic_reports r ON r.id=b.report_id
        WHERE b.id=attachment_items.bundle_id AND b.revoked_at IS NULL AND b.expires_at>? AND r.expires_at>? AND r.cap_hash=?)`)
      .bind(
        lease,
        now + 150000,
        admin ? 0 : 1,
        id,
        now,
        admin ? 1 : 0,
        now,
        admin ? 4 : 3,
        now,
        now,
        cap,
      )
      .run();
    if (!result.meta.changes) fail(409, 'attachment_busy_or_inactive');
    return { item: (await this.item(id))!, lease };
  }
  async touch(id: string, lease: string, now: number): Promise<void> {
    const result = await this.db
      .prepare(`UPDATE attachment_items SET last_activity=?,cleanup_after=MAX(cleanup_after,?),lease_until=?
      WHERE id=? AND lease=? AND lease_until>? AND state NOT IN ('delete_pending','deleted','rejected')
      AND EXISTS(SELECT 1 FROM attachment_bundles b JOIN diagnostic_reports r ON r.id=b.report_id
        WHERE b.id=attachment_items.bundle_id AND b.revoked_at IS NULL AND b.expires_at>? AND r.expires_at>?)`)
      .bind(now, now + RESIDUAL, now + 150000, id, lease, now, now, now)
      .run();
    if (!result.meta.changes) fail(410, 'attachment_inactive');
  }
  async release(id: string, lease: string): Promise<void> {
    await this.db
      .prepare('UPDATE attachment_items SET lease=NULL,lease_until=0 WHERE id=? AND lease=?')
      .bind(id, lease)
      .run();
  }
}
