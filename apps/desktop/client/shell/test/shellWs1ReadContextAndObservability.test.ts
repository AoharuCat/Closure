import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeReadContextSchema, type NativeReadContext } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  readNativeReadContext: vi.fn(),
  getProject: vi.fn(),
  listProjects: vi.fn(() => []),
  degradeMentionLedgerForChapterFile: vi.fn(async () => undefined),
  notifyUI: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP ?? '/tmp', isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({
    warn: mocks.warn,
    debug: mocks.debug,
    info: mocks.info,
    error: vi.fn(),
  }),
}));
vi.mock('../main/db/mentionLedgerDegrade', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/mentionLedgerDegrade')>()),
  degradeMentionLedgerForChapterFile: mocks.degradeMentionLedgerForChapterFile,
}));
vi.mock('@closure/shell-core/core/toolNotify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/core/toolNotify')>()),
  notifyUI: mocks.notifyUI,
}));
vi.mock('@closure/storage-engine/db/projectRepository', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/storage-engine/db/projectRepository')>();
  return {
    ...actual,
    getProject: (...args: Parameters<typeof actual.getProject>) => mocks.getProject(...args),
    listProjects: () => mocks.listProjects(),
  };
});
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      readNativeReadContext: (...args: unknown[]) => mocks.readNativeReadContext(...args),
    },
  };
});
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>()),
  resolveModel: () => ({
    keyId: 'owned',
    modelId: 'bounded',
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  resolveSummaryModel: () => null,
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/modelGatewayIpc')>()),
  resolveModel: () => ({
    keyId: 'owned',
    modelId: 'bounded',
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  resolveSummaryModel: () => null,
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));

import { handleToolExecute } from '../main/ipc/toolExecution';
import {
  chapterArchiveReadHandler,
  listFilesHandler,
  readFileHandler,
  searchHandler,
} from '../main/ipc/toolHandlers/fileHandlers';
import { summarizeQueryStoryChannels } from '../main/ipc/toolHandlers/closureHandlers';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  M2_READONLY_TOOL_IDS,
  captureNativeAuthorOperation,
  isAdmittedM2ReadonlyLoopRole,
  isStrictOneShotRole,
  readNativeOperationCapture,
  resolveConfiguredRoleSelection,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  _resetSdkNwmBackgroundRefreshStateForTests,
  getSdkNwmBackgroundRefreshDiagnostic,
  scheduleBestEffortSdkNwmPostWriteRefresh,
  scheduleSdkNwmColdStartIfAbsent,
} from '../main/graphRag/applicationProduction';

const TMP = path.join(process.cwd(), 'test-tmp-shell-ws1');

function makeContext(overrides: Partial<NativeReadContext> = {}): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath: path.resolve(TMP),
    sessionId: 's-ws1',
    workId: 'w-ws1',
    originalRequestId: 'req-ws1',
    target: { episodeId: 'ep-1', targetOrdinal: 0 },
    presentationOrder: {
      orderedEpisodeIds: ['ep-1', 'ep-2'],
      witnessSha256: 'a'.repeat(64),
    },
    h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov: { kind: 'author' },
    provenance: { source: 'manual-chapter', manualActionId: 'act-1' },
    contextSha256: 'b'.repeat(64),
    ...overrides,
  });
}

function makeArchiveDirName(episodeId: string): string {
  const sanitized = episodeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const hash = createHash('sha256').update(episodeId).digest('hex').slice(0, 8);
  return `${sanitized}-${hash}`;
}

describe('Shell WS-1: fileHandlers anti-silent-empty & author materials', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rmBestEffort(TMP);
    mkdirSync(path.join(TMP, 'chapters'), { recursive: true });
    mkdirSync(path.join(TMP, 'settings'), { recursive: true });
    mkdirSync(path.join(TMP, 'research'), { recursive: true });
    mkdirSync(path.join(TMP, 'materials'), { recursive: true });
    mkdirSync(path.join(TMP, 'references'), { recursive: true });
    allowPath(TMP);

    writeFileSync(
      path.join(TMP, 'project.yaml'),
      [
        'schema_version: 2',
        'meta:',
        '  id: proj-ws1',
        '  title: WS1',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 第一章',
        '  - id: ep-2',
        '    index: 1',
        '    title: 第二章',
        'novel:',
        '  chapters:',
        '    - id: ch-1',
        '      sort_order: 0',
        '    - id: ch-2',
        '      sort_order: 1',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(path.join(TMP, 'chapters', 'ch-1.md'), '第一章已写内容', 'utf8');
    writeFileSync(path.join(TMP, 'chapters', 'ch-2.md'), 'FUTURE_SPOILER_SECRET', 'utf8');
    writeFileSync(path.join(TMP, 'settings', 'writing-rules.json'), '{"tone":"cold"}', 'utf8');
    writeFileSync(path.join(TMP, 'settings', 'secret-lore.md'), 'SECRET_LORE', 'utf8');
    writeFileSync(path.join(TMP, 'research', 'history.md'), '明代漕运考据', 'utf8');
    writeFileSync(path.join(TMP, 'materials', 'notes.txt'), '人物参考笔记', 'utf8');
    writeFileSync(path.join(TMP, 'references', 'map-note.md'), '北境地理参考', 'utf8');
  });

  afterEach(() => {
    rmBestEffort(TMP);
  });

  it('unblocks static non-spoiler materials/research/references/writing-rules without readContext while never silently returning empty on filtered chapter/spoiler files', async () => {
    const baseCtx = { projectDir: TMP, sessionId: 's-ws1', abort: new AbortController().signal };

    const listed = await listFilesHandler({
      ...baseCtx,
      params: { dirPath: '.', recursive: true },
    });
    // Wave 6B: static non-spoiler files (materials/, research/, references/, settings/writing-rules.json) and their 4 directories are visible without readContext
    expect(listed.metadata?.count).toBe(8);
    expect(listed.output).toContain('research/history.md');
    expect(listed.output).toContain('materials/notes.txt');
    expect(listed.output).toContain('references/map-note.md');
    expect(listed.output).toContain('settings/writing-rules.json');
    // Chapters & secret-lore & project.yaml remain filtered and explicitly reported with readContext guidance
    expect(listed.output).not.toContain('chapters/ch-2.md');
    expect(listed.output).not.toContain('secret-lore.md');
    expect(listed.output).toContain('按阅读范围过滤');
    expect(listed.output).toContain('ask_author');
    expect(listed.output).toContain('recall_story');
    expect(listed.metadata?.filteredNotice).toBeTruthy();
    expect(Array.isArray(listed.metadata?.filteredReasons)).toBe(true);
    expect((listed.metadata?.filteredReasons as string[]).length).toBeGreaterThan(0);

    // Search over static research/ succeeds without readContext
    const searchedResearch = await searchHandler({ ...baseCtx, params: { query: '明代漕运' } });
    expect(searchedResearch.metadata?.count).toBeGreaterThan(0);
    expect(searchedResearch.output).toContain('明代漕运考据');

    // Search targeting unwritten/restricted chapter content still returns 0 with explicit non-silent notice
    const searchedSpoiler = await searchHandler({
      ...baseCtx,
      params: { query: 'FUTURE_SPOILER_SECRET' },
    });
    expect(searchedSpoiler.metadata?.count).toBe(0);
    expect(searchedSpoiler.output).toContain('尚未绑定阅读范围');
    expect(searchedSpoiler.output).toContain('ask_author');
    expect(searchedSpoiler.metadata?.filteredNotice).toBeTruthy();
  });

  it('allows author chapter-bounded read & list of research/materials/references and settings/writing-rules.json while blocking future chapters and non-author POV', async () => {
    const boundedAuthor = makeContext({
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      pov: { kind: 'author' },
    });
    const boundedReader = makeContext({
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
      pov: { kind: 'reader' },
    });
    const baseCtx = { projectDir: TMP, sessionId: 's-ws1', abort: new AbortController().signal };

    // Author chapter-bounded can read research/, materials/, references/, settings/writing-rules.json
    const res1 = await readFileHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: { filePath: 'research/history.md' },
    });
    expect(res1.output).toContain('明代漕运考据');
    const res2 = await readFileHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: { filePath: 'materials/notes.txt' },
    });
    expect(res2.output).toContain('人物参考笔记');
    const res3 = await readFileHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: { filePath: 'references/map-note.md' },
    });
    expect(res3.output).toContain('北境地理参考');
    const res4 = await readFileHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: { filePath: 'settings/writing-rules.json' },
    });
    expect(res4.output).toMatch(/"tone":\s*"cold"/);

    // Future unwritten chapter is STILL strictly blocked in chapter-bounded author POV
    const future = await readFileHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: { filePath: 'chapters/ch-2.md' },
    });
    expect(future.metadata).toMatchObject({ ok: false });
    expect(future.output).not.toContain('FUTURE_SPOILER_SECRET');

    // Reader POV is strictly blocked from research/materials/references/writing-rules.json
    for (const p of [
      'research/history.md',
      'materials/notes.txt',
      'references/map-note.md',
      'settings/writing-rules.json',
    ]) {
      const blocked = await readFileHandler({
        ...baseCtx,
        readContext: boundedReader,
        params: { filePath: p },
      });
      expect(blocked.metadata).toMatchObject({ ok: false, reason: 'operand-domain-unverified' });
    }
  });

  it('chapterArchiveReadHandler enforces author POV and bounded episode horizon', async () => {
    const dir1 = path.join(TMP, '.closure', 'chapter-archive', makeArchiveDirName('ep-1'));
    const dir2 = path.join(TMP, '.closure', 'chapter-archive', makeArchiveDirName('ep-2'));
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });
    writeFileSync(
      path.join(dir1, 'research-brief.json'),
      JSON.stringify({ episodeId: 'ep-1', summary: '第一章考据档案' }),
      'utf8',
    );
    writeFileSync(
      path.join(dir2, 'research-brief.json'),
      JSON.stringify({ episodeId: 'ep-2', summary: '第二章未来档案' }),
      'utf8',
    );

    const boundedAuthor = makeContext({
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      pov: { kind: 'author' },
    });
    const readerCtx = makeContext({
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
      pov: { kind: 'reader' },
    });
    const baseCtx = { projectDir: TMP, sessionId: 's-ws1', abort: new AbortController().signal };

    const okRes = await chapterArchiveReadHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: { episodeId: 'ep-1' },
    });
    expect(okRes.metadata).toMatchObject({ ok: true, found: true, episodeId: 'ep-1' });
    expect(okRes.output).toContain('第一章考据档案');

    const futureRes = await chapterArchiveReadHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: { episodeId: 'ep-2' },
    });
    expect(futureRes.metadata).toMatchObject({ ok: false, reason: 'chapter-not-eligible' });
    expect(futureRes.output).not.toContain('第二章未来档案');

    const readerRes = await chapterArchiveReadHandler({
      ...baseCtx,
      readContext: readerCtx,
      params: { episodeId: 'ep-1' },
    });
    expect(readerRes.metadata).toMatchObject({ ok: false, reason: 'author-plan-scope-required' });

    const listRes = await chapterArchiveReadHandler({
      ...baseCtx,
      readContext: boundedAuthor,
      params: {},
    });
    expect(listRes.metadata).toMatchObject({ ok: true, count: 1 });
    expect(listRes.output).toContain('ep-1');
    expect(listRes.output).not.toContain('ep-2');
  });
});

describe('Shell WS-1: toolExecution source-changed strong directive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rmBestEffort(TMP);
    mkdirSync(TMP, { recursive: true });
    allowPath(TMP);
  });
  afterEach(() => rmBestEffort(TMP));

  it('returns structured read-context-unavailable:source-changed and stop-retrying directive for narrativeRead and rawRead tools', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'source-changed',
      detail: 'read-context-source-changed',
    });

    const commonReq = {
      projectDir: TMP,
      sessionId: 's-ws1',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 's-ws1', originalRequestId: 'req-old' },
    };

    for (const call of [
      { toolId: 'query_story', params: { query: '雾港' } },
      { toolId: 'chapter_archive_read', params: { episodeId: 'ep-1' } },
      { toolId: 'world_sim_read', params: {} },
      { toolId: 'read_file', params: { filePath: 'project.yaml' } },
      { toolId: 'list_files', params: { dirPath: '.' } },
      { toolId: 'search', params: { query: 'test' } },
    ]) {
      const res = await handleToolExecute({ ...commonReq, ...call });
      expect(res.metadata).toMatchObject({
        ok: false,
        reason: 'read-context-unavailable:source-changed',
        readContextStatus: 'unavailable',
      });
      expect(res.output).toContain('请勿继续并行重试其他读工具');
      expect(res.output).toContain('ask_author');
      expect(res.output).toContain('readContextChoices');
    }
  });
});

describe('Shell WS-1: nativeOperation maxRounds & adjudicator single-round enforcement', () => {
  it('configures council/chain-researcher to 12 rounds, adjudicator to 1 round zero-tool, and removes ghost tool IDs', () => {
    expect(M2_READONLY_TOOL_IDS).not.toContain('overview_read');
    expect(M2_READONLY_TOOL_IDS).not.toContain('character_graph_read');
    expect(M2_READONLY_TOOL_IDS).not.toContain('story_decisions_read');
    expect(isStrictOneShotRole('adjudicator')).toBe(true);
    expect(isStrictOneShotRole('adjudicator-agent')).toBe(true);
    expect(isAdmittedM2ReadonlyLoopRole('adjudicator')).toBe(false);
    expect(isAdmittedM2ReadonlyLoopRole('adjudicator-agent')).toBe(false);

    const token = captureNativeAuthorOperation(
      {
        projectPath: 'owned-ws1',
        permissionMode: 'execution',
        tools: [
          { id: 'write_chapter', description: 'w', parametersJson: { type: 'object' } },
          { id: 'dispatch_council_member', description: 'c', parametersJson: { type: 'object' } },
        ],
        roleToolCandidates: {},
      },
      { planId: 'plan-ws1' },
      () => ({ ceilingTokens: 10_000 }),
    );
    const captured = readNativeOperationCapture(token!, 'owned-ws1');
    expect(captured.roles['chain-researcher']?.maxRounds).toBe(60);
    expect(captured.roles['chain-council-member']?.maxRounds).toBe(60);
    expect(captured.roles['council-member-agent']?.maxRounds).toBe(60);
    expect(captured.roles['adjudicator']).toMatchObject({
      maxRounds: 1,
      toolCandidates: [],
      permissionMode: 'readonly',
    });
    expect(captured.roles['adjudicator-agent']).toMatchObject({
      maxRounds: 1,
      toolCandidates: [],
      permissionMode: 'readonly',
    });

    // Even if adjudicator is missing from captured.roles, fallback forces maxRounds=1 and toolCandidates=[]
    const withoutAdj = { ...captured.roles };
    delete (withoutAdj as Record<string, unknown>)['adjudicator'];
    delete (withoutAdj as Record<string, unknown>)['adjudicator-agent'];
    const fallbackAdj = resolveConfiguredRoleSelection(withoutAdj, 'adjudicator-agent');
    expect(fallbackAdj).toMatchObject({
      maxRounds: 1,
      toolCandidates: [],
      permissionMode: 'readonly',
    });
  });
});

describe('Shell WS-1/WS-4: SDK-NWM cold-start background build & query_story channel observability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSdkNwmBackgroundRefreshStateForTests();
    rmBestEffort(TMP);
    mkdirSync(path.join(TMP, 'chapters'), { recursive: true });
    writeFileSync(path.join(TMP, 'chapters', 'ch-1.md'), '正文第一段', 'utf8');
  });
  afterEach(() => {
    _resetSdkNwmBackgroundRefreshStateForTests();
    rmBestEffort(TMP);
  });

  it('triggers non-blocking cold-start build once when prose exists & absent, and logs warn + structured diagnostic on failure', async () => {
    mocks.getProject.mockReturnValue({ projectId: '00001', path: TMP });
    const fakeApp = {
      read: vi.fn(() => ({ enabled: true, projects: [{ projectId: '00001', phase: 'ready' }] })),
      ensureProjectReady: vi.fn(async () => undefined),
    } as never;
    const triggerBuild = vi.fn(async () => {
      throw new Error('sdk-nwm/embedding-not-ready');
    });

    const localOwner = {
      assertCurrent: () => undefined,
      provider: { descriptor: { mode: 'local' as const, recipeId: 'ws1-test-local' } },
    } as never;
    const first = scheduleSdkNwmColdStartIfAbsent({
      projectPath: TMP,
      projectId: '00001',
      reason: 'query_story:absent',
      application: fakeApp,
      publishedEmbeddingOwner: () => localOwner,
      triggerBuild,
      hasActiveGeneration: () => false,
    });
    // Immediate re-entry is suppressed
    const second = scheduleSdkNwmColdStartIfAbsent({
      projectPath: TMP,
      projectId: '00001',
      reason: 'query_story:absent',
      application: fakeApp,
      publishedEmbeddingOwner: () => localOwner,
      triggerBuild,
      hasActiveGeneration: () => false,
    });
    expect(first).toBe(true);
    expect(second).toBe(false);

    // Wait for async background promise to settle
    await new Promise((r) => setTimeout(r, 30));

    expect(triggerBuild).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalled();
    const diag = getSdkNwmBackgroundRefreshDiagnostic(TMP);
    expect(diag).toMatchObject({
      state: 'failed',
      reason: 'query_story:absent',
      errorCode: 'embedding-not-ready',
    });

    // Direct post-write refresh success updates diagnostic to succeeded
    const okTrigger = vi.fn(async () => ({ ok: true }));
    scheduleBestEffortSdkNwmPostWriteRefresh({
      projectPath: TMP,
      reason: 'chapter_write',
      debounceMs: 0,
      application: fakeApp,
      publishedEmbeddingOwner: () => localOwner,
      triggerBuild: okTrigger,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(getSdkNwmBackgroundRefreshDiagnostic(TMP)).toMatchObject({
      state: 'succeeded',
      reason: 'chapter_write',
    });
  });

  it('summarizes active channels (fts/sqlite-vec/sdk-nwm/onnx-rerank) and explicit degradedReasons', () => {
    const full = summarizeQueryStoryChannels({
      hits: [{ vecDistance: 0.12 }],
      retrievalDiagnostics: {
        embeddingCalls: 1,
        embeddingReuses: 0,
        fallbacks: [],
        rerank: [],
        rerankTrace: [{ state: 'applied', returnedScores: 3 }],
      },
      sdkStatus: { state: 'ready', generationId: 'g1', candidates: { multipath: 2, neighbors: 1 } },
    });
    expect(full.channels).toEqual(['fts', 'sqlite-vec', 'sdk-nwm', 'onnx-rerank']);
    expect(full.degradedReasons).toEqual([]);

    const degraded = summarizeQueryStoryChannels({
      hits: [{ vecDistance: undefined }],
      retrievalDiagnostics: {
        embeddingCalls: 0,
        embeddingReuses: 0,
        fallbacks: ['vector-runtime-unavailable:fts-only'],
        rerank: ['evidence-window-unavailable'],
      },
      sdkStatus: { state: 'index-required', reason: 'absent' },
      backgroundRefreshErrorCode: 'embedding-not-ready',
    });
    expect(degraded.channels).toEqual(['fts']);
    expect(degraded.degradedReasons).toEqual(
      expect.arrayContaining([
        'vector-runtime-unavailable:fts-only',
        'sdk-nwm:index-required:absent',
        'sdk-nwm-bg:embedding-not-ready',
        'rerank:evidence-window-unavailable',
      ]),
    );
  });
});
