import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  const fs = require('node:fs');
  const p = require('node:path');
  const o = require('node:os');
  return fs.realpathSync.native(fs.mkdtempSync(p.join(o.tmpdir(), 'closure-mat-promote-')));
});
const watchedBySender = vi.hoisted(() => new Map<number, string>());

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'userData' ? path.join(TEST_HOME, 'user-data') : TEST_HOME,
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn(), removeHandler: vi.fn() },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

vi.mock('../main/ipc/projectIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/projectIpc')>();
  return {
    ...actual,
    getSenderWatchedProjectDir: (senderId: number) => watchedBySender.get(senderId),
  };
});

import type {
  MaterialPromoteToGlobalInput,
  MaterialPromoteToGlobalResult,
} from '@closure/shared-contracts';
import { closeDb, getDb, isDbOpen } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  derivedRelPathForMaterial,
  getGlobalMaterialsRoot,
  getMaterialRow,
  registerMaterial,
} from '../main/db/materialIndexer';
import { materialIdFor } from '@closure/storage-engine/db/materialId';
import { VECTOR_POLICIES } from '../main/db/vectorIntegration';
import {
  bindMaterialVectorBackfillShutdownSignal,
  enqueueMaterialVectorBackfill,
  getMaterialVectorBackfillQueueState,
  resetMaterialVectorBackfillQueueForTest,
} from '../main/db/materialVectorBackfillQueue';
import { registerInflightDeconPipeline } from '@closure/creative-domains/decon/deconInflight';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import {
  registerMaterialPromoteToGlobalIpc,
  type MaterialPromoteToGlobalDeps,
} from '../main/ipc/materialPromoteToGlobal';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeEvent(senderId: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id: senderId, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function createFakeIpc() {
  const handlers = new Map<
    string,
    (e: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
  >();
  return {
    ipc: {
      handle: (ch: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>) => {
        handlers.set(ch, fn);
      },
      removeHandler: (ch: string) => {
        handlers.delete(ch);
      },
    },
    invoke: (ch: string, e: IpcMainInvokeEvent, input: MaterialPromoteToGlobalInput) => {
      const fn = handlers.get(ch);
      if (!fn) throw new Error(`missing handler ${ch}`);
      return fn(e, input) as Promise<MaterialPromoteToGlobalResult>;
    },
  };
}

describe('materialPromoteToGlobal (atomic migration, rollback, dual-track & pre-gates)', () => {
  const PROJ_A = path.join(TEST_HOME, 'proj-a');
  const PROJ_B = path.join(TEST_HOME, 'proj-b');
  const PROJ_ADULT = path.join(TEST_HOME, 'proj-adult');
  const PROJ_SHOWCASE = path.join(TEST_HOME, '00000');
  const SENDER_A = 101;
  const SENDER_B = 202;
  const SENDER_ADULT = 303;
  const SENDER_SHOWCASE = 404;

  let pidA = '';
  let pidB = '';
  let pidAdult = '';
  const SAMPLE_TEXT =
    '第一章 初遇\n\n夜色沉沉，林深推开书房木门，灯光落在案头旧卷上。\n\n第二章 余波\n\n微风掠过走廊，远山轮廓渐明。\n';

  function writeBookProfile(projectDir: string, bookDistributionProfile: string): void {
    const dir = path.join(projectDir, 'settings');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'writing-rules.json'),
      JSON.stringify({ schemaVersion: 1, bookDistributionProfile }),
      'utf-8',
    );
  }

  async function seedProjectMaterialWithFullGraph(
    projectDir: string,
    projectId: string,
    relName: string,
    opts: {
      ratingScope?: 'general' | 'adult_only';
      jobStatus?: string;
      distillStatus?: string;
    } = {},
  ) {
    const matDir = path.join(projectDir, 'materials');
    mkdirSync(matDir, { recursive: true });
    const srcAbs = path.join(matDir, relName);
    writeFileSync(srcAbs, SAMPLE_TEXT, 'utf-8');
    const reg = await registerMaterial({ scope: 'project', projectDir }, relName);
    if (reg.outcome !== 'registered' || !reg.materialId) throw new Error('seed register failed');
    const oldId = reg.materialId;
    const oldRef = `project:${projectId}:${oldId}`;
    const db = getDb();
    if (opts.ratingScope === 'adult_only') {
      db.prepare("UPDATE closure_material SET rating_scope='adult_only' WHERE material_id=?").run(
        oldId,
      );
    }
    const derivedHash = `sha256:${'a'.repeat(64)}`;
    const contentHash = `sha256:${'b'.repeat(64)}`;
    const jobId = `decon-${oldId.slice(-12)}`;
    const now = '2026-12-22T00:00:00.000Z';

    db.prepare(
      `INSERT INTO closure_decon_job
         (job_id, material_ref, tier, dimensions_json, status, budget_json, cost_json,
          material_content_hash, derived_hash, created_at, updated_at)
       VALUES (?, ?, 'fine', '["style"]', ?, '{}', '{}', ?, ?, ?, ?)`,
    ).run(jobId, oldRef, opts.jobStatus ?? 'done', contentHash, derivedHash, now, now);

    db.prepare(
      `INSERT INTO closure_decon_facts (material_ref, derived_hash, chapter_index, facts_json)
       VALUES (?, ?, 0, '{"events":[]}')`,
    ).run(oldRef, derivedHash);

    db.prepare(
      `INSERT INTO closure_decon_entity (material_ref, derived_hash, canonical_name, type, aliases_json, mentions_json, audit_json)
       VALUES (?, ?, '林深', 'person', '["深哥"]', '[{"chapterIndex":0,"count":2}]', '{}')`,
    ).run(oldRef, derivedHash);

    db.prepare(
      `INSERT INTO closure_decon_dictionary (material_ref, derived_hash, entries_json)
       VALUES (?, ?, '[{"name":"林深","type":"person","confidence":0.95}]')`,
    ).run(oldRef, derivedHash);

    db.prepare(
      `INSERT INTO closure_decon_entity_override
         (override_id, material_ref, source_canonical, op, target_name, updated_at)
       VALUES (?, ?, '林深', 'rename', '林青深', ?)`,
    ).run(`ovr-${oldId}`, oldRef, now);

    db.prepare(
      `INSERT INTO closure_canon_entry (job_id, domain, name, payload_json, anchors_json, provenance_json)
       VALUES (?, 'character', '林深', '{"evidence":"exact"}', '[{"chapterIndex":0}]', ?)`,
    ).run(jobId, JSON.stringify({ source: 'decon', materialId: oldId, bookTitle: '测试样本' }));

    db.prepare(
      `INSERT INTO closure_decon_product (job_id, pass, unit, payload_json, updated_at)
       VALUES (?, 'p4:style', 'all', ?, ?)`,
    ).run(
      jobId,
      JSON.stringify({
        bookTitle: '测试样本',
        materialId: oldId,
        exemplarPack: {
          schemaVersion: 1,
          materialId: oldId,
          materialRef: oldRef,
          sourceJobId: jobId,
          exemplars: [],
        },
      }),
      now,
    );

    db.prepare(
      `INSERT INTO closure_decon_product (job_id, pass, unit, payload_json, updated_at)
       VALUES (?, 'p1c', 'entities', ?, ?)`,
    ).run(
      jobId,
      JSON.stringify({ entities: [{ materialRef: oldRef, canonicalName: '林深' }] }),
      now,
    );

    db.prepare(
      `INSERT INTO closure_craft_distill
         (material_id, content_hash, derived_hash, status, stats_json, distilled_at)
       VALUES (?, ?, ?, ?, '{}', ?)`,
    ).run(oldId, contentHash, derivedHash, opts.distillStatus ?? 'done', now);

    db.prepare(
      `INSERT INTO closure_craft_card
         (card_id, category, term_id, title, claim_json, tags_json, teachings_json, status, confidence, created_at, updated_at)
       VALUES (?, 'style', 'term-1', '冷峻收束', '{"condensed":"短句收尾"}', '[]', ?, 'verified', 0.9, ?, ?)`,
    ).run(
      `card-${oldId}`,
      JSON.stringify([{ teachingId: 'tea-1', materialId: oldId, quote: '夜色沉沉' }]),
      now,
      now,
    );

    db.prepare(
      `INSERT INTO closure_craft_merge_review
         (review_id, new_claim_json, existing_card_id, similarity, created_at)
       VALUES (?, ?, ?, 0.91, ?)`,
    ).run(
      `mrev-${oldId}`,
      JSON.stringify({ teaching: { teachingId: 'tea-2', materialId: oldId } }),
      `card-${oldId}`,
      now,
    );

    const entryId = `${projectId}:${oldId}.ch0#c0`;
    db.prepare(
      `INSERT OR IGNORE INTO closure_entry
         (entry_id, project_id, entry_type, source_kind, name, body_text, chapter_id, chapter_index)
       VALUES (?, ?, 'material', 'material', '测试样本', '夜色沉沉', ?, 0)`,
    ).run(entryId, projectId, `${oldId}.ch0`);

    db.prepare(
      `INSERT INTO closure_vector_payload
         (payload_key, lane, owner_kind, entry_id, vector_id, binding_json, payload_json, source_json, policy, retired)
       VALUES (?, 'entry', 'entry', ?, ?, ?, '{}', ?, ?, 0)`,
    ).run(
      `pk-${oldId}`,
      entryId,
      entryId,
      JSON.stringify({ work: { namespace: 'project', registryId: projectId } }),
      JSON.stringify({ refs: [{ domain: 'material', sourceId: oldId }] }),
      VECTOR_POLICIES.materials,
    );

    const mat = getMaterialRow(oldId)!;
    const derivedRel = derivedRelPathForMaterial(mat)!;
    const derivedAbs = path.join(matDir, derivedRel);
    return { oldId, oldRef, jobId, srcAbs, derivedAbs, entryId };
  }

  function cleanAllTablesAndDirs(): void {
    const db = getDb();
    for (const table of [
      'closure_decon_job',
      'closure_decon_facts',
      'closure_decon_entity',
      'closure_decon_dictionary',
      'closure_decon_entity_override',
      'closure_canon_entry',
      'closure_decon_product',
      'closure_craft_distill',
      'closure_craft_card',
      'closure_craft_merge_review',
      'closure_vector_payload',
      'closure_global_material_chunk',
      'closure_material',
    ]) {
      db.exec(`DELETE FROM ${table}`);
    }
    db.exec("DELETE FROM closure_entry WHERE source_kind='material'");
    for (const dir of [
      path.join(PROJ_A, 'materials'),
      path.join(PROJ_B, 'materials'),
      path.join(PROJ_ADULT, 'materials'),
      getGlobalMaterialsRoot(),
    ]) {
      rmBestEffort(dir);
    }
  }

  beforeAll(() => {
    resetSqliteVecState();
    for (const dir of [PROJ_A, PROJ_B, PROJ_ADULT, PROJ_SHOWCASE]) {
      mkdirSync(dir, { recursive: true });
      allowPath(dir);
    }
    saveProject(PROJ_A, createEmptyProjectDocument('项目A', 'novel', { id: 'proj-a-id' }));
    saveProject(PROJ_B, createEmptyProjectDocument('项目B', 'novel', { id: 'proj-b-id' }));
    saveProject(PROJ_ADULT, createEmptyProjectDocument('成人项', 'novel', { id: 'proj-adult-id' }));
    saveProject(PROJ_SHOWCASE, createEmptyProjectDocument('示例书', 'novel', { id: '00000' }));
    writeBookProfile(PROJ_A, 'public_serialized');
    writeBookProfile(PROJ_B, 'public_serialized');
    writeBookProfile(PROJ_ADULT, 'adult_native_r18');

    ensureProject({
      name: '项目A',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_A),
      path: path.resolve(PROJ_A),
    });
    ensureProject({
      name: '项目B',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_B),
      path: path.resolve(PROJ_B),
    });
    ensureProject({
      name: '成人项',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_ADULT),
      path: path.resolve(PROJ_ADULT),
    });
    pidA = getProject(path.resolve(PROJ_A))!.projectId;
    pidB = getProject(path.resolve(PROJ_B))!.projectId;
    pidAdult = getProject(path.resolve(PROJ_ADULT))!.projectId;

    watchedBySender.set(SENDER_A, PROJ_A);
    watchedBySender.set(SENDER_B, PROJ_B);
    watchedBySender.set(SENDER_ADULT, PROJ_ADULT);
    watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
    registerShowcaseSenderProjectResolver((senderId) => watchedBySender.get(senderId));
  });

  beforeEach(() => {
    cleanAllTablesAndDirs();
    resetMaterialVectorBackfillQueueForTest();
  });

  afterAll(() => {
    registerShowcaseSenderProjectResolver(null);
    closeDb();
    rmBestEffort(TEST_HOME);
  });

  function setupChannel(extraDeps: Partial<MaterialPromoteToGlobalDeps> = {}) {
    const fake = createFakeIpc();
    const notify = vi.fn();
    const reindexGlobalMaterial = vi.fn().mockResolvedValue({ outcome: 'reindexed' });
    const dispose = registerMaterialPromoteToGlobalIpc({
      ipc: fake.ipc,
      getGlobalLibraryStatus: () => ({ state: 'ready' }),
      notify,
      reindexGlobalMaterial,
      ...extraDeps,
    });
    return { fake, notify, reindexGlobalMaterial, dispose };
  }

  it('atomically rewrites all material/decon/canon/product/craft tables, removes project entries, resolves filename collisions, and broadcasts', async () => {
    const seeded = await seedProjectMaterialWithFullGraph(PROJ_A, pidA, 'novel.txt');
    const srcBytes = readFileSync(seeded.srcAbs);
    const derivedBytes = readFileSync(seeded.derivedAbs);

    // Pre-create a conflicting filename in global library to verify collision-free uniqueRelPath.
    const globalRoot = getGlobalMaterialsRoot();
    mkdirSync(globalRoot, { recursive: true });
    writeFileSync(path.join(globalRoot, 'novel.txt'), 'existing global material', 'utf-8');

    const { fake, notify, reindexGlobalMaterial, dispose } = setupChannel();
    try {
      const res = await fake.invoke('materials:promote-to-global', makeEvent(SENDER_A), {
        materialId: seeded.oldId,
        projectId: pidA,
        projectPath: PROJ_A,
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const expectedNewId = materialIdFor('global', 'novel-1.txt');
      const expectedNewRef = `global:${expectedNewId}`;
      expect(res.oldMaterialId).toBe(seeded.oldId);
      expect(res.newMaterialId).toBe(expectedNewId);
      expect(res.newMaterialRef).toBe(expectedNewRef);
      expect(res.migratedDeconJobs).toBe(1);
      expect(res.migratedCraftRefs).toBe(3);

      // Global files copied with identical SHA-256, zero leftover .tmp staging files, and original collision untouched.
      expect(readFileSync(path.join(globalRoot, 'novel.txt'), 'utf-8')).toBe(
        'existing global material',
      );
      expect(sha256(readFileSync(path.join(globalRoot, 'novel-1.txt')))).toBe(sha256(srcBytes));
      expect(sha256(readFileSync(path.join(globalRoot, '.derived', 'novel-1.md')))).toBe(
        sha256(derivedBytes),
      );
      expect(readdirSync(globalRoot).some((f) => f.endsWith('.tmp'))).toBe(false);
      expect(readdirSync(path.join(globalRoot, '.derived')).some((f) => f.endsWith('.tmp'))).toBe(
        false,
      );
      expect(existsSync(seeded.srcAbs)).toBe(false);
      expect(existsSync(seeded.derivedAbs)).toBe(false);

      // Verify closure_material updated.
      expect(getMaterialRow(seeded.oldId)).toBeNull();
      const promoted = getMaterialRow(expectedNewId);
      expect(promoted).not.toBeNull();
      expect(promoted?.scope).toBe('global');
      expect(promoted?.projectId).toBeNull();
      expect(promoted?.provenance.sourcePath).toBe('novel-1.txt');

      const db = getDb();
      // Verify all 5 closure_decon_* tables migrated to newRef with zero oldRef leftovers.
      for (const table of [
        'closure_decon_job',
        'closure_decon_facts',
        'closure_decon_entity',
        'closure_decon_dictionary',
        'closure_decon_entity_override',
      ]) {
        const oldCnt = (
          db
            .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE material_ref=?`)
            .get(seeded.oldRef) as { n: number }
        ).n;
        const newCnt = (
          db
            .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE material_ref=?`)
            .get(expectedNewRef) as { n: number }
        ).n;
        expect(oldCnt, `${table} oldRef count`).toBe(0);
        expect(newCnt, `${table} newRef count`).toBe(1);
      }

      // Verify closure_canon_entry provenance_json rewritten.
      const canon = db
        .prepare('SELECT provenance_json FROM closure_canon_entry WHERE job_id=?')
        .get(seeded.jobId) as { provenance_json: string };
      expect(JSON.parse(canon.provenance_json).materialId).toBe(expectedNewId);

      // Verify closure_decon_product p4:style & p1c rewritten.
      const styleProd = db
        .prepare(
          "SELECT payload_json FROM closure_decon_product WHERE job_id=? AND pass='p4:style'",
        )
        .get(seeded.jobId) as { payload_json: string };
      const parsedStyle = JSON.parse(styleProd.payload_json);
      expect(parsedStyle.materialId).toBe(expectedNewId);
      expect(parsedStyle.exemplarPack.materialId).toBe(expectedNewId);
      expect(parsedStyle.exemplarPack.materialRef).toBe(expectedNewRef);
      const p1cProd = db
        .prepare("SELECT payload_json FROM closure_decon_product WHERE job_id=? AND pass='p1c'")
        .get(seeded.jobId) as { payload_json: string };
      expect(JSON.parse(p1cProd.payload_json).entities[0].materialRef).toBe(expectedNewRef);

      // Verify craft tables rewritten.
      const distillRow = db.prepare('SELECT material_id FROM closure_craft_distill').get() as {
        material_id: string;
      };
      expect(distillRow.material_id).toBe(expectedNewId);
      const cardRow = db
        .prepare('SELECT teachings_json FROM closure_craft_card WHERE card_id=?')
        .get(`card-${seeded.oldId}`) as { teachings_json: string };
      expect(JSON.parse(cardRow.teachings_json)[0].materialId).toBe(expectedNewId);
      const reviewRow = db
        .prepare('SELECT new_claim_json FROM closure_craft_merge_review WHERE review_id=?')
        .get(`mrev-${seeded.oldId}`) as { new_claim_json: string };
      expect(JSON.parse(reviewRow.new_claim_json).teaching.materialId).toBe(expectedNewId);

      // Verify old project closure_entry deleted and closure_vector_payload retired.
      const oldEntries = (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM closure_entry WHERE source_kind='material' AND project_id=?",
          )
          .get(pidA) as { n: number }
      ).n;
      expect(oldEntries).toBe(0);
      const vecRow = db
        .prepare('SELECT retired FROM closure_vector_payload WHERE payload_key=?')
        .get(`pk-${seeded.oldId}`) as { retired: number };
      expect(vecRow.retired).toBe(1);

      // Verify broadcasts & async reindex trigger.
      expect(notify).toHaveBeenCalledWith({
        scope: 'project',
        projectId: pidA,
        materialId: seeded.oldId,
        reason: 'deleted',
      });
      expect(notify).toHaveBeenCalledWith({
        scope: 'global',
        projectId: null,
        materialId: expectedNewId,
        reason: 'imported',
      });
      await Promise.resolve();
      expect(reindexGlobalMaterial).toHaveBeenCalledWith(expectedNewId);
    } finally {
      dispose();
    }
  });

  it('rolls back DB transaction and deletes copied global files when a mid-transaction error occurs', async () => {
    const seeded = await seedProjectMaterialWithFullGraph(PROJ_A, pidA, 'rollback.txt');
    const db = getDb();
    db.exec(
      `CREATE TEMP TRIGGER fail_promote_mid_tx BEFORE UPDATE ON closure_decon_entity_override
       BEGIN SELECT RAISE(ABORT, 'simulated-mid-tx-crash'); END`,
    );
    const { fake, notify, dispose } = setupChannel();
    try {
      const res = await fake.invoke('materials:promote-to-global', makeEvent(SENDER_A), {
        materialId: seeded.oldId,
        projectId: pidA,
        projectPath: PROJ_A,
      });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toBe('migration-failed');
      expect(res.message).toContain('simulated-mid-tx-crash');

      // Global dir must have zero leftover copied or .tmp staging files.
      const globalRoot = getGlobalMaterialsRoot();
      expect(existsSync(path.join(globalRoot, 'rollback.txt'))).toBe(false);
      expect(existsSync(path.join(globalRoot, '.derived', 'rollback.md'))).toBe(false);
      if (existsSync(globalRoot)) {
        const remaining = readdirSync(globalRoot).filter((f) => f !== '.derived');
        expect(remaining).toEqual([]);
        const derivedDir = path.join(globalRoot, '.derived');
        if (existsSync(derivedDir)) expect(readdirSync(derivedDir)).toEqual([]);
      }

      // Original project files & DB state must be 100% intact.
      expect(existsSync(seeded.srcAbs)).toBe(true);
      expect(existsSync(seeded.derivedAbs)).toBe(true);
      expect(getMaterialRow(seeded.oldId)?.scope).toBe('project');
      const jobRef = (
        db
          .prepare('SELECT material_ref FROM closure_decon_job WHERE job_id=?')
          .get(seeded.jobId) as { material_ref: string }
      ).material_ref;
      expect(jobRef).toBe(seeded.oldRef);
      const oldEntryCnt = (
        db
          .prepare('SELECT COUNT(*) AS n FROM closure_entry WHERE entry_id=?')
          .get(seeded.entryId) as { n: number }
      ).n;
      expect(oldEntryCnt).toBe(1);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      db.exec('DROP TRIGGER IF EXISTS temp.fail_promote_mid_tx');
      dispose();
    }
  });

  it('unlinks partial staging .tmp file when copyFile fails mid-write (e.g. ENOSPC)', async () => {
    const seeded = await seedProjectMaterialWithFullGraph(PROJ_A, pidA, 'partial-enospc.txt');
    let observedStagePath = '';
    const copySpy = vi.spyOn(fsPromises, 'copyFile').mockImplementationOnce(async (_src, dest) => {
      observedStagePath = String(dest);
      writeFileSync(observedStagePath, 'partial-bytes', 'utf-8');
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    const { fake, notify, dispose } = setupChannel();
    try {
      const res = await fake.invoke('materials:promote-to-global', makeEvent(SENDER_A), {
        materialId: seeded.oldId,
        projectId: pidA,
        projectPath: PROJ_A,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe('migration-failed');
      expect(observedStagePath.endsWith('.tmp')).toBe(true);
      expect(existsSync(observedStagePath)).toBe(false);
      expect(existsSync(seeded.srcAbs)).toBe(true);
      expect(getMaterialRow(seeded.oldId)?.scope).toBe('project');
      expect(notify).not.toHaveBeenCalled();
    } finally {
      copySpy.mockRestore();
      dispose();
    }
  });

  it('preserves adult_only rating_scope after promotion and hides it from all-ages projects while blocking all-ages promotion attempts', async () => {
    // 1. All-ages project cannot promote an adult_only material.
    const blocked = await seedProjectMaterialWithFullGraph(PROJ_A, pidA, 'secret-a.txt', {
      ratingScope: 'adult_only',
    });
    const { fake, dispose } = setupChannel();
    try {
      const denied = await fake.invoke('materials:promote-to-global', makeEvent(SENDER_A), {
        materialId: blocked.oldId,
        projectId: pidA,
        projectPath: PROJ_A,
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.error).toBe('adult-rail-restricted');
      expect(getMaterialRow(blocked.oldId)?.scope).toBe('project');

      // 2. Adult project promotes its adult_only material -> rating_scope stays adult_only.
      const adultSeed = await seedProjectMaterialWithFullGraph(
        PROJ_ADULT,
        pidAdult,
        'secret-r18.txt',
        {
          ratingScope: 'adult_only',
        },
      );
      const promoted = await fake.invoke('materials:promote-to-global', makeEvent(SENDER_ADULT), {
        materialId: adultSeed.oldId,
        projectId: pidAdult,
        projectPath: PROJ_ADULT,
      });
      expect(promoted.ok).toBe(true);
      if (!promoted.ok) return;
      const row = getMaterialRow(promoted.newMaterialId);
      expect(row?.scope).toBe('global');
      expect(row?.ratingScope).toBe('adult_only');

      // 3. All-ages project listing global materials MUST NOT see the promoted adult_only material.
      const allAgesList = await createMaterialIpcHandlers({
        event: makeEvent(SENDER_A),
      }).listMaterials({
        scope: 'global',
      });
      expect(allAgesList.some((m) => m.materialId === promoted.newMaterialId)).toBe(false);

      // Adult project CAN see it.
      const adultList = await createMaterialIpcHandlers({
        event: makeEvent(SENDER_ADULT),
      }).listMaterials({
        scope: 'global',
      });
      expect(adultList.some((m) => m.materialId === promoted.newMaterialId)).toBe(true);
    } finally {
      dispose();
    }
  });

  it('rejects inflight decon/distill, 00000 sandbox, cross-project access, and uninitialized global library', async () => {
    const seeded = await seedProjectMaterialWithFullGraph(PROJ_A, pidA, 'gated.txt');

    // A. Uninitialized global library
    const uninit = setupChannel({
      getGlobalLibraryStatus: () => ({
        state: 'initializable',
        snapshotKey: 'snap-1',
        materialCount: 0,
      }),
    });
    try {
      const res = await uninit.fake.invoke('materials:promote-to-global', makeEvent(SENDER_A), {
        materialId: seeded.oldId,
        projectId: pidA,
        projectPath: PROJ_A,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe('global-library-uninitialized');
    } finally {
      uninit.dispose();
    }

    const ready = setupChannel();
    try {
      // B. Inflight decon pipeline (registered in-memory)
      const releaseInflight = registerInflightDeconPipeline(seeded.jobId, { cancel: () => {} });
      try {
        const resDecon = await ready.fake.invoke(
          'materials:promote-to-global',
          makeEvent(SENDER_A),
          {
            materialId: seeded.oldId,
            projectId: pidA,
            projectPath: PROJ_A,
          },
        );
        expect(resDecon.ok).toBe(false);
        if (!resDecon.ok) expect(resDecon.error).toBe('pipeline-inflight');
      } finally {
        releaseInflight?.();
      }

      // C. Inflight craft distill (status === 'running')
      getDb()
        .prepare("UPDATE closure_craft_distill SET status='running' WHERE material_id=?")
        .run(seeded.oldId);
      const resDistill = await ready.fake.invoke(
        'materials:promote-to-global',
        makeEvent(SENDER_A),
        {
          materialId: seeded.oldId,
          projectId: pidA,
          projectPath: PROJ_A,
        },
      );
      expect(resDistill.ok).toBe(false);
      if (!resDistill.ok) expect(resDistill.error).toBe('pipeline-inflight');
      getDb()
        .prepare("UPDATE closure_craft_distill SET status='done' WHERE material_id=?")
        .run(seeded.oldId);

      // D. 00000 Showcase Sandbox rejected synchronously by domainAction sandbox gate
      await expect(async () =>
        ready.fake.invoke('materials:promote-to-global', makeEvent(SENDER_SHOWCASE), {
          materialId: seeded.oldId,
          projectId: '00000',
          projectPath: PROJ_SHOWCASE,
        }),
      ).rejects.toThrow('showcase-sandbox-readonly');

      // E. Cross-project: Sender B targeting Project A's material with Project B's context -> cross-project-denied
      const crossB = await ready.fake.invoke('materials:promote-to-global', makeEvent(SENDER_B), {
        materialId: seeded.oldId,
        projectId: pidB,
        projectPath: PROJ_B,
      });
      expect(crossB.ok).toBe(false);
      if (!crossB.ok) expect(crossB.error).toBe('cross-project-denied');

      // F. Cross-project: Sender B omitting projectId/projectPath -> domainAction auth gate rejects
      await expect(
        ready.fake.invoke('materials:promote-to-global', makeEvent(SENDER_B), {
          materialId: seeded.oldId,
        }),
      ).rejects.toThrow();
    } finally {
      ready.dispose();
    }
  });

  it('aborts queued material vector backfill immediately when shutdown signal fires without lazily opening SQLite', () => {
    const controller = new AbortController();
    const unbind = bindMaterialVectorBackfillShutdownSignal(controller.signal);
    try {
      const enqueued = enqueueMaterialVectorBackfill(
        { materialId: 'mat-aaaaaaaaaaaa', scope: 'global', projectId: null, expectedHash: 'h1' },
        { isLocalFreeOwner: () => false },
      );
      expect(enqueued).toBe(false);

      // Close DB and fire shutdown signal: must NOT lazily re-open SQLite.
      closeDb();
      expect(isDbOpen()).toBe(false);
      controller.abort(new Error('app-quit'));
      expect(isDbOpen()).toBe(false);
      expect(getMaterialVectorBackfillQueueState().queuedCount).toBe(0);
    } finally {
      unbind();
    }
  });
});
