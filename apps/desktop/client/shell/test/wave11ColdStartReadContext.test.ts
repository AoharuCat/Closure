import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeReadContextSchema, type NativeReadContext } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  readNativeReadContext: vi.fn(),
  notifyUI: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP ?? os.tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({
    warn: mocks.warn,
    debug: mocks.debug,
    info: mocks.info,
    error: mocks.error,
  }),
}));
vi.mock('../main/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/core/toolNotify')>();
  return { ...actual, notifyUI: mocks.notifyUI };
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
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: () => null,
  resolveSummaryModel: () => null,
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));

import { allowPath } from '../main/core/pathGuard';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { deepInquiryReadHandler } from '../main/ipc/toolHandlers/deepInquiryHandlers';

function makeBoundContext(projectDir: string, pov: NativeReadContext['pov']): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath: path.resolve(projectDir),
    sessionId: 'sess-w11',
    workId: 'work-w11',
    originalRequestId: 'req-w11',
    target: { episodeId: 'ep-1', targetOrdinal: 0 },
    presentationOrder: {
      orderedEpisodeIds: ['ep-1'],
      witnessSha256: 'a'.repeat(64),
    },
    h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: pov.kind === 'author' },
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov,
    provenance: { source: 'manual-chapter', manualActionId: 'act-w11' },
    contextSha256: 'b'.repeat(64),
  });
}

describe('Wave 11 Track 3 — cold-start/scope-pending gap splitting & deep_inquiry_read unblocking', () => {
  let emptyProjDir = '';
  let chaptersProjDir = '';

  beforeEach(() => {
    vi.clearAllMocks();
    const base = path.join(
      os.tmpdir(),
      `closure-w11-rc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    emptyProjDir = path.join(base, 'empty-proj');
    chaptersProjDir = path.join(base, 'chapters-proj');
    mkdirSync(emptyProjDir, { recursive: true });
    mkdirSync(chaptersProjDir, { recursive: true });
    allowPath(emptyProjDir);
    allowPath(chaptersProjDir);

    writeFileSync(
      path.join(emptyProjDir, 'project.yaml'),
      [
        'schema_version: 2',
        'meta:',
        '  id: proj-empty-w11',
        '  name: 冷启动空项目',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-11-29T00:00:00.000Z"',
        '  updated_at: "2026-11-29T00:00:00.000Z"',
        'novel:',
        '  chapters: []',
        'storyboard:',
        '  shots: []',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(chaptersProjDir, 'project.yaml'),
      [
        'schema_version: 2',
        'meta:',
        '  id: proj-chapters-w11',
        '  name: 有章节项目',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-11-29T00:00:00.000Z"',
        '  updated_at: "2026-11-29T00:00:00.000Z"',
        'novel:',
        '  chapters:',
        '    - id: ch-0001',
        '      title: 第一章',
        '      sort_order: 0',
        'storyboard:',
        '  shots: []',
      ].join('\n'),
      'utf8',
    );
  });

  afterEach(() => {
    rmBestEffort(path.dirname(emptyProjDir));
  });

  it('splits readGuidanceRefusal gaps into read-context-cold-start-no-chapters for 0-chapter projects', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });

    const res = await handleToolExecute({
      toolId: 'query_story',
      params: { action: 'search', query: '星海' },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11', originalRequestId: 'req-w11-0' },
    });

    expect(res.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:ancestor-unavailable',
      readContextStatus: 'unavailable',
      coldStartNoChapters: true,
      scopePending: false,
      narrativeReadUsage: {
        kind: 'story',
        status: 'unavailable',
        gaps: ['read-context-cold-start-no-chapters'],
      },
    });
    expect(res.output).not.toContain('readContextChoices');
  });

  it('splits readGuidanceRefusal gaps into read-context-scope-pending when project already has chapters', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'legacy-missing-evidence',
    });

    const res = await handleToolExecute({
      toolId: 'query_story',
      params: { action: 'search', query: '星海' },
      projectDir: chaptersProjDir,
      sessionId: 'sess-w11',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11', originalRequestId: 'req-w11-1' },
    });

    expect(res.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:legacy-missing-evidence',
      readContextStatus: 'unavailable',
      coldStartNoChapters: false,
      scopePending: true,
      narrativeReadUsage: {
        kind: 'story',
        status: 'unavailable',
        gaps: ['read-context-scope-pending'],
      },
    });
  });

  it('maps source-changed to read-context-source-changed and keeps real faults on read-context-unavailable', async () => {
    mocks.readNativeReadContext.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'source-changed',
    });
    const driftRes = await handleToolExecute({
      toolId: 'query_story',
      params: { action: 'search', query: '星海' },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11', originalRequestId: 'req-w11-drift' },
    });
    expect(driftRes.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:source-changed',
      readContextStatus: 'unavailable',
      coldStartNoChapters: false,
      scopePending: false,
      narrativeReadUsage: {
        status: 'unavailable',
        gaps: ['read-context-source-changed'],
      },
    });

    // Real infrastructure/authority failures MUST remain read-context-unavailable
    for (const realReason of ['producer-unavailable', 'original-input-changed'] as const) {
      mocks.readNativeReadContext.mockResolvedValueOnce({
        status: 'unavailable',
        reason: realReason,
      });
      const faultRes = await handleToolExecute({
        toolId: 'query_story',
        params: { action: 'search', query: '星海' },
        projectDir: emptyProjDir,
        sessionId: 'sess-w11',
        abort: new AbortController().signal,
        nativeTurnReference: { sessionId: 'sess-w11', originalRequestId: `req-${realReason}` },
      });
      expect(faultRes.metadata).toMatchObject({
        ok: false,
        reason: `read-context-unavailable:${realReason}`,
        coldStartNoChapters: false,
        scopePending: false,
        narrativeReadUsage: {
          status: 'unavailable',
          gaps: ['read-context-unavailable'],
        },
      });
    }

    // Missing nativeTurnReference -> read-context-original-required MUST remain read-context-unavailable
    const noRefRes = await handleToolExecute({
      toolId: 'query_story',
      params: { action: 'search', query: '星海' },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11',
      abort: new AbortController().signal,
    });
    expect(noRefRes.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-original-required',
      coldStartNoChapters: false,
      scopePending: false,
      narrativeReadUsage: {
        status: 'unavailable',
        gaps: ['read-context-unavailable'],
      },
    });
  });

  it('unblocks deep_inquiry_read on 0-chapter unscoped sessions, keeps source-changed fail-closed, and rejects non-author POV', async () => {
    // 1. 0-chapter cold-start without readContext (ancestor-unavailable) reaches deepInquiryReadHandler cleanly
    mocks.readNativeReadContext.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    const coldRes = await handleToolExecute({
      toolId: 'deep_inquiry_read',
      params: { runId: 'run-missing-cold' },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11', originalRequestId: 'req-w11-di-cold' },
    });
    // Handler ran (returned normal not-found rather than readContextStatus: 'unavailable')
    expect(coldRes.title).toContain('deep_inquiry_read: run-missing-cold');
    expect(coldRes.metadata?.readContextStatus).not.toBe('unavailable');

    // 2. source-changed on deep_inquiry_read MUST still fail closed
    mocks.readNativeReadContext.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'source-changed',
    });
    const driftRes = await handleToolExecute({
      toolId: 'deep_inquiry_read',
      params: { runId: 'run-missing-drift' },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11', originalRequestId: 'req-w11-di-drift' },
    });
    expect(driftRes.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:source-changed',
      readContextStatus: 'unavailable',
    });

    // 3. Bound non-author POV (character / reader) MUST be explicitly refused by deepInquiryReadHandler
    for (const pov of [
      { kind: 'character' as const, subjectId: 'char-hero' },
      { kind: 'reader' as const },
    ]) {
      const denied = await deepInquiryReadHandler({
        params: { runId: 'run-any' },
        projectDir: chaptersProjDir,
        sessionId: 'sess-w11',
        abort: new AbortController().signal,
        readContext: makeBoundContext(chaptersProjDir, pov),
      });
      expect(denied.metadata).toMatchObject({
        ok: false,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      });
    }

    // 4. Bound author POV acquires & revalidates readContext and reaches handler cleanly
    mocks.readNativeReadContext.mockClear();
    const authorCtx = makeBoundContext(chaptersProjDir, { kind: 'author' });
    mocks.readNativeReadContext.mockResolvedValue({ status: 'qualified', context: authorCtx });
    const authorRes = await handleToolExecute({
      toolId: 'deep_inquiry_read',
      params: { runId: 'run-author-ok' },
      projectDir: chaptersProjDir,
      sessionId: 'sess-w11',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11', originalRequestId: 'req-w11-di-author' },
    });
    expect(mocks.readNativeReadContext).toHaveBeenCalledTimes(2);
    expect(authorRes.metadata?.readContextStatus).not.toBe('unavailable');
    expect(authorRes.title).toContain('deep_inquiry_read: run-author-ok');
  });

  it('unblocks static search_craft delegates on 0-chapter cold-start without readContext while preserving EffectiveRatingTrack Fail-Closed, 00000 sandbox readonly, and source-changed drift', async () => {
    // 1. 0-chapter cold-start with ancestor-unavailable -> craft_catalog_read & craft_doc_read succeed
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });

    const catalogRes = await handleToolExecute({
      toolId: 'craft_catalog_read',
      params: { query: '黄金三章', limit: 30 },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11-craft',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11-craft', originalRequestId: 'req-craft-cold-1' },
    });
    expect(catalogRes.metadata?.ok).toBe(true);
    expect(catalogRes.metadata?.readContextStatus).not.toBe('unavailable');
    expect(catalogRes.metadata?.allowAdult).toBe(false);
    const catalogDocs = (catalogRes.metadata?.docs ?? []) as Array<{ docId: string }>;
    expect(
      catalogDocs.some(
        (d) =>
          d.docId === 'skillref:opening-three-chapters-optimizer/01-meta-formula-and-diagnostics',
      ),
    ).toBe(true);
    expect(catalogDocs.some((d) => d.docId.startsWith('r18-'))).toBe(false);

    const docReadRes = await handleToolExecute({
      toolId: 'craft_doc_read',
      params: {
        docId: 'skillref:opening-three-chapters-optimizer/01-meta-formula-and-diagnostics',
      },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11-craft',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11-craft', originalRequestId: 'req-craft-cold-2' },
    });
    expect(docReadRes.metadata?.ok).toBe(true);
    expect(docReadRes.metadata?.found).toBe(true);
    expect(docReadRes.output).toContain('跨题材');

    // 2. Full-age Fail-Closed: reading an adult_only playbook on 0-chapter public/default project is strictly blocked
    const r18Blocked = await handleToolExecute({
      toolId: 'craft_doc_read',
      params: { docId: 'r18-high-tension-taboo-romance' },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11-craft',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11-craft', originalRequestId: 'req-craft-cold-r18' },
    });
    expect(r18Blocked.metadata?.ok).toBe(false);
    expect(r18Blocked.metadata?.reason).toBe('rating-track-restricted');

    // 3. query_craft on 0-chapter cold-start never triggers ancestor-unavailable
    const queryRes = await handleToolExecute({
      toolId: 'query_craft',
      params: { query: '双拍复合', k: 5 },
      projectDir: emptyProjDir,
      sessionId: 'sess-w11-craft',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w11-craft', originalRequestId: 'req-craft-cold-3' },
    });
    expect(queryRes.metadata?.readContextStatus).not.toBe('unavailable');
    expect(queryRes.metadata?.reason).not.toBe('read-context-unavailable:ancestor-unavailable');

    // 4. 00000 showcase sandbox readonly access stays open and Fail-Closed on adult track
    const sandboxDir = path.join(path.dirname(emptyProjDir), '00000');
    mkdirSync(sandboxDir, { recursive: true });
    allowPath(sandboxDir);
    writeFileSync(
      path.join(sandboxDir, 'project.yaml'),
      [
        'schema_version: 2',
        'meta:',
        '  id: "00000"',
        '  name: 示范沙盒',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-11-29T00:00:00.000Z"',
        '  updated_at: "2026-11-29T00:00:00.000Z"',
        'novel:',
        '  chapters: []',
        'storyboard:',
        '  shots: []',
      ].join('\n'),
      'utf8',
    );
    const sandboxCatalog = await handleToolExecute({
      toolId: 'craft_catalog_read',
      params: { query: '双拍复合', limit: 10 },
      projectDir: sandboxDir,
      sessionId: 'sess-w11-sandbox',
      abort: new AbortController().signal,
      nativeTurnReference: {
        sessionId: 'sess-w11-sandbox',
        originalRequestId: 'req-craft-sandbox-1',
      },
    });
    expect(sandboxCatalog.metadata?.ok).toBe(true);
    expect(sandboxCatalog.metadata?.allowAdult).toBe(false);

    // 5. source-changed drift MUST still fail closed across all craft delegates
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'source-changed',
    });
    for (const call of [
      { toolId: 'craft_catalog_read', params: { limit: 5 } },
      {
        toolId: 'craft_doc_read',
        params: {
          docId: 'skillref:opening-three-chapters-optimizer/01-meta-formula-and-diagnostics',
        },
      },
      { toolId: 'query_craft', params: { query: '双拍复合', k: 3 } },
      { toolId: 'craft_terms_read', params: { query: '节奏' } },
      { toolId: 'decon_canon_read', params: { query: '设定' } },
    ]) {
      const driftRes = await handleToolExecute({
        ...call,
        projectDir: emptyProjDir,
        sessionId: 'sess-w11-craft',
        abort: new AbortController().signal,
        nativeTurnReference: {
          sessionId: 'sess-w11-craft',
          originalRequestId: `req-craft-drift-${call.toolId}`,
        },
      });
      expect(driftRes.metadata, `${call.toolId} must propagate source-changed`).toMatchObject({
        ok: false,
        reason: 'read-context-unavailable:source-changed',
        readContextStatus: 'unavailable',
      });
    }

    // 6. Bound non-author POV (character / reader) MUST be rejected across all 5 craft delegates
    for (const pov of [
      { kind: 'character' as const, subjectId: 'char-hero' },
      { kind: 'reader' as const },
    ]) {
      mocks.readNativeReadContext.mockResolvedValue({
        status: 'qualified',
        context: makeBoundContext(chaptersProjDir, pov),
      });
      for (const call of [
        { toolId: 'craft_catalog_read', params: { limit: 5 } },
        {
          toolId: 'craft_doc_read',
          params: {
            docId: 'skillref:opening-three-chapters-optimizer/01-meta-formula-and-diagnostics',
          },
        },
        { toolId: 'query_craft', params: { query: '双拍复合', k: 3 } },
        { toolId: 'craft_terms_read', params: { query: '节奏' } },
        { toolId: 'decon_canon_read', params: { query: '设定' } },
      ]) {
        const denied = await handleToolExecute({
          ...call,
          projectDir: chaptersProjDir,
          sessionId: 'sess-w11-craft',
          abort: new AbortController().signal,
          nativeTurnReference: {
            sessionId: 'sess-w11-craft',
            originalRequestId: `req-craft-pov-${pov.kind}-${call.toolId}`,
          },
        });
        expect(
          denied.metadata,
          `${call.toolId} (${pov.kind}) must refuse non-author POV`,
        ).toMatchObject({
          ok: false,
          reason: 'author-plan-scope-required',
          readContextStatus: 'unavailable',
        });
      }
    }
  });
});
