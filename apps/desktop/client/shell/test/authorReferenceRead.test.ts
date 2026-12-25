import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { buildNativeReadContext, projectDocumentSchema } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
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
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { upsertEpisodeMentions } from '@closure/storage-engine/db/mentionLedgerRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  catalogEntriesHandler,
  getEntryHandler,
  queryMentionsHandler,
} from '../main/ipc/toolHandlers/catalogHandlers';
import { queryPromiseHandler } from '../main/ipc/toolHandlers/promiseLedgerHandlers';
import {
  queryArcHandler,
  queryArcSummaryHandler,
} from '../main/ipc/toolHandlers/arcLedgerHandlers';
import type { ToolHandler, ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
let projectDir: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
let projectId: string;
const consumers: Array<[string, ToolHandler, Record<string, unknown>]> = [
  ['catalog_entries', catalogEntriesHandler, {}],
  ['get_entry', getEntryHandler, { entry_id: 'secret-card' }],
  ['query_mentions', queryMentionsHandler, {}],
  ['query_promise', queryPromiseHandler, {}],
  ['query_arc', queryArcHandler, {}],
  ['query_arc_summary', queryArcSummaryHandler, {}],
];

function host(
  mode: 'plan' | 'reader' | 'author' | 'character',
  params: Record<string, unknown>,
): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: mode === 'plan' ? 'whole-book-author-plan' : 'target-chapter',
      pov: mode === 'character' ? 'character' : mode === 'reader' ? 'reader' : 'author',
      ...(mode === 'character' ? { characterSubjectId: 'card-a' } : {}),
    },
    projectPath: projectDir,
    workId: doc.meta.id,
    sessionId: 'native-seam',
    originalRequestId: 'original',
    targetEpisodeId: 'ep-b',
    episodeOutlines: doc.episode_outlines,
    novelChapters: doc.novel!.chapters,
    characterCardIds: ['card-a'],
    characterSubjects: [{ cardId: 'card-a', subjectId: 'subject-a' }],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'fixture-host' },
    hash,
  });
  if (!built.ok) throw new Error(built.reason);
  const context = structuredClone(built.context);
  // Trusted-host seam only; native question/answer provenance has its own real suite.
  return {
    projectDir,
    sessionId: 'native-seam',
    params,
    abort: new AbortController().signal,
    readContext: context,
    validateReadContext: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'author-reference-'));
  mkdirSync(path.join(fixture.home, '.orison', 'data'), { recursive: true });
  projectDir = path.join(fixture.home, 'project');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Actual source fixture', 'novel'),
    episode_outlines: [
      { id: 'ep-a', index: 7, title: 'Earlier' },
      { id: 'ep-b', index: 20, title: 'Target' },
    ],
    novel: {
      chapters: ['ch-a', 'ch-b'].map((id, i) => ({
        id,
        title: id,
        sort_order: i,
        sections: [{ id: `s-${i}`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    },
    promise_registry: {
      promises: [{ id: 'future-promise', title: 'SECRET FUTURE', summary: 'Unpublished payoff' }],
      beats: [
        {
          id: 'beat-p',
          promiseId: 'future-promise',
          sceneRef: 'future-scene',
          episodeId: 'ep-b',
          kind: 'plant',
        },
      ],
      version: 1,
    },
    arc_registry: {
      beats: [
        {
          id: 'beat-a',
          episodeId: 'ep-b',
          episodeIndex: 20,
          arcRef: 'SECRET ARC',
          arcKind: 'line',
          action: 'advance',
        },
      ],
      version: 1,
    },
  });
  allowPath(projectDir);
  saveProject(projectDir, doc);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: path.resolve(projectDir),
  });
  projectId = getProject(path.resolve(projectDir))!.projectId;
  const db = getDb();
  db.prepare(`INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,summary_text,status)
    VALUES (? ,?,'character','asset_card','SECRET NAME','SECRET BODY','known','SECRET SUMMARY','active')`).run(
    'secret-card',
    projectId,
  );
  upsertEpisodeMentions(projectId, 'ep-b', [
    {
      entryId: 'secret-card',
      presence: 'present',
      declared: 1,
      presenceShot: 0,
      coarseHit: 1,
      planLinked: 0,
      coarseCount: 71,
      stateChanged: 0,
      source: 'full',
    },
  ]);
  db.prepare(`INSERT INTO closure_arc_summary (project_id,arc_ref,arc_kind,audit_kind,from_episode_index,to_episode_index,result,token_estimate)
    VALUES (?,'SECRET ARC','line','stagnation',0,150,?,19)`).run(
    projectId,
    JSON.stringify({ findings: [{ secret: 'SECRET AUDIT' }] }),
  );
});
afterEach(() => {
  closeDb();
  resetSqliteVecState();
});

it.each(consumers)(
  '%s refuses bounded reader and character before exposing any aggregate',
  async (_name, handler, params) => {
    for (const mode of ['reader', 'character'] as const) {
      const result = await handler(host(mode, params));
      expect(result.metadata).toMatchObject({
        ok: false,
        reason: 'read-source-qualification-unavailable',
        gap: 'historical-source-closure-unavailable',
      });
      expect(JSON.stringify(result)).not.toMatch(/SECRET|secret-card|future-promise|beat-a|71|150/);
      expect(result.metadata).not.toHaveProperty('count');
      expect(result.metadata).not.toHaveProperty('total');
    }
  },
);

it('allows bounded author reads truncated to <= targetChapter while hiding future records', async () => {
  doc = projectDocumentSchema.parse({
    ...doc,
    episode_outlines: [...(doc.episode_outlines ?? []), { id: 'ep-c', index: 30, title: 'Future' }],
    novel: {
      chapters: [
        ...doc.novel!.chapters,
        {
          id: 'ch-c',
          title: 'ch-c',
          sort_order: 2,
          sections: [{ id: 's-2', sort_order: 0, content_file: 'chapters/ch-c.md' }],
        },
      ],
    },
    promise_registry: {
      version: doc.promise_registry?.version ?? 1,
      promises: [
        ...(doc.promise_registry?.promises ?? []),
        {
          id: 'strictly-future-promise',
          title: 'POST_TARGET_PROMISE',
          summary: 'Future secret payoff',
        },
      ],
      beats: [
        ...(doc.promise_registry?.beats ?? []),
        {
          id: 'beat-future',
          promiseId: 'strictly-future-promise',
          sceneRef: 'future-scene-c',
          episodeId: 'ep-c',
          kind: 'payoff',
        },
      ],
    },
    arc_registry: {
      version: doc.arc_registry?.version ?? 1,
      beats: [
        ...(doc.arc_registry?.beats ?? []),
        {
          id: 'beat-c',
          episodeId: 'ep-c',
          episodeIndex: 30,
          arcRef: 'FUTURE_ONLY_ARC',
          arcKind: 'line',
          action: 'close',
        },
      ],
    },
  });
  saveProject(projectDir, doc);
  upsertEpisodeMentions(projectId, 'ep-c', [
    {
      entryId: 'secret-card',
      presence: 'present',
      declared: 1,
      presenceShot: 0,
      coarseHit: 1,
      planLinked: 0,
      coarseCount: 999,
      stateChanged: 0,
      source: 'full',
    },
  ]);

  for (const [name, handler, params] of consumers) {
    const ctx = host('author', params);
    const result = await handler(ctx);
    expect(ctx.validateReadContext).toHaveBeenCalled();
    expect(result.metadata?.ok).toBe(true);
    const serialized = JSON.stringify(result);
    if (name === 'query_arc_summary') {
      // to_episode_index = 150 > target index 20 -> strictly redacted!
      expect(serialized).not.toMatch(/150|SECRET AUDIT/);
    } else {
      expect(serialized).toMatch(/secret-card|SECRET|future-promise|beat-a|71/);
      expect(serialized).not.toMatch(
        /strictly-future-promise|POST_TARGET_PROMISE|FUTURE_ONLY_ARC|999/,
      );
    }
  }
});

it.each(consumers)(
  '%s preserves actual source-backed author navigation as unverified reference',
  async (_name, handler, params) => {
    const ctx = host('plan', params);
    const result = await handler(ctx);
    expect(result.metadata).toMatchObject({
      ok: true,
      domain: 'author-plan-reference',
      historicalQualification: 'unverified',
      sourceRef: {
        domain: 'project-document',
        sourceId: 'project.yaml',
        work: { workId: doc.meta.id, registryId: projectId },
      },
    });
    expect(JSON.stringify(result)).toMatch(/SECRET|secret-card/);
    expect(ctx.validateReadContext).toHaveBeenCalled();
  },
);

it.each(consumers)('%s refuses missing native host authority', async (_name, handler, params) => {
  const ctx = host('plan', params);
  ctx.validateReadContext = undefined;
  expect((await handler(ctx)).metadata).toMatchObject({
    ok: false,
    gap: 'read-context-unavailable',
  });
});

it.each(consumers)(
  '%s rechecks actual project bytes at delivery and withholds stale output',
  async (_name, handler, params) => {
    const ctx = host('plan', params);
    let calls = 0;
    ctx.validateReadContext = async () => {
      if (++calls === 4)
        writeFileSync(path.join(projectDir, 'project.yaml'), 'changed source bytes');
    };
    const result = await handler(ctx);
    expect(result.metadata).toMatchObject({
      ok: false,
      reason: 'read-source-qualification-unavailable',
    });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|secret-card/);
  },
);

it.each(consumers)(
  '%s propagates cancellation at its final host validation',
  async (_name, handler, params) => {
    const ctx = host('plan', params);
    const abort = new AbortController();
    ctx.abort = abort.signal;
    let calls = 0;
    ctx.validateReadContext = async () => {
      if (++calls === 4) abort.abort();
    };
    await expect(handler(ctx)).rejects.toMatchObject({ name: 'AbortError' });
  },
);

it('does not issue a latest-time world aggregate for unknown-T author navigation', async () => {
  const result = await queryMentionsHandler(host('plan', { view: 'gap_stats' }));
  expect(result.metadata).toMatchObject({
    ok: false,
    gap: 'mention-time-source-closure-unavailable',
  });
  expect(result.metadata).not.toHaveProperty('anchorStoryTime');
});
