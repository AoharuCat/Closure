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
