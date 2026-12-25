import path from 'node:path';
import { rmBestEffort } from './rmBestEffort';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => `${process.env.TEMP ?? process.cwd()}/f5-lexical-${process.pid}-${Date.now()}`,
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const overridden = { ...actual, homedir: () => TEST_HOME };
  return { ...overridden, default: overridden };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/db/vectorIntegration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/vectorIntegration')>();
  const { createSyntheticVectorIntegrationOverrides } = await import(
    './helpers/syntheticRetrievalVectorMock'
  );
  return { ...actual, ...createSyntheticVectorIntegrationOverrides() };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import { searchClosure } from '../main/db/closureRetrieval';
import { resolveRetrievalNames } from '@closure/storage-engine/db/retrievalIdentity';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const projectId = '00001';
const otherProjectId = '00002';
const offline = { resolveModel: () => null, resolveRerankModel: () => null };
const rerankModel: ResolvedModel = {
  keyId: 'fixture',
  modelId: 'fixture-reranker',
  protocol: 'openai-compatible',
  baseUrl: 'http://localhost:0',
  apiKey: 'fixture',
  capability: 'rerank',
};

function seedEntry(entryId: string, owner: string, body: string): void {
  const db = getDb();
  const projectPath = path.join(TEST_HOME, owner);
  const assetValue = JSON.stringify({
    asset_name: 'Fixture',
    summary: null,
    asset_type: 'document',
  });
  db.prepare(`INSERT OR IGNORE INTO projects
    (project_id, project_name, project_type, local_fingerprint, project_path)
    VALUES (?, ?, 'novel', ?, ?)`).run(owner, owner, owner, projectPath);
  db.prepare(`INSERT OR IGNORE INTO project_assets
    (asset_id, project_id, asset_type, asset_name, asset_status, summary)
    VALUES ('fixture-source', ?, 'document', 'Fixture', 'active', NULL)`).run(owner);
  const sourceProof = JSON.stringify({
    work: { namespace: 'project', registryId: owner },
    projectPath,
    refs: [],
    derived: [],
    original: {
      kind: 'asset',
      projectId: owner,
      id: 'fixture-source',
      value: assetValue,
    },
  });
  db.prepare(`INSERT INTO closure_entry
    (entry_id, project_id, entry_type, source_kind, name, body_text, status, visibility,
     source_proof_json)
    VALUES (?, ?, 'character', 'project_yaml', ?, ?, 'active', 'known', ?)`).run(
    entryId,
    owner,
    entryId,
    body,
    sourceProof,
  );
}

function clean(): void {
  closeDb();
  rmBestEffort(TEST_HOME);
}

beforeEach(clean);
afterAll(clean);

describe('bounded simplified/traditional lexical variants', () => {
  it('keeps the original first, adds real OpenCC conversions, preserves registered aliases and bounds work', () => {
    const identities = [
      {
        entryId: `${projectId}:language`,
        name: '汉语语言',
        aliases: ['古语', '华语'],
      },
    ];
    const lexical = resolveRetrievalNames('汉语语言', identities);

    expect(lexical.originalQuery).toBe('汉语语言');
    expect(lexical.variants[0]).toBe('汉语语言');
    expect(lexical.variants).toContain('漢語語言');
    expect(lexical.variants).toContain('古语');
    expect(lexical.entryIds).toEqual([`${projectId}:language`]);
    expect(lexical.variants.length).toBeLessThanOrEqual(8);
    expect(new Set(lexical.variants).size).toBe(lexical.variants.length);

    const alias = resolveRetrievalNames('古语', identities);
    expect(alias.variants[0]).toBe('古语');
    expect(alias.variants).toContain('古語');
    expect(alias.entryIds).toEqual([`${projectId}:language`]);

    const oversized = '汉'.repeat(8193);
    const bounded = resolveRetrievalNames(oversized, []);
    expect(bounded).toMatchObject({
      originalQuery: oversized,
      variants: [oversized],
      entryIds: [],
      truncated: true,
    });
  });

  it.skipIf(!sqliteUsable)(
    'drives the real FTS consumer in both directions, keeps project scope and reranks with the original query',
    async () => {
      const traditionalId = `${projectId}:traditional`;
      const simplifiedId = `${projectId}:simplified`;
      seedEntry(traditionalId, projectId, '人物留下漢語語言與旧稿线索。');
      seedEntry(simplifiedId, projectId, '人物留下汉语语言与新稿线索。');
      seedEntry(`${otherProjectId}:foreign`, otherProjectId, '人物留下汉语语言与别的作品。');

      const simplifiedLexical = resolveRetrievalNames('汉语语言', [
        {
          entryId: simplifiedId,
          name: '汉语语言',
        },
      ]);
      expect(simplifiedLexical.variants).toContain('漢語語言');
      const rerank = vi.fn(async (_model: ResolvedModel, _query: string, docs: string[]) =>
        docs.map(() => 0.5),
      );
      const simplifiedHits = await searchClosure(
        projectId,
        '汉语语言',
        { k: 10, lexicalQueries: simplifiedLexical.variants },
        {
          resolveModel: () => null,
          resolveRerankModel: () => rerankModel,
          rerank,
        },
      );

      expect(simplifiedHits.map((hit) => hit.entryId).sort()).toEqual(
        [simplifiedId, traditionalId].sort(),
      );
      expect(simplifiedHits.every((hit) => hit.projectId === projectId)).toBe(true);
      expect(rerank.mock.calls[0]?.[1]).toBe('汉语语言');

      const traditionalLexical = resolveRetrievalNames('漢語語言', []);
      expect(traditionalLexical.variants).toContain('汉语语言');
      const traditionalHits = await searchClosure(
        projectId,
        '漢語語言',
        { k: 10, lexicalQueries: traditionalLexical.variants },
        offline,
      );
      expect(traditionalHits.map((hit) => hit.entryId).sort()).toEqual(
        [simplifiedId, traditionalId].sort(),
      );
      expect(new Set(traditionalHits.map((hit) => hit.entryId)).size).toBe(traditionalHits.length);
    },
  );

  it.skipIf(!sqliteUsable)(
    'keeps mixed-language matching and returns a true no-match instead of widening source scope',
    async () => {
      const mixedId = `${projectId}:mixed`;
      seedEntry(mixedId, projectId, 'Closure 漢語語言 手记。');
      seedEntry(`${otherProjectId}:foreign`, otherProjectId, 'Closure 汉语语言 外部作品。');

      const mixedLexical = resolveRetrievalNames('Closure 汉语语言', []);
      expect(mixedLexical.variants).toContain('Closure 漢語語言');
      const mixed = await searchClosure(
        projectId,
        'Closure 汉语语言',
        { k: 10, lexicalQueries: mixedLexical.variants },
        offline,
      );
      expect(mixed.map((hit) => hit.entryId)).toEqual([mixedId]);

      const missingLexical = resolveRetrievalNames('不存在项目 不存在词', []);
      const missing = await searchClosure(
        projectId,
        '不存在项目 不存在词',
        { k: 10, lexicalQueries: missingLexical.variants },
        offline,
      );
      expect(missing).toEqual([]);
    },
  );
});
