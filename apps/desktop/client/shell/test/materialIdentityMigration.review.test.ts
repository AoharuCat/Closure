import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ home: '', denyVec: false, warnings: vi.fn() }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => fixture.home },
    homedir: () => fixture.home,
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle() {} },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: fixture.warnings, info() {}, error() {}, debug() {} }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('provider forbidden');
  },
}));
vi.mock('@closure/storage-engine/db/sqliteVecLoader', async (original) => {
  const actual = await original<typeof import('@closure/storage-engine/db/sqliteVecLoader')>();
  return {
    ...actual,
    loadSqliteVec: (connection: Database.Database) =>
      fixture.denyVec ? false : actual.loadSqliteVec(connection),
  };
});
import { closeDb, getDb } from '@closure/storage-engine/db';
import { migrateMaterialProjectIdentity } from '@closure/storage-engine/db/materialIdentityMigration';
import { materialIdFor } from '../main/ipc/toolHandlers/materialIngest';
import {
  isSqliteVecAvailable,
  loadSqliteVec,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';
import { EMBED_DIM, floatArrayToBuffer } from '../main/db/closureIndexer';
import { ensureLegacyVecTables } from './helpers/syntheticRetrievalVectorMock';
let db: Database.Database;
const coldHandles: Database.Database[] = [];
const pid = '90001',
  otherPid = '90002';
const oldIdFor = (source: string) =>
  `mat-${createHash('sha256').update(`project\0${source}`).digest('hex').slice(0, 12)}`;
beforeEach(() => {
  closeDb();
  resetSqliteVecState();
  fixture.denyVec = false;
  fixture.warnings.mockClear();
  const temp = process.env.TEMP!;
  fixture.home = fs.mkdtempSync(path.join(temp, 'material-identity-'));
  fs.mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
  db = getDb();
  loadSqliteVec(db);
  expect(isSqliteVecAvailable(), 'this regression requires the actual loaded vec0 extension').toBe(
    true,
  );
});
afterEach(() => {
  fixture.denyVec = false;
  vi.restoreAllMocks();
  for (const handle of coldHandles.splice(0)) if (handle.open) handle.close();
  closeDb();
  resetSqliteVecState();
});
function material(
  oldId: string,
  source: string,
  projectId: string | null = pid,
  scope: 'project' | 'global' = 'project',
) {
  db.prepare(
    `INSERT INTO closure_material (material_id,scope,project_id,name,source_path,format,provenance_json,quality_json,chapters_json,content_hash,char_count,status) VALUES (?,?,?,?,?,'txt','{"manual":"retained"}','{}','[]','sha256:source',10,'ready')`,
  ).run(oldId, scope, projectId, 'curated title', source);
}
function entry(oldId: string, entryId = `${pid}:${oldId}.ch0#c0`) {
  db.prepare(
    `INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,chapter_id,chapter_index) VALUES (?,?,'material','material','curated chunk','Chinese 证据','known',?,0)`,
  ).run(entryId, pid, `${oldId}.ch0`);
  return entryId;
}
function vector(entryId: string, vectorId = entryId) {
  ensureLegacyVecTables(db, EMBED_DIM);
  const values = Array(EMBED_DIM).fill(0);
  values[7] = 1;
  const bytes = floatArrayToBuffer(values);
  db.prepare(
    `INSERT INTO entry_vec (vector_id,project_id,entry_id,entry_type,source_kind,vector_kind,status,visibility,embedding) VALUES (?,?,?,'material','material','chunk','ready','known',?)`,
  ).run(vectorId, pid, entryId, bytes);
  return bytes;
}
function card(id: string, json: string) {
  db.prepare(
    `INSERT INTO closure_craft_card (card_id,category,term_id,title,claim_json,teachings_json,status,confidence,created_at,updated_at) VALUES (?,'plot','term','manual title','{}',?,'verified',0.9,'t','t')`,
  ).run(id, json);
}
function review(id: string, json: string) {
  db.prepare(
    `INSERT INTO closure_craft_merge_review (review_id,new_claim_json,existing_card_id,similarity,created_at) VALUES (?,?,'retained-card',0.9,'t')`,
  ).run(id, json);
}
function canon(id: string, json: string) {
  db.prepare(
    `INSERT INTO closure_canon_entry (job_id,domain,name,payload_json,anchors_json,provenance_json) VALUES (?,'world',?,'{"manual":"retained"}','[]',?)`,
  ).run(id, id, json);
}
function jsonColumn(table: string, key: string, id: string, column: string) {
  const row = db.prepare(`SELECT ${column} AS value FROM ${table} WHERE ${key}=?`).get(id) as {
    value: string;
  };
  return row.value;
}
function refs(materialRef: string, id = materialRef) {
  db.prepare(
    `INSERT INTO closure_decon_job (job_id,material_ref,tier,dimensions_json,status,budget_json,cost_json,material_content_hash,derived_hash) VALUES (?,?,'coarse','[]','done','{}','{}','content','derived')`,
  ).run(id, materialRef);
  db.prepare(
    `INSERT INTO closure_decon_facts (material_ref,derived_hash,chapter_index,facts_json) VALUES (?,'derived',0,'{"curated":"facts"}')`,
  ).run(materialRef);
  db.prepare(
    `INSERT INTO closure_decon_entity (material_ref,derived_hash,canonical_name,type) VALUES (?,'derived','character','person')`,
  ).run(materialRef);
  db.prepare(
    `INSERT INTO closure_decon_dictionary VALUES (?,'derived','[{"curated":"entry"}]')`,
  ).run(materialRef);
}
function retainedRows(handle = db) {
  const names = [
    'closure_material',
    'closure_entry',
    'closure_craft_distill',
    'closure_craft_card',
    'closure_craft_merge_review',
    'closure_decon_job',
    'closure_decon_facts',
    'closure_decon_entity',
    'closure_decon_dictionary',
    'closure_canon_entry',
  ];
  return Object.fromEntries(
    names.map((name) => [name, handle.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]),
  );
}

describe('reviewed material identity migration on actual production SQLite schema', () => {
  it('rewrites formatted and escaped JSON references across all three consumers, preserves manual strings and teaching IDs, then is idempotent', () => {
    const source = 'materials/formatted.txt',
      oldId = oldIdFor(source),
      newId = materialIdFor('project', source, pid);
    material(oldId, source);
    const escaped = oldId.replace('mat-', '\\u006dat-');
    card(
      'formatted',
      `[{\n "teachingId": "tea-historical", "materialId" : "${oldId}", "note":"${oldId}"}]`,
    );
    review('formatted', `{"teaching": {"material\\u0049d":\n"${escaped}"}, "manualNote":"keep"}`);
    canon('formatted', `{"source":"decon",\n "materialId" : "${oldId}", "bookTitle":"手工书名"}`);
    card('unrelated', ` [ { "note": "${oldId}", "materialId": "${oldId}-other" } ] `);
    const unrelated = jsonColumn('closure_craft_card', 'card_id', 'unrelated', 'teachings_json');
    const result = migrateMaterialProjectIdentity(db);
    expect(result).toMatchObject({
      materialsRenamed: 1,
      craftTeachingsRewritten: 1,
      mergeReviewsRewritten: 1,
      canonProvenanceRewritten: 1,
    });
    expect(
      JSON.parse(jsonColumn('closure_craft_card', 'card_id', 'formatted', 'teachings_json')),
    ).toEqual([{ teachingId: 'tea-historical', materialId: newId, note: oldId }]);
    expect(
      JSON.parse(
        jsonColumn('closure_craft_merge_review', 'review_id', 'formatted', 'new_claim_json'),
      ).teaching.materialId,
    ).toBe(newId);
    expect(
      JSON.parse(jsonColumn('closure_canon_entry', 'job_id', 'formatted', 'provenance_json'))
        .bookTitle,
    ).toBe('手工书名');
    expect(jsonColumn('closure_craft_card', 'card_id', 'unrelated', 'teachings_json')).toBe(
      unrelated,
    );
    const before = retainedRows();
    expect(migrateMaterialProjectIdentity(db)).toMatchObject({
      materialsRenamed: 0,
      craftTeachingsRewritten: 0,
      mergeReviewsRewritten: 0,
      canonProvenanceRewritten: 0,
    });
    expect(retainedRows()).toEqual(before);
  });

  it('preserves malformed, duplicate-key and explicitly foreign/manual JSON payloads with diagnostics instead of guessing', () => {
    const source = 'materials/ambiguous.txt',
      oldId = oldIdFor(source);
    material(oldId, source);
    const malformed = `{"materialId": "${oldId}", broken`,
      duplicate = `{"materialId":"other","materialId":"${oldId}"}`;
    const foreign = `{"projectId":"${otherPid}","materialId":"${oldId}","notes":"manual"}`;
    const manual = `{"source":"manual","materialId":"${oldId}","text":"keep literally"}`;
    card('malformed', malformed);
    review('duplicate', duplicate);
    canon('foreign', foreign);
    canon('manual', manual);
    const result = migrateMaterialProjectIdentity(db);
    expect(jsonColumn('closure_craft_card', 'card_id', 'malformed', 'teachings_json')).toBe(
      malformed,
    );
    expect(
      jsonColumn('closure_craft_merge_review', 'review_id', 'duplicate', 'new_claim_json'),
    ).toBe(duplicate);
    expect(jsonColumn('closure_canon_entry', 'job_id', 'foreign', 'provenance_json')).toBe(foreign);
    expect(jsonColumn('closure_canon_entry', 'job_id', 'manual', 'provenance_json')).toBe(manual);
    expect(result.jsonPayloadParseFailures).toBeGreaterThan(0);
    expect(
      fixture.warnings.mock.calls.filter((call) => String(call[1]).includes('JSON')).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it('keeps malformed foreign-prefix entry and its actual vec row on the same old IDs, while canonical entry/FTS/vector migrate together', () => {
    const source = 'materials/foreign.txt',
      oldId = oldIdFor(source),
      newId = materialIdFor('project', source, pid);
    material(oldId, source);
    const good = entry(oldId),
      goodBytes = vector(good);
    const foreign = entry(oldId, `${otherPid}:${oldId}.ch1#c0`),
      badBytes = vector(foreign);
    const result = migrateMaterialProjectIdentity(db);
    expect(result).toMatchObject({ entryRowsRewritten: 1, vecRowsRewritten: 1 });
    expect(
      db.prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?').get(foreign),
    ).toBeDefined();
    expect(
      db.prepare('SELECT entry_id,embedding FROM entry_vec WHERE vector_id=?').get(foreign),
    ).toEqual({ entry_id: foreign, embedding: badBytes });
    const next = `${pid}:${newId}.ch0#c0`;
    expect(
      db.prepare('SELECT entry_id,embedding FROM entry_vec WHERE vector_id=?').get(next),
    ).toEqual({ entry_id: next, embedding: goodBytes });
    expect(db.prepare('SELECT entry_id FROM entry_fts WHERE entry_id=?').all(next)).toHaveLength(1);
    expect(db.prepare('SELECT entry_id FROM entry_fts WHERE entry_id=?').all(good)).toHaveLength(0);
    const stable = retainedRows();
    expect(migrateMaterialProjectIdentity(db).materialsRenamed).toBe(0);
    expect(retainedRows()).toEqual(stable);
    expect(
      db.prepare('SELECT entry_id,embedding FROM entry_vec WHERE vector_id=?').get(foreign),
    ).toEqual({ entry_id: foreign, embedding: badBytes });
  });

  it.each(['mat-short', 'mat-nonstandard-legacy-identifier-123456789'])(
    'rewrites all four exact decomposition references for legacy ID %s, retaining foreign/global/prefix collisions',
    (oldId) => {
      const source = `materials/${oldId}.txt`,
        newId = materialIdFor('project', source, pid);
      material(oldId, source);
      refs(`project:${pid}:${oldId}`, 'canonical');
      refs(`project:${otherPid}:${oldId}`, 'foreign');
      refs(`global:${oldId}`, 'global');
      refs(`project:${pid}:prefix-${oldId}`, 'prefix');
      const result = migrateMaterialProjectIdentity(db);
      expect(result.deconRefsRewritten).toBe(4);
      for (const table of [
        'closure_decon_job',
        'closure_decon_facts',
        'closure_decon_entity',
        'closure_decon_dictionary',
      ]) {
        const found = db
          .prepare(`SELECT material_ref FROM ${table} ORDER BY material_ref`)
          .all() as { material_ref: string }[];
        expect(found.map((row) => row.material_ref)).toEqual(
          [
            `global:${oldId}`,
            `project:${pid}:${newId}`,
            `project:${pid}:prefix-${oldId}`,
            `project:${otherPid}:${oldId}`,
          ].sort(),
        );
      }
    },
  );

  it('refuses a cold connection without vec0 before any rename, retries the same original rows after the real extension is restored, and keeps embedding bytes', () => {
    const source = 'materials/cold.txt',
      oldId = oldIdFor(source),
      newId = materialIdFor('project', source, pid);
    material(oldId, source);
    const oldEntry = entry(oldId),
      bytes = vector(oldEntry);
    refs(`project:${pid}:${oldId}`, 'cold');
    card('cold', `[{"materialId":"${oldId}"}]`);
    db.prepare(
      `INSERT INTO closure_craft_distill (material_id,content_hash,derived_hash,status,stats_json) VALUES (?,'content','derived','done','{}')`,
    ).run(oldId);
    const original = retainedRows(),
      file = db.name;
    closeDb();
    expect(isSqliteVecAvailable()).toBe(false);
    const cold = new Database(file);
    coldHandles.push(cold);
    expect(() => cold.prepare('SELECT embedding FROM entry_vec').all()).toThrow(/no such module/);
    expect(() => migrateMaterialProjectIdentity(cold)).toThrow(
      /vector.*unavailable|unavailable.*vector/,
    );
    expect(retainedRows(cold)).toEqual(original);
    expect(() => migrateMaterialProjectIdentity(cold)).toThrow(
      /vector.*unavailable|unavailable.*vector/,
    );
    expect(retainedRows(cold)).toEqual(original);
    expect(loadSqliteVec(cold)).toBe(true);
    const result = migrateMaterialProjectIdentity(cold);
    expect(result).toMatchObject({
      materialsRenamed: 1,
      entryRowsRewritten: 1,
      vecRowsRewritten: 1,
    });
    const next = `${pid}:${newId}.ch0#c0`;
    expect(
      cold.prepare('SELECT entry_id,embedding FROM entry_vec WHERE vector_id=?').get(next),
    ).toEqual({ entry_id: next, embedding: bytes });
    const stable = retainedRows(cold);
    expect(migrateMaterialProjectIdentity(cold).materialsRenamed).toBe(0);
    expect(retainedRows(cold)).toEqual(stable);
  });

  it('allows atomic non-vector identity migration when the actual database has no persisted vector table', () => {
    const source = 'materials/no-vectors.txt',
      oldId = oldIdFor(source),
      newId = materialIdFor('project', source, pid);
    material(oldId, source);
    entry(oldId);
    db.exec('DROP TABLE IF EXISTS entry_vec');
    const file = db.name;
    closeDb();
    const cold = new Database(file);
    coldHandles.push(cold);
    const result = migrateMaterialProjectIdentity(cold);
    expect(result).toMatchObject({
      materialsRenamed: 1,
      entryRowsRewritten: 1,
      vecRowsRewritten: 0,
    });
    expect(cold.prepare('SELECT material_id FROM closure_material').get()).toEqual({
      material_id: newId,
    });
  });

  it('honestly defers inaccessible vector cleanup when identities are already current, retaining ordinary and vector rows', () => {
    const source = 'materials/already-current.txt',
      current = materialIdFor('project', source, pid);
    material(current, source);
    const id = entry(current),
      bytes = vector(id),
      before = retainedRows();
    const file = db.name;
    closeDb();
    const cold = new Database(file);
    coldHandles.push(cold);
    expect(migrateMaterialProjectIdentity(cold)).toMatchObject({
      materialsRenamed: 0,
      vectorWorkDeferred: true,
    });
    expect(retainedRows(cold)).toEqual(before);
    expect(loadSqliteVec(cold)).toBe(true);
    expect(
      cold.prepare('SELECT entry_id,embedding FROM entry_vec WHERE vector_id=?').get(id),
    ).toEqual({ entry_id: id, embedding: bytes });
  });

  it('rolls the entire transaction back when a vector has no qualified same-entry identity, retaining original FTS and curated rows', () => {
    const source = 'materials/bad-vector.txt',
      oldId = oldIdFor(source);
    material(oldId, source);
    const good = entry(oldId);
    const badVector = `${otherPid}:${oldId}.ch0#c0`,
      bytes = vector(good, badVector);
    card('curated', `[{"materialId":"${oldId}"}]`);
    refs(`project:${pid}:${oldId}`, 'original');
    const before = retainedRows();
    expect(() => migrateMaterialProjectIdentity(db)).toThrow('vector identity is not qualified');
    expect(retainedRows()).toEqual(before);
    expect(db.prepare('SELECT entry_id FROM entry_fts WHERE entry_id=?').all(good)).toHaveLength(1);
    expect(
      db.prepare('SELECT entry_id,embedding FROM entry_vec WHERE vector_id=?').get(badVector),
    ).toEqual({ entry_id: good, embedding: bytes });
  });

  it('parses all JSON candidate pages once rather than truncating valid references after the first page', () => {
    const source = 'materials/pages.txt',
      oldId = oldIdFor(source),
      newId = materialIdFor('project', source, pid);
    material(oldId, source);
    for (let index = 0; index < 130; index++)
      card(`card-${index}`, `[{ "materialId" : "${oldId}", "manual":${index} }]`);
    const result = migrateMaterialProjectIdentity(db);
    expect(result.craftTeachingsRewritten).toBe(130);
    expect(
      JSON.parse(jsonColumn('closure_craft_card', 'card_id', 'card-129', 'teachings_json')),
    ).toEqual([{ materialId: newId, manual: 129 }]);
    expect(migrateMaterialProjectIdentity(db).craftTeachingsRewritten).toBe(0);
  });

  it('actual getDb refuses repeated unavailable bootstrap attempts, closes each exact failed handle, and migrates after extension recovery', () => {
    const source = 'materials/bootstrap.txt',
      oldId = oldIdFor(source),
      newId = materialIdFor('project', source, pid);
    material(oldId, source);
    const oldEntry = entry(oldId),
      bytes = vector(oldEntry);
    closeDb();
    const realClose = Database.prototype.close,
      failed: Database.Database[] = [];
    const closer = vi.spyOn(Database.prototype, 'close').mockImplementation(function (
      this: Database.Database,
    ) {
      failed.push(this);
      return realClose.call(this);
    });
    fixture.denyVec = true;
    expect(() => getDb()).toThrow(/vector.*unavailable/);
    expect(() => getDb()).toThrow(/vector.*unavailable/);
    expect(failed).toHaveLength(2);
    expect(failed[0]).not.toBe(failed[1]);
    expect(failed.every((connection) => !connection.open)).toBe(true);
    expect(isSqliteVecAvailable()).toBe(false);
    closer.mockRestore();
    fixture.denyVec = false;
    const reopened = getDb();
    expect(reopened.open).toBe(true);
    expect(failed).not.toContain(reopened);
    expect(reopened.prepare('SELECT material_id FROM closure_material').get()).toEqual({
      material_id: newId,
    });
    const next = `${pid}:${newId}.ch0#c0`;
    expect(
      reopened.prepare('SELECT entry_id,embedding FROM entry_vec WHERE vector_id=?').get(next),
    ).toEqual({ entry_id: next, embedding: bytes });
  });

  it('preserves both initialization and close failures, refuses a poisoned live connection, and retries only after its explicit real close', () => {
    const source = 'materials/poisoned.txt',
      oldId = oldIdFor(source),
      newId = materialIdFor('project', source, pid);
    material(oldId, source);
    vector(entry(oldId));
    closeDb();
    fixture.denyVec = true;
    const failed: Database.Database[] = [],
      closeError = new Error('actual-owned-close-failure');
    const closer = vi.spyOn(Database.prototype, 'close').mockImplementation(function (
      this: Database.Database,
    ) {
      failed.push(this);
      throw closeError;
    });
    let failure: unknown;
    try {
      getDb();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError,
      owned = failed[0];
    expect(String(aggregate.errors[0])).toMatch(/vector.*unavailable/);
    expect(aggregate.errors[1]).toBe(closeError);
    expect(aggregate.cause).toBe(aggregate.errors[0]);
    expect(owned?.open).toBe(true);
    let repeatedFailure: unknown;
    fixture.denyVec = false;
    try {
      getDb();
    } catch (error) {
      repeatedFailure = error;
    }
    expect(repeatedFailure).toBe(failure);
    expect(closer).toHaveBeenCalledTimes(1);
    expect(owned?.open).toBe(true);
    closer.mockRestore();
    closeDb();
    expect(owned?.open).toBe(false);
    const reopened = getDb();
    expect(reopened).not.toBe(owned);
    expect(reopened.prepare('SELECT material_id FROM closure_material').get()).toEqual({
      material_id: newId,
    });
  });
});
