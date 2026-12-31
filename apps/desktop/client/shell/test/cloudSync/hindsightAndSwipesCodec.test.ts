import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChapterSwipesSnapshot } from '@closure/shared-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  exportHindsightToJsonl,
  importHindsightFromJsonl,
  mergeHindsightJsonl,
} from '@closure/creative-domains/cloudSync/hindsightJsonlCodec';
import {
  exportProjectSwipesMap,
  mergeAndWriteChapterSwipesJson,
  mergeChapterSwipesSnapshots,
} from '@closure/creative-domains/cloudSync/swipesSyncCodec';
import { initHindsightSchema } from '@closure/storage-engine/runtime/hindsight/schema';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-hs-swipes-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('hindsightJsonlCodec', () => {
  it('exports logical rows without vectors/FTS, preserves adult_only & retractions, and marks mental models dirty', () => {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    initHindsightSchema(dbA, 'project');
    initHindsightSchema(dbB, 'project');

    dbA
      .prepare(
        `INSERT INTO hs_memory_units (
           unit_id, fact_type, source, domain, scope, rating_scope, canonical_key,
           content, status, proof_count, confidence, evidence_ids_json, locked,
           created_at_ms, updated_at_ms
         ) VALUES ('u1', 'world', 'author_explicit', 'prose_style', 'project', 'adult_only', 'k1',
           'adult note', 'active', 1, 0.9, '[]', 0, 100, 100)`,
      )
      .run();
    dbA
      .prepare(
        `INSERT INTO hs_memory_units (
           unit_id, fact_type, source, domain, scope, rating_scope, canonical_key,
           content, status, proof_count, confidence, evidence_ids_json, locked,
           created_at_ms, updated_at_ms
         ) VALUES ('u2', 'experience', 'author_explicit', 'narrative_craft', 'project', 'general', 'k2',
           'retracted note', 'retracted', 1, 0.8, '[]', 1, 100, 120)`,
      )
      .run();
    dbA
      .prepare(
        `INSERT INTO hs_memory_vectors (unit_id, embedding_blob, embedding_dim, model_sig, updated_at_ms)
         VALUES ('u1', ?, 2, 'local-emb', 100)`,
      )
      .run(Buffer.from(new Float32Array([0.1, 0.2]).buffer));
    dbA
      .prepare(
        `INSERT INTO hs_memory_links (link_id, from_unit_id, to_unit_id, link_type, weight, created_at_ms)
         VALUES ('l1', 'u1', 'u2', 'causal', 0.7, 100)`,
      )
      .run();
    dbA
      .prepare(
        `INSERT INTO hs_directives (
           directive_id, unit_id, domain, scope, rating_scope, canonical_key,
           content, source, priority, status, locked, created_at_ms, updated_at_ms
         ) VALUES ('d1', 'u1', 'prose_style', 'project', 'general', 'k1', 'keep tone', 'author_explicit', 100, 'active', 0, 100, 100)`,
      )
      .run();
    dbA
      .prepare(
        `INSERT INTO hs_retracted_fingerprints (fingerprint, source_unit_id, reason, created_at_ms)
         VALUES ('fp-u2', 'u2', 'author retracted', 120)`,
      )
      .run();

    // dbB has a newer timestamp for u1 downgraded to 'general', plus an active u2 attempt
    dbB
      .prepare(
        `INSERT INTO hs_memory_units (
           unit_id, fact_type, source, domain, scope, rating_scope, canonical_key,
           content, status, proof_count, confidence, evidence_ids_json, locked,
           created_at_ms, updated_at_ms
         ) VALUES ('u1', 'world', 'author_explicit', 'prose_style', 'project', 'general', 'k1',
           'newer adult note', 'active', 2, 0.95, '[]', 0, 100, 200)`,
      )
      .run();
    dbB
      .prepare(
        `INSERT INTO hs_memory_units (
           unit_id, fact_type, source, domain, scope, rating_scope, canonical_key,
           content, status, proof_count, confidence, evidence_ids_json, locked,
           created_at_ms, updated_at_ms
         ) VALUES ('u2', 'experience', 'author_explicit', 'narrative_craft', 'project', 'general', 'k2',
           'stale active u2', 'active', 1, 0.8, '[]', 0, 100, 500)`,
      )
      .run();

    const exportedA = exportHindsightToJsonl(dbA, { allowAdult: true });
    expect(exportedA).not.toContain('local-emb');
    expect(exportedA).not.toContain('embedding_blob');

    const exportedB = exportHindsightToJsonl(dbB, { allowAdult: true });
    const merged = mergeHindsightJsonl(exportedA, exportedB);
    const summary = importHindsightFromJsonl(dbB, merged, { allowAdult: true });

    expect(summary.unitsUpserted).toBe(2);
    expect(summary.linksUpserted).toBe(1);
    expect(summary.directivesUpserted).toBe(1);
    expect(summary.retractedUpserted).toBe(1);

    const u1 = dbB
      .prepare('SELECT rating_scope, content FROM hs_memory_units WHERE unit_id = ?')
      .get('u1') as { rating_scope: string; content: string };
    expect(u1.rating_scope).toBe('adult_only');
    expect(u1.content).toBe('newer adult note');

    const u2 = dbB
      .prepare('SELECT status, locked FROM hs_memory_units WHERE unit_id = ?')
      .get('u2') as { status: string; locked: number };
    expect(u2.status).toBe('retracted');
    expect(u2.locked).toBe(1);

    const ftsHit = dbB
      .prepare("SELECT unit_id FROM hs_memory_units_fts WHERE hs_memory_units_fts MATCH 'newer'")
      .all() as Array<{ unit_id: string }>;
    expect(ftsHit.map((r) => r.unit_id)).toEqual(['u1']);

    const dirtyRows = dbB
      .prepare('SELECT model_key, rating_scope, dirty FROM hs_mental_models')
      .all() as Array<{ model_key: string; rating_scope: string; dirty: number }>;
    expect(dirtyRows.length).toBeGreaterThanOrEqual(4);
    expect(dirtyRows.every((r) => r.dirty === 1)).toBe(true);

    dbA.close();
    dbB.close();
  });

  it('fails closed by excluding adult_only rows when allowAdult is omitted', () => {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    initHindsightSchema(dbA, 'project');
    initHindsightSchema(dbB, 'project');
    dbA
      .prepare(
        `INSERT INTO hs_memory_units (
           unit_id, fact_type, source, domain, scope, rating_scope, canonical_key,
           content, status, proof_count, confidence, evidence_ids_json, locked,
           created_at_ms, updated_at_ms
         ) VALUES
           ('u-adult', 'world', 'author_explicit', 'prose_style', 'project', 'adult_only', 'k1', 'adult note', 'active', 1, 0.9, '[]', 0, 100, 100),
           ('u-gen', 'world', 'author_explicit', 'prose_style', 'project', 'general', 'k2', 'general note', 'active', 1, 0.9, '[]', 0, 100, 100)`,
      )
      .run();
    const defaultExport = exportHindsightToJsonl(dbA);
    expect(defaultExport).toContain('u-gen');
    expect(defaultExport).not.toContain('u-adult');
    const adultExport = exportHindsightToJsonl(dbA, { allowAdult: true });
    const summary = importHindsightFromJsonl(dbB, adultExport);
    expect(summary.unitsUpserted).toBe(1);
    expect(summary.dirtyScopes).toEqual(['general']);
    expect(
      dbB.prepare('SELECT unit_id FROM hs_memory_units WHERE unit_id = ?').get('u-adult'),
    ).toBeUndefined();
    dbA.close();
    dbB.close();
  });

  it('downgrades unknown domains to narrative_craft on parse/import and enforces dual-track filtering for author_taste', () => {
    // Use v2 schema (CHECK (length(trim(domain)) > 0)) in-memory until storage-engine schema v2 lands.
    const initV2Db = (db: Database.Database) => {
      db.exec(`
        CREATE TABLE hs_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), schema_version INTEGER NOT NULL, bank_kind TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
        INSERT INTO hs_meta VALUES (1, 2, 'project', 100);
        CREATE TABLE hs_memory_units (
          unit_id TEXT PRIMARY KEY, fact_type TEXT NOT NULL, source TEXT NOT NULL,
          domain TEXT NOT NULL CHECK (length(trim(domain)) > 0), scope TEXT NOT NULL,
          rating_scope TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
          chapter_id TEXT, entity_refs_json TEXT NOT NULL DEFAULT '[]', canonical_key TEXT NOT NULL,
          content TEXT NOT NULL, positive_replacement TEXT, status TEXT NOT NULL DEFAULT 'active',
          proof_count INTEGER NOT NULL DEFAULT 1, confidence REAL NOT NULL DEFAULT 0.8,
          evidence_ids_json TEXT NOT NULL DEFAULT '[]', superseded_by TEXT,
          locked INTEGER NOT NULL DEFAULT 0, pattern_signature TEXT, avg_counterfactual_delta REAL,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE hs_memory_links (link_id TEXT PRIMARY KEY, from_unit_id TEXT NOT NULL, to_unit_id TEXT NOT NULL, link_type TEXT NOT NULL, weight REAL NOT NULL, entity_ref TEXT, metadata_json TEXT, created_at_ms INTEGER NOT NULL);
        CREATE TABLE hs_directives (
          directive_id TEXT PRIMARY KEY, unit_id TEXT, domain TEXT NOT NULL CHECK (length(trim(domain)) > 0),
          scope TEXT NOT NULL, rating_scope TEXT NOT NULL DEFAULT 'general', chapter_id TEXT,
          entity_refs_json TEXT NOT NULL DEFAULT '[]', canonical_key TEXT NOT NULL, content TEXT NOT NULL,
          positive_replacement TEXT, source TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 100,
          status TEXT NOT NULL DEFAULT 'active', superseded_by TEXT, locked INTEGER NOT NULL DEFAULT 0,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE hs_retracted_fingerprints (fingerprint TEXT PRIMARY KEY, source_unit_id TEXT, reason TEXT, created_at_ms INTEGER NOT NULL);
        CREATE TABLE hs_mental_models (model_key TEXT NOT NULL, rating_scope TEXT NOT NULL DEFAULT 'general', markdown TEXT NOT NULL DEFAULT '', based_on_unit_ids_json TEXT NOT NULL DEFAULT '[]', token_estimate INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (model_key, rating_scope));
      `);
    };
    const dbSrc = new Database(':memory:');
    const dbGeneral = new Database(':memory:');
    const dbAdult = new Database(':memory:');
    const dbLegacy = new Database(':memory:');
    initV2Db(dbSrc);
    initV2Db(dbGeneral);
    initV2Db(dbAdult);
    initHindsightSchema(dbLegacy, 'project');

    dbSrc
      .prepare(
        `INSERT INTO hs_memory_units (
           unit_id, fact_type, source, domain, scope, rating_scope, canonical_key,
           content, status, proof_count, confidence, evidence_ids_json, pattern_signature,
           locked, created_at_ms, updated_at_ms
         ) VALUES
           ('taste-gen', 'world', 'author_explicit', 'author_taste', 'project', 'general', 'k-gen', 'prefer rainy street reflections', 'active', 1, 0.9, '[]', NULL, 0, 100, 100),
           ('taste-adult-flag', 'world', 'author_explicit', 'author_taste', 'project', 'adult_only', 'k-af', 'explicit taste flag', 'active', 1, 0.9, '[]', NULL, 0, 100, 100),
           ('taste-adult-text', 'world', 'author_explicit', 'author_taste', 'project', 'general', 'k-at', 'R18 bedroom fetish detail', 'active', 1, 0.9, '[]', NULL, 0, 100, 100),
           ('taste-adult-sig', 'world', 'author_explicit', 'author_taste', 'project', 'general', 'k-as', 'neutral note', 'active', 1, 0.9, '[]', 'NSFW fetish motif', 0, 100, 100)`,
      )
      .run();

    // Default export (!allowAdult) keeps general author_taste and strips all adult author_taste variants
    const safeExport = exportHindsightToJsonl(dbSrc);
    expect(safeExport).toContain('taste-gen');
    expect(safeExport).toContain('"domain":"author_taste"');
    expect(safeExport).not.toContain('taste-adult-flag');
    expect(safeExport).not.toContain('taste-adult-text');
    expect(safeExport).not.toContain('taste-adult-sig');

    // Full adult export fed to !allowAdult importer still filters all adult author_taste rows
    const adultExport = exportHindsightToJsonl(dbSrc, { allowAdult: true });
    expect(adultExport).toContain('taste-adult-flag');
    const unknownDomainLine = JSON.stringify({
      type: 'unit',
      data: {
        unit_id: 'u-future',
        fact_type: 'world',
        source: 'author_explicit',
        domain: 'future_unreleased_domain',
        scope: 'project',
        rating_scope: 'general',
        chapter_id: null,
        entity_refs_json: '[]',
        canonical_key: 'k-future',
        content: 'future device preference',
        positive_replacement: null,
        status: 'active',
        proof_count: 1,
        confidence: 0.9,
        evidence_ids_json: '[]',
        superseded_by: null,
        locked: 0,
        pattern_signature: null,
        avg_counterfactual_delta: null,
        created_at_ms: 100,
        updated_at_ms: 100,
      },
    });
    const merged = mergeHindsightJsonl(adultExport, `${unknownDomainLine}\n`);
    expect(merged).toContain('"domain":"narrative_craft"');
    expect(merged).not.toContain('future_unreleased_domain');

    const genSummary = importHindsightFromJsonl(dbGeneral, merged);
    expect(genSummary.unitsUpserted).toBe(2);
    const futureRow = dbGeneral
      .prepare('SELECT domain FROM hs_memory_units WHERE unit_id = ?')
      .get('u-future') as { domain: string };
    expect(futureRow.domain).toBe('narrative_craft');
    const genTasteRow = dbGeneral
      .prepare('SELECT domain FROM hs_memory_units WHERE unit_id = ?')
      .get('taste-gen') as { domain: string };
    expect(genTasteRow.domain).toBe('author_taste');
    expect(
      dbGeneral
        .prepare('SELECT unit_id FROM hs_memory_units WHERE unit_id = ?')
        .get('taste-adult-flag'),
    ).toBeUndefined();
    expect(
      dbGeneral
        .prepare('SELECT unit_id FROM hs_memory_units WHERE unit_id = ?')
        .get('taste-adult-text'),
    ).toBeUndefined();
    expect(
      dbGeneral
        .prepare('SELECT unit_id FROM hs_memory_units WHERE unit_id = ?')
        .get('taste-adult-sig'),
    ).toBeUndefined();

    // Adult-track DB keeps all records and upgrades text/sig-detected adult_only rows
    const adultSummary = importHindsightFromJsonl(dbAdult, merged, { allowAdult: true });
    expect(adultSummary.unitsUpserted).toBe(5);
    const upgraded = dbAdult
      .prepare('SELECT rating_scope FROM hs_memory_units WHERE unit_id = ?')
      .get('taste-adult-text') as { rating_scope: string };
    expect(upgraded.rating_scope).toBe('adult_only');

    // Legacy 6-domain CHECK DB also absorbs unknown domain without crashing the batch transaction
    const legacySummary = importHindsightFromJsonl(dbLegacy, `${unknownDomainLine}\n`);
    expect(legacySummary.unitsUpserted).toBe(1);
    const legacyRow = dbLegacy
      .prepare('SELECT domain FROM hs_memory_units WHERE unit_id = ?')
      .get('u-future') as { domain: string };
    expect(legacyRow.domain).toBe('narrative_craft');

    dbSrc.close();
    dbGeneral.close();
    dbAdult.close();
    dbLegacy.close();
  });
});

describe('swipesSyncCodec', () => {
  const mkSnap = (
    swipes: ChapterSwipesSnapshot['swipes'],
    activeSwipeId: string | null,
  ): ChapterSwipesSnapshot => ({
    chapterId: 'ch-1',
    activeSwipeId,
    maxSwipes: 6,
    swipes,
  });

  it('merges swipe snapshots by swipeId union and never downgrades ratingScope', () => {
    const local = mkSnap(
      [
        {
          swipeId: 's1',
          index: 1,
          source: 'revised',
          createdAtIso: '2026-12-20T01:00:00.000Z',
          charCount: 10,
          sha256: 'sha1',
          bodyMarkdown: 'local s1',
          ratingScope: 'adult_only',
        },
        {
          swipeId: 's2',
          index: 2,
          source: 'manual_snapshot',
          createdAtIso: '2026-12-20T02:00:00.000Z',
          charCount: 10,
          sha256: 'sha2',
          bodyMarkdown: 'local s2',
          ratingScope: 'general',
        },
      ],
      's2',
    );
    const remote = mkSnap(
      [
        {
          swipeId: 's1',
          index: 1,
          source: 'revised',
          createdAtIso: '2026-12-20T03:00:00.000Z',
          charCount: 12,
          sha256: 'sha1b',
          bodyMarkdown: 'remote s1 newer',
          ratingScope: 'general',
        },
        {
          swipeId: 's3',
          index: 2,
          source: 'draw_adopt',
          createdAtIso: '2026-12-20T04:00:00.000Z',
          charCount: 15,
          sha256: 'sha3',
          bodyMarkdown: 'remote s3',
          ratingScope: 'general',
        },
      ],
      's3',
    );
    const merged = mergeChapterSwipesSnapshots(local, remote);
    expect(merged.swipes.map((s) => s.swipeId)).toEqual(['s2', 's1', 's3']);
    const s1 = merged.swipes.find((s) => s.swipeId === 's1')!;
    expect(s1.ratingScope).toBe('adult_only');
    expect(s1.bodyMarkdown).toBe('remote s1 newer');
    expect(merged.activeSwipeId).toBe('s2');
  });

  it('exports and merges project swipe files atomically', () => {
    const projectDir = makeTempDir();
    mkdirSync(path.join(projectDir, '.closure', 'chapter-swipes'), { recursive: true });
    writeFileSync(path.join(projectDir, 'project.yaml'), "meta:\n  project_id: '12345'\n");
    const initial = mkSnap(
      [
        {
          swipeId: 's1',
          index: 1,
          source: 'pre_revision',
          createdAtIso: '2026-12-20T01:00:00.000Z',
          charCount: 5,
          sha256: 'abc',
          bodyMarkdown: 'hello',
          ratingScope: 'general',
        },
      ],
      's1',
    );
    mergeAndWriteChapterSwipesJson(projectDir, 'ch-1', JSON.stringify(initial));
    const incoming = mkSnap(
      [
        {
          swipeId: 's2',
          index: 1,
          source: 'revised',
          createdAtIso: '2026-12-20T02:00:00.000Z',
          charCount: 5,
          sha256: 'def',
          bodyMarkdown: 'world',
          ratingScope: 'adult_only',
        },
      ],
      's2',
    );
    const merged = mergeAndWriteChapterSwipesJson(projectDir, 'ch-1', JSON.stringify(incoming));
    expect(merged.swipes).toHaveLength(2);
    const exported = exportProjectSwipesMap(projectDir);
    expect(Object.keys(exported)).toEqual(['.closure/chapter-swipes/ch-1.json']);
  });
});
