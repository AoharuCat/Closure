import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  closeVectorIntegration,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';

// Point the SQLite registry at a throwaway home so the real ~/.orison db is
// never touched. The db module derives its path from os.homedir() (node:os mock below). A
// distinct dir from the other suites so they never collide.
const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-closure-indexer',
);

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_HOME——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
  },
  // modelGatewayIpc imports ipcMain at module load (only used inside
  // registerModelGatewayIpc, which the tests never call). Provide a no-op so
  // the import resolves without pulling in the real Electron runtime.
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

import {
  EMBED_DIM,
  floatArrayToBuffer,
  materializeBody,
  registeredAssetEntryId,
  reindexAll,
  reindexAsset,
  reindexAssetDelete,
  shouldSkipForModelMismatch,
} from '../main/db/closureIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  isSqliteVecAvailable,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';

// better-sqlite3 is a native addon rebuilt against Electron's ABI for the app;
// under plain-Node vitest its ABI may not match (NODE_MODULE_VERSION mismatch),
// so the SQL integration suite skips instead of failing the run (same gate as
// closureSchema.test.ts / sqliteVec.spike.test.ts). The Electron one-shot smoke
// (scripts/smoke-closure-indexer.cjs) is the runtime gate-G3 evidence.
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

async function clean() {
  await closeVectorIntegration();
  // Close the handle first: Windows refuses to delete a locked db file.
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
}

// A stub ResolvedModel used by the DI seam in the DB-integration tests.
function stubModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'text-embedding-3-test',
    protocol: 'openai-compatible',
    baseUrl: 'http://localhost:0',
    apiKey: 'stub',
    capability: 'embedding',
  };
}

// A unit 1024-dim vector (first dim = 1, rest 0). cosine distance ignores
// magnitude, so no explicit normalization is needed.
function vec1024(): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[0] = 1.0;
  return v;
}

// ── Pure-logic unit tests (RUN under plain vitest, no DB) ──
// These exercise the helper logic exported from closureIndexer without touching
// SQLite, giving real coverage even where the DB suite skips on ABI mismatch.
describe('closureIndexer pure logic (VS1 R3)', () => {
  it('materializeBody joins name + summary, skipping empty parts', () => {
    expect(materializeBody('Ranger', 'texas ranger')).toBe('Ranger\ntexas ranger');
    // null summary → name only
    expect(materializeBody('Ranger', null)).toBe('Ranger');
    // empty-string parts filtered (matches filter(Boolean))
    expect(materializeBody('Ranger', '')).toBe('Ranger');
    expect(materializeBody('', '')).toBe('');
    expect(materializeBody(null, null)).toBe('');
  });

  it('floatArrayToBuffer encodes floats little-endian (round-trips)', () => {
    const floats = [1.5, -2.25, 0, 3.14159];
    const buf = floatArrayToBuffer(floats);
    expect(buf.length).toBe(floats.length * 4);
    const back: number[] = [];
    for (let i = 0; i < floats.length; i++) back.push(buf.readFloatLE(i * 4));
    // 32-bit float round-trip is exact for these values (or within epsilon).
    back.forEach((v, i) => expect(v).toBeCloseTo(floats[i], 6));
  });

  it('content-hash skip is stable for an unchanged body, sensitive to a change', () => {
    // Mirror the exact hash + skip predicate closureIndexer uses:
    //   skip = existing?.content_hash === sha256(materializeBody(name, summary)).
    const hash = (name: string, summary: string | null) =>
      createHash('sha256').update(materializeBody(name, summary)).digest('hex');

    const a1 = hash('Ranger', 'texas ranger');
    const a2 = hash('Ranger', 'texas ranger');
    expect(a1).toBe(a2); // unchanged body → skip (equal hashes)

    const b = hash('Ranger', 'oregon ranger');
    expect(b).not.toBe(a1); // changed body → reindex (different hash)
  });

  // ── CR-02: model-consistency gate (pure predicate; the DB-touching half is
  // runtime-proven via the Electron smoke — not testable under plain vitest due
  // to the better-sqlite3 ABI skip). ──
  it('shouldSkipForModelMismatch: no prevailing model → false (first embed always allowed)', () => {
    // A fresh project (no embedded entries) has no prevailing model, so the very
    // first embed under any model is allowed — it BECOMES the prevailing model.
    expect(shouldSkipForModelMismatch(null, 'bge-m3')).toBe(false);
  });

  it('shouldSkipForModelMismatch: prevailing === resolved → false (same vector space)', () => {
    expect(shouldSkipForModelMismatch('bge-m3', 'bge-m3')).toBe(false);
  });

  it('shouldSkipForModelMismatch: prevailing !== resolved → true (would corrupt the space)', () => {
    // Different models live in different geometric spaces even at the same dim
    // (research §2.4) — writing this vector would mix models in one vec0 table.
    expect(shouldSkipForModelMismatch('bge-m3', 'qwen3-embedding')).toBe(true);
  });
});

const PROJECT_P1 = path.join(TEST_HOME, 'project-p1');
const PROJECT_P2 = path.join(TEST_HOME, 'project-p2');

function installTestVecOwner(
  dimension: 128 | 256 | 512 | 768 = 128,
  opts?: { embed?: (texts: readonly string[]) => number[][] | Promise<number[][]> },
) {
  return installSyntheticVectorOwner(path.join(TEST_HOME, `vec-${randomUUID()}`), {
    dimension,
    ...(opts?.embed ? { embed: opts.embed } : {}),
  });
}

// ── DB-integration tests (skip under plain vitest on ABI mismatch) ──
describe.skipIf(!sqliteUsable)('closureIndexer DB integration (VS1 R3)', () => {
  beforeAll(async () => {
    await clean();
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(PROJECT_P1, { recursive: true });
    mkdirSync(PROJECT_P2, { recursive: true });
    saveProject(PROJECT_P1, createEmptyProjectDocument('Closure Indexer Test', 'novel'));
    saveProject(PROJECT_P2, createEmptyProjectDocument('Closure Indexer Test 2', 'novel'));
    getDb()
      .prepare(
        `INSERT INTO projects
           (project_id, project_name, project_type, local_fingerprint, project_path, last_opened_at)
         VALUES ('00001', 'Closure Indexer Test', 'novel', ?, ?, ?)`,
      )
      .run(path.resolve(PROJECT_P1), path.resolve(PROJECT_P1), new Date().toISOString());
  });
  afterAll(clean);
  beforeEach(async () => {
    await closeVectorIntegration();
  });

  function seedAsset(assetId: string, name: string, summary: string | null, projectId = '00001') {
    const db = getDb();
    db.prepare(
      `INSERT INTO project_assets
         (asset_id, project_id, asset_type, asset_name, asset_group, asset_status, relative_path, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(assetId, projectId, 'character', name, '', 'active', '', summary);
  }

  function activePayloads(entryId: string) {
    return getDb()
      .prepare(
        "SELECT payload_key, entry_id FROM closure_vector_payload WHERE lane='entry' AND entry_id=? AND retired=0 AND owner_hash IS NOT NULL",
      )
      .all(entryId) as Array<{ payload_key: string; entry_id: string }>;
  }

  it('reindexAsset writes closure_entry + entry_fts + vectorIntegration payload', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-A');
    seedAsset('asset-A', 'Ranger', 'texas ranger silent hunter');

    const vecOwner = installTestVecOwner(128);
    await reindexAsset('00001', 'asset-A');

    // embed ran exactly once (no prior entry → no hash skip).
    expect(vecOwner.calls).toHaveLength(1);

    // closure_entry row present with the materialized body + provenance.
    const entry = db
      .prepare(
        'SELECT name, body_text, content_hash, model, dim FROM closure_entry WHERE entry_id=?',
      )
      .get(entryId) as {
      name: string;
      body_text: string;
      content_hash: string;
      model: string | null;
      dim: number | null;
    };
    expect(entry.name).toBe('Ranger');
    expect(entry.body_text).toBe('Ranger\ntexas ranger silent hunter');
    expect(entry.content_hash.length).toBe(64); // sha256 hex
    expect(entry.model).toBe(vecOwner.descriptor.model);
    expect(entry.dim).toBe(128);

    // entry_fts MATCH finds a body-only term (proves AFTER INSERT trigger).
    const ftsHits = db
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
      .all('silent') as { entry_id: string }[];
    expect(ftsHits.map((h) => h.entry_id)).toContain(entryId);

    // vectorIntegration published active payload for this entry.
    expect(activePayloads(entryId)).toHaveLength(1);
  });

  it('content-hash skip: unchanged body does not re-embed', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-B');
    seedAsset('asset-B', 'Scout', 'lone wanderer');

    const vecOwner = installTestVecOwner(128);
    await reindexAsset('00001', 'asset-B');
    expect(vecOwner.calls).toHaveLength(1);

    // Second pass with an UNCHANGED body → hash skip → embed NOT called again.
    await reindexAsset('00001', 'asset-B');
    expect(vecOwner.calls).toHaveLength(1);

    // Sanity: the row is still there.
    const entry = db
      .prepare('SELECT body_text FROM closure_entry WHERE entry_id=?')
      .get(entryId) as { body_text: string };
    expect(entry.body_text).toBe('Scout\nlone wanderer');
  });

  it('no model → FTS-only (closure_entry + entry_fts present, vector payload absent)', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-C');
    seedAsset('asset-C', 'Mage', 'arcane ritual');

    await reindexAsset('00001', 'asset-C');

    const entry = db
      .prepare('SELECT model, dim FROM closure_entry WHERE entry_id=?')
      .get(entryId) as { model: string | null; dim: number | null };
    expect(entry.model).toBeNull();
    expect(entry.dim).toBeNull();

    // FTS still indexed (degradation is vector-only, never FTS).
    const ftsHits = db
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
      .all('arcane') as { entry_id: string }[];
    expect(ftsHits.map((h) => h.entry_id)).toContain(entryId);
    expect(activePayloads(entryId)).toHaveLength(0);
  });

  it('embed failure → FTS-only (pending_embed)', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-D');
    seedAsset('asset-D', 'Knight', 'oathbound');

    installTestVecOwner(128, {
      embed: async () => {
        throw new Error('network down');
      },
    });
    await reindexAsset('00001', 'asset-D');

    const entry = db
      .prepare('SELECT model, dim FROM closure_entry WHERE entry_id=?')
      .get(entryId) as { model: string | null; dim: number | null };
    expect(entry.model).toBeNull();
    expect(entry.dim).toBeNull();

    const ftsHits = db
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
      .all('oathbound') as { entry_id: string }[];
    expect(ftsHits.map((h) => h.entry_id)).toContain(entryId);
  });

  it('embedding dim mismatch → FTS-only', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-E');
    seedAsset('asset-E', 'Bard', 'wandering song');

    installTestVecOwner(128, {
      embed: async () => [[1, 2, 3]], // wrong dim
    });
    await reindexAsset('00001', 'asset-E');

    const entry = db.prepare('SELECT dim FROM closure_entry WHERE entry_id=?').get(entryId) as {
      dim: number | null;
    };
    expect(entry.dim).toBeNull();
  });

  it('reindexAssetDelete clears closure_entry + entry_fts', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-F');
    seedAsset('asset-F', 'Healer', 'mending hands');
    installTestVecOwner(128);
    await reindexAsset('00001', 'asset-F');
    // Precondition: row present.
    expect(
      db.prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?').get(entryId) as
        | undefined
        | object,
    ).toBeDefined();

    await reindexAssetDelete('00001', 'asset-F');

    expect(
      db.prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?').get(entryId),
    ).toBeUndefined();
    // AFTER DELETE trigger must have cleared the FTS row.
    const ftsHits = db
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
      .all('mending') as { entry_id: string }[];
    expect(ftsHits.map((h) => h.entry_id)).not.toContain(entryId);
  });

  it('reindexAsset on a deleted asset delegates to the delete path (no orphan)', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-G');
    seedAsset('asset-G', 'Rogue', 'shadow step');
    installTestVecOwner(128);
    await reindexAsset('00001', 'asset-G');
    // Delete the canonical row directly, then reindex — reindex must observe
    // the missing source row and clean up the derived index.
    db.prepare('DELETE FROM project_assets WHERE project_id=? AND asset_id=?').run(
      '00001',
      'asset-G',
    );
    await reindexAsset('00001', 'asset-G');
    expect(
      db.prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?').get(entryId),
    ).toBeUndefined();
  });

  // ── E1：向量缺失/清 content_hash 后无 force 重索引补回向量 ──

  it('E1a：清 content_hash 后 reindexAsset 无 force 自动补回向量', async () => {
    const db = getDb();
    const entryId = registeredAssetEntryId('00001', 'asset-e1a');
    seedAsset('asset-e1a', 'Sentry', 'gate watcher');
    const vecOwner1 = installTestVecOwner(128);
    await reindexAsset('00001', 'asset-e1a');
    expect(vecOwner1.calls).toHaveLength(1);
    expect(
      (
        db.prepare('SELECT content_hash FROM closure_entry WHERE entry_id=?').get(entryId) as {
          content_hash: string | null;
        }
      ).content_hash,
    ).toHaveLength(64);

    // 模拟迁移点清 hash + 切换新向量 owner：无 force 重索引自动补回。
    db.prepare('UPDATE closure_entry SET content_hash=NULL WHERE entry_id=?').run(entryId);
    await closeVectorIntegration();
    const vecOwner2 = installTestVecOwner(128);
    await reindexAsset('00001', 'asset-e1a');
    expect(vecOwner2.calls).toHaveLength(1);
    expect(
      (
        db.prepare('SELECT content_hash FROM closure_entry WHERE entry_id=?').get(entryId) as {
          content_hash: string | null;
        }
      ).content_hash,
    ).toHaveLength(64);
    expect(activePayloads(entryId)).toHaveLength(1);
  });

  it('E1b：切换 512-dim 向量 owner 后 reindexAll(00001) 与无 force reindexAsset(00002) 各自补回 512-dim 向量', async () => {
    const db = getDb();
    const p2EntryId = registeredAssetEntryId('00002', 'asset-p2a');
    db.prepare(
      `INSERT INTO projects
         (project_id, project_name, project_type, local_fingerprint, project_path, last_opened_at)
       VALUES ('00002', 'Closure Indexer Test 2', 'novel', ?, ?, ?)`,
    ).run(path.resolve(PROJECT_P2), path.resolve(PROJECT_P2), new Date().toISOString());
    seedAsset('asset-p2a', 'Warden', 'far tower', '00002');
    installTestVecOwner(128);
    await reindexAsset('00002', 'asset-p2a');
    expect(
      db.prepare('SELECT content_hash, dim FROM closure_entry WHERE entry_id=?').get(p2EntryId) as {
        content_hash: string | null;
        dim: number | null;
      },
    ).toMatchObject({ dim: 128 });

    // 切换 512-dim 向量 owner → 00001 reindexAll 命中 512-dim，00002 无 force reindexAsset 因 recipe 变化自动重嵌至 512-dim。
    await closeVectorIntegration();
    const vecOwner512 = installTestVecOwner(512);
    const result = await reindexAll('00001');
    expect(result.newDim).toBe(512);
    expect(result.failures).toEqual([]);

    const callsBeforeP2 = vecOwner512.calls.length;
    await reindexAsset('00002', 'asset-p2a');
    expect(vecOwner512.calls.length).toBeGreaterThan(callsBeforeP2);
    const p2Row = db
      .prepare('SELECT content_hash, dim FROM closure_entry WHERE entry_id=?')
      .get(p2EntryId) as { content_hash: string | null; dim: number | null };
    expect(p2Row.content_hash).toHaveLength(64);
    expect(p2Row.dim).toBe(512);
  });
});
