import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  closeAllHindsightDbs,
  createEditDiffTasteThrottleState,
  detectAuthorTasteDialogueSignals,
  evaluateEditDiffTasteSuggestion,
  initHindsightSchema,
  mapDomainToMentalModelKeys,
  migrateHindsightSchemaV1ToV2,
  reflectMentalModelsInDb,
  rejectEditDiffTasteSuggestion,
  retainHindsightMemory,
} from '../src/runtime/hindsight';
import { encodeHindsightFloat32Blob } from '../src/runtime/hindsight/store';
import { domainsForMentalModelKey } from '../src/runtime/hindsight/consolidation';

const tempDirs: string[] = [];
const openDbs: Database.Database[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-hs-v1v2-'));
  tempDirs.push(dir);
  return dir;
}

const LEGACY_V1_DDL = `
  CREATE TABLE hs_meta (
    singleton      INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL,
    bank_kind      TEXT NOT NULL CHECK (bank_kind IN ('project', 'global')),
    updated_at_ms  INTEGER NOT NULL
  );
  CREATE TABLE hs_memory_units (
    unit_id                  TEXT PRIMARY KEY,
    fact_type                TEXT NOT NULL CHECK (fact_type IN ('world', 'experience', 'observation')),
    source                   TEXT NOT NULL CHECK (source IN (
      'author_explicit', 'author_edit_diff', 'self_revision_lesson',
      'opening_arena_feedback', 'system_reflect'
    )),
    domain                   TEXT NOT NULL CHECK (domain IN (
      'prose_style', 'narrative_craft', 'character_voice',
      'world_canon', 'opening_hook', 'global_habit'
    )),
    scope                    TEXT NOT NULL CHECK (scope IN ('chapter', 'project', 'global')),
    rating_scope             TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    chapter_id               TEXT,
    entity_refs_json         TEXT NOT NULL DEFAULT '[]',
    canonical_key            TEXT NOT NULL,
    content                  TEXT NOT NULL,
    positive_replacement     TEXT,
    status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'retracted')),
    proof_count              INTEGER NOT NULL DEFAULT 1 CHECK (proof_count >= 1),
    confidence               REAL NOT NULL DEFAULT 0.8 CHECK (confidence >= 0 AND confidence <= 1),
    evidence_ids_json        TEXT NOT NULL DEFAULT '[]',
    superseded_by            TEXT,
    locked                   INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
    pattern_signature        TEXT,
    avg_counterfactual_delta REAL,
    created_at_ms            INTEGER NOT NULL,
    updated_at_ms            INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE hs_memory_units_fts USING fts5(
    unit_id UNINDEXED, canonical_key, content, positive_replacement, entity_refs_json,
    content='hs_memory_units', content_rowid='rowid', tokenize='trigram'
  );
  CREATE TRIGGER trg_hs_units_ai AFTER INSERT ON hs_memory_units BEGIN
    INSERT INTO hs_memory_units_fts(rowid, unit_id, canonical_key, content, positive_replacement, entity_refs_json)
    VALUES (new.rowid, new.unit_id, new.canonical_key, new.content, COALESCE(new.positive_replacement, ''), new.entity_refs_json);
  END;
  CREATE TABLE hs_memory_vectors (
    unit_id        TEXT PRIMARY KEY REFERENCES hs_memory_units(unit_id) ON DELETE CASCADE,
    embedding_blob BLOB NOT NULL,
    embedding_dim  INTEGER NOT NULL CHECK (embedding_dim > 0),
    model_sig      TEXT NOT NULL DEFAULT '',
    updated_at_ms  INTEGER NOT NULL
  );
  CREATE TABLE hs_memory_links (
    link_id       TEXT PRIMARY KEY,
    from_unit_id  TEXT NOT NULL REFERENCES hs_memory_units(unit_id) ON DELETE CASCADE,
    to_unit_id    TEXT NOT NULL REFERENCES hs_memory_units(unit_id) ON DELETE CASCADE,
    link_type     TEXT NOT NULL CHECK (link_type IN ('entity', 'temporal', 'semantic', 'causal', 'supersedes')),
    weight        REAL NOT NULL DEFAULT 1.0,
    entity_ref    TEXT,
    metadata_json TEXT,
    created_at_ms INTEGER NOT NULL
  );
  CREATE TABLE hs_directives (
    directive_id         TEXT PRIMARY KEY,
    unit_id              TEXT REFERENCES hs_memory_units(unit_id) ON DELETE SET NULL,
    domain               TEXT NOT NULL CHECK (domain IN (
      'prose_style', 'narrative_craft', 'character_voice',
      'world_canon', 'opening_hook', 'global_habit'
    )),
    scope                TEXT NOT NULL CHECK (scope IN ('chapter', 'project', 'global')),
    rating_scope         TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    chapter_id           TEXT,
    entity_refs_json     TEXT NOT NULL DEFAULT '[]',
    canonical_key        TEXT NOT NULL,
    content              TEXT NOT NULL,
    positive_replacement TEXT,
    source               TEXT NOT NULL CHECK (source IN (
      'author_explicit', 'author_edit_diff', 'self_revision_lesson',
      'opening_arena_feedback', 'system_reflect'
    )),
    priority             INTEGER NOT NULL DEFAULT 100,
    status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'retracted')),
    superseded_by        TEXT,
    locked               INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
    created_at_ms        INTEGER NOT NULL,
    updated_at_ms        INTEGER NOT NULL
  );
  CREATE TABLE hs_mental_models (
    model_key              TEXT NOT NULL CHECK (model_key IN ('prose_charter', 'narrative_craft_charter', 'character_voice_charter', 'craft_evolution_ledger')),
    rating_scope           TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    markdown               TEXT NOT NULL DEFAULT '',
    based_on_unit_ids_json TEXT NOT NULL DEFAULT '[]',
    token_estimate         INTEGER NOT NULL DEFAULT 0,
    dirty                  INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1)),
    version                INTEGER NOT NULL DEFAULT 0,
    updated_at_ms          INTEGER NOT NULL,
    PRIMARY KEY (model_key, rating_scope)
  );
  CREATE TABLE hs_retracted_fingerprints (
    fingerprint    TEXT PRIMARY KEY,
    source_unit_id TEXT,
    reason         TEXT,
    created_at_ms  INTEGER NOT NULL
  );
`;

afterEach(() => {
  closeAllHindsightDbs();
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    if (db.open) db.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Hindsight v1 -> v2 hardened 5-gate migration', () => {
  it('migrates real file-backed v1 DB with vectors/links/directives/FTS5, creates idempotent .v1.bak, passes FK check, and writes author_taste into narrative_craft_charter', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'hindsight.sqlite');
    const db = new Database(dbPath);
    openDbs.push(db);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(LEGACY_V1_DDL);

    db.prepare("INSERT INTO hs_meta VALUES (1, 1, 'project', 100)").run();
    db.prepare(
      `INSERT INTO hs_memory_units (unit_id, fact_type, source, domain, scope, rating_scope, canonical_key, content, created_at_ms, updated_at_ms)
       VALUES ('u1', 'observation', 'author_explicit', 'prose_style', 'project', 'general', 'k1', '少用紫散文堆砌辞藻', 100, 100),
              ('u2', 'observation', 'author_explicit', 'narrative_craft', 'project', 'general', 'k2', '打斗戏保持快节奏短句', 101, 101)`,
    ).run();
    db.prepare('INSERT INTO hs_memory_vectors VALUES (?, ?, 4, ?, 100)').run(
      'u1',
      encodeHindsightFloat32Blob([1, 0, 0, 0]),
      'bge-m3',
    );
    db.prepare(
      "INSERT INTO hs_memory_links VALUES ('l1', 'u1', 'u2', 'temporal', 1.0, NULL, NULL, 100)",
    ).run();
    db.prepare(
      `INSERT INTO hs_directives (directive_id, unit_id, domain, scope, rating_scope, canonical_key, content, source, priority, created_at_ms, updated_at_ms)
       VALUES ('d1', 'u1', 'prose_style', 'project', 'general', 'k1', '少用紫散文堆砌辞藻', 'author_explicit', 100, 100, 100)`,
    ).run();

    // v1 strictly rejects author_taste before migration
    expect(() =>
      db
        .prepare(
          `INSERT INTO hs_memory_units (unit_id, fact_type, source, domain, scope, rating_scope, canonical_key, content, created_at_ms, updated_at_ms)
           VALUES ('u_fail', 'observation', 'author_explicit', 'author_taste', 'project', 'general', 'kt', '每章标题一行诗', 102, 102)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/i);

    // Readonly handle refuses to migrate (Gate 1)
    const roDb = new Database(dbPath, { readonly: true });
    openDbs.push(roDb);
    expect(migrateHindsightSchemaV1ToV2(roDb)).toMatchObject({
      migrated: false,
      reason: 'readonly',
    });
    roDb.close();

    // Run migration (Gates 1-4)
    const res = migrateHindsightSchemaV1ToV2(db);
    expect(res.migrated).toBe(true);
    expect(res.foreignKeyViolations).toBe(0);
    expect(res.backupPath).toBe(`${dbPath}.v1.bak`);
    expect(existsSync(res.backupPath!)).toBe(true);
    const bakFirstBytes = readFileSync(res.backupPath!);

    // Preserved all vectors, links, directives (including unit_id FK) and FTS5 index
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare('SELECT schema_version FROM hs_meta WHERE singleton = 1').get()).toEqual({
      schema_version: 2,
    });
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM hs_memory_vectors WHERE unit_id = ?').get('u1'),
    ).toEqual({ c: 1 });
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM hs_memory_links WHERE link_id = ?').get('l1'),
    ).toEqual({ c: 1 });
    expect(
      db.prepare('SELECT unit_id FROM hs_directives WHERE directive_id = ?').get('d1'),
    ).toEqual({ unit_id: 'u1' });
    const ftsHits = db
      .prepare(
        'SELECT unit_id FROM hs_memory_units_fts WHERE hs_memory_units_fts MATCH \'"紫散文"\'',
      )
      .all() as Array<{ unit_id: string }>;
    expect(ftsHits.map((h) => h.unit_id)).toContain('u1');

    // Second run is a clean idempotent no-op and does not overwrite .v1.bak
    expect(migrateHindsightSchemaV1ToV2(db)).toMatchObject({
      migrated: false,
      reason: 'already_v2',
    });
    expect(readFileSync(res.backupPath!)).toEqual(bakFirstBytes);

    // Now write author_taste unit + directive and reflect into narrative_craft_charter
    expect(mapDomainToMentalModelKeys('author_taste')).toEqual(['narrative_craft_charter']);
    expect(domainsForMentalModelKey('narrative_craft_charter')).toContain('author_taste');
    db.prepare(
      `INSERT INTO hs_memory_units (unit_id, fact_type, source, domain, scope, rating_scope, canonical_key, content, created_at_ms, updated_at_ms)
       VALUES ('u_taste', 'observation', 'author_explicit', 'author_taste', 'project', 'general', 'taste:poetry', '每章标题都是一行诗', 200, 200)`,
    ).run();
    const reflected = reflectMentalModelsInDb(db, {
      modelKeys: ['narrative_craft_charter'],
      ratingScopes: ['general'],
      forceRebuild: true,
    });
    expect(reflected.rebuiltModels).toHaveLength(1);
    expect(reflected.rebuiltModels[0]!.markdown).toContain('每章标题都是一行诗');
  });

  it('triggers migration via dual legacy check even when schema_version is already 2', () => {
    const db = new Database(':memory:');
    openDbs.push(db);
    db.pragma('foreign_keys = ON');
    db.exec(LEGACY_V1_DDL);
    db.prepare("INSERT INTO hs_meta VALUES (1, 2, 'project', 100)").run();

    initHindsightSchema(db, 'project');
    const sqlRow = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'hs_memory_units'")
      .get() as { sql: string };
    expect(sqlRow.sql).toContain('length(trim(domain)) > 0');
    expect(sqlRow.sql).not.toContain('prose_style');
  });
});

describe('authorTasteAutoRetain dialogue capture & edit-diff anti-nagging throttle', () => {
  it('captures positive taste / favoritism / digression / formal quirks and skips noise', () => {
    const s1 = detectAuthorTasteDialogueSignals(
      '我偏心让毕爵士时不时犯傻搞笑，这段关于战争伦理的思辨留着不要删',
    );
    expect(s1.map((s) => s.domain)).toEqual(['author_taste', 'author_taste']);
    expect(s1.some((s) => s.matchedRule === 'author_taste_character_favoritism')).toBe(true);
    expect(s1.some((s) => s.matchedRule === 'author_taste_philosophical_digression')).toBe(true);

    const s2 = detectAuthorTasteDialogueSignals('以后每章标题都是一行诗，战后闲坐余韵留足');
    expect(s2.some((s) => s.matchedRule === 'author_taste_formal_quirk')).toBe(true);
    expect(s2.some((s) => s.matchedRule === 'author_taste_sensory_afterglow')).toBe(true);

    // Questions and confirmations stay filtered out
    expect(detectAuthorTasteDialogueSignals('每章标题要不要用一行诗？')).toHaveLength(0);
    expect(detectAuthorTasteDialogueSignals('好的，继续')).toHaveLength(0);
  });

  it('enforces >=80 chars or >=2 deleted sentences, >=2 occurrences, max 1 per chapter, tombstone suppression, and R18 global lock', () => {
    const db = new Database(':memory:');
    openDbs.push(db);
    initHindsightSchema(db, 'project');
    const throttle = createEditDiffTasteThrottleState();

    // Small typo edit -> below_edit_threshold
    expect(
      evaluateEditDiffTasteSuggestion(db, {
        chapterId: 'ch_01',
        beforeText: '他推开门。',
        afterText: '他推开木门。',
        patternKey: 'keep_poetry_title',
        proposedContent: '保留诗句标题',
        allowAdult: false,
        throttleState: throttle,
      }).status,
    ).toBe('below_edit_threshold');

    // Deleting >= 2 full sentences: 1st occurrence accumulates, 2nd triggers suggestion
    const before2Sent = '第一句是多余的解释总结。第二句还是啰嗦的旁白说教。第三句动作保留。';
    const after2Sent = '第三句动作保留。';
    expect(
      evaluateEditDiffTasteSuggestion(db, {
        chapterId: 'ch_01',
        beforeText: before2Sent,
        afterText: after2Sent,
        patternKey: 'keep_poetry_title',
        proposedContent: '保留诗句标题',
        allowAdult: false,
        throttleState: throttle,
      }).status,
    ).toBe('accumulating');

    const ready = evaluateEditDiffTasteSuggestion(db, {
      chapterId: 'ch_01',
      beforeText: before2Sent,
      afterText: after2Sent,
      patternKey: 'keep_poetry_title',
      proposedContent: '保留诗句标题',
      allowAdult: false,
      throttleState: throttle,
    });
    expect(ready.status).toBe('ready_to_suggest');
    expect(ready.occurrences).toBe(2);

    // Same chapter max 1 card cap -> chapter_cap_reached
    const longBefore = '甲'.repeat(100);
    const longAfter = '乙'.repeat(100);
    evaluateEditDiffTasteSuggestion(db, {
      chapterId: 'ch_01',
      beforeText: longBefore,
      afterText: longAfter,
      patternKey: 'favor_comedy',
      proposedContent: '偏心搞笑戏',
      allowAdult: false,
      throttleState: throttle,
    });
    expect(
      evaluateEditDiffTasteSuggestion(db, {
        chapterId: 'ch_01',
        beforeText: longBefore,
        afterText: longAfter,
        patternKey: 'favor_comedy',
        proposedContent: '偏心搞笑戏',
        allowAdult: false,
        throttleState: throttle,
      }).status,
    ).toBe('chapter_cap_reached');

    // Rejecting writes tombstone into hs_retracted_fingerprints -> permanently silenced
    rejectEditDiffTasteSuggestion(db, 'keep_poetry_title');
    expect(
      evaluateEditDiffTasteSuggestion(db, {
        chapterId: 'ch_02',
        beforeText: before2Sent,
        afterText: after2Sent,
        patternKey: 'keep_poetry_title',
        proposedContent: '保留诗句标题',
        allowAdult: false,
        throttleState: throttle,
      }).status,
    ).toBe('suppressed_retracted');

    // Dual conservative R18 detection: blocked on all-ages track, clamped off global on adult track
    expect(
      evaluateEditDiffTasteSuggestion(db, {
        chapterId: 'ch_03',
        beforeText: longBefore,
        afterText: `${longAfter}[adult_only] r18`,
        patternKey: 'adult_pat',
        proposedContent: '成人私货',
        allowAdult: false,
        throttleState: throttle,
      }).status,
    ).toBe('blocked_adult_track');

    const adultRes = evaluateEditDiffTasteSuggestion(db, {
      chapterId: 'ch_03',
      beforeText: longBefore,
      afterText: longAfter,
      patternKey: 'adult_pat_2',
      proposedContent: 'r18 尺度偏好',
      allowAdult: true,
      ratingScope: 'adult_only',
      targetScope: 'global',
      throttleState: throttle,
    });
    expect(adultRes.effectiveRatingScope).toBe('adult_only');
    expect(adultRes.effectiveScope).toBe('project');
    expect(adultRes.clampedAdultFromGlobal).toBe(true);
  });

  it('fails cleanly when WAL checkpoint is busy and rolls back when FK check fails before COMMIT', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'busy.sqlite');
    const writer = new Database(dbPath);
    openDbs.push(writer);
    writer.pragma('journal_mode = WAL');
    writer.pragma('busy_timeout = 50');
    writer.pragma('foreign_keys = ON');
    writer.exec(LEGACY_V1_DDL);
    writer.prepare("INSERT INTO hs_meta VALUES (1, 1, 'project', 100)").run();

    // Hold a concurrent read snapshot so wal_checkpoint(TRUNCATE) reports busy=1
    const reader = new Database(dbPath, { readonly: true });
    openDbs.push(reader);
    reader.exec('BEGIN');
    reader.prepare('SELECT * FROM hs_meta').all();
    writer
      .prepare(
        `INSERT INTO hs_memory_units (unit_id, fact_type, source, domain, scope, rating_scope, canonical_key, content, created_at_ms, updated_at_ms)
         VALUES ('u_busy', 'observation', 'author_explicit', 'prose_style', 'project', 'general', 'kb', 'test', 1, 1)`,
      )
      .run();
    expect(() => migrateHindsightSchemaV1ToV2(writer)).toThrow(/wal-checkpoint-busy/i);
    expect(existsSync(`${dbPath}.v1.bak`)).toBe(false);
    reader.exec('COMMIT');
    reader.close();

    // Verify FK violation before COMMIT triggers ROLLBACK (schema remains v1)
    const fkDb = new Database(':memory:');
    openDbs.push(fkDb);
    fkDb.pragma('foreign_keys = OFF');
    fkDb.exec(LEGACY_V1_DDL);
    fkDb.prepare("INSERT INTO hs_meta VALUES (1, 1, 'project', 100)").run();
    fkDb
      .prepare(
        `INSERT INTO hs_directives (directive_id, unit_id, domain, scope, rating_scope, canonical_key, content, source, priority, created_at_ms, updated_at_ms)
         VALUES ('d_orphan', 'missing_unit', 'prose_style', 'project', 'general', 'ko', 'orphan', 'author_explicit', 100, 1, 1)`,
      )
      .run();
    expect(() => migrateHindsightSchemaV1ToV2(fkDb)).toThrow(/fk-check-failed/i);
    expect(fkDb.prepare('SELECT schema_version FROM hs_meta WHERE singleton = 1').get()).toEqual({
      schema_version: 1,
    });
  });

  it('persists author_taste via retainHindsightMemory end-to-end on a project directory', () => {
    const projectDir = createTempDir();
    writeFileSync(path.join(projectDir, 'project.yaml'), 'title: test\n', 'utf8');
    const retained = retainHindsightMemory(projectDir, {
      content: '每章标题都是一行诗',
      source: 'author_explicit',
      domain: 'author_taste',
      scope: 'project',
      ratingScope: 'general',
    });
    expect(retained.unit.domain).toBe('author_taste');
    expect(retained.markedDirtyModels).toEqual(['narrative_craft_charter']);
  });
});
