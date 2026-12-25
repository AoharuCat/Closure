import {
  createNativeChapterOperation,
  runWithNativeChapterOperation,
} from '../../../agent/src/nodes/native-chapter-operation';
import { queryArcSummaryHandler } from '../main/ipc/toolHandlers/arcLedgerHandlers';
import { upsertArcSummary } from '../main/db/arcSummaryRepository';
import type { NativeDialoguePorts } from '@closure/shared-contracts';
import {
  queryChapterSummaryHandler,
  queryWorldSliceHandler,
  queryCognitionGraphHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import { catalogEntriesHandler, getEntryHandler } from '../main/ipc/toolHandlers/catalogHandlers';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  buildNativeReadContext,
  chapterStateSummarySchema,
  estimateTextTokens,
  projectDocumentSchema,
  type ResolvedModel,
} from '@closure/shared-contracts';

// All fixtures remain under the owned Job TEMP. Only model IO is mocked; source readers and SQLite are real.
const fixture = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  afterRead: undefined as undefined | (() => void),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      const count = actual.readSync(...args);
      fixture.afterRead?.();
      return count;
    },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  chapterEntryId,
  readChapterSourceChecked,
  reindexChapter,
} from '../main/db/chapterChunkIndexer';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import {
  chapterSummaryEntryId,
  reindexChapterSummaryEntry,
} from '../main/db/chapterSummaryIndexer';
import * as evidenceAssembly from '../main/db/retrievalEvidenceAssembly';
import {
  assembleEvidence,
  expandEvidence,
  locateEvidenceWindow,
} from '../main/db/retrievalEvidenceAssembly';
import {
  resolveReadCharacterSubject,
  resolveRetrievalNames,
} from '@closure/storage-engine/db/retrievalIdentity';
import {
  RetrievalQuerySession,
  currentRetrievalQuerySession,
  withRetrievalQuerySession,
} from '@closure/storage-engine/db/retrievalQuerySession';
import { searchClosure } from '../main/db/closureRetrieval';
import * as vectorIntegration from '../main/db/vectorIntegration';
import { rerankCandidates, setLocalRerankResolver } from '../main/db/closureRerank';
import { LocalRerankerProvider } from '@closure/pi-runtime-host/model/localReranker/provider';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { reindexCraftDoc } from '../main/db/closureCraftIndexer';
import { getCraftKbUserDir } from '@closure/storage-engine/db/craftKbPaths';
import { searchQualifiedWorldRelations, searchRelations } from '../main/db/relationRetrieval';
import { readQualifiedWorld } from '../main/db/qualifiedWorldRead';
import {
  insertWorldSlice,
  publishWorldGeneration,
  upsertChapterSummary,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import { observeSourceLive, qualifyDerived, qualifySource } from '../main/fs/sourceObserver';
import { queryStoryHandler, queryRelationsHandler } from '../main/ipc/toolHandlers/closureHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const model: ResolvedModel = {
  keyId: 'fixture',
  modelId: 'fixture-embedding',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:0',
  apiKey: 'fixture-no-network',
  capability: 'embedding',
};
let projectDir: string;
let projectId: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const chapterIds = ['ch-a', 'ch-b', 'ch-c'];
const episodes = [
  { id: 'ep-c', index: 80, title: 'later' },
  { id: 'ep-a', index: 7, title: 'earlier' },
  { id: 'ep-b', index: 20, title: 'target' },
];

function host(
  pov: 'author' | 'reader' = 'reader',
  at?: number,
  planning = false,
): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: planning ? 'whole-book-author-plan' : 'target-chapter',
      pov,
      ...(at !== undefined ? { storyTime: at } : {}),
    },
    projectPath: projectDir,
    workId: doc.meta.id,
    sessionId: 'native-seam',
    originalRequestId: 'original',
    targetEpisodeId: 'ep-b',
    episodeOutlines: episodes,
    novelChapters: doc.novel!.chapters,
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'fixture-host' },
    hash,
  });
  if (!built.ok) throw new Error(built.reason);
  // This suite starts at the trusted-host port. Exact native transcript proof is tested by the native-flow suite.
  return {
    projectDir,
    sessionId: 'native-seam',
    params: {},
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext: vi.fn(async () => undefined),
  };
}

async function index(chapterId: string, text: string, vector = false) {
  writeFileSync(path.join(projectDir, 'chapters', `${chapterId}.md`), text);
  await reindexChapter(
    projectId,
    projectDir,
    chapterId,
    vector
      ? {
          resolveModel: () => model,
          embedBatch: async (_model, texts) => texts.map(() => [1, ...new Array(1023).fill(0)]),
        }
      : { resolveModel: () => null },
  );
}

beforeEach(() => {
  fixture.home = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'retrieval-evidence-')));
  mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
  projectDir = path.join(fixture.home, 'project');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Evidence fixture', 'novel'),
    episode_outlines: episodes,
    novel: {
      chapters: chapterIds.map((id, i) => ({
        id,
        title: id,
        sort_order: i,
        sections: [{ id: `s-${i}`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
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
  doc.meta.project_id = projectId;
  saveProject(projectDir, doc);
  getDb();
});
afterEach(() => {
  fixture.afterRead = undefined;
  closeDb();
  resetSqliteVecState();
});

describe('qualified narrative retrieval over retained SQLite fixtures', () => {
  async function settingFixture(
    linked: boolean | 'empty',
    body = '# Lore\n\nneedle reference body.\n',
  ) {
    const { assetCardsSchema } = await import('@closure/shared-contracts');
    const { reindexSettingMd } = await import('../main/db/settingMdIndexer');
    doc.asset_cards = assetCardsSchema.parse([{ id: 'hero', type: 'character', name: 'Hero' }]);
    saveProject(projectDir, doc);
    const file = path.join(projectDir, 'settings/lore.md');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `---
id: lore
${linked === 'empty' ? 'linked_entities: []\n' : linked ? 'linked_entities: [hero]\n' : ''}---
${body}`,
    );
    await reindexSettingMd(projectDir, file, {
      resolveModel: () => null,
      resolveSummaryModel: () => null,
    });
    return { file, entryId: `${projectId}:lore`, ctx: host('author', undefined, true) };
  }

  it('qualifies project material against the whole current derived body and rejects old spans on changed text', async () => {
    const { materialSchema } = await import('@closure/shared-contracts');
    const { upsertMaterialRow, materialEntryId } = await import('../main/db/materialIndexer');
    const materialId = 'mat-abcdef012345',
      chunk = 'needle 项目材料🔑。';
    const body = `<!-- mat-chapter index=0 -->\n\n${chunk}\n\n结尾。`;
    const derived = path.join(projectDir, 'materials/.derived/source.md');
    mkdirSync(path.dirname(derived), { recursive: true });
    writeFileSync(derived, `\uFEFF${body.replace(/\n/g, '\r\n')}`);
    const material = materialSchema.parse({
      materialId,
      scope: 'project',
      projectId,
      kind: 'prose',
      name: 'Project material',
      format: 'txt',
      contentHash: `sha256:${'c'.repeat(64)}`,
      status: 'ready',
      provenance: {
        medium: 'other',
        tier: 'unspecified',
        sourcePath: 'materials/source.txt',
        via: 'direct-read',
        extractor: 'builtin-text',
        ingestedAt: '2026-11-01T00:00:00.000Z',
        author: null,
        lang: null,
        originDate: null,
      },
      quality: {
        ok: false,
        scanned: true,
        nonUtf8: false,
        parseNotes: [],
        charCount: body.length,
        chapterDetection: { method: 'regex', confidence: 'low', matchedFormats: [] },
      },
      chapters: [],
      chunkSpans: [
        {
          chapterIndex: 0,
          chunkIndex: 0,
          charStart: body.indexOf(chunk),
          charEnd: body.indexOf(chunk) + chunk.length,
          paraStart: 1,
          paraEnd: 2,
        },
      ],
    });
    upsertMaterialRow(material);
    const observed = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'material',
      sourceId: materialId,
    });
    if (!observed.ok) throw new Error('project-material-observation-unavailable');
    const entryId = materialEntryId(projectId, materialId, 0, 0),
      span = material.chunkSpans[0];
    getDb()
      .prepare(`INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,index_text,chapter_id,chapter_index,char_start,char_end,source_proof_json)
      VALUES (?,?,'material','material','Project material',?,?,?,0,?,?,?)`)
      .run(
        entryId,
        projectId,
        chunk,
        chunk,
        `${materialId}.ch0`,
        span.charStart,
        span.charEnd,
        JSON.stringify({
          work: observed.observation.ref.work,
          projectPath: projectDir,
          refs: [observed.observation.ref],
          derived: [],
        }),
      );
    const ctx = host('author', undefined, true);
    ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata?.error).toBeUndefined();
    expect(result.metadata?.ok).toBe(true);
    expect(result.output).toContain(chunk);
    expect(result.metadata?.sourceEvidence).toMatchObject({
      [entryId]: {
        status: 'verified-current',
        sourceRef: { contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}` },
        materialExtraction: {
          state: 'unverified',
          reason: 'material-extraction-provenance-unavailable',
        },
      },
    });
    writeFileSync(derived, 'replacement current material body');
    expect(() => ctx.assertSourceOccurrenceDelivery!()).toThrow('material-derived-body-changed');
    const changed = await NarrativeReadScope.open(projectId, host('author', undefined, true));
    await changed.prepareEntries();
    expect(changed.proofs.has(entryId)).toBe(false);
    expect(changed.diagnostics.exclusions['material-current-body-anchor-mismatch']).toBe(1);
  });

  it('consumes the real setting input/body basis and rejects source drift at final delivery', async () => {
    const { file, entryId, ctx } = await settingFixture(true);
    ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata?.ok).toBe(true);
    expect(result.output).toContain('needle reference body.');
    expect(result.metadata?.sourceEvidence).toMatchObject({
      [entryId]: {
        status: 'verified-current',
        sourceInput: { relativePath: 'settings/lore.md', entryId },
        settingLinks: { status: 'current', historicalQualification: 'unverified' },
      },
    });
    const assertDelivery = ctx.assertSourceOccurrenceDelivery;
    expect(assertDelivery).toBeTypeOf('function');
    await Promise.resolve();
    writeFileSync(file, '---\nid: lore\nlinked_entities: [hero]\n---\nChanged setting source.');
    expect(() => assertDelivery!()).toThrow('setting-link-source-changed');
  });

  it('refuses an indexed setting body that does not match the actual parsed body', async () => {
    const { entryId, ctx } = await settingFixture(true);
    getDb()
      .prepare('UPDATE closure_entry SET body_text=? WHERE entry_id=?')
      .run('needle substituted body', entryId);
    const scope = await NarrativeReadScope.open(projectId, ctx);
    await scope.prepareEntries();
    expect(scope.proofs.get(entryId)).toMatchObject({
      byteStatus: 'unverified',
      sourceReason: 'setting-link-source-or-body-anchor-mismatch',
      settingLinks: { status: 'stale' },
    });
    expect(scope.proofs.get(entryId)?.sourceInput).toBeUndefined();
    expect(scope.referenceBody(entryId)).toBeUndefined();
  });

  it('consumes the actual v3 completion for a zero-link empty setting document', async () => {
    const { entryId, ctx } = await settingFixture(false, '');
    const scope = await NarrativeReadScope.open(projectId, ctx);
    await scope.prepareEntries();
    expect(scope.proofs.get(entryId)).toMatchObject({
      byteStatus: 'verified-current',
      charStart: 0,
      charEnd: 0,
      sourceInput: { entryId, workId: doc.meta.id },
      settingLinks: { status: 'current', historicalQualification: 'unverified' },
    });
    expect(scope.referenceBody(entryId)).toBe('');
    const row = getDb()
      .prepare('SELECT basis_json FROM closure_setting_link_document WHERE entry_id=?')
      .get(entryId) as { basis_json: string };
    expect(JSON.parse(row.basis_json)).toMatchObject({
      recipe: 'setting-links:id-name-alias:last-win:first-target:document-completion:v3',
      edges: [],
    });
    scope.assertSourcesCurrent();
  });

  it.each([false, 'empty'] as const)(
    'F6 setting zero-edge body retains exact UTF16 source and author scope: %s',
    async (linked) => {
      const body = '# Lore\r\n\r\nneedle🔑作者正文。\r\n尾行';
      const { entryId, ctx } = await settingFixture(linked, body);
      const scope = await NarrativeReadScope.open(projectId, ctx);
      await scope.prepareEntries();
      expect(scope.proofs.get(entryId)).toMatchObject({
        byteStatus: 'verified-current',
        charStart: 0,
        charEnd: body.length,
        sourceInput: { workId: doc.meta.id, entryId, relativePath: 'settings/lore.md' },
        settingLinks: {
          status: 'current',
          domain: 'author-plan-reference',
          historicalQualification: 'unverified',
        },
      });
      expect(scope.referenceBody(entryId)).toBe(body);
      ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
      const result = await queryStoryHandler(ctx);
      expect(result.metadata?.sourceEvidence).toMatchObject({
        [entryId]: {
          status: 'verified-current',
          settingLinks: { status: 'current', historicalQualification: 'unverified' },
        },
      });
      const entries = result.metadata?.entries as Array<{
        entryId: string;
        window: { start: number; end: number; text: string };
        semanticVerification: string;
        domain: string;
        handle?: unknown;
      }>;
      const entry = entries.find((item) => item.entryId === entryId)!;
      expect(entry).toMatchObject({
        semanticVerification: 'unverified',
        domain: 'author-plan-reference',
      });
      expect(body.slice(entry.window.start, entry.window.end)).toBe(entry.window.text);
      expect(entry.window.text).toContain('needle🔑');
      expect(entry.handle).toBeUndefined();
      const readerScope = await NarrativeReadScope.open(projectId, host());
      await readerScope.prepareEntries();
      expect(readerScope.proofs.has(entryId)).toBe(false);
      expect(readerScope.diagnostics.exclusions['aggregate-disclosure-unverified']).toBe(1);
    },
  );

  it.each(['v2-document', 'legacy-relations', 'missing-document'] as const)(
    'F6 setting query cannot back-sign %s; only actual v3 producer can complete it',
    async (legacy) => {
      const { file, entryId, ctx } = await settingFixture(legacy === 'legacy-relations');
      const db = getDb();
      if (legacy === 'v2-document') {
        const row = db
          .prepare('SELECT basis_json FROM closure_setting_link_document WHERE entry_id=?')
          .get(entryId) as { basis_json: string };
        const basis = JSON.parse(row.basis_json);
        basis.recipe = 'setting-links:id-name-alias:last-win:first-target:document-completion:v2';
        db.prepare('UPDATE closure_setting_link_document SET basis_json=? WHERE entry_id=?').run(
          JSON.stringify(basis),
          entryId,
        );
      } else {
        db.prepare('DELETE FROM closure_setting_link_document WHERE entry_id=?').run(entryId);
        if (legacy === 'legacy-relations')
          db.prepare(
            "UPDATE closure_relation SET basis_json=NULL WHERE src_entry_id=? AND source='setting_link'",
          ).run(entryId);
      }
      const retained = () => ({
        document: db
          .prepare('SELECT * FROM closure_setting_link_document WHERE entry_id=?')
          .get(entryId),
        relations: db
          .prepare(
            "SELECT * FROM closure_relation WHERE src_entry_id=? AND source='setting_link' ORDER BY relation_id",
          )
          .all(entryId),
      });
      const before = retained();
      ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
      const result = await queryStoryHandler(ctx);
      expect(result.metadata?.sourceEvidence).toMatchObject({
        [entryId]: {
          status: 'unverified',
          settingLinks: {
            status: legacy === 'v2-document' ? 'stale' : 'unverified',
            historicalQualification: 'unverified',
          },
        },
      });
      expect(
        (result.metadata?.sourceEvidence as Record<string, { sourceInput?: unknown }>)[entryId]
          .sourceInput,
      ).toBeUndefined();
      expect(retained()).toEqual(before);
      const { reindexSettingMd } = await import('../main/db/settingMdIndexer');
      expect(
        await reindexSettingMd(projectDir, file, {
          resolveModel: () => null,
          resolveSummaryModel: () => null,
        }),
      ).toBe(true);
      const current = await NarrativeReadScope.open(projectId, host('author', undefined, true));
      await current.prepareEntries();
      expect(current.proofs.get(entryId)).toMatchObject({
        byteStatus: 'verified-current',
        settingLinks: { status: 'current', historicalQualification: 'unverified' },
      });
    },
  );

  it.each(['metadata', 'inventory'] as const)(
    'F6 setting incomplete %s cannot acquire current-body anchors',
    async (incomplete) => {
      const { file, entryId, ctx } = await settingFixture(false);
      if (incomplete === 'metadata') {
        writeFileSync(
          file,
          '---\nid: lore\nlinked_entities: [hero, 17]\n---\nneedle incomplete metadata.',
        );
        const { reindexSettingMd } = await import('../main/db/settingMdIndexer');
        expect(
          await reindexSettingMd(projectDir, file, {
            resolveModel: () => null,
            resolveSummaryModel: () => null,
          }),
        ).toBe(true);
        expect(
          getDb()
            .prepare('SELECT 1 FROM closure_setting_link_document WHERE entry_id=?')
            .get(entryId),
        ).toBeUndefined();
      } else writeFileSync(path.join(projectDir, 'settings/unreadable.md'), Buffer.from([0xff]));
      const scope = await NarrativeReadScope.open(projectId, ctx);
      await scope.prepareEntries();
      expect(scope.proofs.get(entryId)).toMatchObject({
        byteStatus: 'unverified',
        settingLinks: {
          status: incomplete === 'metadata' ? 'unverified' : 'stale',
          historicalQualification: 'unverified',
        },
      });
      expect(scope.proofs.get(entryId)?.sourceInput).toBeUndefined();
      expect(scope.referenceBody(entryId)).toBeUndefined();
    },
  );

  it.each(['document-witness', 'inventory'] as const)(
    'F6 setting zero-edge final delivery retains the captured %s across its last await',
    async (drift) => {
      const { entryId, ctx } = await settingFixture('empty');
      ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
      const result = await queryStoryHandler(ctx);
      expect(result.metadata?.sourceEvidence).toMatchObject({
        [entryId]: { status: 'verified-current' },
      });
      const assertDelivery = ctx.assertSourceOccurrenceDelivery;
      expect(assertDelivery).toBeTypeOf('function');
      await ctx.validateReadContext!();
      if (drift === 'document-witness')
        getDb().prepare('DELETE FROM closure_setting_link_document WHERE entry_id=?').run(entryId);
      else
        writeFileSync(
          path.join(projectDir, 'settings/later.md'),
          '---\nid: later\n---\nnew unprocessed document',
        );
      expect(() => assertDelivery!()).toThrow(
        drift === 'document-witness'
          ? 'setting-link-rows-changed-during-read'
          : 'setting-link-inventory-changed-during-read',
      );
    },
  );

  it.each(
    (['query', 'expand'] as const).flatMap((action) =>
      (['unchanged', 'source', 'index', 'caller-abort'] as const).map((drift) => ({
        action,
        drift,
      })),
    ),
  )(
    'retains the actual $action witnesses across delivery validation: $drift',
    async ({ action, drift }) => {
      await index('ch-a', 'needle original delivery evidence');
      const controller = new AbortController();
      const ctx = host();
      ctx.abort = controller.signal;
      ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
      if (action === 'expand') {
        const preview = await queryStoryHandler(ctx);
        const entries = preview.metadata?.entries as Array<{ handle?: unknown }>;
        expect(entries[0].handle).toBeDefined();
        ctx.params = {
          action: 'expand',
          evidence_handle: entries[0].handle,
          total_tokens: 8192,
          output_reserve: 128,
        };
      }
      let afterHandler = false;
      ctx.validateReadContext = async () => {
        await Promise.resolve();
        if (!afterHandler) return;
        if (drift === 'source')
          writeFileSync(
            path.join(projectDir, 'chapters/ch-a.md'),
            'replacement source after handler',
          );
        if (drift === 'index')
          getDb()
            .prepare('UPDATE closure_entry SET body_text = ? WHERE project_id = ?')
            .run('replacement index after handler', projectId);
        if (drift === 'caller-abort') controller.abort(new Error('delivery-caller-abort'));
      };
      const saved = await queryStoryHandler(ctx);
      expect(saved.metadata?.ok).toBe(true);
      expect(saved.output).toContain('needle original delivery evidence');
      // This is the trusted callback port. The real IPC outer caller is owned and tested by 1C.
      const assertDelivery = ctx.assertSourceOccurrenceDelivery;
      afterHandler = true;
      await ctx.validateReadContext();
      if (drift === 'unchanged') expect(() => assertDelivery?.()).not.toThrow();
      else
        expect(() => assertDelivery?.()).toThrow(
          drift === 'source'
            ? 'read-source-changed'
            : drift === 'index'
              ? 'read-index-changed'
              : 'delivery-caller-abort',
        );
    },
  );

  it('retains qualified RRF slots when a new request lacks source evidence for scoring', async () => {
    await index('ch-a', 'needle FIRST ' + 'a'.repeat(480) + '\n\nneedle SECOND ' + 'b'.repeat(480));
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const eligibleEntryIds = [...scope.proofs.keys()];
    const baseline = await searchClosure(projectId, 'needle', { k: 2, eligibleEntryIds });
    expect(baseline).toHaveLength(2);
    const session = new RetrievalQuerySession({
      projectId,
      requestId: scope.context.originalRequestId,
      logicalQueryId: scope.context.originalRequestId,
      priority: 'foreground',
      signal: scope.host.abort,
    });
    let submitted = 0;
    const result = await searchClosure(
      projectId,
      'needle',
      { k: 2, eligibleEntryIds, querySession: session },
      {
        resolveRerankModel: () => model,
        rerank: async (_model, _query, docs) => {
          submitted += docs.length;
          return docs.map((_, i) => i);
        },
      },
    );
    expect(result.map((hit) => hit.entryId)).toEqual(baseline.map((hit) => hit.entryId));
    expect(submitted).toBe(0);
    expect(session.diagnostics.rerank).toContain('evidence-window-unavailable');
  });

  it.each(['source-drift', 'cancel'] as const)(
    'settles actual local rerank I/O and preserves qualification on %s',
    async (change) => {
      const root = getCraftKbUserDir();
      mkdirSync(root, { recursive: true });
      const files = new Map<string, string>();
      for (const id of ['first', 'second', 'third']) {
        const file = path.join(root, id + '.md');
        files.set(id, file);
        writeFileSync(
          file,
          `---\nid: ${id}\ntype: technique\n---\n# ${id}\nneedle ${id} current text`,
        );
        await reindexCraftDoc(file, 'user', {
          resolveModel: () => null,
          resolveSummaryModel: () => null,
        });
      }
      const baseline = (await searchCraft('needle', { k: 3 })).map((hit) => hit.craftId);
      expect(baseline).toHaveLength(3);
      const controller = new AbortController(),
        resources = createLocalResources();
      let entered!: () => void,
        physicalClosed = 0;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const traces: Array<{ state: string; reason?: string }> = [];
      const provider = new LocalRerankerProvider(
        {
          load: async () => ({
            fingerprint: 'fixture-lifetime-gte',
            tokenizer: {
              count: async (text) => Array.from(text).length,
              countPair: async (q, d) => Array.from(q + d).length + 3,
            },
            score: async (_query, documents, signal) => {
              entered();
              if (change === 'cancel')
                return new Promise<number[]>((_resolve, reject) =>
                  signal.addEventListener(
                    'abort',
                    () => {
                      physicalClosed++;
                      reject(signal.reason);
                    },
                    { once: true },
                  ),
                );
              await Promise.resolve();
              writeFileSync(files.get(baseline[0])!, 'replacement current source');
              physicalClosed++;
              return documents.map((_, i) => i);
            },
            dispose: async () => undefined,
          }),
        },
        resources,
        'fixture-lifetime-selection',
      );
      setLocalRerankResolver((identity) => ({
        provider,
        context: { ...identity, selectionRevision: provider.selectionRevision },
      }));
      try {
        const pending = searchCraft('needle', {
          k: 3,
          signal: controller.signal,
          rerankIdentity: {
            projectId,
            requestId: 'lifetime-native-request',
            logicalQueryId: 'lifetime-query',
            priority: 'foreground',
            signal: controller.signal,
          },
          onRerankTrace: (trace) => traces.push(trace),
        });
        if (change === 'cancel') {
          const refused = expect(pending).rejects.toThrow('actual-rerank-caller-abort');
          await started;
          controller.abort(new Error('actual-rerank-caller-abort'));
          await refused;
          expect(traces.at(-1)).toMatchObject({ state: 'cancelled', reason: 'cancelled' });
        } else {
          const result = await pending;
          expect(result.map((hit) => hit.craftId)).toEqual(baseline.slice(1));
          expect(result.every((hit) => hit.rerankScore === undefined)).toBe(true);
          expect(traces.at(-1)).toMatchObject({ state: 'fallback', reason: 'source-changed' });
        }
        expect(physicalClosed).toBe(1);
      } finally {
        setLocalRerankResolver(() => null);
        await provider.unload();
        resources.seal();
        await resources.drain();
      }
    },
  );

  it.each(['story', 'craft'] as const)(
    'uses the actual local reranker on frozen qualified %s candidates',
    async (lane) => {
      const ctx = host();
      ctx.params = { query: 'needle', k: 2, total_tokens: 8192, output_reserve: 128 };
      const rerankIdentity = {
        projectId,
        requestId: ctx.readContext!.originalRequestId,
        logicalQueryId: 'fixture-query',
        priority: 'foreground' as const,
        signal: ctx.abort,
      };
      ctx.retrievalQuerySession = new RetrievalQuerySession(rerankIdentity);
      let baseline: string[];
      if (lane === 'story') {
        await index(
          'ch-a',
          'needle FIRST ' + 'a'.repeat(480) + '\n\nneedle SECOND ' + 'b'.repeat(480),
        );
        const scope = await NarrativeReadScope.open(projectId, ctx);
        await scope.prepareEntries();
        baseline = (
          await searchClosure(projectId, 'needle', {
            eligibleEntryIds: [...scope.proofs.keys()],
            k: 2,
          })
        ).map((hit) => hit.entryId);
      } else {
        const root = getCraftKbUserDir();
        mkdirSync(root, { recursive: true });
        for (const id of ['first', 'second']) {
          const file = path.join(root, id + '.md');
          writeFileSync(file, `---\nid: ${id}\ntype: technique\n---\n# ${id}\nneedle ${id} source`);
          await reindexCraftDoc(file, 'user', {
            resolveModel: () => null,
            resolveSummaryModel: () => null,
          });
        }
        baseline = (await searchCraft('needle', { k: 2 })).map((hit) => hit.craftId);
      }
      expect(baseline).toHaveLength(2);
      const resources = createLocalResources();
      let scored = 0;
      const identities: Array<{ requestId: string; logicalQueryId: string; projectId: string }> =
        [];
      const provider = new LocalRerankerProvider(
        {
          load: async () => ({
            fingerprint: 'fixture-gte',
            tokenizer: {
              count: async (text) => Array.from(text).length,
              countPair: async (q, d) => Array.from(q + d).length + 3,
            },
            score: async (_query, documents, signal) => {
              signal.throwIfAborted();
              scored += documents.length;
              return documents.map((_, i) => i);
            },
            dispose: async () => undefined,
          }),
        },
        resources,
        'fixture-owner-selection',
      );
      setLocalRerankResolver((identity) => {
        identities.push(identity);
        return {
          provider,
          context: { ...identity, selectionRevision: provider.selectionRevision },
        };
      });
      try {
        if (lane === 'story') {
          const result = await queryStoryHandler(ctx);
          expect(result.metadata?.ok).toBe(true);
          const hits = result.metadata?.hits as Array<{ entryId: string; rerankScore?: number }>;
          expect(scored).toBeGreaterThanOrEqual(2);
          expect(hits[0].entryId).toBe(baseline[1]);
          expect(hits[0].rerankScore).toBeDefined();
        } else {
          const result = await searchCraft('needle', { k: 2, rerankIdentity });
          expect(scored).toBe(2);
          expect(result.map((hit) => hit.craftId)).toEqual([...baseline].reverse());
        }
        expect(identities[0]).toMatchObject({ projectId, requestId: rerankIdentity.requestId });
      } finally {
        setLocalRerankResolver(() => null);
        await provider.unload();
        resources.seal();
        await resources.drain();
      }
    },
  );

  it('qualifies the real summary producer against its exact derived revision and body before retrieval', async () => {
    await index('ch-a', 'Published chapter supports the summary.');
    const observed = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'chapter-file',
      sourceId: 'ch-a',
    });
    if (!observed.ok) throw new Error(observed.message);
    for (const episodeId of ['ep-a', 'ep-c']) {
      const summary = chapterStateSummarySchema.parse({
        episodeId,
        episodeIndex: 7,
        storyTimeStart: 1,
        storyTimeEnd: 2,
        synopsis: 'needle derived navigation',
        truncated: false,
      });
      upsertChapterSummary(projectId, {
        episodeId,
        episodeIndex: 7,
        storyTimeEnd: 2,
        summary,
        tokenEstimate: 10,
        truncated: false,
        patchRowidHigh: 0,
        basis: { sourceRefs: [observed.observation.ref] },
      });
      await reindexChapterSummaryEntry(projectId, projectDir, episodeId, {
        resolveModel: () => null,
      });
    }
    const ctx = host('reader', 4);
    ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata?.ok).toBe(true);
    const entries = result.metadata?.entries as Array<{
      entryId: string;
      domain: string;
      sourceRef?: { domain: string; revision: string };
      handle?: unknown;
    }>;
    expect(entries.map((entry) => entry.entryId)).toContain(
      chapterSummaryEntryId(projectId, 'ep-a'),
    );
    expect(entries.map((entry) => entry.entryId)).not.toContain(
      chapterSummaryEntryId(projectId, 'ep-c'),
    );
    const entry = entries.find(
      (entry) => entry.entryId === chapterSummaryEntryId(projectId, 'ep-a'),
    )!;
    expect(entry.domain).toBe('derived-chapter-summary');
    expect(result.metadata?.sourceEvidence).toMatchObject({
      [entry.entryId]: { sourceRef: { domain: 'chapter-summary', revision: expect.any(String) } },
    });
    expect(entry.handle).toBeUndefined();
    expect(result.output).toContain('来源: derived-chapter-summary');
    const scope = await NarrativeReadScope.open(projectId, ctx);
    await scope.prepareEntries();
    expect(scope.proofs.has(entry.entryId)).toBe(true);
    getDb()
      .prepare('UPDATE closure_entry SET body_text=? WHERE entry_id=?')
      .run('forged derived body', entry.entryId);
    const changed = await NarrativeReadScope.open(projectId, ctx);
    await changed.prepareEntries();
    expect(changed.proofs.has(entry.entryId)).toBe(false);
    expect(changed.diagnostics.exclusions['summary-anchor-mismatch']).toBe(1);
    writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'Changed actual supporting source');
    await expect(scope.revalidate()).rejects.toThrow(/read-(source|dependency)-changed/);
  });

  it.each(['unknown', 'future'] as const)(
    'does not expose summary state beyond a %s story-time window',
    async (time) => {
      await index('ch-a', 'Published support');
      const observed = observeSourceLive(projectDir, {
        work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
        domain: 'chapter-file',
        sourceId: 'ch-a',
      });
      if (!observed.ok) throw new Error(observed.message);
      const summary = chapterStateSummarySchema.parse({
        episodeId: 'ep-a',
        episodeIndex: 7,
        storyTimeStart: 1,
        storyTimeEnd: 5,
        synopsis: 'future needle summary',
      });
      upsertChapterSummary(projectId, {
        episodeId: 'ep-a',
        episodeIndex: 7,
        storyTimeEnd: 5,
        summary,
        tokenEstimate: 10,
        truncated: false,
        patchRowidHigh: 0,
        basis: { sourceRefs: [observed.observation.ref] },
      });
      await reindexChapterSummaryEntry(projectId, projectDir, 'ep-a', { resolveModel: () => null });
      const scope = await NarrativeReadScope.open(
        projectId,
        host('reader', time === 'future' ? 2 : undefined),
      );
      await scope.prepareEntries();
      expect(scope.proofs.has(chapterSummaryEntryId(projectId, 'ep-a'))).toBe(false);
      expect(scope.diagnostics.exclusions['summary-time-unverified-or-outside-t']).toBe(1);
    },
  );

  it('cancels the default reranker in its protocol fetch operation without retry or a degraded result', async () => {
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let closed = 0;
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          if (!init?.signal) throw new Error('missing actual transport signal');
          init.signal.addEventListener(
            'abort',
            () => {
              closed++;
              reject(init.signal!.reason);
            },
            { once: true },
          );
          entered();
        }),
    );
    try {
      const pending = rerankCandidates(
        'needle',
        [{ bodyText: 'first' }, { bodyText: 'second' }],
        1,
        { resolveModel: () => ({ ...model, capability: 'rerank' }), signal: controller.signal },
      );
      const refusal = expect(pending).rejects.toThrow('transport-caller-abort');
      await started;
      controller.abort(new Error('transport-caller-abort'));
      await refusal;
      expect(closed).toBe(1);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      transport.mockRestore();
    }
  });

  it.each(['unchanged', 'source', 'index'] as const)(
    'refuses %s drift at the actual query final await',
    async (drift) => {
      await index('ch-a', 'needle original evidence');
      const ctx = host();
      ctx.params = { query: 'needle', total_tokens: 8192, output_reserve: 128 };
      let assembled = false,
        crossed = false;
      const actualAssemble = evidenceAssembly.assembleEvidence;
      const assembly = vi
        .spyOn(evidenceAssembly, 'assembleEvidence')
        .mockImplementation((...args) => {
          const result = actualAssemble(...args);
          assembled = true;
          return result;
        });
      const actualRevalidate = NarrativeReadScope.prototype.revalidate;
      const validation = vi
        .spyOn(NarrativeReadScope.prototype, 'revalidate')
        .mockImplementation(async function (this: NarrativeReadScope) {
          await actualRevalidate.call(this);
          if (assembled && !crossed) {
            crossed = true;
            if (drift === 'source')
              writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'new source bytes');
            if (drift === 'index')
              getDb()
                .prepare('UPDATE closure_entry SET body_text = ? WHERE project_id = ?')
                .run('new indexed bytes', projectId);
          }
        });
      try {
        const result = await queryStoryHandler(ctx);
        expect(crossed).toBe(true);
        expect(result.metadata?.ok).toBe(drift === 'unchanged');
        if (drift !== 'unchanged') {
          expect(result.metadata?.hits).toEqual([]);
          expect(result.output).not.toContain('needle original evidence');
        } else expect(result.output).toContain('needle original evidence');
      } finally {
        validation.mockRestore();
        assembly.mockRestore();
      }
    },
  );

  it.each(['unchanged', 'source', 'index'] as const)(
    'refuses %s drift at the actual expansion final await',
    async (drift) => {
      await index('ch-a', 'needle original evidence');
      const scope = await NarrativeReadScope.open(projectId, host());
      await scope.prepareEntries();
      const hits = await searchClosure(projectId, 'needle', {
        eligibleEntryIds: [...scope.proofs.keys()],
      });
      const result = assembleEvidence(
        hits,
        'needle',
        scope,
        { total_tokens: 8192, output_reserve: 128 },
        'scope',
      );
      const original = scope.revalidate.bind(scope);
      let checks = 0;
      scope.revalidate = async () => {
        await original();
        if (++checks === 2) {
          if (drift === 'source')
            writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'new source bytes');
          if (drift === 'index')
            getDb()
              .prepare('UPDATE closure_entry SET body_text = ? WHERE project_id = ?')
              .run('new indexed bytes', projectId);
        }
      };
      const pending = expandEvidence(result.entries[0].handle!, scope, {
        total_tokens: 8192,
        output_reserve: 128,
      });
      if (drift === 'unchanged')
        await expect(pending).resolves.toMatchObject({ stage: 'expanded' });
      else
        await expect(pending).rejects.toThrow(
          drift === 'source' ? 'read-source-changed' : 'read-index-changed',
        );
      expect(checks).toBe(2);
    },
  );

  it('uses a qualified semantic candidate center without claiming a literal hit', async () => {
    const text = 'HEAD '.repeat(25) + 'CENTER ORIGINAL EVIDENCE ' + 'TAIL '.repeat(25);
    await index('ch-a', text);
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    // Fixed dense candidates at the current vector port; real SQL hydration and source qualification remain active.
    const dense = vi
      .spyOn(vectorIntegration, 'searchWriterVectors')
      .mockImplementation(async (_query, _lane, ids) =>
        ids.map((entryId) => ({ entryId, vectorKind: 'chunk', distance: 0.1 })),
      );
    const hits = await searchClosure(projectId, 'unrelated conceptual query', {
      eligibleEntryIds: [...scope.proofs.keys()],
    });
    dense.mockRestore();
    expect(hits).toHaveLength(1);
    expect(hits[0].vecDistance).toBeDefined();
    expect(hits[0].ftsRank).toBeUndefined();
    const result = assembleEvidence(
      hits,
      'unrelated conceptual query',
      scope,
      { total_tokens: 4096, output_reserve: 512 },
      'scope',
      80,
    );
    expect(result.output).toContain('CENTER ORIGINAL EVIDENCE');
    expect(result.output).toContain('语义候选未定位字面匹配');
    expect(result.entries[0].window.match).toBe('semantic-chunk');
    const handle = result.entries[0].handle!;
    expect(text.slice(handle.charStart, handle.charEnd)).toBe(result.hits[0].bodyText);

    // A two-code-unit source has a valid window even when the first trial splits its only character.
    await index('ch-a', '🪷');
    const smallScope = await NarrativeReadScope.open(projectId, host());
    await smallScope.prepareEntries();
    const smallDense = vi
      .spyOn(vectorIntegration, 'searchWriterVectors')
      .mockImplementation(async (_query, _lane, ids) =>
        ids.map((entryId) => ({ entryId, vectorKind: 'chunk', distance: 0.1 })),
      );
    const smallHits = await searchClosure(projectId, 'unrelated conceptual query', {
      eligibleEntryIds: [...smallScope.proofs.keys()],
    });
    smallDense.mockRestore();
    expect(smallHits).toHaveLength(1);
    const small = assembleEvidence(
      smallHits,
      'unrelated conceptual query',
      smallScope,
      { total_tokens: 4096, output_reserve: 512 },
      'scope',
    );
    expect(small.hits).toHaveLength(1);
    expect(small.hits[0].bodyText).toBe('🪷');
    expect(small.omissions).toEqual([]);
    await expect(
      expandEvidence(small.entries[0].handle!, smallScope, {
        total_tokens: 4096,
        output_reserve: 512,
      }),
    ).resolves.toMatchObject({ expandedSpan: { start: 0, end: 2 } });
  });

  it('fills a bounded original parent around a split chunk and expands its same-source handle', async () => {
    const text = '开'.repeat(485) + 'needle PARENT ACROSS CHUNK ' + '后'.repeat(200);
    await index('ch-a', text);
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const hits = await searchClosure(
      projectId,
      'needle',
      { eligibleEntryIds: [...scope.proofs.keys()] },
      { resolveModel: () => null },
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].charEnd).toBeLessThan(text.length);
    const result = assembleEvidence(
      hits,
      'needle',
      scope,
      { total_tokens: 4096, output_reserve: 512 },
      'scope',
      120,
    );
    expect(result.output).toContain('needle PARENT ACROSS CHUNK');
    expect(result.hits[0].charEnd).toBeGreaterThan(hits[0].charEnd!);
    expect(text.slice(result.hits[0].charStart, result.hits[0].charEnd)).toBe(
      result.hits[0].bodyText,
    );
    const expanded = await expandEvidence(result.entries[0].handle!, scope, {
      total_tokens: 4096,
      output_reserve: 512,
    });
    expect(expanded.output).toContain('needle PARENT ACROSS CHUNK');
    expect(expanded.semanticVerification).toBe('unverified');
  });

  it('deduplicates overlapping parent windows across distinct real chunk anchors', async () => {
    const text = '开'.repeat(480) + 'needle ' + '中'.repeat(40) + 'needle ' + '尾'.repeat(180);
    await index('ch-a', text);
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const hits = await searchClosure(
      projectId,
      'needle',
      { eligibleEntryIds: [...scope.proofs.keys()] },
      { resolveModel: () => null },
    );
    expect(hits.length).toBeGreaterThan(1);
    const result = assembleEvidence(
      [...hits, ...hits],
      'needle',
      scope,
      { total_tokens: 4096, output_reserve: 512 },
      'scope',
      150,
    );
    expect(result.hits).toHaveLength(1);
    const spans = result.hits
      .map((hit) => [hit.charStart!, hit.charEnd!])
      .sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++)
      expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
    expect(result.omissions.some((item) => item.reason === 'duplicate-span')).toBe(true);
    for (const hit of result.hits)
      expect(text.slice(hit.charStart, hit.charEnd)).toBe(hit.bodyText);
    const ctx = host();
    ctx.params = { query: 'needle', total_tokens: 4096, output_reserve: 512 };
    const response = await queryStoryHandler(ctx);
    expect(response.metadata).toMatchObject({
      count: 1,
      completeness: 'selected-candidates',
      budget: { omitted: 0 },
    });
    expect(response.metadata?.omissions).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'duplicate-span' })]),
    );
  });

  it('rejects changed candidate offsets and source bytes before parent assembly', async () => {
    await index('ch-a', 'needle current source');
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const hits = await searchClosure(
      projectId,
      'needle',
      { eligibleEntryIds: [...scope.proofs.keys()] },
      { resolveModel: () => null },
    );
    const forged = assembleEvidence(
      [{ ...hits[0], charStart: 1 }],
      'needle',
      scope,
      { total_tokens: 4096, output_reserve: 512 },
      'scope',
    );
    expect(forged.hits).toHaveLength(0);
    expect(forged.omissions[0].reason).toBe('source-anchor-unavailable');
    writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'new source at the old offset');
    expect(() =>
      assembleEvidence(hits, 'needle', scope, { total_tokens: 4096, output_reserve: 512 }, 'scope'),
    ).toThrow('read-source-changed');
  });

  it('preserves phrase-first and term fallback in tail evidence without changing the query', async () => {
    const text = '开'.repeat(2600) + 'Actual NEEDLE OPAL tail; sapphire elsewhere.';
    await index('ch-a', text);
    const ctx = host();
    const query = ' "needle*:  opal" ';
    ctx.params = { query, total_tokens: 4096, output_reserve: 512 };
    const result = await queryStoryHandler(ctx);
    expect(result.output).toContain('Actual NEEDLE OPAL tail');
    expect(result.metadata?.lexical).toMatchObject({
      variants: expect.arrayContaining([query.trim()]),
    });
    expect(
      locateEvidenceWindow('head '.repeat(100) + 'SAPPHIRE original tail', 'missing sapphire', 70),
    ).toMatchObject({ match: 'term', text: expect.stringContaining('SAPPHIRE original tail') });
  });

  it('keeps parent and duplicate candidates in the one complete wire budget with output reserved', async () => {
    await index('ch-a', 'needle parent 🪷 '.repeat(160));
    const ctx = host();
    ctx.params = { query: 'needle', total_tokens: 1800, output_reserve: 512 };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata?.ok).toBe(true);
    expect(Number(result.metadata?.count)).toBeGreaterThan(0);
    expect(result.output).toContain('needle');
    const tokens = estimateTextTokens(JSON.stringify(result));
    expect(tokens).toBeLessThanOrEqual(1288);
    expect(result.metadata?.budget).toMatchObject({
      estimatedInputTokens: tokens,
      outputReserved: 512,
    });
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const hits = await searchClosure(
      projectId,
      'needle',
      { eligibleEntryIds: [...scope.proofs.keys()] },
      { resolveModel: () => null },
    );
    const assembly = assembleEvidence(
      hits,
      'needle',
      scope,
      { total_tokens: 128, output_reserve: 80 },
      'scope',
    );
    expect(assembly.hits).toHaveLength(0);
    expect(assembly.omissions.every((item) => item.reason === 'total-token-budget')).toBe(true);
  });

  it('refuses parent prose for an undisclosed character or a different work while retaining reader reference T', async () => {
    await index('ch-a', 'needle parent with a forecast, not an as-of-T world fact');
    await index('ch-c', 'needle FUTURE_SOURCE_SECRET');
    const reader = host('reader', 1);
    reader.params = { query: 'needle' };
    const delivered = await queryStoryHandler(reader);
    expect(delivered.output).toContain('needle parent');
    expect(delivered.output).not.toContain('FUTURE_SOURCE_SECRET');
    expect(delivered.metadata?.readContext).toMatchObject({
      t: { kind: 'ordinal-bound', ceiling: 1 },
      pov: { kind: 'reader' },
    });
    const built = buildNativeReadContext({
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'character',
        characterSubjectId: 'card-a',
      },
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 'native-seam',
      originalRequestId: 'original',
      targetEpisodeId: 'ep-b',
      episodeOutlines: episodes,
      novelChapters: doc.novel!.chapters,
      characterCardIds: ['card-a'],
      characterSubjects: [{ cardId: 'card-a', subjectId: 'subject-a' }],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'fixture-host' },
      hash,
    });
    if (!built.ok) throw new Error(built.reason);
    const character = await queryStoryHandler({ ...reader, readContext: built.context });
    expect(character.metadata?.count).toBe(0);
    expect(character.output).not.toContain('needle parent');
    expect(character.metadata?.diagnostics).toMatchObject({
      qualification: { exclusions: { 'character-disclosure-span-unverified': 1 } },
    });
    const scope = await NarrativeReadScope.open(projectId, reader);
    await scope.prepareEntries();
    const hits = await searchClosure(
      projectId,
      'needle',
      { eligibleEntryIds: [...scope.proofs.keys()] },
      { resolveModel: () => null },
    );
    const foreign = assembleEvidence(
      [{ ...hits[0], projectId: 'other-work' }],
      'needle',
      scope,
      { total_tokens: 4096, output_reserve: 512 },
      'scope',
    );
    expect(foreign.hits).toHaveLength(0);
    expect(foreign.omissions[0].reason).toBe('source-anchor-unavailable');
  });

  it('releases only a canceled reused embedding consumer while the producer remains pending', async () => {
    const session = new RetrievalQuerySession();
    const abort = new AbortController();
    const identity = {
      modelRevision: 'v1',
      recipe: 'query',
      modality: 'text',
      preprocessing: 'verbatim',
    };
    let finish!: (vector: number[]) => void;
    let producerSettled = false;
    const embed = vi.fn(
      () =>
        new Promise<number[]>((resolve) => {
          finish = resolve;
        }),
    );
    const first = session.embed(model, 'needle', identity, embed).then((vector) => {
      producerSettled = true;
      return vector;
    });
    const canceled = session.embed(model, 'needle', identity, embed, abort.signal);
    const third = session.embed(model, 'needle', identity, embed);
    const reason = new Error('only-second-consumer');
    const rejected = expect(canceled).rejects.toBe(reason);
    abort.abort(reason);
    await rejected;
    expect(producerSettled).toBe(false);
    expect(embed).toHaveBeenCalledOnce();
    // A canceled waiter must not evict the pending producer from the request-local cache.
    const fourth = session.embed(model, 'needle', identity, embed);
    expect(embed).toHaveBeenCalledOnce();
    finish([1, 2]);
    expect(await first).toEqual([1, 2]);
    expect(await third).toEqual([1, 2]);
    expect(await fourth).toEqual([1, 2]);
    expect(session.diagnostics).toMatchObject({ embeddingCalls: 1, embeddingReuses: 3 });
  });

  it('bounds the complete story wire while retaining useful positive previews and proof', async () => {
    await index('ch-a', 'needle 🪷 evidence. '.repeat(200));
    const ctx = host();
    ctx.params = { query: 'needle', total_tokens: 2048, output_reserve: 512 };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata).toMatchObject({ ok: true });
    expect(Number(result.metadata?.count)).toBeGreaterThan(0);
    expect(result.output).toContain('needle');
    expect(result.metadata?.sourceEvidence).toBeDefined();
    expect(result.metadata?.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ handle: expect.any(Object) })]),
    );
    const tokens = estimateTextTokens(JSON.stringify(result));
    expect(tokens).toBeLessThanOrEqual(1536);
    expect(result.metadata?.budget).toMatchObject({
      estimatedInputTokens: tokens,
      outputReserved: 512,
    });
  });

  it('renders supplementary Unicode expansion from one qualified read and bounds the entire envelope', async () => {
    const text = '🪷'.repeat(150) + 'needle' + '🪷'.repeat(150);
    await index('ch-a', text);
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const hits = await searchClosure(
      projectId,
      'needle',
      { eligibleEntryIds: [...scope.proofs.keys()] },
      { resolveModel: () => null },
    );
    const assembly = assembleEvidence(
      hits,
      'needle',
      scope,
      { total_tokens: 4096, output_reserve: 512 },
      'scope',
      32,
    );
    const handle = assembly.entries.find((entry) => entry.handle)?.handle;
    expect(handle).toBeDefined();
    const ctx = host();
    ctx.params = {
      action: 'expand',
      evidence_handle: handle,
      total_tokens: 512,
      output_reserve: 64,
    };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata).toMatchObject({ ok: true, truncated: true, completeness: 'partial' });
    const span = result.metadata?.expandedSpan as { start: number; end: number };
    const quote = result.output.split('\n\n_已展开')[0];
    expect(text.slice(span.start, span.end)).toBe(quote);
    expect(quote).toContain('needle');
    expect(span.start).toBeLessThanOrEqual(handle!.charStart);
    expect(span.end).toBeGreaterThanOrEqual(handle!.charEnd);
    expect([...quote].some((char) => char.length === 1 && /[\uD800-\uDFFF]/u.test(char))).toBe(
      false,
    );
    expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(448);
    // The same mandatory anchor/proof cannot fit into one available token.
    ctx.params = { ...ctx.params, total_tokens: 128, output_reserve: 127 };
    await expect(queryStoryHandler(ctx)).rejects.toThrow(
      'evidence-budget-insufficient-for-response',
    );
  });

  it('bounds refusal envelopes without misreporting unavailable evidence as a successful match', async () => {
    const ctx = host();
    ctx.params = { query: 'needle', total_tokens: 128, output_reserve: 0 };
    ctx.validateReadContext = async () => {
      throw new Error('revoked '.repeat(1000));
    };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata?.ok).toBe(false);
    expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(128);
  });

  async function relationFixture() {
    await index('ch-a', 'A owns the key, B is explicitly referenced.');
    const observed = observeSourceLive(projectDir, {
      work: { namespace: 'project', workId: doc.meta.id, registryId: projectId },
      domain: 'chapter-file',
      sourceId: 'ch-a',
    });
    if (!observed.ok) throw new Error(observed.message);
    const outcomes = {
      physical: { outcome: 'succeeded' as const },
      cognitive: { outcome: 'succeeded' as const },
      emotional: { outcome: 'succeeded' as const },
      relational: { outcome: 'succeeded' as const },
      factional: { outcome: 'succeeded' as const },
    };
    publishWorldGeneration(
      projectId,
      'ep-a',
      [
        {
          slice: { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 'actual key evidence' },
          patches: [
            {
              subjectId: 'a',
              path: '/owner',
              op: 'replace',
              value: 'subject://b',
              axis: 'physical',
            },
          ],
          subjects: [],
        },
      ],
      outcomes,
      { basis: { sourceRefs: [observed.observation.ref] } },
    );
    return { outcomes, ref: observed.observation.ref };
  }

  it('preserves unfiltered qualified graph positives, complete source coverage and whole-wire budget', async () => {
    await relationFixture();
    const ctx = host('reader', 50);
    ctx.params = { seed_entry_id: 'a', budget: 1, total_tokens: 2048, output_reserve: 256 };
    const result = await queryRelationsHandler(ctx);
    expect(result.metadata).toMatchObject({
      ok: true,
      count: 1,
      completeness: 'partial-unverified',
      sourceCompleteness: 'qualified-sources',
    });
    expect(result.metadata?.support).toEqual(
      expect.arrayContaining([expect.objectContaining({ subjectId: 'a' })]),
    );
    expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(1792);
    expect(result.output).toContain('结果不完整');
    expect(JSON.stringify(result)).not.toContain('assertSupportingSourcesCurrent');
  });

  it.each(['unchanged', 'generation', 'same-generation-basis', 'source', 'caller-abort'] as const)(
    'retains the actual graph witnesses across delivery validation: %s',
    async (drift) => {
      const supporting = await relationFixture();
      const controller = new AbortController();
      const ctx = host('reader', 50);
      ctx.abort = controller.signal;
      ctx.params = { seed_entry_id: 'a', total_tokens: 8192, output_reserve: 128 };
      let afterHandler = false;
      ctx.validateReadContext = async () => {
        await Promise.resolve();
        if (!afterHandler) return;
        if (drift === 'generation')
          publishWorldGeneration(projectId, 'ep-a', [], supporting.outcomes, {
            basis: { sourceRefs: [supporting.ref] },
          });
        if (drift === 'same-generation-basis')
          getDb()
            .prepare(
              "UPDATE closure_world_generation SET basis_json = ? WHERE project_id = ? AND episode_id = ? AND status = 'published'",
            )
            .run(JSON.stringify({ sourceRefs: [] }), projectId, 'ep-a');
        if (drift === 'source')
          writeFileSync(
            path.join(projectDir, 'chapters/ch-a.md'),
            'replacement graph source after handler',
          );
        if (drift === 'caller-abort') controller.abort(new Error('delivery-caller-abort'));
      };
      const saved = await queryRelationsHandler(ctx);
      expect(saved.metadata?.ok).toBe(true);
      expect(saved.output).toContain('subject://b');
      const assertDelivery = ctx.assertSourceOccurrenceDelivery;
      afterHandler = true;
      await ctx.validateReadContext();
      if (drift === 'unchanged') expect(() => assertDelivery?.()).not.toThrow();
      else
        expect(() => assertDelivery?.()).toThrow(
          drift === 'caller-abort' ? 'delivery-caller-abort' : /read-(source|dependency)-changed/,
        );
    },
  );

  it('reports wire-budget graph omissions separately from qualified source completeness', async () => {
    await relationFixture();
    const fullContext = host('reader', 50);
    fullContext.params = { seed_entry_id: 'a' };
    const full = await queryRelationsHandler(fullContext);
    expect(full.metadata?.count).toBe(2);
    expect(full.metadata?.completeness).toBe('qualified-sources');
    const fullTokens = Number(
      (full.metadata?.budget as { estimatedInputTokens?: number } | undefined)
        ?.estimatedInputTokens ?? estimateTextTokens(JSON.stringify(full)),
    );
    const total = fullTokens + 128 - 150;
    const boundedContext = host('reader', 50);
    boundedContext.params = { seed_entry_id: 'a', total_tokens: total, output_reserve: 128 };
    const bounded = await queryRelationsHandler(boundedContext);
    expect(bounded.metadata?.budget).toMatchObject({ omitted: 1 });
    expect(bounded.metadata).toMatchObject({
      ok: true,
      completeness: 'partial-unverified',
      sourceCompleteness: 'qualified-sources',
    });
    expect(Number(bounded.metadata?.count)).toBeGreaterThan(0);
    expect(Number(bounded.metadata?.count)).toBeLessThan(2);
    expect(estimateTextTokens(JSON.stringify(bounded))).toBeLessThanOrEqual(total - 128);
    expect(bounded.output).toContain('结果不完整');
  });

  it.each(['generation', 'source', 'same-generation-basis'] as const)(
    'refuses a %s change during the final outer scope await',
    async (mutation) => {
      const fixture = await relationFixture();
      const original = NarrativeReadScope.open;
      let opened = 0;
      let mutated = false;
      const open = vi.spyOn(NarrativeReadScope, 'open').mockImplementation(async (...args) => {
        const scope = await original(...args);
        if (++opened === 1) {
          const revalidate = scope.revalidate.bind(scope);
          scope.revalidate = async () => {
            await revalidate();
            mutated = true;
            if (mutation === 'generation')
              publishWorldGeneration(projectId, 'ep-a', [], fixture.outcomes, {
                basis: { sourceRefs: [fixture.ref] },
              });
            else if (mutation === 'source')
              writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'changed supporting bytes');
            else
              getDb()
                .prepare(
                  "UPDATE closure_world_generation SET basis_json = ? WHERE project_id = ? AND episode_id = ? AND status = 'published'",
                )
                .run(JSON.stringify({ sourceRefs: [] }), projectId, 'ep-a');
          };
        }
        return scope;
      });
      try {
        const ctx = host('reader', 50);
        ctx.params = { seed_entry_id: 'a' };
        const result = await queryRelationsHandler(ctx);
        expect(mutated).toBe(true);
        expect(result.metadata).toMatchObject({ ok: false, count: 0, hits: [] });
        expect(String(result.metadata?.error)).toMatch(/read-(source|dependency)-changed/);
        expect(result.output).not.toContain('subject://b');
        expect(result.metadata).not.toHaveProperty('support');
      } finally {
        open.mockRestore();
      }
    },
  );

  it('rejects serialized context without host requalification and preserves failure versus empty', async () => {
    const ctx = host();
    ctx.validateReadContext = undefined;
    ctx.params = { query: 'needle' };
    const result = await queryStoryHandler(ctx);
    expect(result.metadata).toMatchObject({ ok: false, reason: 'retrieval-unavailable' });
    expect(result.output).toContain('read-context-unavailable');
  });

  it('uses canonical gapped order before FTS LIMIT and distinguishes author target reference', async () => {
    await index('ch-a', 'A published needle and its supporting detail.');
    await index('ch-b', 'needle '.repeat(20) + 'author target reference');
    await index('ch-c', 'needle '.repeat(40) + 'future flashback');
    const ctx = host();
    const scope = await NarrativeReadScope.open(projectId, ctx);
    const eligibleEntryIds = await scope.prepareEntries();
    expect(eligibleEntryIds).toEqual([chapterEntryId(projectId, 'ch-a', 0)]);
    const hits = await searchClosure(
      projectId,
      'needle',
      { k: 1, topN: 1, eligibleEntryIds, signal: ctx.abort, revalidate: () => scope.revalidate() },
      { resolveModel: () => null, resolveRerankModel: () => null },
    );
    expect(hits.map((hit) => hit.chapterId)).toEqual(['ch-a']);
    const author = await NarrativeReadScope.open(projectId, host('author'));
    await author.prepareEntries();
    expect(author.proofs.get(chapterEntryId(projectId, 'ch-b', 0))?.label).toBe(
      'eligible-target-pre-edit',
    );
    expect(author.proofs.has(chapterEntryId(projectId, 'ch-c', 0))).toBe(false);
  });

  it('excludes contaminated index prefixes and unproved aggregates before selection', async () => {
    await index('ch-a', 'Published clean sentence.');
    getDb()
      .prepare('UPDATE closure_entry SET index_text=? WHERE project_id=?')
      .run('future secret needle', projectId);
    const scope = await NarrativeReadScope.open(projectId, host());
    expect(await scope.prepareEntries()).toEqual([]);
    expect(scope.diagnostics.exclusions['index-text-mismatch']).toBe(1);
    expect(await scope.qualifyRefs([])).toBe(false);
    expect(scope.diagnostics.exclusions['dependency-missing']).toBe(1);
  });

  it('locates late matches, budgets complete output, expands a real parent tail, and invalidates edits', async () => {
    const text =
      'opening '.repeat(35) + 'needle: the actual evidence. ' + 'parent tail '.repeat(20);
    await index('ch-a', text);
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const hits = await searchClosure(
      projectId,
      'needle',
      { eligibleEntryIds: [...scope.proofs.keys()] },
      { resolveModel: () => null },
    );
    const assembly = assembleEvidence(
      [...hits, ...hits],
      'needle',
      scope,
      { total_tokens: 512, output_reserve: 128 },
      'scope footer',
    );
    expect(assembly.output).toContain('needle');
    expect(assembly.output).toContain('"mode":"expand"');
    expect(estimateTextTokens(assembly.output)).toBeLessThanOrEqual(384);
    expect(assembly.omissions.some((item) => item.reason === 'duplicate-span')).toBe(true);
    const handle = assembly.entries.find((entry) => entry.handle)?.handle;
    expect(handle).toBeDefined();
    await expect(
      expandEvidence({ ...handle!, contextSha256: 'f'.repeat(64) }, scope, {
        total_tokens: 1024,
        output_reserve: 128,
      }),
    ).rejects.toThrow('evidence-scope-changed');
    expect(() =>
      assembleEvidence(
        hits,
        'needle',
        scope,
        { total_tokens: 128, output_reserve: 127 },
        'scope footer',
      ),
    ).toThrow('evidence-budget-insufficient-for-scope');
    const expanded = await expandEvidence(handle!, scope, {
      total_tokens: 1024,
      output_reserve: 128,
    });
    expect(expanded.output).toContain('parent tail');
    expect(expanded.stage).toBe('expanded');
    writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), text + ' changed');
    await expect(
      expandEvidence(handle!, scope, { total_tokens: 1024, output_reserve: 128 }),
    ).rejects.toThrow('read-source-changed');
    expect(
      locateEvidenceWindow('a'.repeat(2000) + 'needle evidence', 'needle', 100).text,
    ).toContain('needle');
  });

  it('rejects index mutation and host revocation after preparation', async () => {
    await index('ch-a', 'needle evidence');
    const ctx = host();
    const scope = await NarrativeReadScope.open(projectId, ctx);
    await scope.prepareEntries();
    getDb()
      .prepare('UPDATE closure_entry SET body_text=? WHERE project_id=?')
      .run('changed', projectId);
    await expect(scope.revalidate()).rejects.toThrow('read-index-changed');
    ctx.validateReadContext = async () => {
      throw new Error('native-answer-revoked');
    };
    await expect(scope.revalidate()).rejects.toThrow('native-answer-revoked');
  });

  it('cancels the actual qualified FD read after a bounded chunk and never publishes a raw callback', () => {
    writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), '字'.repeat(100_000));
    const controller = new AbortController();
    let reads = 0;
    const observed = vi.fn();
    fixture.afterRead = () => {
      reads++;
      controller.abort(new Error('fixture-read-abort'));
    };
    expect(() => readChapterSourceChecked(projectDir, 'ch-a', observed, controller.signal)).toThrow(
      'fixture-read-abort',
    );
    expect(reads).toBe(1);
    expect(observed).not.toHaveBeenCalled();
  });

  it('forwards the real rerank signal and rejects a late endpoint result', async () => {
    const controller = new AbortController();
    await expect(
      rerankCandidates('needle', [{ bodyText: 'a' }, { bodyText: 'b' }], 1, {
        resolveModel: () => model,
        signal: controller.signal,
        rerank: async (_model, _query, _docs, signal) => {
          expect(signal?.aborted).toBe(false);
          controller.abort(new Error('late-rerank'));
          expect(signal?.aborted).toBe(true);
          return [0, 1];
        },
      }),
    ).rejects.toThrow('late-rerank');
  });

  it('reuses request vectors by full identity while every SQL branch requalifies its own eligible set', async () => {
    await index('ch-a', 'needle earlier');
    await index('ch-b', 'needle target');
    const session = new RetrievalQuerySession();
    const embed = vi.fn(async () => [1, ...new Array(1023).fill(0)]);
    const revalidate = vi.fn(async () => undefined);
    const identity = {
      modelRevision: 'fixture-v1',
      recipe: 'query-v1',
      modality: 'text',
      preprocessing: 'verbatim',
    };
    // RetrievalDeps.embed belonged to the retired sqlite-vec path. Exercise the current port with a fixed provider.
    const dense = vi
      .spyOn(vectorIntegration, 'searchWriterVectors')
      .mockImplementation(async (query, _lane, ids, _limit, options) => {
        await options?.session?.embed(model, query, identity, embed, options.signal);
        return ids.map((entryId) => ({ entryId, vectorKind: 'chunk', distance: 0.1 }));
      });
    for (const chapter of ['ch-a', 'ch-b']) {
      const hits = await searchClosure(
        projectId,
        'needle',
        {
          eligibleEntryIds: [chapterEntryId(projectId, chapter, 0)],
          querySession: session,
          vectorIdentity: identity,
          revalidate,
        },
        { resolveModel: () => model, embed },
      );
      expect(hits.every((hit) => hit.chapterId === chapter)).toBe(true);
      expect(hits).toHaveLength(1);
    }
    dense.mockRestore();
    expect(embed).toHaveBeenCalledTimes(1);
    expect(revalidate).toHaveBeenCalledTimes(10);
    await session.embed(model, 'needle', { ...identity, modelRevision: 'fixture-v2' }, embed);
    expect(embed).toHaveBeenCalledTimes(2);
    expect(currentRetrievalQuerySession()).toBeUndefined();
    await withRetrievalQuerySession(async () => {
      const parent = currentRetrievalQuerySession();
      expect(parent).toBeDefined();
      await withRetrievalQuerySession(async () => {
        expect(currentRetrievalQuerySession()).toBe(parent);
      });
    });
    expect(currentRetrievalQuerySession()).toBeUndefined();
  });

  it('does not propagate through excluded graph endpoints and enforces real edge work', async () => {
    await index('ch-a', 'a');
    await index('ch-b', 'b');
    await index('ch-c', 'c');
    const ids = chapterIds.map((id) => chapterEntryId(projectId, id, 0));
    const insert =
      getDb().prepare(`INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,visibility)
      VALUES(?,?,?,?,?,?)`);
    insert.run('r1', projectId, ids[0], ids[1], 'knows', 'public');
    insert.run('r2', projectId, ids[1], ids[2], 'knows', 'public');
    const result = searchRelations(projectId, ids[0], {
      depth: 3,
      budget: 10,
      planning: true,
      eligibleEntryIds: new Set([ids[0], ids[2]]),
    });
    expect(result.hits).toEqual([]);
    expect(result.diagnostics.visited).toBe(1);
    const bounded = searchRelations(projectId, ids[0], {
      depth: 3,
      budget: 10,
      planning: true,
      maxEdges: 1,
    });
    expect(bounded.diagnostics.edgesWalked).toBe(1);
    expect(bounded.diagnostics.truncated).toBe(true);
  });

  it('keeps unknown T unavailable and excludes a late-disclosed early-T flashback before hydration', async () => {
    await expect(readQualifiedWorld(projectId, host())).rejects.toThrow('read-context-t-unknown');
    insertWorldSlice(
      projectId,
      { id: 'ep-c:1', episodeId: 'ep-c', storyTime: 1, title: 'future flashback secret' },
      [
        {
          subjectId: 'subject-a',
          path: '/secret',
          op: 'replace',
          value: 'future',
          axis: 'cognitive',
        },
      ],
      [],
      'derived',
    );
    const result = await readQualifiedWorld(projectId, host('reader', 100));
    expect(result.slices).toEqual([]);
    expect(result.patches).toEqual([]);
    expect(result.diagnostics.exclusions['event-outside-published-h']).toBe(1);
    expect(result.completeness).toBe('qualified-sources');
    insertWorldSlice(
      projectId,
      { id: 'ep-a:2', episodeId: 'ep-a', storyTime: 2, title: 'unproved earlier event' },
      [
        {
          subjectId: 'subject-a',
          path: '/secret',
          op: 'replace',
          value: 'unproved',
          axis: 'cognitive',
        },
      ],
      [],
      'derived',
    );
    await expect(readQualifiedWorld(projectId, host('reader', 100))).rejects.toThrow(
      'world-source-qualification-incomplete',
    );
  });

  it('uses exact unique card bridges and preserves ambiguity in longest-name query expansion', () => {
    upsertWorldSubject(projectId, {
      id: 'subject-one',
      type: 'character',
      sourceCardId: 'card',
      firstSeenStoryTime: 0,
    });
    expect(resolveReadCharacterSubject(projectId, 'card')).toBe('subject-one');
    upsertWorldSubject(projectId, {
      id: 'subject-two',
      type: 'character',
      sourceCardId: 'card',
      firstSeenStoryTime: 0,
    });
    expect(resolveReadCharacterSubject(projectId, 'card')).toBeUndefined();
    const result = resolveRetrievalNames('Long Name met Twin', [
      { entryId: 'long', name: 'Long Name', aliases: [] },
      { entryId: 'short', name: 'Name', aliases: [] },
      { entryId: 'one', name: 'One', aliases: ['Twin'] },
      { entryId: 'two', name: 'Two', aliases: ['Twin'] },
    ]);
    expect(result.variants[0]).toBe('Long Name met Twin');
    expect(JSON.stringify(result)).toContain('ambiguous');
    expect(result.variants).not.toContain('One met Twin');
    const scripts = resolveRetrievalNames('龍門发生了什么', [
      { entryId: 'gate', name: '龙门', aliases: ['龍門', '龍門'] },
    ]);
    expect(scripts.variants).toEqual([
      '龍門发生了什么',
      '龍門發生了什麼',
      '龙门发生了什么',
      '龙门',
      '龍門',
    ]);
  });

  it('composes published event and belief evidence without turning event co-occurrence into relationships', async () => {
    await index('ch-a', 'A believes the key belongs to B. C is also present.');
    const observed = observeSourceLive(projectDir, {
      work: { namespace: 'project', workId: doc.meta.id, registryId: projectId },
      domain: 'chapter-file',
      sourceId: 'ch-a',
    });
    if (!observed.ok) throw new Error(observed.message);
    publishWorldGeneration(
      projectId,
      'ep-a',
      [
        {
          slice: { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 'key exchange' },
          patches: [
            {
              subjectId: 'a',
              path: '/believes/owner',
              op: 'replace',
              value: 'subject://b',
              axis: 'cognitive',
            },
            { subjectId: 'c', path: '/location', op: 'replace', value: 'room', axis: 'physical' },
          ],
          subjects: [],
        },
      ],
      {
        physical: { outcome: 'succeeded' },
        cognitive: { outcome: 'succeeded' },
        emotional: { outcome: 'succeeded' },
        relational: { outcome: 'succeeded' },
        factional: { outcome: 'succeeded' },
      },
      { basis: { sourceRefs: [observed.observation.ref] } },
    );
    const graph = await searchQualifiedWorldRelations(projectId, 'a', host('reader', 50), {
      depth: 4,
      budget: 20,
    });
    expect(graph.hits.map((hit) => hit.id)).toContain('b');
    expect(graph.hits.map((hit) => hit.id)).toContain('event:ep-a:1');
    expect(graph.hits.map((hit) => hit.id)).not.toContain('c');
    expect(graph.hits.find((hit) => hit.id === 'b')?.domain).toBe('character-belief');
    const scope = await NarrativeReadScope.open(projectId, host('reader', 50));
    expect(await scope.qualifyEpisode('ep-a')).toBe(true);
    publishWorldGeneration(
      projectId,
      'ep-a',
      [],
      {
        physical: { outcome: 'succeeded' },
        cognitive: { outcome: 'succeeded' },
        emotional: { outcome: 'succeeded' },
        relational: { outcome: 'succeeded' },
        factional: { outcome: 'succeeded' },
      },
      { basis: { sourceRefs: [observed.observation.ref] } },
    );
    await expect(scope.revalidate()).rejects.toThrow('read-dependency-changed');
    writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'changed producer source');
    await expect(scope.revalidate()).rejects.toThrow('read-source-changed');
  });

  it('propagates caller abort through source observer IO and cooperative derived replay', async () => {
    await index('ch-a', 'source '.repeat(30_000));
    const identity = {
      work: { namespace: 'project' as const, workId: doc.meta.id, registryId: projectId },
      domain: 'chapter-file' as const,
      sourceId: 'ch-a',
    };
    const observed = observeSourceLive(projectDir, identity);
    if (!observed.ok) throw new Error(observed.message);
    const controller = new AbortController();
    let callbacks = 0;
    fixture.afterRead = () => {
      callbacks++;
      controller.abort(new Error('source-observer-abort'));
    };
    await expect(
      qualifySource({
        projectPath: projectDir,
        ref: observed.observation.ref,
        signal: controller.signal,
      }),
    ).rejects.toThrow('source-observer-abort');
    expect(callbacks).toBeGreaterThan(0);
    fixture.afterRead = undefined;
    publishWorldGeneration(
      projectId,
      'ep-a',
      [],
      {
        physical: { outcome: 'succeeded' },
        cognitive: { outcome: 'succeeded' },
        emotional: { outcome: 'succeeded' },
        relational: { outcome: 'succeeded' },
        factional: { outcome: 'succeeded' },
      },
      { basis: { sourceRefs: [observed.observation.ref] } },
    );
    const replayAbort = new AbortController();
    const pending = qualifyDerived({
      projectPath: projectDir,
      product: { work: identity.work, domain: 'world-generation', sourceId: 'ep-a' },
      signal: replayAbort.signal,
    });
    setImmediate(() => replayAbort.abort(new Error('cooperative-replay-abort')));
    await expect(pending).rejects.toThrow(/abort/i);
  });
  it.each(['unchanged', 'unrelated', 'inherited-source', 'generation', 'legacy'] as const)(
    'ACQ5 summary producer requalification: %s',
    async (change) => {
      await index('ch-a', 'Actual original body used only through a summary.');
      const observed = observeSourceLive(projectDir, {
        work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
        domain: 'chapter-file',
        sourceId: 'ch-a',
      });
      if (!observed.ok) throw new Error(observed.message);
      const summary = chapterStateSummarySchema.parse({
        episodeId: 'ep-a',
        episodeIndex: 7,
        storyTimeStart: 1,
        storyTimeEnd: 2,
        synopsis: 'Derived source, not a displayed quote.',
        truncated: false,
      });
      const publish = () =>
        upsertChapterSummary(projectId, {
          episodeId: 'ep-a',
          episodeIndex: 7,
          storyTimeEnd: 2,
          summary,
          tokenEstimate: 10,
          truncated: false,
          patchRowidHigh: 0,
          basis: { sourceRefs: [observed.observation.ref] },
        });
      publish();
      const ctx = host('reader', 4);
      ctx.params = { episodeIds: ['ep-a'] };
      const first = await queryChapterSummaryHandler(ctx);
      expect(first.metadata).toHaveProperty('researchArchiveRead');
      if (change === 'unrelated')
        writeFileSync(path.join(projectDir, 'chapters/ch-c.md'), 'Unconsumed, unrelated source');
      if (change === 'inherited-source')
        writeFileSync(
          path.join(projectDir, 'chapters/ch-a.md'),
          'Original changed without any quotation being changed',
        );
      if (change === 'generation') {
        summary.synopsis = 'A changed actual producer result';
        publish();
      }
      if (change === 'legacy')
        getDb()
          .prepare(
            'UPDATE closure_chapter_summary SET basis_json=NULL WHERE project_id=? AND episode_id=?',
          )
          .run(projectId, 'ep-a');
      const second = await queryChapterSummaryHandler({ ...ctx });
      if (change === 'unchanged' || change === 'unrelated')
        expect(second.metadata?.researchArchiveRead).toEqual(first.metadata?.researchArchiveRead);
      else
        expect(second.metadata?.researchArchiveRead).not.toEqual(
          first.metadata?.researchArchiveRead,
        );
    },
  );
  it('ACQ5 world and multi-hop relation producers expose complete source selections, and generation changes invalidate them', async () => {
    const fixture = await relationFixture();
    const ctx = host('reader', 50);
    ctx.params = { withPatches: true, at: 50 };
    const first = await queryWorldSliceHandler(ctx);
    expect(first.metadata).toHaveProperty('researchArchiveRead');
    expect((await queryWorldSliceHandler({ ...ctx })).metadata?.researchArchiveRead).toEqual(
      first.metadata?.researchArchiveRead,
    );
    const graphCtx = host('reader', 50);
    graphCtx.params = {
      seed_entry_id: 'a',
      depth: 2,
      budget: 8,
      total_tokens: 16384,
      output_reserve: 128,
    };
    const graph = await queryRelationsHandler(graphCtx);
    expect(graph.metadata, JSON.stringify(graph.metadata)).toHaveProperty('researchArchiveRead');
    publishWorldGeneration(projectId, 'ep-a', [], fixture.outcomes, {
      basis: { sourceRefs: [fixture.ref] },
    });
    expect((await queryWorldSliceHandler({ ...ctx })).metadata?.researchArchiveRead).not.toEqual(
      first.metadata?.researchArchiveRead,
    );
    expect(
      (await queryRelationsHandler({ ...graphCtx })).metadata?.researchArchiveRead,
    ).not.toEqual(graph.metadata?.researchArchiveRead);
  });
  it('ACQ5 exact empty author catalog membership and cognitive selection are producer-qualified', async () => {
    const ctx = host('author', 50, true);
    ctx.params = { limit: 10 };
    const catalog = await catalogEntriesHandler(ctx);
    expect(catalog.metadata).toHaveProperty('researchArchiveRead');
    expect((await catalogEntriesHandler({ ...ctx })).metadata?.researchArchiveRead).toEqual(
      catalog.metadata?.researchArchiveRead,
    );
    const cognitionCtx = host('reader', 50);
    cognitionCtx.params = { at: 50 };
    const cognition = await queryCognitionGraphHandler(cognitionCtx);
    expect(cognition.metadata).toHaveProperty('researchArchiveRead');
    const missing = await getEntryHandler({ ...ctx, params: { entry_id: 'missing' } });
    expect(missing.metadata).not.toHaveProperty('researchArchiveRead');
  });

  it('ACQ5 followup arc-summary empty selection tracks matching membership and refuses legacy or malformed rows', async () => {
    const ctx = host('author', undefined, true);
    ctx.params = { arcRef: 'selected-arc' };
    // Producer qualification only: no native dispatch, delivery, or archive-completeness claim.
    const native = createNativeChapterOperation({
      ports: {} as NativeDialoguePorts,
      projectPath: projectDir,
      parentSessionId: ctx.sessionId,
      artifacts: {},
      resuming: false,
      control: {
        readContext: ctx.readContext,
        abort: ctx.abort,
        original: { sessionId: ctx.sessionId, originalRequestId: 'original' },
      },
    });
    native.beginResearchArchiveCapture();
    const captures = vi.spyOn(native, 'recordResearchArchiveRead');
    const first = await runWithNativeChapterOperation(native, () => queryArcSummaryHandler(ctx));
    expect(first.metadata).toMatchObject({ ok: true, count: 0, historyCount: 0 });
    expect(first.metadata).toHaveProperty('researchArchiveRead');
    expect(captures.mock.calls[0]![2]).toBe(first);
    const assertSelection = captures.mock.calls[0]![1];
    const legacy = (arcRef: string) => ({
      arcRef,
      arcKind: 'volume' as const,
      auditKind: 'closure' as const,
      fromEpisodeIndex: 0,
      toEpisodeIndex: 1,
      result: {
        arcRef,
        arcKind: 'volume' as const,
        span: { fromEpisodeIndex: 0, toEpisodeIndex: 1 },
        findings: [],
        degraded: false,
      },
    });
    upsertArcSummary(projectId, legacy('unrelated-arc'));
    expect(assertSelection).not.toThrow();
    expect((await queryArcSummaryHandler({ ...ctx })).metadata?.researchArchiveRead).toEqual(
      first.metadata?.researchArchiveRead,
    );
    upsertArcSummary(projectId, legacy('selected-arc'));
    expect(assertSelection).toThrow('arc-summary-selection-changed');
    const unproved = await queryArcSummaryHandler({ ...ctx });
    expect(unproved.metadata).toMatchObject({ qualified: false, count: 0, historyCount: 1 });
    expect(unproved.metadata).not.toHaveProperty('researchArchiveRead');
    getDb()
      .prepare('UPDATE closure_arc_summary SET result=? WHERE project_id=? AND arc_ref=?')
      .run('{', projectId, 'selected-arc');
    const malformed = await queryArcSummaryHandler({ ...ctx });
    expect(malformed.metadata).toMatchObject({ qualified: false, count: 0, historyCount: 1 });
    expect(malformed.metadata).not.toHaveProperty('researchArchiveRead');
  });
});
