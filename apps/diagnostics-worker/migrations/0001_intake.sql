PRAGMA foreign_keys = ON;

CREATE TABLE deleted_keys (
  scope TEXT NOT NULL CHECK(scope IN ('report','basic','bundle')),
  id TEXT NOT NULL,
  cap_hash TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  retain_until INTEGER NOT NULL,
  PRIMARY KEY(scope,id)
);
CREATE TABLE budgets (
  key TEXT PRIMARY KEY,
  used INTEGER NOT NULL CHECK(used >= 0 AND used <= ceiling),
  ceiling INTEGER NOT NULL CHECK(ceiling > 0),
  expires_at INTEGER NOT NULL
);
CREATE INDEX tombstone_expiry ON deleted_keys(retain_until);
CREATE INDEX budget_expiry ON budgets(expires_at);
CREATE TABLE diagnostic_reports (
  id TEXT PRIMARY KEY,
  cap_hash TEXT NOT NULL,
  digest TEXT NOT NULL,
  body TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('manual','automatic')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX reports_expiry ON diagnostic_reports(expires_at);
CREATE TABLE basic_day_snapshots (
  id TEXT PRIMARY KEY,
  cap_hash TEXT NOT NULL,
  digest TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  day TEXT NOT NULL,
  release TEXT NOT NULL,
  platform TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX basic_day ON basic_day_snapshots(day,release,platform);
CREATE INDEX basic_expiry ON basic_day_snapshots(expires_at);

-- AFTER triggers only count successful admission/changed snapshots, including under
-- concurrent UPSERT. A failed CHECK rolls back the whole statement or D1 batch.
CREATE TRIGGER report_budget AFTER INSERT ON diagnostic_reports BEGIN
  INSERT INTO budgets VALUES('report:' || NEW.trigger_kind || ':' || strftime('%Y-%m',NEW.created_at/1000,'unixepoch'),1,
    CASE NEW.trigger_kind WHEN 'manual' THEN 2000 ELSE 1000 END,NEW.created_at+3456000000)
    ON CONFLICT(key) DO UPDATE SET used=used+1;
END;
CREATE TRIGGER basic_budget AFTER INSERT ON basic_day_snapshots BEGIN
  INSERT INTO budgets VALUES('basic:' || strftime('%Y-%m',NEW.created_at/1000,'unixepoch'),1,10000,NEW.created_at+3456000000)
    ON CONFLICT(key) DO UPDATE SET used=used+1;
END;

CREATE TABLE attachment_bundles (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  body TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX bundles_report ON attachment_bundles(report_id);
CREATE TABLE attachment_items (
  id TEXT PRIMARY KEY,
  bundle_id TEXT NOT NULL REFERENCES attachment_bundles(id),
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL CHECK(size>0 AND size<=20971520),
  digest TEXT NOT NULL,
  file_id TEXT UNIQUE,
  session_uri TEXT,
  offset INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','uploading','uploaded_unverified','available','rejected','delete_pending','deleted')),
  version TEXT,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  last_activity INTEGER NOT NULL DEFAULT 0,
  cleanup_after INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_cleanup INTEGER NOT NULL DEFAULT 0,
  failure_code TEXT
);
CREATE INDEX items_bundle ON attachment_items(bundle_id);
CREATE INDEX items_cleanup ON attachment_items(state,next_cleanup);
CREATE INDEX items_lease ON attachment_items(lease_until);
CREATE TRIGGER bundle_item_collision BEFORE INSERT ON attachment_bundles
WHEN NOT EXISTS(SELECT 1 FROM attachment_bundles WHERE id=NEW.id) BEGIN
  SELECT RAISE(ABORT,'attachment_id_conflict') WHERE EXISTS
    (SELECT 1 FROM json_each(NEW.body,'$.items') j JOIN attachment_items i
      ON i.id=json_extract(j.value,'$.attachmentId'));
  SELECT RAISE(ABORT,'bundle_limit') WHERE
    (SELECT count(*) FROM attachment_bundles WHERE report_id=NEW.report_id)>=5;
END;
CREATE TRIGGER attachment_reserve AFTER INSERT ON attachment_items BEGIN
  INSERT INTO budgets VALUES('storage',NEW.size*3,536870912,253402300799000)
    ON CONFLICT(key) DO UPDATE SET used=used+NEW.size*3;
END;
CREATE TRIGGER attachment_release AFTER UPDATE OF state ON attachment_items
WHEN NEW.state='deleted' AND OLD.state!='deleted' BEGIN
  UPDATE budgets SET used=used-NEW.size*3 WHERE key='storage';
END;
CREATE TABLE service_state (key TEXT PRIMARY KEY,value TEXT NOT NULL);
