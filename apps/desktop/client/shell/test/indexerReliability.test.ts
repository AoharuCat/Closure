import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerModelResolutionPorts } from '@closure/shell-core/core/modelResolutionPort';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  VECTOR_SHARD_FILENAME_RE,
  flushPendingVectorShardDeletes,
} from '@closure/storage-engine/db/vectorStore';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';
import {
  closeVectorIntegration,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';

const TEST_HOME = vi.hoisted(
  () =>
    (process.env.TEMP ?? process.cwd()) +
    (process.platform === 'win32' ? '\\' : '/') +
    'test-tmp-indexer-reliability',
);
const PROJECT_DIR = path.join(TEST_HOME, 'reliability-book');
const VECTOR_DIR = path.join(TEST_HOME, 'vectors');

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { cancelPendingAssetCardsRetries, reindexAssetCards } from '../main/db/assetCardsIndexer';
import {
  cancelPendingSettingMdBackgroundWork,
  reindexSettingMd,
  scheduleSettingMdReverseLinkReindex,
  settingEntryId,
} from '../main/db/settingMdIndexer';
import { reconcileVectorPayloads, searchWriterVectors } from '../main/db/vectorIntegration';

let sqliteUsable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function listVectorShards(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => VECTOR_SHARD_FILENAME_RE.test(name));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
  intervalMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

async function cleanAll(): Promise<void> {
  cancelPendingAssetCardsRetries();
  cancelPendingSettingMdBackgroundWork();
  await closeVectorIntegration();
  closeDb();
  resetSqliteVecState();
  flushPendingVectorShardDeletes();
  rmBestEffort(TEST_HOME);
}

describe.skipIf(!sqliteUsable)('Indexer reliability & vector shard GC integration', () => {
  let projectId: string;

  beforeEach(async () => {
    await cleanAll();
    registerModelResolutionPorts({ resolveSummaryModel: () => null });
    mkdirSync(path.join(PROJECT_DIR, 'settings'), { recursive: true });
    mkdirSync(VECTOR_DIR, { recursive: true });
    allowPath(PROJECT_DIR);
    allowPath(VECTOR_DIR);

    const doc = createEmptyProjectDocument('Reliability Book');
    saveProject(PROJECT_DIR, doc);
    projectId = ensureProject({
      name: 'Reliability Book',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_DIR),
    }).projectId;
  });

  afterEach(async () => {
    await cleanAll();
  });

  afterAll(async () => {
    await cleanAll();
  });

  it('keeps vectors/ shard count bounded across 20 repeated asset_cards updates while preserving rollback shards (BUG-002)', async () => {
    installSyntheticVectorOwner(VECTOR_DIR);

    for (let i = 1; i <= 20; i += 1) {
      const doc = createEmptyProjectDocument('Reliability Book');
      doc.meta.version = i;
      doc.asset_cards = [
        {
          id: 'char-linye',
          type: 'character',
          name: '林夜',
          status: 'draft',
          summary: `第 ${i} 次迭代：旧港区刑侦顾问，擅长冷峻推理。`,
          tags: [],
          relationships: [],
          sourceRefs: [],
        },
      ];
      saveProject(PROJECT_DIR, doc);
      await reindexAssetCards(PROJECT_DIR, {
        sourceRetryDebounceMs: 25,
        reverseLinkDebounceMs: 25,
      });
      await reconcileVectorPayloads({ projectId });
    }

    const shardsAfter20 = listVectorShards(VECTOR_DIR);
    expect(shardsAfter20.length).toBeLessThanOrEqual(2);
    expect(shardsAfter20.length).toBeGreaterThanOrEqual(1);

    const hits = await searchWriterVectors('冷峻推理', 'entry', ['char-linye'], 3, {
      projectId,
    });
    expect(hits.map((h) => h.entryId)).toContain('char-linye');

    // Protect rollback_json IS NOT NULL rows: their physical shard must never be deleted.
    const activeRow = getDb()
      .prepare(
        "SELECT payload_key, binding_json FROM closure_vector_payload WHERE entry_id='char-linye' AND retired=0 LIMIT 1",
      )
      .get() as { payload_key: string; binding_json: string };
    getDb()
      .prepare(
        'UPDATE closure_vector_payload SET retired=1, rollback_json=\'{"retained":true}\' WHERE payload_key=?',
      )
      .run(activeRow.payload_key);

    await reconcileVectorPayloads({ projectId });
    expect(listVectorShards(VECTOR_DIR).length).toBeGreaterThanOrEqual(1);
    const preserved = getDb()
      .prepare('SELECT retired, rollback_json FROM closure_vector_payload WHERE payload_key=?')
      .get(activeRow.payload_key) as { retired: number; rollback_json: string } | undefined;
    expect(preserved?.retired).toBe(1);
    expect(preserved?.rollback_json).toBe('{"retained":true}');
  });

  it('auto-relinks previously unresolved setting_md linked_entities once asset_cards are created without looping (BUG-003a)', async () => {
    installSyntheticVectorOwner(VECTOR_DIR);
    const settingFile = path.join(PROJECT_DIR, 'settings', 'harbor-lore.md');
    writeFileSync(
      settingFile,
      [
        '---',
        'id: harbor-lore',
        'type: world',
        'linked_entities:',
        '  - 林夜',
        '---',
        '# 雾港旧档',
        '林夜曾在雾港钟楼调查失踪案。',
      ].join('\n'),
      'utf8',
    );

    // 1. Index setting_md BEFORE character card exists -> linked_entities unresolved, 0 edges.
    await reindexSettingMd(PROJECT_DIR, settingFile);
    const srcEntryId = settingEntryId(projectId, 'harbor-lore');
    const edgesBefore = getDb()
      .prepare(
        "SELECT tgt_entry_id FROM closure_relation WHERE project_id=? AND src_entry_id=? AND source='setting_link'",
      )
      .all(projectId, srcEntryId) as Array<{ tgt_entry_id: string }>;
    expect(edgesBefore).toEqual([]);

    // 2. Now create the referenced character card and index asset_cards -> triggers reverse re-link.
    const doc = createEmptyProjectDocument('Reliability Book');
    doc.meta.version = 2;
    doc.asset_cards = [
      {
        id: 'char-linye',
        type: 'character',
        name: '林夜',
        status: 'draft',
        summary: '雾港调查员',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ];
    saveProject(PROJECT_DIR, doc);
    await reindexAssetCards(PROJECT_DIR, {
      reverseLinkDebounceMs: 25,
      sourceRetryDebounceMs: 25,
    });

    const relinked = await waitForCondition(() => {
      const rows = getDb()
        .prepare(
          "SELECT tgt_entry_id FROM closure_relation WHERE project_id=? AND src_entry_id=? AND source='setting_link'",
        )
        .all(projectId, srcEntryId) as Array<{ tgt_entry_id: string }>;
      return rows.some((r) => r.tgt_entry_id === 'char-linye');
    });
    expect(relinked).toBe(true);

    const docWitness = getDb()
      .prepare('SELECT 1 FROM closure_setting_link_document WHERE project_id=? AND entry_id=?')
      .get(projectId, srcEntryId);
    expect(docWitness).toBeDefined();

    // 3. Adding an alias on an existing card changes cardSignature and triggers reverse re-link.
    const aliasSettingFile = path.join(PROJECT_DIR, 'settings', 'alias-lore.md');
    writeFileSync(
      aliasSettingFile,
      [
        '---',
        'id: alias-lore',
        'type: world',
        'linked_entities:',
        '  - 夜鹰',
        '  - 永久不存在的拼写错误',
        '---',
        '# 别名档案',
        '夜鹰曾留下一封密信。',
      ].join('\n'),
      'utf8',
    );
    await reindexSettingMd(PROJECT_DIR, aliasSettingFile);
    const aliasEntryId = settingEntryId(projectId, 'alias-lore');

    doc.meta.version = 3;
    doc.asset_cards = [
      {
        id: 'char-linye',
        type: 'character',
        name: '林夜',
        status: 'draft',
        summary: '雾港调查员',
        basics: { aliases: ['夜鹰'] },
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ];
    saveProject(PROJECT_DIR, doc);
    await reindexAssetCards(PROJECT_DIR, {
      reverseLinkDebounceMs: 25,
      sourceRetryDebounceMs: 25,
    });

    const aliasRelinked = await waitForCondition(() => {
      const rows = getDb()
        .prepare(
          "SELECT tgt_entry_id FROM closure_relation WHERE project_id=? AND src_entry_id=? AND source='setting_link'",
        )
        .all(projectId, aliasEntryId) as Array<{ tgt_entry_id: string }>;
      return rows.some((r) => r.tgt_entry_id === 'char-linye');
    });
    expect(aliasRelinked).toBe(true);

    // 4. Persistent typo'd unresolved ref must NOT clear lastReverseLinkCardSignature for unchanged cards.
    const sameCardSig = 'char-linye:林夜:夜鹰';
    expect(
      scheduleSettingMdReverseLinkReindex(PROJECT_DIR, {
        cardSignature: sameCardSig,
        debounceMs: 25,
      }),
    ).toBe(false);
  });

  it('recovers automatically via bounded debounced retry and resets retry quota on fresh calls (BUG-003b)', async () => {
    let remainingBumps = 3; // Exceeds MAX_ASSET_SOURCE_RETRIES (2) on the first burst!
    let version = 2;
    installSyntheticVectorOwner(VECTOR_DIR, {
      embed: async (texts) => {
        if (remainingBumps > 0) {
          remainingBumps -= 1;
          version += 1;
          const bumped = createEmptyProjectDocument('Reliability Book');
          bumped.meta.version = version;
          bumped.asset_cards = [
            {
              id: 'char-shenqing',
              type: 'character',
              name: '沈青',
              status: 'draft',
              summary: `并发版本推进第 ${version} 版设定卡内容。`,
              tags: [],
              relationships: [],
              sourceRefs: [],
            },
          ];
          saveProject(PROJECT_DIR, bumped);
        }
        return texts.map(() => {
          const vec = Array<number>(128).fill(0);
          vec[0] = 1;
          return vec;
        });
      },
    });

    const initial = createEmptyProjectDocument('Reliability Book');
    initial.meta.version = version;
    initial.asset_cards = [
      {
        id: 'char-shenqing',
        type: 'character',
        name: '沈青',
        status: 'draft',
        summary: '并发版本推进前的初版设定卡。',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ];
    saveProject(PROJECT_DIR, initial);

    // First burst hits 3 bumps (1 initial + 2 retries exhausted -> stops boundedly).
    const firstPass = await reindexAssetCards(PROJECT_DIR, {
      sourceRetryDebounceMs: 25,
      reverseLinkDebounceMs: 25,
    });
    expect(firstPass.reindexed).toBe(0);
    const exhausted = await waitForCondition(() => remainingBumps === 0, 1500);
    expect(exhausted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Now simulate a fresh save later in the same session with 1 bump: retry quota must be reset!
    remainingBumps = 1;
    const secondPass = await reindexAssetCards(PROJECT_DIR, {
      sourceRetryDebounceMs: 25,
      reverseLinkDebounceMs: 25,
    });
    expect(secondPass.reindexed).toBe(0);

    const recovered = await waitForCondition(() => {
      const row = getDb()
        .prepare(
          "SELECT body_text, content_hash FROM closure_entry WHERE project_id=? AND entry_id='char-shenqing'",
        )
        .get(projectId) as { body_text: string; content_hash: string | null } | undefined;
      return Boolean(
        row && row.content_hash !== null && row.body_text.includes(`并发版本推进第 ${version} 版`),
      );
    });
    expect(recovered).toBe(true);
  });
});
