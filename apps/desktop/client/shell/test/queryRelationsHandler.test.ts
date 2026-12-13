import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  estimateTextTokens,
  type NativeReadContext,
  type RelationHit,
} from '@closure/shared-contracts';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

// vi.hoisted so mock factories (run before imports) can reference stubs (mirror queryStoryHandler.test.ts).
const { getProject, searchRelations, searchQualifiedWorldRelations, warn, openScope } = vi.hoisted(
  () => ({
    getProject: vi.fn(),
    searchRelations: vi.fn(),
    searchQualifiedWorldRelations: vi.fn(),
    warn: vi.fn(),
    openScope: vi.fn(),
  }),
);

// Mock the handler's only real dependencies. relationRetrieval + projectRepository replaced →
// transitive imports (getDb) never load → plain vitest, NO better-sqlite3 ABI concern, ZERO network.
vi.mock('../main/db/projectRepository', () => ({ getProject }));
vi.mock('../main/db/relationRetrieval', () => ({
  searchRelations,
  searchQualifiedWorldRelations,
  relationEntryAliases: () => new Map(),
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn }) }));

vi.mock('../main/db/narrativeReadQualification', () => ({
  NarrativeReadScope: { open: openScope },
}));
vi.mock('../main/db/index', () => ({
  getDb: () => ({
    prepare: () => ({ all: () => [], get: () => ({ bytes: 0 }) }),
    transaction: <T extends (...args: unknown[]) => unknown>(fn: T) =>
      Object.assign(fn, { deferred: fn }),
  }),
}));
vi.mock('../main/runtime/nativeChapterSourceReceipt', () => ({
  readNativeChapterProjectDocumentWithSha: () => ({
    doc: { asset_cards: [] },
    source: { bytes: Buffer.from('{}'), sha256: 'unit' },
  }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));

import {
  queryRelationsHandler,
  formatRelationHits,
} from '../main/ipc/toolHandlers/closureHandlers';

function makeHit(overrides: Partial<RelationHit> = {}): RelationHit {
  return {
    entryId: 'asset-B',
    projectId: 'p1',
    entryType: 'character',
    name: 'Scout',
    bodyText: "Scout is A's rival",
    relationType: 'rivalry',
    depth: 1,
    viaPath: ['asset-A', 'asset-B'],
    ...overrides,
  };
}

// Downstream handler fixture: the host has already qualified this context.
// Native proof and real SQLite qualification are exercised by retrievalNarrativeEvidence.test.ts.
function qualifiedContext(): NativeReadContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath: '/proj/alpha',
    sessionId: 's1',
    workId: 'w1',
    originalRequestId: 'req-1',
    targetEpisodeId: 'ep-a',
    episodeOutlines: [{ id: 'ep-a', index: 0 }],
    novelChapters: [{ id: 'ch-a', sort_order: 0 }],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: {
      source: 'workbench-answer',
      questionEntryId: '1',
      answerEntryId: '2',
      grantedAtMs: 1,
    },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  return built.context;
}

function ctx(params: Record<string, unknown>, projectDir = '/proj/alpha'): ToolHandlerContext {
  return {
    params,
    projectDir,
    sessionId: 's1',
    abort: new AbortController().signal,
    readContext: qualifiedContext(),
    validateReadContext: vi.fn(async () => undefined),
  };
}

/** 2026-10-22 read-context：searchRelations 返回形 {hits, diagnostics}（design §4）。 */
function mkResult(hits: RelationHit[]) {
  return {
    hits,
    diagnostics: {
      visited: hits.length + 1,
      edgesWalked: hits.length,
      truncated: false,
      orphanEntryIds: [] as string[],
      seedEligible: true,
    },
  };
}

describe('queryRelationsHandler (Story 6.4 D2)', () => {
  beforeEach(() => {
    getProject.mockReset();
    searchRelations.mockReset();
    searchQualifiedWorldRelations.mockReset();
    warn.mockReset();
    openScope
      .mockReset()
      .mockImplementation(async (projectId: string, host: ToolHandlerContext) => {
        if (!host.readContext || !host.validateReadContext)
          throw new Error('read-context-unavailable');
        host.abort.throwIfAborted();
        await host.validateReadContext();
        return {
          projectId,
          host,
          context: host.readContext,
          planning: true,
          prepareEntries: async () => ['asset-A', 'asset-B', 'asset-C'],
          revalidate: host.validateReadContext,
          diagnostics: { examined: 3, eligible: 3, exclusions: {} },
          proofs: new Map(
            ['asset-A', 'asset-B', 'asset-C'].map((entryId) => [
              entryId,
              { entryId, label: 'plan-mode', byteStatus: 'unverified' },
            ]),
          ),
        };
      });
  });

  it('refuses serialized context without the trusted host callback', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    const host = ctx({ seed_entry_id: 'asset-A' });
    delete host.validateReadContext;
    const result = await queryRelationsHandler(host);
    expect(result.metadata).toMatchObject({ ok: false, error: 'read-context-unavailable' });
    expect(searchRelations).not.toHaveBeenCalled();
  });

  it('registered + seed + hits → output carries names, metadata.count + hits', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    const hits = [
      makeHit(),
      makeHit({ entryId: 'asset-C', name: 'Mentor', relationType: 'mentor', depth: 2 }),
    ];
    searchRelations.mockReturnValue(mkResult(hits));

    const result = await queryRelationsHandler(ctx({ seed_entry_id: 'asset-A' }));

    expect(result.title).toContain('查找关联');
    expect(result.output).toContain('Scout');
    expect(result.output).toContain('Mentor');
    expect(result.metadata?.count).toBe(2);
    expect(result.metadata?.hits).toEqual(hits);
    // 2026-10-22 read-context：diagnostics 透出到 metadata（失败/截断/孤儿/seed 资格可辨）。
    expect(result.metadata?.diagnostics).toMatchObject({ seedEligible: true });
    // depth default 2, budget default 20 (relationQuerySchema clamp) when omitted.
    expect(searchRelations).toHaveBeenCalledOnce();
    expect(searchRelations).toHaveBeenCalledWith(
      'p1',
      'asset-A',
      expect.objectContaining({
        depth: 2,
        budget: 20,
        relationType: undefined,
        visibility: undefined,
      }),
    );
  });

  it('unregistered project → friendly message, count 0, no traversal', async () => {
    getProject.mockReturnValue(undefined);
    const result = await queryRelationsHandler(ctx({ seed_entry_id: 'asset-A' }));
    expect(result.metadata?.count).toBe(0);
    expect(result.metadata).toMatchObject({ ok: false, error: 'project-not-registered' });
    expect(searchRelations).not.toHaveBeenCalled();
  });

  it('invalid params (missing seed_entry_id) → friendly message, count 0', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    const result = await queryRelationsHandler(ctx({}));
    expect(result.metadata?.count).toBe(0);
    expect(searchRelations).not.toHaveBeenCalled();
  });

  it('searchRelations throws → explicit unavailable (never rejects, mirror "never throws")', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    searchRelations.mockImplementation(() => {
      throw new Error('cte boom');
    });
    const result = await queryRelationsHandler(ctx({ seed_entry_id: 'asset-A' }));
    expect(result.metadata?.count).toBe(0);
    expect(result.metadata).toMatchObject({ ok: false, error: 'cte boom' });
  });

  it('seed 不合格（seedEligible=false，非失败）→ seed 注记 + diagnostics 透出', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    searchRelations.mockReturnValue({
      hits: [],
      diagnostics: {
        visited: 0,
        edgesWalked: 0,
        truncated: false,
        orphanEntryIds: [],
        seedEligible: false,
      },
    });
    const result = await queryRelationsHandler(ctx({ seed_entry_id: 'asset-stale' }));
    expect(result.metadata?.count).toBe(0);
    expect(result.output).toContain('未找到');
    expect(result.metadata?.ok).toBe(true);
    expect(result.metadata?.diagnostics).toMatchObject({ seedEligible: false });
  });

  it('empty hits → "未找到" message', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    searchRelations.mockReturnValue(mkResult([]));
    const result = await queryRelationsHandler(ctx({ seed_entry_id: 'asset-A' }));
    expect(result.output).toContain('未找到');
  });

  it('depth/budget clamped (out-of-range → [1,5]/[1,100])', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    searchRelations.mockReturnValue(mkResult([]));
    await queryRelationsHandler(ctx({ seed_entry_id: 'asset-A', depth: 99, budget: 9999 }));
    expect(searchRelations).toHaveBeenCalledWith(
      'p1',
      'asset-A',
      expect.objectContaining({
        depth: 5,
        budget: 100,
        relationType: undefined,
        visibility: undefined,
      }),
    );
  });

  it('relation_type + visibility 透传', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    searchRelations.mockReturnValue(mkResult([]));
    await queryRelationsHandler(
      ctx({ seed_entry_id: 'asset-A', relation_type: 'rivalry', visibility: 'secret' }),
    );
    expect(searchRelations).toHaveBeenCalledWith(
      'p1',
      'asset-A',
      expect.objectContaining({
        depth: 2,
        budget: 20,
        relationType: 'rivalry',
        visibility: 'secret',
      }),
    );
  });

  it.each([{ relation_type: 'ally' }, { visibility: 'public' }])(
    'refuses unsupported bounded source-graph filters before graph dispatch: %s',
    async (filter) => {
      getProject.mockReturnValue({ projectId: 'p1' });
      const scope = await openScope('p1', ctx({}));
      openScope.mockResolvedValue({ ...scope, planning: false });
      const result = await queryRelationsHandler(ctx({ seed_entry_id: 'asset-A', ...filter }));
      expect(result.metadata).toMatchObject({
        ok: false,
        error: 'unsupported-source-graph-filter:relation_type/visibility-require-author-plan',
      });
      expect(searchRelations).not.toHaveBeenCalled();
      expect(searchQualifiedWorldRelations).not.toHaveBeenCalled();
    },
  );

  it('bounds the planning relation envelope while retaining useful positives and reporting omissions', async () => {
    getProject.mockReturnValue({ projectId: 'p1' });
    const hits = Array.from({ length: 5 }, (_, i) =>
      makeHit({
        entryId: `asset-${i}`,
        name: `Related ${i}`,
        bodyText: 'source evidence '.repeat(20),
      }),
    );
    searchRelations.mockReturnValue(mkResult(hits));
    const result = await queryRelationsHandler(
      ctx({ seed_entry_id: 'asset-A', total_tokens: 900, output_reserve: 64 }),
    );
    expect(result.metadata?.ok).toBe(true);
    expect(Number(result.metadata?.count)).toBeGreaterThan(0);
    expect(Number(result.metadata?.count)).toBeLessThan(hits.length);
    expect(result.metadata?.completeness).toBe('partial');
    expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(836);
  });

  it('formatRelationHits：空 → 未找到；非空 → name + relation/hop footer', () => {
    expect(formatRelationHits([])).toContain('未找到');
    const out = formatRelationHits([makeHit()]);
    expect(out).toContain('Scout');
    expect(out).toContain('rivalry');
    expect(out).toContain('hop=1');
  });
});
