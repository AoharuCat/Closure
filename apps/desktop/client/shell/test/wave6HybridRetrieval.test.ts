import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  assetCardsSchema,
  buildNativeReadContext,
  chapterStateSummarySchema,
  nativeReadContextSchema,
  projectDocumentSchema,
  type NativeReadContext,
  type ResolvedModel,
  type SdkNwmOperationResult,
} from '@closure/shared-contracts';

import { setTaskSlotResolver } from '@closure/desktop-agent';
import type {
  ModelRef,
  PiNativeChildInput,
  PiNativeOperationRef,
  ResearchBrief,
} from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '../main/runtime/piDurable/factory';

const fixture = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
const occurrenceControls = vi.hoisted(() => ({
  occurrence: undefined as
    | undefined
    | {
        toolId: string;
        paramsHash: string;
        operation: PiNativeOperationRef;
        assertCurrent(): Promise<void>;
      },
}));
const observedRuntime = vi.hoisted(() => ({
  runtime: undefined as ClosurePiDurableRuntime | undefined,
}));
const streamHook = vi.hoisted(() => ({
  fn: undefined as undefined | ((payload: unknown) => Promise<Record<string, unknown>>),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'owned',
        name: 'Owned',
        protocol: 'openai-compatible',
        baseUrl: 'http://owned.invalid',
        apiKey: 'offline',
        enabled: true,
        models: [
          { id: 'bounded', name: 'Bounded', enabled: true, capability: 'text' },
          { id: 'remote-embed', name: 'Remote Embed', enabled: true, capability: 'embedding' },
        ],
      },
    ],
  }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (ref: ModelRef) => {
    const resolvedRef = ref.keyId === 'default' ? { keyId: 'owned', modelId: 'bounded' } : ref;
    return {
      ...resolvedRef,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: resolvedRef.modelId === 'remote-embed' ? 'embedding' : 'text',
    };
  },
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  handleGenerateText: () => {
    throw new Error('unexpected provider');
  },
  handleGenerateTextStream: (payload: unknown) => {
    if (streamHook.fn) return streamHook.fn(payload);
    throw new Error('unexpected provider');
  },
}));
vi.mock('../main/runtime/piDurable/nativeOperationTool', async (original) => {
  const actual = await original<typeof import('../main/runtime/piDurable/nativeOperationTool')>();
  return {
    ...actual,
    currentNativeToolOccurrence: () =>
      occurrenceControls.occurrence ?? actual.currentNativeToolOccurrence(),
  };
});
vi.mock('../main/runtime/piDurable/factory', async (original) => {
  const actual = await original<typeof import('../main/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime(options);
      observedRuntime.runtime = runtime;
      return runtime;
    },
  };
});
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { allowPath } from '../main/ipc/pathGuard';
import { closeDb, getDb } from '../main/db';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { reindexSettingMd } from '../main/db/settingMdIndexer';
import { upsertChapterSummary } from '../main/db/worldStateRepository';
import { reindexChapterSummaryEntry } from '../main/db/chapterSummaryIndexer';
import { upsertEpisodeMentions } from '../main/db/mentionLedgerRepository';
import {
  computeChapterGateFromReadContext,
  queryStoryHandler,
} from '../main/ipc/toolHandlers/closureHandlers';
import { queryChapterSummaryHandler } from '../main/ipc/toolHandlers/worldStateHandlers';
import {
  catalogEntriesHandler,
  getEntryHandler,
  queryMentionsHandler,
} from '../main/ipc/toolHandlers/catalogHandlers';
import {
  queryArcHandler,
  queryArcSummaryHandler,
} from '../main/ipc/toolHandlers/arcLedgerHandlers';
import { queryPromiseHandler } from '../main/ipc/toolHandlers/promiseLedgerHandlers';
import { readFileHandler } from '../main/ipc/toolHandlers/fileHandlers';
import {
  ALLOWED_CHAPTER_IDS_MAX,
  buildLexicalQueryPlan,
  searchClosure,
} from '../main/db/closureRetrieval';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { insertCraftCard, reviewCraftCard } from '../main/db/closureCraftCardRepository';
import {
  currentRetrievalQuerySession,
  withRetrievalQuerySession,
} from '../main/db/retrievalQuerySession';
import { LocalRerankerProvider } from '../main/model/localReranker/provider';
import { createLocalResources } from '../main/runtime/localResources';
import { SdkNwmGenerations } from '../main/graphRag/generation';
import { retrieveSdkNwmEvidence } from '../main/graphRag/retrieval';
import { captureSdkNwmProjectBasis } from '../main/graphRag/nativeAuthorityBasis';
import { scheduleBestEffortSdkNwmPostWriteRefresh } from '../main/graphRag/applicationProduction';
import { createRemoteEmbeddingProvider } from '../main/model/remoteEmbeddingProvider';
import { queryNovelTemporalContext } from '../main/runtime/deepInquiry/novelContextTools';
import { observeSourceLive, resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import { readNativeOperationCapture } from '../main/runtime/piDurable/nativeOperation';
import { ARCHIVE_QUERY_TOOLS } from '../../../agent/src/nodes/research-archive-dependencies';
import {
  FACADE_COMPOSITE_ARCHIVE_RECIPE,
  NativeResearchManifestCapture,
  isArchiveProofExpectedForFacadeCall,
  linkResearchArchiveFacadeResult,
  readNativeResearchManifest,
  withDelegatedReadChaptersOccurrence,
} from '../main/runtime/piDurable/nativeResearchManifest';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  closeDialogueHostsForProject,
  nativeDialoguePorts,
  withSdkNwmQueryAuthorityForProject,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import { captureNativeAuthorOperation } from '../main/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import { createNativeChapterSourceValidator } from '../main/runtime/nativeChapterSourceReceipt';
import { withNativeReadonlySnapshot } from '../main/runtime/piDurable/nativeReadonlySnapshot';
import { canonicalJsonHash } from '../main/runtime/storeRuntimeCore';
import {
  installVectorIntegration,
  retireVectorIntegration,
  type VectorIntegrationOwner,
} from '../main/db/vectorIntegration';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const tempDirs: string[] = [];
function makeHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wave6-hybrid-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeDb();
  resetSqliteVecState();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows temp files.
    }
  }
});

describe('Wave 6 Step 1: 7 retrieval deadlocks + SDK GraphRAG NWM + Rerank/FTS5/LCM', () => {
  let projectDir: string;
  let projectId: string;
  let doc: ReturnType<typeof projectDocumentSchema.parse>;

  beforeEach(async () => {
    fixture.home = makeHome();
    mkdirSync(path.join(fixture.home, '.orison', 'data'), { recursive: true });
    projectDir = path.join(fixture.home, 'work');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    mkdirSync(path.join(projectDir, 'notes'), { recursive: true });

    doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Wave 6 Novel', 'novel'),
      episode_outlines: [
        { id: 'ep-1', index: 1, title: '第一章' },
        { id: 'ep-2', index: 2, title: '第二章' },
        { id: 'ep-3', index: 3, title: '第三章（未来）' },
      ],
      novel: {
        chapters: ['ch-1', 'ch-2', 'ch-3'].map((id, i) => ({
          id,
          title: `Chapter ${i + 1}`,
          sort_order: i,
          sections: [{ id: `sec-${i}`, sort_order: 0, content_file: `chapters/${id}.md` }],
        })),
      },
      asset_cards: assetCardsSchema.parse([
        {
          id: 'card-lin',
          type: 'character',
          name: '林青',
          identity: { aliases: ['阿青'] },
          summary: '守桥弟子，携带残剑。',
        },
        {
          id: 'card-secret-future',
          type: 'character',
          name: '幕后黑手',
          firstAppearance: 'ep-3',
          authorProfile: { domain: 'planned' },
          summary: '第三章才揭示的未来反派 SECRET_FUTURE_CARD。',
        },
      ]),
      promise_registry: {
        promises: [
          { id: 'prom-early', title: '青铜钥匙之约', summary: '第一章埋下' },
          { id: 'prom-future', title: 'FUTURE_PROMISE_ONLY', summary: '第三章才出现' },
        ],
        beats: [
          {
            id: 'beat-p1',
            promiseId: 'prom-early',
            sceneRef: 's1',
            episodeId: 'ep-1',
            kind: 'plant',
          },
          {
            id: 'beat-p3',
            promiseId: 'prom-future',
            sceneRef: 's3',
            episodeId: 'ep-3',
            kind: 'plant',
          },
        ],
        version: 1,
      },
      arc_registry: {
        beats: [
          {
            id: 'arc-b1',
            episodeId: 'ep-1',
            episodeIndex: 1,
            arcRef: '主线弧',
            arcKind: 'line',
            action: 'advance',
          },
          {
            id: 'arc-b3',
            episodeId: 'ep-3',
            episodeIndex: 3,
            arcRef: 'FUTURE_ARC_BEAT',
            arcKind: 'line',
            action: 'advance',
          },
        ],
        version: 1,
      },
    });
    allowPath(projectDir);
    saveProject(projectDir, doc);

    writeFileSync(
      path.join(projectDir, 'chapters/ch-1.md'),
      '林青握着古剑走过石桥，青铜 密钥藏在石缝中。',
    );
    writeFileSync(
      path.join(projectDir, 'chapters/ch-2.md'),
      '目标预编辑底稿内容，阿青站在钟楼下等待。',
    );
    writeFileSync(path.join(projectDir, 'chapters/ch-3.md'), 'FUTURE_CHAPTER_SECRET 终章大反转。');
    writeFileSync(
      path.join(projectDir, 'settings/lore.md'),
      '---\nid: bridge-lore\ntype: world\nsummary: 石桥禁制\n---\n石桥千年古剑禁制，非掌门令不可开启。',
    );
    writeFileSync(
      path.join(projectDir, 'notes/unapproved.md'),
      'UNAPPROVED_NOTE_SECRET 散记草稿。',
    );

    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });
    projectId = getProject(path.resolve(projectDir))!.projectId;

    await reindexChapter(projectId, projectDir, 'ch-1', { resolveModel: () => null });
    await reindexChapter(projectId, projectDir, 'ch-2', { resolveModel: () => null });
    await reindexChapter(projectId, projectDir, 'ch-3', { resolveModel: () => null });
    await reindexAssetCards(projectDir);
    await reindexSettingMd(projectDir, path.join(projectDir, 'settings/lore.md'), {
      resolveModel: () => null,
      resolveSummaryModel: () => null,
    });

    const obs1 = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'chapter-file',
      sourceId: 'ch-1',
    });
    const obsDoc = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    if (!obs1.ok || !obsDoc.ok) throw new Error('source observation failed');

    // Summary 1 intentionally depends on project.yaml and has no storyTimeEnd (actual/unknown regime).
    const sum1 = chapterStateSummarySchema.parse({
      episodeId: 'ep-1',
      episodeIndex: 1,
      storyTimeStart: null,
      storyTimeEnd: null,
      synopsis: '第一章核心摘要：林青在石桥取得青铜密钥。',
    });
    upsertChapterSummary(projectId, {
      episodeId: 'ep-1',
      episodeIndex: 1,
      storyTimeEnd: null,
      summary: sum1,
      tokenEstimate: 30,
      truncated: false,
      patchRowidHigh: 0,
      basis: { sourceRefs: [obs1.observation.ref, obsDoc.observation.ref] },
    });
    await reindexChapterSummaryEntry(projectId, projectDir, 'ep-1', { resolveModel: () => null });
    // Re-index ch-1 so its index_text matches updated synopsis.
    await reindexChapter(projectId, projectDir, 'ch-1', { resolveModel: () => null });

    upsertEpisodeMentions(projectId, 'ep-1', [
      {
        entryId: 'card-lin',
        presence: 'present',
        declared: 1,
        presenceShot: 0,
        coarseHit: 1,
        planLinked: 0,
        coarseCount: 3,
        stateChanged: 0,
        source: 'full',
      },
    ]);
    upsertEpisodeMentions(projectId, 'ep-3', [
      {
        entryId: 'card-lin',
        presence: 'present',
        declared: 1,
        presenceShot: 0,
        coarseHit: 1,
        planLinked: 0,
        coarseCount: 99,
        stateChanged: 0,
        source: 'full',
      },
    ]);

    const db = getDb();
    db.prepare(
      `INSERT INTO closure_arc_summary (project_id,arc_ref,arc_kind,audit_kind,from_episode_index,to_episode_index,result,token_estimate)
       VALUES (?,'主线弧','line','stagnation',1,1,?,10)`,
    ).run(projectId, JSON.stringify({ findings: [] }));
    db.prepare(
      `INSERT INTO closure_arc_summary (project_id,arc_ref,arc_kind,audit_kind,from_episode_index,to_episode_index,result,token_estimate)
       VALUES (?,'未来弧','line','stagnation',1,3,?,10)`,
    ).run(projectId, JSON.stringify({ findings: [] }));
  });

  function ctxFor(
    pov: 'author' | 'reader' | 'character',
    hBoundary: 'target-chapter' | 'whole-book-author-plan' = 'target-chapter',
    params: Record<string, unknown> = {},
    targetEpisodeId = 'ep-2',
  ): ToolHandlerContext {
    const built = buildNativeReadContext({
      selection: {
        version: 1,
        hBoundary,
        pov,
        ...(pov === 'character' ? { characterSubjectId: 'card-lin' } : {}),
      },
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 'wave6-sess',
      originalRequestId: 'wave6-req',
      targetEpisodeId,
      episodeOutlines: doc.episode_outlines,
      novelChapters: doc.novel!.chapters,
      characterCardIds: ['card-lin'],
      characterSubjects: [{ cardId: 'card-lin', subjectId: 'card-lin' }],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'wave6-fixture' },
      hash,
    });
    if (!built.ok) throw new Error(built.reason);
    return {
      projectDir,
      sessionId: 'wave6-sess',
      params,
      abort: new AbortController().signal,
      readContext: built.context,
      validateReadContext: async () => undefined,
    };
  }

  it('Deadlocks ① & ④: bounded author exposes non-future cards/aliases/setting_md & chapter prose without synopsis drop; reader/character strictly blocked', async () => {
    // 1. query_story for bounded author finds asset card by alias ("阿青"), approved setting_md ("禁制"), and prior + preEdit chapter chunks.
    const aliasHit = await queryStoryHandler(
      ctxFor('author', 'target-chapter', {
        query: '阿青',
        total_tokens: 8192,
        output_reserve: 128,
      }),
    );
    expect(aliasHit.metadata?.ok).toBe(true);
    expect(aliasHit.output).toContain('林青');
    expect(aliasHit.output).not.toContain('SECRET_FUTURE_CARD');
    expect(aliasHit.output).not.toContain('FUTURE_CHAPTER_SECRET');

    const settingHit = await queryStoryHandler(
      ctxFor('author', 'target-chapter', {
        query: '禁制',
        total_tokens: 8192,
        output_reserve: 128,
      }),
    );
    expect(settingHit.metadata?.ok).toBe(true);
    expect(settingHit.output).toContain('bridge-lore');

    // Prior chapter chunk stays eligible even though ch-1 summary depends on project.yaml; targetPreEdit chunk stays eligible.
    const ch1Hit = await queryStoryHandler(
      ctxFor('author', 'target-chapter', {
        query: '石桥',
        total_tokens: 8192,
        output_reserve: 128,
      }),
    );
    expect(ch1Hit.output).toContain('ch-1');
    const preEditHit = await queryStoryHandler(
      ctxFor('author', 'target-chapter', {
        query: '钟楼',
        total_tokens: 8192,
        output_reserve: 128,
      }),
    );
    expect(preEditHit.output).toContain('ch-2');

    // Future-exclusive planned card must stay hidden in bounded author mode.
    const futureCardHit = await queryStoryHandler(
      ctxFor('author', 'target-chapter', {
        query: 'SECRET_FUTURE_CARD',
        total_tokens: 8192,
        output_reserve: 128,
      }),
    );
    expect(futureCardHit.output).not.toContain('SECRET_FUTURE_CARD');

    // Reader POV stays strictly blocked from setting_md, setting_card, future chapters, and unqualified synopsis chapters.
    const readerSetting = await queryStoryHandler(
      ctxFor('reader', 'target-chapter', {
        query: '禁制',
        total_tokens: 8192,
        output_reserve: 128,
      }),
    );
    expect(readerSetting.output).not.toContain('石桥千年古剑禁制');
    const readerFuture = await queryStoryHandler(
      ctxFor('reader', 'target-chapter', {
        query: 'FUTURE_CHAPTER_SECRET',
        total_tokens: 8192,
        output_reserve: 128,
      }),
    );
    expect(readerFuture.output).not.toContain('FUTURE_CHAPTER_SECRET');

    // 2. authorReferenceRead + catalog/get_entry/mentions/arc/promise work for bounded author and truncate <= ep-2!
    const cat = await catalogEntriesHandler(ctxFor('author', 'target-chapter', {}));
    expect(cat.metadata?.ok).toBe(true);
    expect(cat.output).toContain('card-lin');
    expect(cat.output).toContain('出场 1 章');
    expect(cat.output).not.toContain('ep-3');
    expect(cat.output).not.toContain('card-secret-future');

    const secretCardRead = await getEntryHandler(
      ctxFor('author', 'target-chapter', { entry_id: 'card-secret-future' }),
    );
    expect(secretCardRead.metadata?.ok).toBe(false);

    const mentions = await queryMentionsHandler(ctxFor('author', 'target-chapter', {}));
    expect(mentions.metadata?.ok).toBe(true);
    expect(mentions.output).toContain('ep-1');
    expect(mentions.output).not.toContain('ep-3');
    expect(mentions.output).not.toContain('99');

    const arc = await queryArcHandler(ctxFor('author', 'target-chapter', {}));
    expect(arc.metadata?.ok).toBe(true);
    expect(arc.output).toContain('arc-b1');
    expect(arc.output).not.toContain('FUTURE_ARC_BEAT');

    const arcSum = await queryArcSummaryHandler(ctxFor('author', 'target-chapter', {}));
    expect(arcSum.metadata?.ok).toBe(true);
    expect(arcSum.output).toContain('主线弧');
    expect(arcSum.output).not.toContain('未来弧');

    const prom = await queryPromiseHandler(ctxFor('author', 'target-chapter', {}));
    expect(prom.metadata?.ok).toBe(true);
    expect(prom.output).toContain('prom-early');
    expect(prom.output).not.toContain('FUTURE_PROMISE_ONLY');

    // Reader & character POVs remain refused by authorReferenceRead.
    for (const badPov of ['reader', 'character'] as const) {
      const ref = await catalogEntriesHandler(ctxFor(badPov, 'target-chapter', {}));
      expect(ref.metadata).toMatchObject({
        ok: false,
        gap: 'historical-source-closure-unavailable',
      });
    }

    // 3. fileHandlers: approved settings/lore.md allowed for bounded author; unapproved notes & reader remain blocked.
    const settingFile = await readFileHandler(
      ctxFor('author', 'target-chapter', { filePath: 'settings/lore.md' }),
    );
    expect(settingFile.output).toContain('石桥千年古剑禁制');
    const unapprovedNote = await readFileHandler(
      ctxFor('author', 'target-chapter', { filePath: 'notes/unapproved.md' }),
    );
    expect(unapprovedNote.metadata).toMatchObject({
      ok: false,
      reason: 'operand-domain-unverified',
    });
    expect(unapprovedNote.output).not.toContain('UNAPPROVED_NOTE_SECRET');
    const readerSettingFile = await readFileHandler(
      ctxFor('reader', 'target-chapter', { filePath: 'settings/lore.md' }),
    );
    expect(readerSettingFile.metadata).toMatchObject({
      ok: false,
      reason: 'operand-domain-unverified',
    });

    // 4. computeChapterGateFromReadContext M:N episodeRefs support + reader future guard.
    const baseCtx = ctxFor('author', 'target-chapter', {}, 'ep-2').readContext!;
    const mnFacts = {
      episodeOutlines: doc.episode_outlines,
      novelChapters: [
        { id: 'ch-merged', episodeRefs: ['ep-1', 'ep-2'] },
        { id: 'ch-future', episodeRefs: ['ep-3'] },
      ],
    };
    const mnAuthor = computeChapterGateFromReadContext(baseCtx, mnFacts);
    expect(mnAuthor.allowedChapterIds).toEqual(['ch-merged']);

    const readerCtxAtEp1 = ctxFor('reader', 'target-chapter', {}, 'ep-2').readContext!;
    const mnReaderCross = computeChapterGateFromReadContext(readerCtxAtEp1, {
      episodeOutlines: doc.episode_outlines,
      novelChapters: [{ id: 'ch-cross', episodeRefs: ['ep-1', 'ep-3'] }],
    });
    expect(mnReaderCross.allowedChapterIds).toEqual([]);
  });

  it('Deadlock ③: query_chapter_summary emits synopsis & qualifies unknown/actual-ordinal-bound for author only', async () => {
    const authorRes = await queryChapterSummaryHandler(
      ctxFor('author', 'target-chapter', { episodeIds: ['ep-1', 'ep-2'] }),
    );
    expect(authorRes.metadata?.ok).toBe(true);
    expect(authorRes.metadata?.count).toBe(1); // ep-2 is targetPreEdit -> excluded; ep-1 -> qualified!
    expect(authorRes.output).toContain('ep-1');
    expect(authorRes.output).toContain('第一章核心摘要：林青在石桥取得青铜密钥。');

    // Also test explicit actual-ordinal-bound T under author POV.
    const actualScopeCtx = ctxFor('author', 'target-chapter', { episodeIds: ['ep-1'] });
    const actualReadCtx: NativeReadContext = nativeReadContextSchema.parse({
      ...actualScopeCtx.readContext!,
      t: {
        kind: 'actual-ordinal-bound',
        point: '1',
        ordinalDomainRef: {
          workId: doc.meta.id,
          domainId: 'story-day',
          revision: '1',
          registrationSource: {
            work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: '0',
            contentHash: 'a'.repeat(64),
          },
        },
      },
    });
    const actualRes = await queryChapterSummaryHandler({
      ...actualScopeCtx,
      readContext: actualReadCtx,
    });
    expect(actualRes.metadata?.count).toBe(1);
    expect(actualRes.output).toContain('第一章核心摘要：林青在石桥取得青铜密钥。');

    // Reader POV with unknown T must still refuse!
    const readerRes = await queryChapterSummaryHandler(
      ctxFor('reader', 'target-chapter', { episodeIds: ['ep-1'] }),
    );
    expect(readerRes.metadata?.count).toBe(0);
    expect(readerRes.output).not.toContain('第一章核心摘要');
  });

  it('Deadlock ⑤: SdkNwmGenerations.acquireCompatibleSuperset, strict scope pruning, post-write trigger, and >5000 batching', async () => {
    // 1. Build a whole-book-author-plan NWM generation covering ch-1..ch-3.
    const wholeBookCtx = ctxFor('author', 'whole-book-author-plan', {}, 'ep-3');
    const wholeScope = await NarrativeReadScope.open(projectId, wholeBookCtx);
    await wholeScope.prepareEntries();

    const ch1Entry = [...wholeScope.proofs.keys()].find((id) => id.includes('ch-1'))!;
    const ch3Entry = [...wholeScope.proofs.keys()].find((id) => id.includes('ch-3'))!;
    const ch1Proof = wholeScope.proofs.get(ch1Entry)!;
    const ch3Proof = wholeScope.proofs.get(ch3Entry)!;

    const fakeRuntime = {
      execute: vi.fn(
        async (cmd: {
          method: string;
          binding: SdkNwmOperationResult['binding'];
        }): Promise<SdkNwmOperationResult> => {
          if (cmd.method === 'build') {
            return {
              binding: cmd.binding,
              graphName: 'g-whole',
              data: { marker: 'ok' },
              chunks: [],
            };
          }
          if (cmd.method === 'read') {
            return {
              binding: cmd.binding,
              graphName: 'g-whole',
              data: {
                rows: [['ent-1', 'e', 'REL', 'r', 'ent-2', ['sdk-ch3', 'sdk-ch1']]],
              },
              chunks: [
                {
                  sdkId: 'sdk-ch1',
                  chunk: {
                    id: ch1Entry,
                    source: ch1Proof.sourceRef!,
                    span: { start: ch1Proof.charStart!, end: ch1Proof.charEnd! },
                    text: '林青握着古剑走过石桥，青铜 密钥藏在石缝中。',
                  },
                },
                {
                  sdkId: 'sdk-ch3',
                  chunk: {
                    id: ch3Entry,
                    source: ch3Proof.sourceRef!,
                    span: { start: ch3Proof.charStart!, end: ch3Proof.charEnd! },
                    text: 'FUTURE',
                  },
                },
              ],
            };
          }
          return {
            binding: cmd.binding,
            graphName: 'g-whole',
            data: {
              sources: [
                { id: 'sdk-ch3', content: 'FUTURE', score: 0.9, metadata: {} },
                {
                  id: 'sdk-ch1',
                  content: '林青握着古剑走过石桥，青铜 密钥藏在石缝中。',
                  score: 0.8,
                  metadata: {},
                },
              ],
              metadata: {
                provenance: {
                  entities: [{ id: 'ent-1' }],
                  chunks: [
                    { id: 'sdk-ch3', text: 'FUTURE' },
                    { id: 'sdk-ch1', text: '林青握着古剑走过石桥，青铜 密钥藏在石缝中。' },
                  ],
                },
              },
            },
            chunks: [
              {
                sdkId: 'sdk-ch1',
                chunk: {
                  id: ch1Entry,
                  source: ch1Proof.sourceRef!,
                  span: { start: ch1Proof.charStart!, end: ch1Proof.charEnd! },
                  text: '林青握着古剑走过石桥，青铜 密钥藏在石缝中。',
                },
              },
              {
                sdkId: 'sdk-ch3',
                chunk: {
                  id: ch3Entry,
                  source: ch3Proof.sourceRef!,
                  span: { start: ch3Proof.charStart!, end: ch3Proof.charEnd! },
                  text: 'FUTURE',
                },
              },
            ],
          };
        },
      ),
    };
    const gens = new SdkNwmGenerations({
      db: getDb(),
      runtime: fakeRuntime,
      leaseOwnerId: 'owner-1',
      projectId,
    });
    const recipes = { extraction: 'ext:v1', embedding: 'emb:v1' };
    const builtGen = await gens.build({
      operationId: 'op-whole',
      scope: wholeScope,
      branchId: 'branch-1',
      recipes,
      operationAuthority: () => ({
        signal: new AbortController().signal,
        assertCurrent: () => undefined,
        revalidate: async () => undefined,
        callback: async () => ({ kind: 'embed', recipeId: 'emb:v1', vectors: [[1, 0]] }),
      }),
    });
    expect(builtGen.state).toBe('active');

    // Bounded author at ep-2 (only ch-1 & ch-2 eligible, ch-3 out of scope!):
    // exact acquire() keeps returning source-set-changed; acquireCompatibleSuperset reuses builtGen!
    const boundedScope = await NarrativeReadScope.open(
      projectId,
      ctxFor('author', 'target-chapter', {}, 'ep-2'),
    );
    await boundedScope.prepareEntries();
    const exactAcquire = await gens.acquire({ scope: boundedScope, branchId: 'branch-1', recipes });
    expect(exactAcquire.state).toBe('index-required');

    const superset = await gens.acquireCompatibleSuperset({
      scope: boundedScope,
      branchId: 'branch-1',
      recipes,
    });
    expect(superset.state).toBe('ready');
    if (superset.state !== 'ready') throw new Error('expected ready superset');

    // retrieveSdkNwmEvidence with pruneOutsideScope=true drops ch-3 and retains only ch-1!
    const evidence = await retrieveSdkNwmEvidence({
      lease: superset.lease,
      authority: {
        signal: new AbortController().signal,
        assertCurrent: () => undefined,
        revalidate: async () => undefined,
        callback: async () => ({ kind: 'embed', recipeId: 'emb:v1', vectors: [[1, 0]] }),
      },
      query: '石桥',
      topK: 5,
      proofs: boundedScope.proofs,
      pruneOutsideScope: true,
      assertCurrent: () => undefined,
    });
    const deliveredIds = evidence.channels.flatMap((c) => c.chunks.map((ch) => ch.id));
    expect(deliveredIds).toContain(ch1Entry);
    expect(deliveredIds).not.toContain(ch3Entry);
    superset.lease.release();

    // Character POV must NEVER reuse superset!
    const charScope = await NarrativeReadScope.open(
      projectId,
      ctxFor('character', 'target-chapter', {}, 'ep-2'),
    );
    await charScope.prepareEntries();
    const charSuperset = await gens.acquireCompatibleSuperset({
      scope: charScope,
      branchId: 'branch-1',
      recipes,
    });
    expect(charSuperset.state).toBe('index-required');
    await gens.close();

    // 2. Non-blocking post-write NWM trigger: offline/failing trigger never throws; ready app triggers cleanly!
    const buildCalls: string[] = [];
    const fakeApp = {
      read: () => ({ enabled: true, projects: [{ projectId, phase: 'ready' }] }),
      ensureProjectReady: async () => undefined,
    } as never;
    expect(() =>
      scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath: projectDir,
        reason: 'test-landing',
        application: fakeApp,
        debounceMs: 0,
        publishedEmbeddingOwner: () =>
          ({
            assertCurrent: () => undefined,
            provider: {
              descriptor: {
                mode: 'local',
                modelId: 'bge-m3',
                dimensions: 1024,
                endpoint: 'http://127.0.0.1:1/v1',
              },
            },
          }) as never,
        triggerBuild: async (req) => {
          buildCalls.push(req.projectId);
          throw new Error('simulated-offline');
        },
      }),
    ).not.toThrow();
    await vi.waitFor(() => expect(buildCalls).toEqual([projectId]));

    // 3. DeepInquiry batches >5000 chapters without throwing allowed-chapter-ids-over-bound.
    const deepRes = await queryNovelTemporalContext({
      projectPath: projectDir,
      query: '古剑',
      asOfEpisodeId: 'ep-2',
      limit: 5,
      retrievalDeps: { resolveModel: () => null },
    });
    expect(deepRes.items.length).toBeGreaterThan(0);
  });

  it('Deadlock ⑥ & ⑦: Craft card/material_chunk RerankEvidence, partial-subset rerank, provider abort recovery, FTS5 OR+CJK LIKE, 5000 cap', async () => {
    // 1. withRetrievalQuerySession passes background rerankIdentity through.
    const bgId = {
      projectId,
      requestId: 'audit-1',
      logicalQueryId: 'reader-audit:ch-2',
      priority: 'background' as const,
    };
    await withRetrievalQuerySession(async () => {
      await withRetrievalQuerySession(async () => {
        expect(currentRetrievalQuerySession()?.rerankIdentity).toEqual(bgId);
      }, bgId);
    });

    // 2. Partial-subset rerank in searchClosure: when 1 item has RerankEvidence and 1 lacks it, rerank still runs on valid subset.
    const rerankModel: ResolvedModel = {
      keyId: 'k',
      modelId: 'm',
      protocol: 'openai-compatible',
      baseUrl: 'http://rerank.invalid',
      apiKey: 'k',
      capability: 'rerank',
    };
    const db = getDb();
    const chRows = db
      .prepare(
        "SELECT entry_id, body_text FROM closure_entry WHERE project_id=? AND source_kind='chapter' ORDER BY entry_id",
      )
      .all(projectId) as Array<{ entry_id: string; body_text: string }>;
    // 3 matching chapters (ch-1, ch-2, ch-3): 2 hold valid RerankEvidence, 1 lacks evidence -> subset of 2 is reranked while 3rd stays in results!
    const partialEvidence = new Map([
      [
        chRows[0].entry_id,
        {
          candidateId: chRows[0].entry_id,
          sourceRevision: 'rev-1',
          textKind: 'text' as const,
          body: chRows[0].body_text,
        },
      ],
      [
        chRows[1].entry_id,
        {
          candidateId: chRows[1].entry_id,
          sourceRevision: 'rev-2',
          textKind: 'text' as const,
          body: chRows[1].body_text,
        },
      ],
    ]);
    let rerankCalled = 0;
    const partialHits = await searchClosure(
      projectId,
      '石桥 钟楼 终章',
      {
        k: 5,
        rerankIdentity: bgId,
        rerankEvidence: partialEvidence,
      },
      {
        resolveModel: () => null,
        resolveRerankModel: () => rerankModel,
        rerank: async (_m, _q, docs) => {
          rerankCalled += docs.length;
          return docs.map(() => 0.91);
        },
      },
    );
    expect(rerankCalled).toBe(2);
    expect(partialHits.length).toBeGreaterThanOrEqual(3);

    // 3. searchCraft with verified craft_cards builds stable RerankEvidence and runs rerank (no evidence-window-unavailable)!
    const nowIso = new Date().toISOString();
    const makeCraftCard = (cardId: string, title: string, condensed: string) => ({
      cardId,
      category: 'qingxu' as const,
      termId: 'term-01234567',
      title,
      claim: {
        condensed,
        points: ['点1'],
        scenarios: ['开篇'],
        counterexamples: [],
      },
      tags: ['悬念'],
      teachings: [
        {
          teachingId: `tea-${cardId.slice(-12)}`,
          materialId: 'mat-0123456789ab',
          materialContentHash: `sha256:${'a'.repeat(64)}`,
          author: '老作者',
          quote: condensed,
          anchor: { chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 },
          rank: 'normal' as const,
          note: null,
          stale: false,
        },
      ],
      dispute: false,
      status: 'pending_review' as const,
      rejectReason: null,
      confidence: 0.9,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await insertCraftCard(
      makeCraftCard('card-0123456789a1', '悬念钩子法一', '悬念钩子开篇压迫设计技巧'),
      { resolveModel: () => null },
    );
    await reviewCraftCard('card-0123456789a1', 'verify', {}, { resolveModel: () => null });
    await insertCraftCard(
      makeCraftCard('card-0123456789a2', '悬念钩子法二', '悬念钩子结尾断章反转节奏'),
      { resolveModel: () => null },
    );
    await reviewCraftCard('card-0123456789a2', 'verify', {}, { resolveModel: () => null });

    let craftRerankDocs: string[] = [];
    const craftHits = await searchCraft(
      '悬念钩子',
      { k: 5, rerankIdentity: bgId },
      {
        resolveModel: () => null,
        resolveRerankModel: () => rerankModel,
        rerank: async (_m, _q, docs) => {
          craftRerankDocs = docs;
          return docs.map((_, i) => 0.9 - i * 0.1);
        },
      },
    );
    expect(craftHits.some((h) => h.craftId === 'card:card-0123456789a1')).toBe(true);
    expect(craftHits.some((h) => h.craftId === 'card:card-0123456789a2')).toBe(true);
    expect(craftRerankDocs.length).toBe(2);

    // 4. LocalRerankerProvider does NOT self-lock on single-request AbortError.
    let loadCount = 0;
    const resources = createLocalResources();
    const provider = new LocalRerankerProvider(
      {
        load: async () => {
          loadCount++;
          return {
            fingerprint: 'gte-test',
            tokenizer: { count: async () => 1, countPair: async () => 1 },
            score: async (_q, docs, signal) => {
              if (signal.aborted) throw signal.reason;
              return docs.map(() => 0.8);
            },
            dispose: async () => undefined,
          };
        },
      },
      resources,
      'rev-1',
    );
    const ac = new AbortController();
    ac.abort(new DOMException('single-timeout', 'AbortError'));
    await expect(
      provider.score({ ...bgId, selectionRevision: 'rev-1', signal: ac.signal }, 'q', ['doc']),
    ).rejects.toThrow();
    const okScores = await provider.score({ ...bgId, selectionRevision: 'rev-1' }, 'q', ['doc']);
    expect(okScores).toEqual([0.8]);
    expect(loadCount).toBeGreaterThanOrEqual(1);
    await provider.unload();
    resources.seal();
    await resources.drain();

    // 5. FTS5 multi-word OR + phrase weighting + <3-char CJK LIKE fallback + ALLOWED_CHAPTER_IDS_MAX = 5000.
    expect(ALLOWED_CHAPTER_IDS_MAX).toBe(5000);
    const plan = buildLexicalQueryPlan(['青铜 密钥']);
    expect(plan.matchExpr).toContain('"青铜 密钥"');
    expect(plan.matchExpr).toContain('"青铜"');
    expect(plan.shortCjkTerms).toEqual(['青铜', '密钥']);

    const shortCjkHits = await searchClosure(
      projectId,
      '古剑',
      { k: 5 },
      { resolveModel: () => null },
    );
    expect(shortCjkHits.some((h) => h.chapterId === 'ch-1')).toBe(true);

    const withinCap = await searchClosure(
      projectId,
      '石桥',
      {
        k: 2,
        allowedChapterIds: Array.from({ length: 250 }, (_, i) =>
          i === 0 ? 'ch-1' : `ch-extra-${i}`,
        ),
      },
      { resolveModel: () => null },
    );
    expect(withinCap.some((h) => h.chapterId === 'ch-1')).toBe(true);

    await expect(
      searchClosure(
        projectId,
        '石桥',
        { k: 2, allowedChapterIds: Array.from({ length: 5001 }, (_, i) => `ch-${i}`) },
        { resolveModel: () => null },
      ),
    ).rejects.toThrow('closure-retrieval:allowed-chapter-ids-over-bound');
  });

  it('Defect #6: bounded-author asset_cards redact future suppressionArcs/truth.levels/masquerade/secrets while preserving safe fields', async () => {
    doc = projectDocumentSchema.parse({
      ...doc,
      asset_cards: assetCardsSchema.parse([
        ...(doc.asset_cards ?? []),
        {
          id: 'card-lin-evolved',
          type: 'character',
          name: '林青进化卡',
          firstAppearance: 'ep-1',
          summary: '守桥弟子公开前半段设定。',
          personality: {
            coreTraits: ['沉稳', '护短'],
          },
          masqueradeIdentities: [
            {
              personaId: 'p-1',
              codename: 'SAFE_PERSONA_EP1',
              publicMask: '外门师兄',
              unmaskCondition: 'FUTURE_UNMASK_COND',
              plannedRevealEpisodeRef: 'ep-3',
            },
          ],
          details: {
            secrets: {
              revealEpisodeId: 'ep-3',
              truth: 'FUTURE_SECRET_SHOULD_STRIP',
            },
            innerTruth: {
              revealEpisodeId: 'ep-3',
              text: 'FUTURE_INNER_TRUTH_STRIP',
            },
            hiddenFace: {
              revealEpisodeId: 'ep-3',
              text: 'FUTURE_HIDDEN_FACE_STRIP',
            },
            truth: {
              levels: [
                { level: 1, revealEpisodeId: 'ep-1', content: 'SAFE_TRUTH_EP1' },
                { level: 2, revealEpisodeId: 'ep-3', content: 'FUTURE_TRUTH_LEVEL_EP3' },
              ],
            },
          },
        },
        {
          id: 'card-gf-evolved',
          type: 'golden_finger',
          name: '青铜剑印',
          firstAppearance: 'ep-1',
          summary: '随主角境界解锁的剑印。',
          suppressionArcs: [
            {
              arcId: 'arc-1',
              title: 'PAST_ARC',
              fromEpisodeId: 'ep-1',
              toEpisodeId: 'ep-1',
              postEvolutionNote: 'SAFE_EVO_EP1',
            },
            {
              arcId: 'arc-2',
              title: 'TARGET_ARC',
              fromEpisodeId: 'ep-1',
              toEpisodeId: 'ep-2',
              postEvolutionNote: 'FUTURE_TARGET_EVO',
            },
            {
              arcId: 'arc-3',
              title: 'OPEN_ARC',
              fromEpisodeId: 'ep-1',
              postEvolutionNote: 'FUTURE_OPEN_EVO',
            },
            {
              arcId: 'arc-4',
              title: 'FUTURE_ARC_TITLE',
              fromEpisodeId: 'ep-3',
              toEpisodeId: 'ep-3',
              postEvolutionNote: 'FUTURE_EP3_EVO',
            },
          ],
        },
      ]),
    });
    saveProject(projectDir, doc);
    await reindexAssetCards(projectDir, { force: true });

    // 1. Bounded author get_entry preserves safe fields and strips future-stage reveals.
    const charEntry = await getEntryHandler(
      ctxFor('author', 'target-chapter', { entry_id: 'card-lin-evolved' }, 'ep-2'),
    );
    expect(charEntry.metadata?.ok).toBe(true);
    expect(charEntry.output).toContain('SAFE_PERSONA_EP1');
    expect(charEntry.output).toContain('SAFE_TRUTH_EP1');
    expect(charEntry.output).not.toMatch(
      /FUTURE_UNMASK_COND|FUTURE_SECRET_SHOULD_STRIP|FUTURE_INNER_TRUTH_STRIP|FUTURE_HIDDEN_FACE_STRIP|FUTURE_TRUTH_LEVEL_EP3/,
    );

    const gfEntry = await getEntryHandler(
      ctxFor('author', 'target-chapter', { entry_id: 'card-gf-evolved' }, 'ep-2'),
    );
    expect(gfEntry.metadata?.ok).toBe(true);
    expect(gfEntry.output).toContain('SAFE_EVO_EP1');
    expect(gfEntry.output).not.toMatch(
      /FUTURE_TARGET_EVO|FUTURE_OPEN_EVO|FUTURE_ARC_TITLE|FUTURE_EP3_EVO/,
    );

    // 2. Bounded author query_story preserves safe hit text, strips future fields, and hides hits matching only stripped future fields.
    const safeStory = await queryStoryHandler(
      ctxFor('author', 'target-chapter', { action: 'search', query: '青铜剑印' }, 'ep-2'),
    );
    expect(safeStory.metadata?.ok).toBe(true);
    expect(safeStory.output).toContain('SAFE_EVO_EP1');
    expect(safeStory.output).not.toMatch(
      /FUTURE_TARGET_EVO|FUTURE_OPEN_EVO|FUTURE_ARC_TITLE|FUTURE_EP3_EVO/,
    );

    const spoilerSearch = await queryStoryHandler(
      ctxFor(
        'author',
        'target-chapter',
        { action: 'search', query: 'FUTURE_SECRET_SHOULD_STRIP' },
        'ep-2',
      ),
    );
    expect(spoilerSearch.output).not.toContain('FUTURE_SECRET_SHOULD_STRIP');

    const evoSpoilerSearch = await queryStoryHandler(
      ctxFor('author', 'target-chapter', { action: 'search', query: 'FUTURE_OPEN_EVO' }, 'ep-2'),
    );
    expect(evoSpoilerSearch.output).not.toContain('FUTURE_OPEN_EVO');

    // 3. whole-book-author-plan retains all full future fields.
    const fullEntry = await getEntryHandler(
      ctxFor('author', 'whole-book-author-plan', { entry_id: 'card-gf-evolved' }, 'ep-2'),
    );
    expect(fullEntry.output).toContain('FUTURE_OPEN_EVO');
    expect(fullEntry.output).toContain('FUTURE_EP3_EVO');
  });

  it('Defect #3a: handleToolExecute allows chapter_read only via valid read_chapters(full_text) occurrence on exact forwarded params', async () => {
    const abort = new AbortController().signal;
    const operation = {
      projectPath: projectDir,
      sessionId: 'occ-session',
      originalRequestId: 'occ-req',
    };
    try {
      const validSingle = { mode: 'full_text', chapterId: 'ch-1' };
      occurrenceControls.occurrence = {
        toolId: 'read_chapters',
        paramsHash: nativeSourceHash(validSingle),
        operation,
        assertCurrent: async () => undefined,
      };
      const okSingle = await handleToolExecute({
        toolId: 'chapter_read',
        params: { chapterId: 'ch-1' },
        projectDir,
        sessionId: 'occ-session',
        abort,
      });
      expect(okSingle.output).toContain('林青握着古剑走过石桥');

      const validMulti = {
        mode: 'full_text',
        chapterIds: ['ch-1', 'ch-2'],
        params: { includeMeta: false },
      };
      const multiOccurrence = {
        toolId: 'read_chapters',
        paramsHash: nativeSourceHash(validMulti),
        operation,
        assertCurrent: async () => undefined,
      };
      occurrenceControls.occurrence = multiOccurrence;
      const okMulti = await withDelegatedReadChaptersOccurrence(multiOccurrence, validMulti, () =>
        handleToolExecute({
          toolId: 'chapter_read',
          params: { includeMeta: false, chapterId: 'ch-2' },
          projectDir,
          sessionId: 'occ-session',
          abort,
        }),
      );
      expect(okMulti.output).toContain('目标预编辑底稿内容');

      // Wrong chapter must refuse.
      const wrongChapter = await withDelegatedReadChaptersOccurrence(
        multiOccurrence,
        validMulti,
        () =>
          handleToolExecute({
            toolId: 'chapter_read',
            params: { includeMeta: false, chapterId: 'ch-3' },
            projectDir,
            sessionId: 'occ-session',
            abort,
          }),
      );
      expect(wrongChapter.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
      expect(wrongChapter.output).not.toContain('FUTURE_CHAPTER_SECRET');

      // Extra unauthorized forwarded params must refuse.
      const tamperedParams = await withDelegatedReadChaptersOccurrence(
        multiOccurrence,
        validMulti,
        () =>
          handleToolExecute({
            toolId: 'chapter_read',
            params: { includeMeta: true, chapterId: 'ch-1' },
            projectDir,
            sessionId: 'occ-session',
            abort,
          }),
      );
      expect(tamperedParams.metadata).toMatchObject({
        ok: false,
        readContextStatus: 'unavailable',
      });

      // Spoofed wrapper parentParams that does not match occurrence.paramsHash must refuse.
      const forgedParent = await withDelegatedReadChaptersOccurrence(
        multiOccurrence,
        { mode: 'full_text', chapterId: 'ch-3', params: { includeMeta: false } },
        () =>
          handleToolExecute({
            toolId: 'chapter_read',
            params: { includeMeta: false, chapterId: 'ch-3' },
            projectDir,
            sessionId: 'occ-session',
            abort,
          }),
      );
      expect(forgedParent.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
      expect(forgedParent.output).not.toContain('FUTURE_CHAPTER_SECRET');

      // Wrong read_chapters mode (summaries/list) must refuse even with wrapper.
      const wrongModeParams = { mode: 'summaries', chapterId: 'ch-1' };
      const wrongModeOcc = {
        toolId: 'read_chapters',
        paramsHash: nativeSourceHash(wrongModeParams),
        operation,
        assertCurrent: async () => undefined,
      };
      occurrenceControls.occurrence = wrongModeOcc;
      const wrongMode = await withDelegatedReadChaptersOccurrence(
        wrongModeOcc,
        wrongModeParams,
        () =>
          handleToolExecute({
            toolId: 'chapter_read',
            params: { chapterId: 'ch-1' },
            projectDir,
            sessionId: 'occ-session',
            abort,
          }),
      );
      expect(wrongMode.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });

      // Wrong facade tool (recall_story) must refuse.
      const wrongToolParams = { mode: 'search', query: 'ch-1' };
      occurrenceControls.occurrence = {
        toolId: 'recall_story',
        paramsHash: nativeSourceHash(wrongToolParams),
        operation,
        assertCurrent: async () => undefined,
      };
      const wrongTool = await handleToolExecute({
        toolId: 'chapter_read',
        params: { chapterId: 'ch-1' },
        projectDir,
        sessionId: 'occ-session',
        abort,
      });
      expect(wrongTool.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
    } finally {
      occurrenceControls.occurrence = undefined;
    }
  });

  it('Defect #3b: nativeResearchManifest verifies composite unified facade archive reads and allows supplemental modes', async () => {
    expect(
      isArchiveProofExpectedForFacadeCall('recall_story', { mode: 'search', query: 'x' }),
    ).toBe(true);
    expect(
      isArchiveProofExpectedForFacadeCall('recall_story', { mode: 'memory', query: 'x' }),
    ).toBe(false);
    expect(isArchiveProofExpectedForFacadeCall('read_chapters', { mode: 'summaries' })).toBe(true);
    expect(
      isArchiveProofExpectedForFacadeCall('read_chapters', {
        mode: 'full_text',
        chapterId: 'ch-1',
      }),
    ).toBe(false);
    expect(isArchiveProofExpectedForFacadeCall('inspect_world', { mode: 'bundle' })).toBe(true);
    expect(isArchiveProofExpectedForFacadeCall('inspect_world', { mode: 'snapshot' })).toBe(false);
    expect(isArchiveProofExpectedForFacadeCall('inspect_plot', { mode: 'bundle' })).toBe(true);
    expect(isArchiveProofExpectedForFacadeCall('inspect_plot', { mode: 'emotion_curve' })).toBe(
      false,
    );
    expect(isArchiveProofExpectedForFacadeCall('inspect_atlas', { mode: 'read' })).toBe(false);
    expect(isArchiveProofExpectedForFacadeCall('search_craft', { mode: 'all', query: 'x' })).toBe(
      true,
    );
    expect(isArchiveProofExpectedForFacadeCall('search_craft', { mode: 'terms', query: 'x' })).toBe(
      false,
    );

    const model = { keyId: 'owned', modelId: 'bounded' };
    setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
    // Dedicated clean 2-chapter project without future exclusions so queryStoryHandler mints real researchArchiveRead.
    closeDb();
    const facadeHome = makeHome();
    fixture.home = facadeHome;
    mkdirSync(path.join(facadeHome, '.orison', 'data'), { recursive: true });
    const facadeDir = path.join(facadeHome, 'work-facade');
    mkdirSync(path.join(facadeDir, 'chapters'), { recursive: true });
    const facadeDoc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Facade Manifest Novel', 'novel'),
      episode_outlines: [
        { id: 'ep-1', index: 1, title: '第一章' },
        { id: 'ep-2', index: 2, title: '第二章' },
      ],
      novel: {
        chapters: ['ch-1', 'ch-2'].map((id, i) => ({
          id,
          title: `Chapter ${i + 1}`,
          sort_order: i,
          sections: [{ id: `sec-${i}`, sort_order: 0, content_file: `chapters/${id}.md` }],
        })),
      },
      asset_cards: assetCardsSchema.parse([
        { id: 'card-lin', type: 'character', name: '林青', summary: '守桥弟子，携带残剑。' },
      ]),
    });
    allowPath(facadeDir);
    saveProject(facadeDir, facadeDoc);
    writeFileSync(
      path.join(facadeDir, 'chapters/ch-1.md'),
      '林青握着古剑走过石桥，青铜密钥藏在石缝中。',
    );
    writeFileSync(path.join(facadeDir, 'chapters/ch-2.md'), '目标预编辑底稿内容，等待下一步触发。');
    ensureProject({
      name: facadeDoc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(facadeDir),
      path: path.resolve(facadeDir),
    });
    const facadeProjectId = getProject(path.resolve(facadeDir))!.projectId;
    await reindexChapter(facadeProjectId, facadeDir, 'ch-1', { resolveModel: () => null });
    await reindexChapter(facadeProjectId, facadeDir, 'ch-2', { resolveModel: () => null });
    await reindexAssetCards(facadeDir);

    const operation = {
      projectPath: facadeDir,
      sessionId: 'facade-manifest',
      originalRequestId: 'request-facade',
    };
    const choices = [
      {
        episodeId: 'ep-2',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
        },
      },
    ];
    const question = { question: 'Choose bounded scope', readContextChoices: choices };
    const facadeTools = [
      {
        id: 'recall_story',
        description: 'Unified recall facade',
        parametersJson: { type: 'object' },
      },
      {
        id: 'read_chapters',
        description: 'Unified chapter facade',
        parametersJson: { type: 'object' },
      },
    ];
    const parentTools = ['ask_author', 'write_chapter'].map((id) => ({
      id,
      description: id,
      parametersJson: { type: 'object' },
    }));
    const brief: ResearchBrief = {
      plan: 'Facade research',
      entries: [],
      issues: [],
      execution_plan: [],
      deviations: [],
    };

    let phase: 'parent' | 'research-composite' | 'research-supplemental' = 'parent';
    let round = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        if (phase === 'parent' && round++ === 0) {
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            toolCalls: [{ id: 'ask-1', name: 'ask_author', arguments: JSON.stringify(question) }],
          };
        }
        if (phase === 'research-composite' && round++ === 0) {
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            toolCalls: [
              {
                id: 'call-recall',
                name: 'recall_story',
                arguments: JSON.stringify({ mode: 'search', query: '石桥' }),
              },
            ],
          };
        }
        if (phase === 'research-supplemental' && round++ === 0) {
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            toolCalls: [
              {
                id: 'call-read',
                name: 'read_chapters',
                arguments: JSON.stringify({ mode: 'full_text', chapterId: 'ch-1' }),
              },
            ],
          };
        }
        return {
          model: model.modelId,
          text: phase === 'parent' ? 'Scoped' : `${JSON.stringify(brief)}\n<RESEARCH_BRIEF_READY>`,
          finishReason: 'stop',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        };
      },
    });
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'facade-fixture',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host: ClosureDialogueHost = await openClosureDialogueHost({
      projectPath: facadeDir,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
    });
    try {
      const cap = captureNativeAuthorOperation(
        {
          projectPath: facadeDir,
          permissionMode: 'discussion',
          tools: parentTools,
          roleToolCandidates: { 'writer-selfcheck': facadeTools },
        },
        { planId: 'owned-facade' },
        () => ({ ceilingTokens: 100000 }),
      );
      if (!cap) throw new Error('expected native author capture');
      captureNativeOrdinarySource(cap, facadeDir);
      const first = await host.ports.runNativeTurn(
        {
          ...operation,
          requestId: operation.originalRequestId,
          userContent: 'Select scope',
          permissionMode: 'discussion',
          modelRef: model,
          tools: parentTools,
          operationCapture: cap,
          runPlan: { planId: 'owned-facade' },
          maxRounds: 3,
          abort: new AbortController().signal,
          onEvent: () => {},
        },
        async (call) => {
          const published = await host.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: call.sourceMessageId,
              callIndex: call.callIndex,
              callId: call.callId,
              toolName: call.toolName,
            },
            params: call.args,
            questionId: 'facade-scope',
            choices,
          });
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: published.candidates[0].headline,
          };
          await host.ports.answerNativeReadContextQuestion!({
            projectPath: facadeDir,
            sessionId: operation.sessionId,
            ref: published.ref,
            answer,
          });
          return { output: 'Selected', metadata: { authorAnswer: answer } };
        },
      );
      expect(first).toMatchObject({ status: 'completed' });
      const res = await host.ports.readNativeReadContext!({ ...operation, source: 'ordinary' });
      if (res.status !== 'qualified') throw new Error(res.reason);
      const context = res.context;
      const original = host.captureOriginalRequestBookend(operation);
      const sourceValidator = await createNativeChapterSourceValidator({
        projectPath: facadeDir,
        operation,
        readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
        readReceipts: host.ports.readNativeOperationSourceReceipts!,
      });
      const scopeRows = () =>
        withNativeReadonlySnapshot(facadeDir, (tx) =>
          [context.binding!.question.entryId, context.binding!.answerEntryId].map(
            (id) =>
              tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', Number(id))
                ?.record,
          ),
        );
      const toJsonHash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
      const frozenScope = toJsonHash(scopeRows());
      const frozenWork = toJsonHash(resolveProjectWorkIdentity(facadeDir));
      const frozenContext = toJsonHash(context);
      const assertContextCurrent = (actual = context) => {
        original.assertCurrent();
        if (
          toJsonHash(actual) !== frozenContext ||
          toJsonHash(scopeRows()) !== frozenScope ||
          toJsonHash(resolveProjectWorkIdentity(facadeDir)) !== frozenWork
        ) {
          throw new Error('actual-read-context-changed');
        }
      };

      const observer = new NativeResearchManifestCapture(original, context, assertContextCurrent);
      let sealedCompositeLocator!: ReturnType<NativeResearchManifestCapture['sealResearchInTx']>;
      await observer.run(async () => {
        phase = 'research-composite';
        round = 0;
        const input: PiNativeChildInput = {
          projectPath: facadeDir,
          parentSessionId: operation.sessionId,
          childSessionId: 'facade-child-1',
          requestId: 'facade-phase-1',
          role: 'writer-selfcheck',
          systemPrompt: 'Facade composite research',
          taskPrompt: 'Search bounded story via recall_story',
          tools: facadeTools,
          permissionMode: 'discussion',
          maxRounds: 3,
          abort: new AbortController().signal,
          operation: {
            ref: operation,
            role: 'writer-selfcheck',
            source: 'chapter-chain',
            invocationKey: 'facade-inv-1',
            attempt: 1,
            validateSource: () => sourceValidator.validateSource(),
          },
        };
        const childOut = await host.ports.runNativeChild(input, async (call) => {
          const inner = await queryStoryHandler({
            projectDir: facadeDir,
            sessionId: operation.sessionId,
            params: {
              action: 'search',
              query: String((call.args as Record<string, unknown>).query ?? ''),
            },
            abort: new AbortController().signal,
            readContext: context,
            validateReadContext: async () => undefined,
          });
          // Explicit composite binding path for Step 2 facade tools.
          return linkResearchArchiveFacadeResult(call.toolName, call.args, [inner], {
            ...inner,
            title: 'recall_story(search)',
            metadata: {
              ...inner.metadata,
              facadeToolId: 'recall_story',
              mode: 'search',
              sourceTool: 'query_story',
            },
          });
        });
        expect(childOut).toMatchObject({ status: 'completed' });

        // Also verify automatic composite fallback (even without calling linkResearchArchiveFacadeResult)
        // plus supplemental bounded facade tool (read_chapters full_text) staying sealable.
        phase = 'research-composite';
        round = 0;
        const autoInput: PiNativeChildInput = {
          ...input,
          childSessionId: 'facade-child-2',
          requestId: 'facade-phase-2',
          contextContinuation: { sessionId: input.childSessionId, requestId: input.requestId },
          operation: { ...input.operation!, invocationKey: 'facade-inv-2' },
        };
        const autoOut = await host.ports.runNativeChild(autoInput, async (call) => {
          const inner = await queryStoryHandler({
            projectDir: facadeDir,
            sessionId: operation.sessionId,
            params: {
              action: 'search',
              query: String((call.args as Record<string, unknown>).query ?? ''),
            },
            abort: new AbortController().signal,
            readContext: context,
            validateReadContext: async () => undefined,
          });
          return {
            ...inner,
            title: 'recall_story(search)',
            metadata: {
              ...inner.metadata,
              facadeToolId: 'recall_story',
              mode: 'search',
              sourceTool: 'query_story',
            },
          };
        });
        expect(autoOut).toMatchObject({ status: 'completed' });

        phase = 'research-supplemental';
        round = 0;
        const supInput: PiNativeChildInput = {
          ...input,
          childSessionId: 'facade-child-3',
          requestId: 'facade-phase-3',
          contextContinuation: {
            sessionId: autoInput.childSessionId,
            requestId: autoInput.requestId,
          },
          operation: { ...input.operation!, invocationKey: 'facade-inv-3' },
        };
        const supOut = await host.ports.runNativeChild(supInput, async () => ({
          title: 'read_chapters(full_text)',
          output: '林青握着古剑走过石桥',
          metadata: { ok: true },
        }));
        expect(supOut).toMatchObject({ status: 'completed' });

        sealedCompositeLocator = await observedRuntime.runtime!.adapter.transactionSyncQueued(
          (tx) => observer.sealResearchInTx(tx, brief),
        );
      });

      const manifest = readNativeResearchManifest(sealedCompositeLocator, {
        assertContextCurrent,
        captureOriginal: host.captureOriginalRequestBookend,
      });
      expect(manifest.disposition).toEqual({ coverage: 'research-only' });
      // Residual-3a: manifest.dependencies emits only verified ARCHIVE_QUERY_TOOLS leaf dependencies,
      // while the sealed memo in SQLite preserves FACADE_COMPOSITE_ARCHIVE_RECIPE + subDependencies.
      expect(manifest.dependencies.every((dep) => ARCHIVE_QUERY_TOOLS.has(dep.toolId))).toBe(true);
      expect(manifest.dependencies.some((dep) => dep.toolId === 'recall_story')).toBe(false);
      const queryDep = manifest.dependencies.find((dep) => dep.toolId === 'query_story');
      expect(queryDep).toBeDefined();
      const persistedReads = await observedRuntime.runtime!.adapter.transactionSyncQueued((tx) => {
        const phaseEnd = host.captureOriginalRequestBookend(sealedCompositeLocator.phaseOperation);
        const task = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=?',
            phaseEnd.original.taskId,
          )!.record,
        );
        return task.memos['closure.research-manifest'].reads as Array<{
          dependency: { toolId: string; proof: { recipe: string } };
          subDependencies?: Array<{ toolId: string }>;
        }>;
      });
      expect(persistedReads[0]?.dependency.toolId).toBe('recall_story');
      expect(persistedReads[0]?.dependency.proof.recipe).toBe(FACADE_COMPOSITE_ARCHIVE_RECIPE);
      expect(persistedReads[0]?.subDependencies?.map((s) => s.toolId)).toEqual(['query_story']);
      manifest.assertCurrent();

      // Tampering with retained subDependencies must cause reopen to refuse with query-set-incomplete.
      await observedRuntime.runtime!.adapter.transactionSyncQueued((tx) => {
        const phaseEnd = host.captureOriginalRequestBookend(sealedCompositeLocator.phaseOperation);
        const task = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=?',
            phaseEnd.original.taskId,
          )!.record,
        );
        task.memos['closure.research-manifest'].reads[0].subDependencies = [];
        tx.runSync(
          'UPDATE tasks SET record=? WHERE id=?',
          JSON.stringify(task),
          phaseEnd.original.taskId,
        );
      });
      expect(() =>
        readNativeResearchManifest(sealedCompositeLocator, {
          assertContextCurrent,
          captureOriginal: host.captureOriginalRequestBookend,
        }),
      ).toThrow(/query-set-incomplete/);

      // Archive-expected facade call without any bound archive proof must mark capture incomplete and refuse sealing.
      const incompleteObserver = new NativeResearchManifestCapture(
        original,
        context,
        assertContextCurrent,
      );
      await incompleteObserver.run(async () => {
        phase = 'research-composite';
        round = 0;
        const missingInput: PiNativeChildInput = {
          projectPath: facadeDir,
          parentSessionId: operation.sessionId,
          childSessionId: 'facade-child-incomplete',
          requestId: 'facade-phase-incomplete',
          role: 'writer-selfcheck',
          systemPrompt: 'Incomplete facade research',
          taskPrompt: 'Trigger missing proof',
          tools: facadeTools,
          permissionMode: 'discussion',
          maxRounds: 3,
          abort: new AbortController().signal,
          operation: {
            ref: operation,
            role: 'writer-selfcheck',
            source: 'chapter-chain',
            invocationKey: 'facade-inv-incomplete',
            attempt: 1,
            validateSource: () => sourceValidator.validateSource(),
          },
        };
        const missingOut = await host.ports.runNativeChild(missingInput, async () => ({
          title: 'recall_story(search)',
          output: 'no archive producer called',
          metadata: { ok: true },
        }));
        expect(missingOut).toMatchObject({ status: 'completed' });
        await expect(
          observedRuntime.runtime!.adapter.transactionSyncQueued((tx) =>
            incompleteObserver.sealResearchInTx(tx, brief),
          ),
        ).rejects.toThrow(/native-research-manifest-incomplete/);
      });
    } finally {
      observedRuntime.runtime = undefined;
      setTaskSlotResolver(undefined);
      await host.close();
    }
  }, 30000);

  it('Residual-7: remote embedding + withSdkNwmQueryAuthorityForProject accepts recall_story via readonly sdk-retrieval:query_story slot without writer-selfcheck', async () => {
    closeDb();
    const res7Home = makeHome();
    fixture.home = res7Home;
    mkdirSync(path.join(res7Home, '.orison', 'data'), { recursive: true });
    const res7Dir = path.join(res7Home, 'work-res7');
    mkdirSync(path.join(res7Dir, 'chapters'), { recursive: true });
    const res7Doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Residual 7 Remote Novel', 'novel'),
      episode_outlines: [{ id: 'ep-1', index: 1, title: '第一章' }],
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: 'Chapter 1',
            sort_order: 0,
            sections: [{ id: 'sec-0', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
        ],
      },
    });
    allowPath(res7Dir);
    saveProject(res7Dir, res7Doc);
    writeFileSync(
      path.join(res7Dir, 'chapters/ch-1.md'),
      '林青握着古剑走过石桥，青铜密钥藏在石缝中。',
    );
    ensureProject({
      name: res7Doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(res7Dir),
      path: path.resolve(res7Dir),
    });
    const res7ProjectId = getProject(path.resolve(res7Dir))!.projectId;
    await reindexChapter(res7ProjectId, res7Dir, 'ch-1', { resolveModel: () => null });

    const textModel = { keyId: 'owned', modelId: 'bounded' };
    const remoteEmbModel: ResolvedModel = {
      keyId: 'owned',
      modelId: 'remote-embed',
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'embedding',
    };
    setTaskSlotResolver(() => ({ ...textModel, thinking: 'off' }));

    // 1. Capture native author operation with ONLY unified facade tool `recall_story` (no query_story or write_chapter!).
    const facadeOnlyTools = [
      { id: 'ask_author', description: 'Ask author', parametersJson: { type: 'object' } },
      {
        id: 'recall_story',
        description: 'Unified recall facade',
        parametersJson: { type: 'object' },
      },
    ];
    const capture = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath: res7Dir,
      permissionMode: 'discussion',
      tools: facadeOnlyTools,
      roleToolCandidates: {},
    });
    expect(capture).toBeDefined();
    const capturedSnapshot = readNativeOperationCapture(capture!, res7Dir);
    expect(capturedSnapshot.roles['sdk-retrieval:query_story']).toMatchObject({
      permissionMode: 'readonly',
      enabledByTool: 'recall_story',
    });
    expect(capturedSnapshot.roles['writer-selfcheck']).toBeUndefined();

    // 2. Drive a real native turn via dialogueHostRegistry and enter withSdkNwmQueryAuthorityForProject
    //    holding live toolOccurrence.toolName === 'recall_story' and remote embedding mode.
    const operation = {
      projectPath: res7Dir,
      sessionId: 'res7-session',
      originalRequestId: 'res7-req',
    };
    const choices = [
      {
        episodeId: 'ep-1',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
        },
      },
    ];
    const question = { question: 'Choose bounded scope', readContextChoices: choices };
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [1, 0, 0, 0] }],
            usage: { prompt_tokens: 4, total_tokens: 4 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const remoteProvider = createRemoteEmbeddingProvider({
      model: remoteEmbModel,
      selectionRevision: 'rev-res7-remote',
      dimension: 4,
      assertCurrent() {},
    });
    const embedding = {
      provider: remoteProvider,
      selectionRevision: 'rev-res7-remote',
      recipeId: remoteProvider.descriptor.recipeId,
      dimension: 4,
      modelName: remoteProvider.descriptor.model,
    };
    const vectorDir = path.join(res7Home, 'vectors-res7');
    mkdirSync(vectorDir, { recursive: true });
    const vectorOwner: VectorIntegrationOwner = {
      directory: vectorDir,
      provider: remoteProvider,
      selectionRevision: 'rev-res7-remote',
      assertCurrent: () => undefined,
      unload: async () => undefined,
      resources: createLocalResources(),
    };
    installVectorIntegration(vectorOwner);

    let step = 0;
    streamHook.fn = async () => {
      const turnIndex = step++;
      if (turnIndex === 0) {
        return {
          model: textModel.modelId,
          text: '',
          finishReason: 'tool_use',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          toolCalls: [{ id: 'ask-res7', name: 'ask_author', arguments: JSON.stringify(question) }],
        };
      }
      if (turnIndex === 1) {
        return {
          model: textModel.modelId,
          text: '',
          finishReason: 'tool_use',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          toolCalls: [
            {
              id: 'recall-res7',
              name: 'recall_story',
              arguments: JSON.stringify({ mode: 'search', query: '石桥' }),
            },
          ],
        };
      }
      return {
        model: textModel.modelId,
        text: 'Completed via recall_story remote NWM',
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      };
    };

    let authorityCallbackVectors: number[][] | undefined;
    const toolFailures: Array<{ tool: string; error: string }> = [];
    try {
      const turn = await nativeDialoguePorts.runNativeTurn!(
        {
          ...operation,
          requestId: operation.originalRequestId,
          userContent: 'Search with recall_story',
          permissionMode: 'discussion',
          modelRef: textModel,
          tools: facadeOnlyTools,
          operationCapture: capture,
          runPlan: { planId: 'ordinary-default-v1' },
          maxRounds: 4,
          abort: new AbortController().signal,
          onEvent: () => {},
        },
        async (call) => {
          try {
            if (call.toolName === 'ask_author') {
              const published = await nativeDialoguePorts.publishNativeReadContextQuestion!({
                operation,
                toolOccurrence: {
                  kind: 'live-tool',
                  sourceMessageId: call.sourceMessageId,
                  callIndex: call.callIndex,
                  callId: call.callId,
                  toolName: call.toolName,
                },
                params: call.args,
                questionId: 'res7-scope',
                choices,
              });
              const answer = {
                kind: 'candidate' as const,
                index: 0,
                text: published.candidates[0].headline,
              };
              await nativeDialoguePorts.answerNativeReadContextQuestion!({
                projectPath: res7Dir,
                sessionId: operation.sessionId,
                ref: published.ref,
                answer,
              });
              return { output: 'Scoped', metadata: { authorAnswer: answer } };
            }
            // Live recall_story occurrence: open NarrativeReadScope preserving toolName === 'recall_story'.
            const initialCtx = await nativeDialoguePorts.readNativeReadContext!({
              ...operation,
              source: 'ordinary',
            });
            if (initialCtx.status !== 'qualified') throw new Error(initialCtx.reason);
            const scope = await NarrativeReadScope.open(res7ProjectId, {
              projectDir: res7Dir,
              sessionId: operation.sessionId,
              params: call.args as Record<string, unknown>,
              abort: new AbortController().signal,
              readContext: initialCtx.context,
              nativeTurnReference: {
                sessionId: operation.sessionId,
                originalRequestId: operation.originalRequestId,
                toolOccurrence: {
                  kind: 'live-tool',
                  sourceMessageId: call.sourceMessageId,
                  callIndex: call.callIndex,
                  callId: call.callId,
                  toolName: 'recall_story',
                },
              },
              validateReadContext: async () => {
                const current = await nativeDialoguePorts.readNativeReadContext!({
                  ...operation,
                  source: 'ordinary',
                });
                if (current.status !== 'qualified') throw new Error(current.reason);
              },
            });
            await scope.prepareEntries();
            const entryIds = [...scope.proofs.keys()];
            const ch1Id = entryIds[0]!;
            const ch1Proof = scope.proofs.get(ch1Id)!;

            const basis = captureSdkNwmProjectBasis({
              projectId: res7ProjectId,
              projectPath: res7Dir,
              embeddingRecipeId: embedding.recipeId,
            });
            const gens = new SdkNwmGenerations({
              db: getDb(),
              leaseOwnerId: 'res7-owner',
              projectId: res7ProjectId,
              runtime: {
                execute: async (cmd): Promise<SdkNwmOperationResult> => {
                  if (cmd.method === 'build') {
                    return {
                      binding: cmd.binding,
                      graphName: 'g-res7',
                      data: { ok: true },
                      chunks: [],
                    };
                  }
                  return {
                    binding: cmd.binding,
                    graphName: 'g-res7',
                    data: { ok: true },
                    chunks: [
                      {
                        sdkId: 'sdk-1',
                        chunk: {
                          id: ch1Id,
                          source: ch1Proof.sourceRef!,
                          span: { start: ch1Proof.charStart!, end: ch1Proof.charEnd! },
                          text: '林青握着古剑走过石桥，青铜密钥藏在石缝中。',
                        },
                      },
                    ],
                  };
                },
              },
            });
            const built = await gens.build({
              operationId: 'op-res7',
              scope,
              branchId: basis.branchId,
              recipes: basis.recipes,
              operationAuthority: () => ({
                signal: new AbortController().signal,
                assertCurrent: () => undefined,
                revalidate: async () => undefined,
                callback: async () => ({
                  kind: 'embed',
                  recipeId: embedding.recipeId,
                  vectors: [[1, 0, 0, 0]],
                }),
              }),
            });
            expect(built.state).toBe('active');

            await withSdkNwmQueryAuthorityForProject(
              {
                scope,
                binding: built.payload.binding,
                embedding,
                signal: new AbortController().signal,
              },
              async (authority) => {
                const embedded = await authority.callback(
                  { kind: 'embed', role: 'query', texts: ['石桥'] },
                  {
                    command: {
                      method: 'retrieve',
                      binding: built.payload.binding,
                      query: '石桥',
                      topK: 4,
                    },
                    operationId: 'worker-res7',
                    callbackId: 'cb-res7',
                    signal: new AbortController().signal,
                  },
                );
                if (embedded.kind !== 'embed') throw new Error('expected embed callback result');
                authorityCallbackVectors = embedded.vectors;
              },
            );
            return { output: 'recall_story NWM ok', metadata: { ok: true } };
          } catch (error) {
            toolFailures.push({
              tool: call.toolName,
              error:
                error instanceof Error
                  ? `${error.name}: ${error.message}\n${error.stack}`
                  : String(error),
            });
            throw error;
          }
        },
      );
      expect(toolFailures).toEqual([]);
      expect(turn).toMatchObject({ status: 'completed' });
      expect(authorityCallbackVectors).toEqual([[1, 0, 0, 0]]);
      expect(fetchMock).toHaveBeenCalledOnce();

      const attempts = withNativeReadonlySnapshot(res7Dir, (tx) =>
        tx.allSync<{
          phase: string;
          status: string;
          model_id: string;
          outcome_json: string | null;
        }>('SELECT phase, status, model_id, outcome_json FROM closure_pi_attempts ORDER BY rowid'),
      );
      const embedAttempt = attempts.find(
        (row) =>
          row.phase === 'sdk-nwm-embedding' &&
          row.status === 'settled' &&
          row.model_id === 'remote-embed',
      );
      expect(embedAttempt).toBeDefined();
      const parsedOutcome = JSON.parse(embedAttempt!.outcome_json ?? 'null') as {
        sdkNwmEmbedding?: { role?: string };
      };
      expect(parsedOutcome.sdkNwmEmbedding?.role).toBe('sdk-retrieval:query_story');
    } finally {
      streamHook.fn = undefined;
      vi.unstubAllGlobals();
      setTaskSlotResolver(undefined);
      await retireVectorIntegration(vectorOwner).catch(() => undefined);
      await closeDialogueHostsForProject(res7Dir);
    }
  }, 30000);

  it('CR-wave6-2 & CR-wave6-4: temporal gate preserves cutoffOrder with 0 disk chapters, keeps >5000 allowedChapterIds without truncation, does not pad non-matching fallback chapters, and LocalRerankerProvider retires orphaned aborted sessions cleanly', async () => {
    // 1. Over-bound searchClosure message explicitly reports count > max and batching requirement
    await expect(
      searchClosure(
        projectId,
        '石桥',
        {
          k: 2,
          allowedChapterIds: Array.from(
            { length: ALLOWED_CHAPTER_IDS_MAX + 1 },
            (_, i) => `ch-${i}`,
          ),
        },
        { resolveModel: () => null },
      ),
    ).rejects.toThrow(
      `closure-retrieval:allowed-chapter-ids-over-bound:${ALLOWED_CHAPTER_IDS_MAX + 1}>${ALLOWED_CHAPTER_IDS_MAX}`,
    );

    // 2. Fallback scan with queryTerms.length > 0 must NOT pad unrelated chapters when nothing matches
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-1.md'),
      '# 第一章\n\n普通日常集市闲谈。\n',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-2.md'),
      '# 第二章\n\n客栈夜话饮茶。\n',
      'utf8',
    );
    saveProject(projectDir, doc);

    const noMatchCtx = await queryNovelTemporalContext({
      projectPath: projectDir,
      query: '绝对不存在的关键词xyz987',
      asOfEpisodeId: 'ep-2',
      limit: 6,
    });
    expect(noMatchCtx.items.filter((i) => i.sourceKind === 'chapter')).toHaveLength(0);

    // 3. Zero disk chapter files + cutoffOrder still enforces temporal cutoff in searchClosure + world_state
    const zeroDiskDir = path.join(fixture.home, 'work-zero-disk');
    mkdirSync(path.join(zeroDiskDir, 'chapters'), { recursive: true });
    const zeroDiskDoc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Zero Disk Chapters', 'novel'),
      episode_outlines: [
        { id: 'ep-1', index: 1, title: '第一集' },
        { id: 'ep-2', index: 2, title: '第二集' },
        { id: 'ep-3', index: 3, title: '第三集（未来剧透）' },
      ],
      novel: { chapters: [] },
      asset_cards: assetCardsSchema.parse([
        {
          id: 'ep-3-spoiler-card',
          type: 'prop',
          name: '第3集秘宝',
          summary: '石桥未来剧透密藏',
          tags: ['spoiler'],
          firstAppearance: 'ep-3',
          relationships: [],
          sourceRefs: [],
          status: 'draft',
        },
      ]),
    });
    saveProject(zeroDiskDir, zeroDiskDoc);
    ensureProject({
      name: 'Zero Disk Chapters',
      type: 'novel',
      localFingerprint: path.resolve(zeroDiskDir),
      path: path.resolve(zeroDiskDir),
    });
    const zeroProjectId = getProject(path.resolve(zeroDiskDir))!.projectId;
    await reindexAssetCards(zeroDiskDir);
    const zeroSum3 = chapterStateSummarySchema.parse({
      episodeId: 'ep-3',
      episodeIndex: 3,
      storyTimeStart: null,
      storyTimeEnd: null,
      synopsis: '星髓密钥未来大结局剧透真相',
    });
    upsertChapterSummary(zeroProjectId, {
      episodeId: 'ep-3',
      episodeIndex: 3,
      storyTimeEnd: null,
      summary: zeroSum3,
      tokenEstimate: 30,
      truncated: false,
      patchRowidHigh: 0,
      basis: { sourceRefs: [] },
    });
    observeSourceLive(zeroDiskDir, {
      work: { namespace: 'project', registryId: zeroProjectId, workId: zeroDiskDoc.meta.id },
      domain: 'chapter-summary',
      sourceId: 'ep-3',
    });
    await reindexChapterSummaryEntry(zeroProjectId, zeroDiskDir, 'ep-3', {
      resolveModel: () => null,
    });

    const zeroDiskCtx = await queryNovelTemporalContext({
      projectPath: zeroDiskDir,
      query: '石桥',
      asOfEpisodeId: 'ep-2',
      limit: 6,
    });
    expect(
      zeroDiskCtx.items.some(
        (i) =>
          i.excerpt.includes('石桥未来剧透密藏') ||
          i.excerpt.includes('星髓密钥未来大结局剧透真相'),
      ),
    ).toBe(false);
    expect(zeroDiskCtx.filteredFutureSpoilerCount).toBeGreaterThanOrEqual(1);

    // 4. >5000 chapters do not silently drop allowedChapterIds past 5000
    const manyDir = path.join(fixture.home, 'work-many-chapters');
    mkdirSync(path.join(manyDir, 'chapters'), { recursive: true });
    const totalMany = ALLOWED_CHAPTER_IDS_MAX + 5;
    for (let idx = 1; idx <= totalMany; idx += 1) {
      const pad = String(idx).padStart(4, '0');
      writeFileSync(path.join(manyDir, 'chapters', `ch-${pad}.md`), `# 第${idx}章\n正文\n`, 'utf8');
    }
    const manyDoc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Many Chapters Novel', 'novel'),
      episode_outlines: Array.from({ length: totalMany }, (_, idx) => ({
        id: `ep-${idx + 1}`,
        index: idx + 1,
        title: `第${idx + 1}集`,
      })),
      novel: {
        chapters: Array.from({ length: totalMany }, (_, idx) => {
          const pad = String(idx + 1).padStart(4, '0');
          return {
            id: `ch-${pad}`,
            title: `第${idx + 1}章`,
            sort_order: idx,
            sections: [
              { id: `sec-${idx + 1}`, sort_order: 0, content_file: `chapters/ch-${pad}.md` },
            ],
          };
        }),
      },
    });
    saveProject(manyDir, manyDoc);
    const manyCtx = await queryNovelTemporalContext({
      projectPath: manyDir,
      query: '石桥',
      asOfEpisodeId: `ep-${ALLOWED_CHAPTER_IDS_MAX + 3}`,
      limit: 4,
    });
    expect(manyCtx.allowedChapterIds).toHaveLength(ALLOWED_CHAPTER_IDS_MAX + 3);

    // 5. LocalRerankerProvider retire()/unload() disposes orphaned session created by mid-flight abort
    let scoreRelease!: () => void;
    const scoreGate = new Promise<void>((resolve) => {
      scoreRelease = resolve;
    });
    let scoreEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      scoreEntered = resolve;
    });
    const disposeSpy = vi.fn(async () => undefined);
    const resources = createLocalResources();
    const reranker = new LocalRerankerProvider(
      {
        load: async () => ({
          fingerprint: 'gte-orphan-test',
          tokenizer: { count: async () => 1, countPair: async () => 1 },
          score: async (_q, docs, signal) => {
            scoreEntered();
            await scoreGate;
            signal.throwIfAborted();
            return docs.map(() => 0.7);
          },
          dispose: disposeSpy,
        }),
      },
      resources,
      'rev-orphan',
    );
    const ac = new AbortController();
    const scorePromise = reranker.score(
      {
        projectId,
        requestId: 'req-orphan',
        logicalQueryId: 'lq-orphan',
        selectionRevision: 'rev-orphan',
        priority: 'foreground',
        signal: ac.signal,
      },
      'query',
      ['doc-1'],
    );
    await enteredPromise;
    ac.abort(new DOMException('client-abort', 'AbortError'));
    const rejected = expect(scorePromise).rejects.toThrow();

    // Start unload() while aborted session is detaching, then release physical score gate
    const unloadPromise = reranker.unload();
    scoreRelease();
    await rejected;
    await unloadPromise;
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  }, 60000);
});
