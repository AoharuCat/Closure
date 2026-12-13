import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  type NativeReadContext,
  type EntryHit,
} from '@closure/shared-contracts';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

// Qualified handler splice regression. Selected short previews preserve score/provenance
// fields, while long bodies and arrays may be copied to enforce the shared evidence budget.
// This mocks only the already-qualified downstream scope; it does not prove native trust.
const { getProject, searchClosure, warn, openScope } = vi.hoisted(() => ({
  getProject: vi.fn(),
  searchClosure: vi.fn(),
  warn: vi.fn(),
  openScope: vi.fn(),
}));

vi.mock('../main/db/projectRepository', () => ({ getProject }));
vi.mock('../main/db/closureRetrieval', () => ({ searchClosure }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn }) }));

vi.mock('../main/db/narrativeReadQualification', () => ({
  NarrativeReadScope: { open: openScope },
}));
vi.mock('../main/db/index', () => ({ getDb: () => ({ prepare: () => ({ all: () => [] }) }) }));
vi.mock('../main/runtime/nativeChapterSourceReceipt', () => ({
  readNativeChapterProjectDocumentWithSha: () => ({ doc: { asset_cards: [] } }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));

import { queryStoryHandler } from '../main/ipc/toolHandlers/closureHandlers';

/** A fully-populated EntryHit (every field set) for shape-integrity assertions. */
function fullHit(overrides: Partial<EntryHit> = {}): EntryHit {
  return {
    entryId: 'asset-A',
    projectId: 'p1',
    entryType: 'character',
    sourceKind: 'asset_card',
    name: '德克萨斯游侠',
    bodyText: '德克萨斯游侠\n沉默的德州猎人擅长追踪遗迹目标',
    visibility: 'known',
    score: 0.0328,
    ftsRank: -2.5,
    vecDistance: 0.001,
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

describe('VS1 e2e splice regression (AC6) - EntryHit shape flows through the handler', () => {
  beforeEach(() => {
    getProject.mockReset();
    searchClosure.mockReset();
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
          effectiveRatingTrack: {
            track: 'all_ages',
            allowAdult: false,
            ratingScope: 'general',
            source: 'fail_closed',
          },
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

    getProject.mockReturnValue({ projectId: 'p1' });
  });

  it('a qualified vector hit preserves its score metadata and renders its source domain', async () => {
    const hit = fullHit({ vecDistance: 0.001, score: 0.0328 });
    searchClosure.mockResolvedValue([hit]);

    const result = await queryStoryHandler(ctx({ query: '德州猎人' }));

    // The hit name + type are rendered.
    expect(result.output).toContain('## 德克萨斯游侠');
    // The vecDistance flowed searchClosure -> handler -> formatHitsForLlm -> output.
    expect((result.metadata?.hits as EntryHit[])[0]).toMatchObject({
      score: 0.0328,
      vecDistance: 0.001,
    });
    expect(result.output).toContain('author-plan-reference');
  });

  it('a qualified FTS-only hit keeps the vector score absent', async () => {
    // Offline degradation path: vecDistance undefined -> the formatter must NOT
    // emit `vec=`. This is the splice contract for the FTS-only arm.
    const hit = fullHit({ vecDistance: undefined, ftsRank: -1.2, score: 0.0164 });
    searchClosure.mockResolvedValue([hit]);

    const result = await queryStoryHandler(ctx({ query: '德州猎人' }));

    expect(result.output).toContain('## 德克萨斯游侠');
    expect((result.metadata?.hits as EntryHit[])[0]).toMatchObject({
      score: 0.0164,
      ftsRank: -1.2,
    });
    expect((result.metadata?.hits as EntryHit[])[0].vecDistance).toBeUndefined();
    expect(result.output).not.toContain('vec=');
  });

  it('selected short previews preserve EntryHit fields without promising array identity', async () => {
    // These short selected previews preserve all EntryHit fields. A downstream consumer reading
    // metadata.hits[0].ftsRank / .visibility / .sourceKind / .bodyText / .score
    // must see exactly what searchClosure returned.
    const hits: EntryHit[] = [
      fullHit(),
      fullHit({
        entryId: 'asset-B',
        name: '古地图之厅',
        entryType: 'location',
        score: 0.0164,
        vecDistance: 1.0,
      }),
    ];
    searchClosure.mockResolvedValue(hits);

    const result = await queryStoryHandler(ctx({ query: '德州猎人' }));

    // Budgeted previews are copied; source identity and scores survive.
    expect(result.metadata?.hits).not.toBe(hits);
    expect(result.metadata?.count).toBe(2);
    // Full shape preserved on every hit - deep equality against the input.
    expect(result.metadata?.hits).toEqual(hits);
    // Spot-check the optional + rarely-rendered fields survive the splice
    // (these are NOT in the formatted Markdown - only in metadata.hits).
    // metadata is Record<string, unknown>, so narrow before indexing.
    const mdHits = result.metadata?.hits as EntryHit[];
    expect(mdHits[0]).toMatchObject({
      entryId: 'asset-A',
      projectId: 'p1',
      entryType: 'character',
      sourceKind: 'asset_card',
      visibility: 'known',
      ftsRank: -2.5,
      vecDistance: 0.001,
      score: 0.0328,
    });
  });
});
