// Real handleToolExecute -> real exported query handler -> frozen Task2 leaf + private overlay.
// Native/read/source ports are controlled unit inputs; no SQLite or App acceptance is claimed.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { classifyTool } from '../../../agent/src/runtime/toolPolicy';
import { fitSourceOccurrenceOutputBudget } from '../main/ipc/toolHandlers/groundedBeatOccurrences';

const state = vi.hoisted(() => ({
  body: '',
  original: '',
  document: {} as Record<string, unknown>,
  view: {} as Record<string, unknown>,
  receipt: {} as Record<string, unknown>,
  context: {} as Record<string, unknown>,
  readerCalls: [] as Record<string, unknown>[],
  scopeAssertions: 0,
  documentReads: 0,
  outerEntered: undefined as (() => void) | undefined,
  outerRelease: undefined as (() => void) | undefined,
  outerGate: undefined as Promise<void> | undefined,
  unexpected: vi.fn(() => {
    throw new Error('unexpected-remote-model-write-or-unrelated-handler');
  }),
  detached: vi.fn(),
}));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytesHash = (value: string) => createHash('sha256').update(value).digest('hex');
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  classifyTool,
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ info: () => undefined }) }));
vi.mock('../main/ipc/pathGuard', () => ({ assertSafePath: () => undefined }));
vi.mock('../main/db/retrievalQuerySession', () => ({
  currentRetrievalQuerySession: () => undefined,
}));
vi.mock('../main/ipc/nativeChapterCandidateApply', () => ({
  acceptNativeChapterCandidateHandler: state.unexpected,
}));
vi.mock('../main/ipc/workbenchApply', () => ({
  usesWorkbenchDescription: () => false,
  applyWorkbenchDescription: state.unexpected,
}));
vi.mock('../main/ipc/workbenchEffects', () => ({
  assertWorkbenchSourceEffectSupported: state.unexpected,
  workbenchEffectTargets: state.unexpected,
}));
vi.mock('../main/runtime/piDurable/workbenchWriteGuard', () => ({
  withWorkbenchWriteGuard: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/workbenchHandlers', () => ({
  workbenchReadDiscussionHandler: state.unexpected,
  workbenchReadHandler: state.unexpected,
  workbenchRequestExecutionHandler: state.unexpected,
  workbenchWriteDraftHandler: state.unexpected,
  workbenchReadDraftHandler: state.unexpected,
  workbenchDiscoverDraftsHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/fileHandlers', () => ({
  readFileHandler: state.unexpected,
  writeFileHandler: state.unexpected,
  listFilesHandler: state.unexpected,
  searchHandler: state.unexpected,
  chapterArchiveReadHandler: state.unexpected,
  materialLibraryReadHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/chapterHandlers', () => ({
  chapterListHandler: state.unexpected,
  chapterReadHandler: state.unexpected,
  chapterWriteHandler: state.unexpected,
  rewritePassageHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/outlineHandlers', () => ({
  outlineReadHandler: state.unexpected,
  outlineUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/sceneGraphHandlers', () => ({
  sceneGraphReadHandler: state.unexpected,
  sceneGraphUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/overviewHandlers', () => ({
  overviewUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/genreContractHandlers', () => ({
  genreContractUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/imageHandlers', () => ({
  generateImageHandler: state.unexpected,
  editImageHandler: state.unexpected,
  assessVisualOpportunitiesHandler: state.unexpected,
  proposeVisualGenerationHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/gitHandlers', () => ({
  gitStatusHandler: state.unexpected,
  gitLogHandler: state.unexpected,
  gitCommitHandler: state.unexpected,
  gitDiffHandler: state.unexpected,
  gitCreateCheckpointHandler: state.unexpected,
  proposeGitRestoreHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/projectHandlers', () => ({
  projectMetaHandler: state.unexpected,
  projectStructuredReadHandler: state.unexpected,
  memoryQueryHandler: state.unexpected,
  memoryUpdateHandler: state.unexpected,
  skillHandler: state.unexpected,
  listStaleFieldsHandler: state.unexpected,
  dismissStaleFieldsHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/closureHandlers', () => ({
  queryStoryHandler: state.unexpected,
  queryRelationsHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/closureCraftHandlers', () => ({
  craftCatalogReadHandler: state.unexpected,
  craftDocReadHandler: state.unexpected,
  queryCraftHandler: state.unexpected,
  craftTermsReadHandler: state.unexpected,
  deconCanonReadHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/catalogHandlers', () => ({
  catalogEntriesHandler: state.unexpected,
  getEntryHandler: state.unexpected,
  queryMentionsHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/mentionLedgerHandlers', () => ({
  degradeEpisodeMentionsHandler: state.unexpected,
  recordEpisodeMentionsHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/infoReleaseHandlers', () => ({
  infoReleaseMapReadHandler: state.unexpected,
  infoReleaseMapUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/emotionCurveHandlers', () => ({
  emotionCurveReadHandler: state.unexpected,
  emotionCurveUpdateHandler: state.unexpected,
  growthCurveReadHandler: state.unexpected,
  pacingCurveReadHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/worldStateHandlers', () => ({
  amendWorldStateHandler: state.unexpected,
  buildWorldSnapshotHandler: state.unexpected,
  findWorldRefsHandler: state.unexpected,
  materializeChapterSummaryHandler: state.unexpected,
  queryChapterSummaryHandler: state.unexpected,
  queryCognitionGraphHandler: state.unexpected,
  queryCognitionHandler: state.unexpected,
  queryWorldSliceHandler: state.unexpected,
  queryWorldStateHandler: state.unexpected,
  writeWorldEventsHandler: state.unexpected,
  worldTableDefineHandler: state.unexpected,
  worldTableMutateHandler: state.unexpected,
  worldTableQueryHandler: state.unexpected,
  worldSimReadHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/feedbackLedgerHandlers', () => ({
  feedbackLedgerReadHandler: state.unexpected,
  feedbackLedgerWriteHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/wikiHandlers', () => ({
  wikiReadHandler: state.unexpected,
  wikiSearchHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/searchHandlers', () => ({ webSearchHandler: state.unexpected }));
vi.mock('../main/ipc/toolHandlers/fetchHandlers', () => ({
  renderPageHandler: state.unexpected,
  webFetchHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/parseDocumentHandlers', () => ({
  parseDocumentHandler: state.unexpected,
  createParseDocumentHandler: () => state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/analyzeImageHandlers', () => ({
  analyzeImageHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/craftCurationHandlers', () => ({
  saveCraftDocHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/assetCardsHandlers', () => ({
  assetCardsUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/settingMdHandlers', () => ({
  settingMdUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/styleInputHandlers', () => ({
  requestStyleInputHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/storySyncHandlers', () => ({
  storySyncApplyHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/storyDecisionHandlers', () => ({
  storyDecisionsUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/curveHandlers', () => ({
  growthCurveUpdateHandler: state.unexpected,
  pacingCurveUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/episodeOutlinesHandlers', () => ({
  episodeOutlinesUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/creativeBriefHandlers', () => ({
  creativeBriefUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/creativePreferencesHandlers', () => ({
  creativePreferencesUpdateHandler: state.unexpected,
}));
vi.mock('../main/ipc/toolHandlers/authorProfileHandlers', () => ({
  authorProfileUpdateHandler: state.unexpected,
}));
vi.mock('../main/fs/projectWriteLock', () => ({
  withProjectLock: state.unexpected,
  projectWriteKey: state.unexpected,
  registerShadowWorkspaceLockResolver: vi.fn(),
}));
vi.mock('../main/ipc/toolHandlers/effectEvidence', () => ({ effectApplied: state.unexpected }));
vi.mock('../main/runtime/piDurable/nativeArcCompletion', () => ({
  readNativeCompletedArcAudit: state.unexpected,
  assertNativeArcPublicationTarget: state.unexpected,
}));
vi.mock('../main/db/index', () => ({ getDb: state.unexpected }));
vi.mock('../main/db/arcSummaryRepository', () => ({
  readLatestArcSummarySnapshot: state.unexpected,
  upsertArcSummary: state.unexpected,
}));
vi.mock('../main/db/arcSummaryQualification', () => ({
  arcSummaryHistoryProjection: state.unexpected,
  arcSummaryQualification: state.unexpected,
}));
vi.mock('../main/db/narrativeReadQualification', () => ({
  NarrativeReadScope: {
    open: async (_project: string, ctx: ToolHandlerContext) => {
      await ctx.validateReadContext!();
      const capturedBody = state.body;
      return {
        context: state.context,
        chapters: new Map([['one', { episodeId: 'ep1', ordinal: 0, targetPreEdit: false }]]),
        qualifyRefs: async () => true,
        revalidate: async () => {
          await ctx.validateReadContext!();
        },
        assertSourcesCurrent: () => {
          state.scopeAssertions++;
          ctx.abort.throwIfAborted();
          if (state.body !== capturedBody) throw new Error('read-source-changed');
        },
      };
    },
  },
}));
vi.mock('../main/fs/sourceObserver', () => ({
  qualifySource: async () => ({ status: 'current' }),
  resolveProjectWorkIdentity: () => ({
    ok: true,
    identity: { registryId: '10000', workId: 'work' },
  }),
  observeSourceLive: state.unexpected,
}));
vi.mock('../main/db/projectRepository', () => ({ getProject: () => ({ projectId: '10000' }) }));
vi.mock('../main/db/chapterChunkIndexer', () => ({
  readChapterSourceChecked: (
    _project: string,
    _chapter: string,
    consume?: (bytes: Buffer) => void,
  ) => {
    consume?.(Buffer.from(state.body));
    return { kind: 'text', text: state.body };
  },
}));
vi.mock('../main/runtime/piDurable/nativeOperationTool', () => ({
  nativeSourceHash: (value: unknown) => hash(value),
  currentNativeToolOccurrence: () => undefined,
}));
vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>()),
  assertNativeChapterSourceCurrent: state.unexpected,
  nativeChapterCreativeMutations: state.unexpected,
  readNativeChapterProjectDocumentWithSha: () => {
    state.documentReads++;
    return { doc: state.document, sha256: hash(state.document) };
  },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureNativeOperationForAuthor: vi.fn(),
  captureResearchToolParentForProject: vi.fn(),
  nativeDialoguePorts: new Proxy(
    {
      readNativeReadContext: async (input: Record<string, unknown>) => {
        state.readerCalls.push(input);
        if (state.readerCalls.length === 5) {
          state.outerEntered!();
          await state.outerGate;
        }
        return { status: 'qualified', context: state.context };
      },
      readNativeManualChapter: async () => state.view,
      readNativeManualChapterLanding: async () => state.receipt,
    },
    { get: (ports, key) => (key in ports ? ports[key as keyof typeof ports] : state.unexpected) },
  ),
}));
vi.mock('../main/runtime/piDurable/nativeManualChapterRead', () => ({
  readNativeManualChapterDetached: state.detached,
}));
vi.mock('../main/runtime/piDurable/nativeManualChapterAction', () => ({
  assertNativeManualChapterCurrentInTx: state.unexpected,
}));

import { readNativeManualChapterDetached } from '../main/runtime/piDurable/nativeManualChapterRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../main/runtime/piDurable/nativeSessionPresentationWitness';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { queryPromiseHandler } from '../main/ipc/toolHandlers/promiseLedgerHandlers';
import { queryArcHandler } from '../main/ipc/toolHandlers/arcLedgerHandlers';

const projectPath = path.resolve(process.env.TEMP!, 'grounded-caller-synthetic-project');
beforeEach(() => {
  state.body = state.original = 'Unique accepted occurrence.';
  state.readerCalls = [];
  state.scopeAssertions = state.documentReads = 0;
  state.unexpected.mockClear();
  state.detached.mockReset();
  vi.stubGlobal('fetch', state.unexpected);
  const operation = {
    projectPath,
    sessionId: 'manual-author-B',
    originalRequestId: 'completed-original-B',
  };
  const author = {
    kind: 'manual-chapter',
    operation,
    inputEntryId: 'input-B',
    packetSha256: 'a'.repeat(64),
  };
  const candidate = { runId: 'run', chapterId: 'one', candidate: { content: state.body } };
  const params = {
    chapterId: candidate.chapterId,
    runId: candidate.runId,
    candidate: candidate.candidate,
  };
  const sourceRef = {
    work: { namespace: 'project', registryId: '10000', workId: 'work' },
    domain: 'chapter-file',
    sourceId: 'one',
    clock: 'chapter-file-sha',
    revision: bytesHash(state.body),
  };
  const landing = { occurrenceKey: 'landed', paramsHash: hash(params) };
  const groundingRef = {
    version: 1,
    sourceRef,
    episodeId: 'ep1',
    author,
    candidate: { runId: 'run', chapterId: 'one', candidateSha256: hash(candidate) },
    landing,
    span: {
      coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
      bodyStart: 0,
      bodyEnd: state.body.length,
      fullStart: 0,
      fullEnd: state.body.length,
      spanSha256: bytesHash(state.body),
    },
  };
  const beat = { episodeId: 'ep1', grounding: state.body, groundingRef };
  state.document = { arc_registry: { beats: [beat] }, promise_registry: { beats: [beat] } };
  state.view = {
    author,
    cancelled: false,
    result: { entryId: 'completed-result-B', value: { status: 'completed' } },
    chapterId: 'one',
    request: { episodeId: 'ep1' },
    checkpoint: {
      snapshot: {
        runId: 'run',
        artifacts: {
          chapter_accept: candidate,
          native_manual_pre_extraction_landing: {
            candidate,
            result: {
              metadata: {
                type: 'workbench-chapter-landed',
                applied: true,
                sourceObservations: [sourceRef],
              },
            },
          },
        },
      },
    },
  };
  state.detached.mockImplementation(
    (actualOperation: unknown, actor: unknown, expectedAuthor: unknown) => {
      if (
        hash(actualOperation) !== hash(operation) ||
        actor !== 'desktop-main' ||
        hash(expectedAuthor) !== hash(author)
      )
        throw new Error('wrong-historical-original-reference');
      return state.view;
    },
  );
  state.receipt = {
    ...landing,
    mutation: {
      targets: [
        { kind: 'chapter-source', chapterId: 'one', after: { fileSha256: bytesHash(state.body) } },
      ],
    },
  };
  state.context = {
    version: 1,
    workId: 'work',
    contextSha256: 'b'.repeat(64),
    h: { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: false },
    t: { kind: 'unknown', reason: 'fixture' },
    pov: { kind: 'reader' },
    target: { episodeId: 'ep2', chapterId: 'two', targetOrdinal: 1 },
    presentationOrder: { orderedEpisodeIds: ['ep1', 'ep2'] },
  };
});
afterEach(() => {
  state.outerRelease?.();
  vi.unstubAllGlobals();
  expect(state.unexpected).not.toHaveBeenCalled();
});

it.each(
  (['query_arc', 'query_promise'] as const).flatMap((toolId) =>
    (['cancel-author', 'source', 'ledger', 'unchanged-historical'] as const).map((change) => ({
      toolId,
      change,
    })),
  ),
)('real caller $toolId final await: $change', async ({ toolId, change }) => {
  expect(vi.isMockFunction(queryPromiseHandler)).toBe(false);
  expect(vi.isMockFunction(queryArcHandler)).toBe(false);
  const ledgerSha = hash(state.document);
  const evidenceBudget =
    change === 'unchanged-historical' ? undefined : { total_tokens: 128, output_reserve: 96 };
  const available = evidenceBudget
    ? evidenceBudget.total_tokens - evidenceBudget.output_reserve
    : undefined;
  if (available !== undefined) {
    const reason =
      change === 'cancel-author'
        ? 'grounding-author-changed'
        : change === 'ledger'
          ? 'ledger-changed'
          : 'read-source-changed';
    const minimal = {
      title: toolId,
      output: '',
      metadata: { ok: false, reason: 'wire-budget-too-small' },
    };
    const fullGuidance = {
      title: toolId,
      output: '本次阅读范围尚未确定或依据已变化。请通过作者问题选择目标章、视角与时间后再查证。',
      metadata: { ok: false, reason, readContextStatus: 'unavailable' },
    };
    const budgetParams = { projection: 'source-occurrences', budget: evidenceBudget };
    expect(fitSourceOccurrenceOutputBudget(toolId, budgetParams, minimal)).toEqual(minimal);
    expect(fitSourceOccurrenceOutputBudget(toolId, budgetParams, fullGuidance)).toEqual(minimal);
  }
  const outerEntered = new Promise<void>((resolve) => {
    state.outerEntered = resolve;
  });
  state.outerGate = new Promise<void>((resolve) => {
    state.outerRelease = resolve;
  });
  const pending = handleToolExecute({
    toolId,
    params: {
      projection: 'source-occurrences',
      ...(evidenceBudget ? { budget: evidenceBudget } : {}),
    },
    projectDir: projectPath,
    sessionId: 'independent-reader-A',
    abort: new AbortController().signal,
    nativeTurnReference: {
      sessionId: 'independent-reader-A',
      originalRequestId: 'ordinary-completed-reader-A',
    },
  });
  // Attach rejection handling before opening the deliberate await window.
  const delivery = pending.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await outerEntered;
  try {
    expect(state.view.cancelled).toBe(false);
    expect(hash(state.document)).toBe(ledgerSha);
    if (change === 'cancel-author') state.view.cancelled = true;
    if (change === 'source') state.body = 'Changed during the actual outer validation await.';
    if (change === 'ledger') state.document = { ...state.document, changedLedger: true };
  } finally {
    state.outerRelease!();
  }
  const settled = await delivery;
  expect(settled, JSON.stringify(settled)).not.toHaveProperty('error');
  if (!('value' in settled)) throw new Error('caller-rejected-instead-of-typed-refusal');
  const result = settled.value;
  expect(state.readerCalls).toHaveLength(5);
  for (const input of state.readerCalls)
    expect(input).toMatchObject({
      projectPath,
      sessionId: 'independent-reader-A',
      source: 'ordinary',
      originalRequestId: 'ordinary-completed-reader-A',
    });
  expect(state.view.result).toBeDefined();
  if (change === 'unchanged-historical') {
    expect(result.metadata, JSON.stringify(result)).toMatchObject({
      ok: true,
      coverage: 'supported',
      occurrences: [{ quote: state.original }],
    });
    expect(result.output).toContain(state.original);
    expect(state.scopeAssertions).toBeGreaterThanOrEqual(1);
  } else {
    expect(result).toEqual({
      title: toolId,
      output: '',
      metadata: { ok: false, reason: 'wire-budget-too-small' },
    });
    expect(
      fitSourceOccurrenceOutputBudget(
        toolId,
        { projection: 'source-occurrences', budget: evidenceBudget! },
        result,
      ),
    ).toEqual(result);
    expect(result.output).not.toContain(state.original);
    expect(result.metadata?.occurrences ?? []).toEqual([]);
  }
  if (change === 'cancel-author') {
    expect(state.body).toBe(state.original);
    expect(hash(state.document)).toBe(ledgerSha);
  }
  const author = state.view.author as { operation: unknown };
  expect(readNativeManualChapterDetached).toHaveBeenCalled();
  expect(readNativeManualChapterDetached).toHaveBeenLastCalledWith(
    author.operation,
    DEFAULT_NATIVE_DIALOGUE_ACTOR,
    author,
  );
  expect(JSON.stringify(result)).not.toContain('assertSourceOccurrenceDelivery');
  expect(state.unexpected).not.toHaveBeenCalled();
});
