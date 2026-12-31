import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GenerationCallRecord } from '@closure/model-protocols';
import { usageToLedgerTokenFields } from '@closure/model-protocols';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-llm-usage-ext',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
}));
vi.mock('@closure/storage-engine/graphRag/generationRepository', () => ({
  initSdkNwmGenerationSchema: () => {},
}));
vi.mock('../main/db/vectorIntegration', () => ({ initVectorProjection: () => {} }));
vi.mock('../main/ipc/toolHandlers/materialIngest', () => ({
  materialIdFor: () => {
    throw new Error('usage ext fixture unexpectedly contains project materials');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureLlmUsageLedgerExtendedColumns } from '@closure/storage-engine/db/llmUsageLedgerMigration';
import {
  clearLedger,
  insertUsageLog,
  recentUsageLogs,
  usageByChainSince,
  usageByChapterSince,
  usageByProjectSince,
} from '@closure/storage-engine/db/llmUsageLedgerRepository';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function clean() {
  closeDb();
  rmBestEffort(TEST_HOME);
}

const NOW = 1_785_000_000_000;

function rec(over: Partial<GenerationCallRecord> = {}): GenerationCallRecord {
  return {
    ts: NOW,
    protocol: 'anthropic-compatible',
    keyId: 'k1',
    modelId: 'claude-sonnet',
    stream: false,
    success: true,
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    latencyMs: 200,
    ...over,
  };
}

describe.skipIf(!sqliteUsable)('llmUsageLedgerExtensions (C2)', () => {
  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
    getDb();
  });
  afterAll(clean);

  it('ensureLlmUsageLedgerExtendedColumns is idempotent and creates expected indexes', () => {
    const db = getDb();
    const rerun = ensureLlmUsageLedgerExtendedColumns(db);
    expect(rerun.addedColumns).toEqual([]);

    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'closure_llm_log'",
      )
      .all() as Array<{ name: string }>;
    const names = new Set(indexes.map((i) => i.name));
    expect(names.has('idx_closure_llm_log_project_ts')).toBe(true);
    expect(names.has('idx_closure_llm_log_project_chapter_ts')).toBe(true);
  });

  it('usageToLedgerTokenFields conditionally emits cacheWriteTokens without fabricating absent fields', () => {
    expect(usageToLedgerTokenFields({ promptTokens: 10, cacheWriteTokens: 25 })).toEqual({
      inputTokens: 10,
      cacheWriteTokens: 25,
    });
    expect(usageToLedgerTokenFields({ promptTokens: 10 })).not.toHaveProperty('cacheWriteTokens');
  });

  it('round-trips extended columns via conditional spread and omits keys when absent', () => {
    clearLedger();
    insertUsageLog(
      rec({
        projectId: '10001',
        chapterId: 'ch-01',
        chainId: 'chain-alpha',
        attemptNumber: 1,
        cacheWriteTokens: 400,
        cacheStatus: 'reported',
        finishReason: 'stop',
      }),
    );
    insertUsageLog(rec({ projectId: '10001', chapterId: 'ch-02' }));

    const rows = recentUsageLogs(10);
    expect(rows).toHaveLength(2);
    const bare = rows[0]!;
    const full = rows[1]!;

    expect(full).toMatchObject({
      projectId: '10001',
      chapterId: 'ch-01',
      chainId: 'chain-alpha',
      attemptNumber: 1,
      cacheWriteTokens: 400,
      cacheStatus: 'reported',
      finishReason: 'stop',
    });
    expect(bare.projectId).toBe('10001');
    expect(bare.chapterId).toBe('ch-02');
    expect(bare).not.toHaveProperty('chainId');
    expect(bare).not.toHaveProperty('attemptNumber');
    expect(bare).not.toHaveProperty('cacheWriteTokens');
    expect(bare).not.toHaveProperty('cacheStatus');
    expect(bare).not.toHaveProperty('finishReason');
  });

  it('rejects invalid cache_status values via SQLite CHECK constraint (never-throws at sink)', () => {
    clearLedger();
    insertUsageLog(
      rec({
        projectId: '10001',
        // @ts-expect-error testing DB CHECK constraint enforcement
        cacheStatus: 'bogus',
      }),
    );
    expect(recentUsageLogs(10)).toEqual([]);
  });

  it('pushes down GROUP BY for usageByProjectSince, usageByChapterSince, and orders usageByChainSince', () => {
    clearLedger();
    insertUsageLog(
      rec({
        ts: NOW,
        projectId: 'p1',
        chapterId: 'ch-1',
        chainId: 'c1',
        attemptNumber: 2,
        inputTokens: 200,
        cacheWriteTokens: 50,
        totalTokens: 250,
      }),
    );
    insertUsageLog(
      rec({
        ts: NOW,
        projectId: 'p1',
        chapterId: 'ch-1',
        chainId: 'c1',
        attemptNumber: 1,
        success: false,
        inputTokens: 100,
        cacheWriteTokens: undefined,
        totalTokens: 100,
      }),
    );
    insertUsageLog(
      rec({
        ts: NOW,
        projectId: 'p1',
        chapterId: 'ch-2',
        inputTokens: 300,
        totalTokens: 300,
      }),
    );
    insertUsageLog(
      rec({
        ts: NOW,
        projectId: 'p2',
        chapterId: 'ch-1',
        inputTokens: 400,
        totalTokens: 400,
      }),
    );
    insertUsageLog(rec({ ts: NOW, inputTokens: 10, totalTokens: 10 })); // global NULL project
    insertUsageLog(rec({ ts: NOW - 10_000, projectId: 'p1', totalTokens: 9999 })); // out of window

    const byProject = usageByProjectSince(NOW - 1_000);
    expect(byProject.map((p) => p.projectId)).toEqual(['p1', 'p2', null]);
    const p1 = byProject.find((p) => p.projectId === 'p1')!;
    expect(p1.calls).toBe(3);
    expect(p1.failedCalls).toBe(1);
    expect(p1.cacheWriteTokens).toBe(50);
    expect(p1.totalTokens).toBe(650);
    const p2 = byProject.find((p) => p.projectId === 'p2')!;
    expect(p2.cacheWriteTokens).toBeNull(); // CR-18: all NULL stays NULL

    const byChapter = usageByChapterSince('p1', NOW - 1_000);
    expect(byChapter.map((c) => c.chapterId)).toEqual(['ch-1', 'ch-2']);
    expect(byChapter[0]!.calls).toBe(2);
    expect(byChapter[0]!.totalTokens).toBe(350);
    expect(byChapter[1]!.cacheWriteTokens).toBeNull();

    const chainRows = usageByChainSince('c1');
    expect(chainRows.map((r) => r.attemptNumber)).toEqual([1, 2]);
  });
});
