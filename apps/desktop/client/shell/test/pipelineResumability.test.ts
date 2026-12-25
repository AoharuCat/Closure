import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CraftClaimExtractionItem, Material } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fixture.home },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mock = { ...actual, homedir: () => fixture.home };
  return { ...mock, default: mock };
});
vi.mock('../main/ipc/craftDistillNotify', () => ({
  sendCraftDistillProgress: vi.fn(),
}));
vi.mock('../main/ipc/deconNotify', () => ({
  sendDeconProgress: vi.fn(),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('unexpected resolveModel');
  },
}));

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { derivedRelPathForMaterial, upsertMaterialRow } from '../main/db/materialIndexer';
import { insertCraftTerm } from '../main/db/closureCraftTermRepository';
import { listCraftCards } from '../main/db/closureCraftCardRepository';
import {
  CRAFT_DISTILL_INTERRUPTED_NOTE,
  getCraftDistillActiveActionId,
  getCraftDistillLedger,
  setCraftDistillActiveActionId,
  upsertCraftDistillLedger,
} from '@closure/storage-engine/db/closureCraftDistillRepository';
import {
  CLAIM_EXTRACTION_SYSTEM_PROMPT,
  __clearCraftDistillInflightForTest,
  __clearCraftDistillLlmCoreForTest,
  buildCategorizeRequestKey,
  buildDisputeRequestKey,
  runCraftDistillBatch,
} from '../main/ipc/toolHandlers/craftDistillPipeline';
import {
  listInterruptedCraftDistills,
  reconcileOrphanCraftDistills,
  recoverInterruptedCraftDistills,
} from '../main/ipc/craftIpc';
import {
  DECON_INTERRUPTED_NOTE,
  createDeconJob,
  startDeconJob,
  transitionDeconJob,
} from '../main/decon/deconJob';
import { getDeconJob } from '@closure/storage-engine/db/closure-decon';
import {
  listInterruptedDeconJobs,
  reconcileOrphanDeconJobs,
  recoverInterruptedDeconJobs,
} from '../main/ipc/deconIpc';
import {
  initSdkNwmGenerationSchema,
  reconcileOrphanSdkNwmStateOnStartup,
} from '@closure/storage-engine/graphRag/generationRepository';

let root = '';
let projectDir = '';
let projectId = '';

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'pipeline-resumability-')));
  fixture.home = root;
  projectDir = path.join(root, 'synthetic-project');
  mkdirSync(path.join(projectDir, 'materials', '.derived'), { recursive: true });
  allowPath(root);
  allowPath(projectDir);
  saveProject(projectDir, createEmptyProjectDocument('测试恢复项目'));
  const reg = ensureProject({
    name: '测试恢复项目',
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  projectId = reg.projectId;
});

afterEach(() => {
  __clearCraftDistillInflightForTest();
  __clearCraftDistillLlmCoreForTest();
  closeDb();
  resetSqliteVecState();
  revokePath(projectDir);
  revokePath(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function seedProjectMaterial(materialId: string, derivedText: string): Material {
  const paraCount = Math.max(1, derivedText.split(/\n\s*\n/).length);
  const material: Material = {
    materialId,
    scope: 'project',
    projectId,
    kind: 'prose',
    name: `测试材料-${materialId}`,
    format: 'txt',
    contentHash: `sha256:${'b'.repeat(64)}`,
    status: 'ready',
    chapters: [
      {
        index: 0,
        title: '第一章',
        charStart: 0,
        charEnd: derivedText.length,
        paraStart: 0,
        paraEnd: paraCount,
        confidence: 'high',
        method: 'none',
      },
    ],
    chunkSpans: [],
    provenance: {
      medium: 'other',
      tier: 'unspecified',
      sourcePath: `materials/${materialId}.txt`,
      via: 'builtin-text',
      extractor: 'builtin-text',
      ingestedAt: '2026-11-11T00:00:00Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: derivedText.length,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
  };
  upsertMaterialRow(material);
  const rel = derivedRelPathForMaterial(material)!;
  const fullDerived = path.join(projectDir, 'materials', rel);
  mkdirSync(path.dirname(fullDerived), { recursive: true });
  writeFileSync(fullDerived, derivedText, 'utf-8');
  return material;
}

describe('Craft distill deterministic requestKeys, adaptive length split & orphan reconciliation', () => {
  it('builds canonical deterministic requestKeys for categorizeClaim and judgeDispute', () => {
    const itemA: CraftClaimExtractionItem = {
      paraRange: { start: 0, end: 1 },
      quote: '悬念要先埋下再引爆。',
      condensed: '先埋伏笔延迟揭示以制造悬念。',
      points: ['先给异常信号', '延后揭晓真相'],
      scenarios: ['开篇钩子'],
      counterexamples: ['首段直接剧透'],
      tags: ['悬念', '节奏'],
    };
    const itemB = {
      tags: ['悬念', '节奏'],
      counterexamples: ['首段直接剧透'],
      scenarios: ['开篇钩子'],
      points: ['先给异常信号', '延后揭晓真相'],
      condensed: '先埋伏笔延迟揭示以制造悬念。',
      quote: '悬念要先埋下再引爆。',
      paraRange: { end: 1, start: 0 },
    } as CraftClaimExtractionItem;

    const keyA = buildCategorizeRequestKey(itemA);
    const keyB = buildCategorizeRequestKey(itemB);
    expect(keyA).toMatch(/^categorize:sha256:[0-9a-f]{64}$/);
    expect(keyA).toBe(keyB);

    const keyDifferent = buildCategorizeRequestKey({
      ...itemA,
      condensed: '另一条完全不同的叙事主张。',
    });
    expect(keyDifferent).not.toBe(keyA);

    const dispute1 = buildDisputeRequestKey('主张甲', '主张乙');
    const dispute2 = buildDisputeRequestKey('主张甲', '主张乙');
    const disputeSwapped = buildDisputeRequestKey('主张乙', '主张甲');
    expect(dispute1).toMatch(/^dispute:sha256:[0-9a-f]{64}$/);
    expect(dispute1).toBe(dispute2);
    expect(disputeSwapped).not.toBe(dispute1);
  });

  it('adaptively binary-splits a multi-block segment on finishReason=length and passes deterministic categorize requestKey', async () => {
    const materialId = 'mat-000000000101';
    const blocksText = [
      '第一段：主角在雨夜收到一封没有署名的信。',
      '第二段：信封里只有半枚铜钱，勾起十年前旧案。',
      '第三段：中段人物切忌无缘由降智，行动必须贴合动机。',
      '第四段：收尾处用半枚铜钱完成首尾呼应与反转。',
    ].join('\n\n');
    const material = seedProjectMaterial(materialId, blocksText);
    insertCraftTerm({
      termId: 'term-00000011',
      category: 'qingxu',
      name: '悬念钩子',
      status: 'active',
      mergedInto: null,
      note: null,
    });

    const seenRequestKeys: string[] = [];
    const stubNativeOp = {
      assertCurrent: () => {},
      cancel: async () => {},
      generateText: async () => ({ model: 'stub', text: '', finishReason: 'stop' as const }),
    };
    await runCraftDistillBatch([materialId], {
      actionIdForMaterial: () => 'action-test-split-1',
      operationForMaterial: () => stubNativeOp,
      generateText: async (req) => {
        seenRequestKeys.push(req.requestKey ?? 'missing');
        if (req.system === CLAIM_EXTRACTION_SYSTEM_PROMPT) {
          if (req.requestKey === 'extract:0:4') {
            return { text: '[{"paraRange":{"start":0', finishReason: 'length' };
          }
          if (req.requestKey === 'extract:0:2') {
            return {
              finishReason: 'stop',
              text: JSON.stringify([
                {
                  paraRange: { start: 0, end: 1 },
                  quote: '第一段：主角在雨夜收到一封没有署名的信。',
                  condensed: '开篇以匿名信与残缺信物制造悬念钩子。',
                  points: ['匿名来信', '半枚铜钱引发追问'],
                  scenarios: ['悬疑开篇'],
                  counterexamples: [],
                  tags: ['钩子'],
                },
              ]),
            };
          }
          if (req.requestKey === 'extract:2:4') {
            return {
              finishReason: 'stop',
              text: JSON.stringify([
                {
                  paraRange: { start: 3, end: 4 },
                  quote: '第四段：收尾处用半枚铜钱完成首尾呼应与反转。',
                  condensed: '结尾回收开篇道具完成首尾呼应。',
                  points: ['道具回收'],
                  scenarios: ['章末收束'],
                  counterexamples: [],
                  tags: ['呼应'],
                },
              ]),
            };
          }
        }
        return {
          finishReason: 'stop',
          text: JSON.stringify({ category: 'qingxu', termId: 'term-00000011', confidence: 0.88 }),
        };
      },
    });

    expect(seenRequestKeys.slice(0, 3)).toEqual(['extract:0:4', 'extract:0:2', 'extract:2:4']);
    const categorizeKeys = seenRequestKeys.filter((k) => k.startsWith('categorize:sha256:'));
    expect(categorizeKeys).toHaveLength(2);
    expect(new Set(categorizeKeys).size).toBe(2);

    const ledger = getCraftDistillLedger(materialId);
    expect(ledger?.status).toBe('done');
    expect(listCraftCards({ materialId })).toHaveLength(2);
    expect(getCraftDistillActiveActionId(material.materialId)).toBeNull();
  });

  it('reconciles crash-orphaned running craft_distill_ledger rows to failed+interrupted-note while preserving active_action_id', async () => {
    const materialId = 'mat-000000000202';
    seedProjectMaterial(materialId, '测试段落一。\n\n测试段落二。');
    upsertCraftDistillLedger({
      materialId,
      contentHash: `sha256:${'b'.repeat(64)}`,
      derivedHash: `sha256:${'c'.repeat(64)}`,
      distilledAt: null,
      status: 'running',
      phase: 'categorizing',
      stats: {
        claims: 3,
        anchored: 3,
        droppedNoAnchor: 0,
        droppedMalformed: 0,
        droppedNoCategory: 0,
        mergedAuto: 0,
        mergeReviews: 0,
        newCards: 0,
        disputes: 0,
      },
      error: null,
    });
    setCraftDistillActiveActionId(materialId, 'persisted-action-99');

    expect(reconcileOrphanCraftDistills()).toBe(1);
    expect(getCraftDistillLedger(materialId)?.status).toBe('failed');
    expect(getCraftDistillLedger(materialId)?.error).toBe(CRAFT_DISTILL_INTERRUPTED_NOTE);
    expect(getCraftDistillActiveActionId(materialId)).toBe('persisted-action-99');

    const listed = listInterruptedCraftDistills(projectDir);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      kind: 'craft-distill',
      id: materialId,
      projectPath: projectDir,
      status: 'interrupted',
      resumable: true,
    });

    const dismissed = await recoverInterruptedCraftDistills({
      projectPath: projectDir,
      itemIds: [materialId],
      action: 'dismiss',
    });
    expect(dismissed.dismissedIds).toEqual([materialId]);
    expect(getCraftDistillLedger(materialId)?.status).toBe('failed');
    expect(getCraftDistillActiveActionId(materialId)).toBeNull();
    expect(listInterruptedCraftDistills(projectDir)).toHaveLength(0);
  });
});

describe('SDK NWM startup orphan lease & pending generation reconciliation', () => {
  it('clears dead-process read leases and transitions orphan pending generations to failed without touching active head', () => {
    const db = new Database(':memory:');
    try {
      initSdkNwmGenerationSchema(db);
      const payloadJson = JSON.stringify({
        version: 1,
        projectId: 'proj-nwm',
        workId: 'work-nwm',
        branchId: 'main',
        scopeKey: 'a'.repeat(64),
        viewKey: 'b'.repeat(64),
        basis: {},
        sources: [],
        recipes: { extraction: 'r1', embedding: 'e1' },
        projection: {},
        projectionSha256: 'c'.repeat(64),
        binding: {},
      });

      db.prepare(
        `INSERT INTO closure_sdk_nwm_scope (project_id, work_id, branch_id, scope_key, epoch, active_id, desired_id)
         VALUES ('proj-nwm', 'work-nwm', 'main', ?, 2, 'gen-active', 'gen-pending')`,
      ).run('a'.repeat(64));
      db.prepare(
        `INSERT INTO closure_sdk_nwm_generation
           (id, project_id, work_id, branch_id, scope_key, view_key, operation_id, epoch, revision, state, effect, payload_json, graph_name, created_at, updated_at)
         VALUES
           ('gen-active', 'proj-nwm', 'work-nwm', 'main', ?, ?, 'op-1', 1, 2, 'active', 'built', ?, 'g_active', 100, 100),
           ('gen-pending', 'proj-nwm', 'work-nwm', 'main', ?, ?, 'op-2', 2, 1, 'pending', 'building', ?, 'g_building', 200, 200)`,
      ).run(
        'a'.repeat(64),
        'b'.repeat(64),
        payloadJson,
        'a'.repeat(64),
        'b'.repeat(64),
        payloadJson,
      );
      db.prepare(
        `INSERT INTO closure_sdk_nwm_lease (lease_id, generation_id, owner_id, acquired_at)
         VALUES ('lease-orphan-1', 'gen-active', 'dead-owner-pid-9999', 150)`,
      ).run();

      const res = reconcileOrphanSdkNwmStateOnStartup(db, 999);
      expect(res).toEqual({ clearedLeases: 1, failedPendingGenerations: 1 });

      const leaseCount = (
        db.prepare('SELECT count(*) AS n FROM closure_sdk_nwm_lease').get() as { n: number }
      ).n;
      expect(leaseCount).toBe(0);

      const activeRow = db
        .prepare("SELECT state, effect FROM closure_sdk_nwm_generation WHERE id = 'gen-active'")
        .get() as { state: string; effect: string };
      expect(activeRow).toEqual({ state: 'active', effect: 'built' });

      const pendingRow = db
        .prepare(
          "SELECT state, effect, error FROM closure_sdk_nwm_generation WHERE id = 'gen-pending'",
        )
        .get() as { state: string; effect: string; error: string };
      expect(pendingRow).toEqual({
        state: 'failed',
        effect: 'unknown',
        error: 'sdk-nwm/process-interrupted',
      });
    } finally {
      db.close();
    }
  });
});

describe('Decon orphan running -> paused reconciliation & interrupted listing/dismiss', () => {
  it('reconciles orphan running decon jobs with DECON_INTERRUPTED_NOTE, lists them, and clears banner note on dismiss', async () => {
    const materialId = 'mat-000000000303';
    seedProjectMaterial(materialId, '第一章 开局。\n\n第二章 转折。');
    const fingerprints = {
      materialContentHash: `sha256:${'b'.repeat(64)}`,
      derivedHash: `sha256:${'d'.repeat(64)}`,
    };
    const created = createDeconJob(
      { materialId, tier: 'coarse' },
      { readCurrentFingerprints: () => fingerprints },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const started = startDeconJob(created.job.jobId, {
      readCurrentFingerprints: () => fingerprints,
    });
    expect(started.ok).toBe(true);
    expect(getDeconJob(created.job.jobId)?.status).toBe('running');

    expect(reconcileOrphanDeconJobs()).toBe(1);
    const afterReconcile = getDeconJob(created.job.jobId);
    expect(afterReconcile?.status).toBe('paused');
    expect(afterReconcile?.error).toBe(DECON_INTERRUPTED_NOTE);

    // Author-paused jobs (error === null) must NOT appear in abnormal crash recovery list
    seedProjectMaterial('mat-000000000304', '手工暂停材料。');
    const created2 = createDeconJob(
      { materialId: 'mat-000000000304', tier: 'coarse' },
      { readCurrentFingerprints: () => fingerprints },
    );
    if (created2.ok) {
      startDeconJob(created2.job.jobId, { readCurrentFingerprints: () => fingerprints });
      transitionDeconJob(created2.job.jobId, 'pause');
    }

    const listed = listInterruptedDeconJobs(projectDir);
    expect(listed.map((i) => i.id)).toEqual([created.job.jobId]);
    expect(listed[0]).toMatchObject({
      kind: 'decon',
      id: created.job.jobId,
      projectPath: projectDir,
      status: 'interrupted',
      detail: DECON_INTERRUPTED_NOTE,
      resumable: true,
    });

    const dismissed = await recoverInterruptedDeconJobs({
      projectPath: projectDir,
      itemIds: [created.job.jobId],
      action: 'dismiss',
    });
    expect(dismissed.dismissedIds).toEqual([created.job.jobId]);
    expect(getDeconJob(created.job.jobId)?.status).toBe('paused');
    expect(getDeconJob(created.job.jobId)?.error).toBeNull();
    expect(listInterruptedDeconJobs(projectDir)).toHaveLength(0);
  });
});
