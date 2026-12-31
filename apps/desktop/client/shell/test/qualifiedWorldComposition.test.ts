import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  buildNativeReadContext,
  estimateTextTokens,
  projectDocumentSchema,
  type WorldPatch,
  type WorldPatchInput,
} from '@closure/shared-contracts';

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
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { publishWorldGeneration, upsertWorldSubject } from '../main/db/worldStateRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import { searchQualifiedWorldRelations } from '../main/db/relationRetrieval';
import { readQualifiedWorld } from '../main/db/qualifiedWorldRead';
import { GraphWorkBudget } from '../main/characterGraph/context';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import { queryRelationsHandler } from '../main/ipc/toolHandlers/closureHandlers';
import {
  buildWorldSnapshotHandler,
  queryCognitionGraphHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import type { WorldFieldGenerationWitness } from '@closure/shared-contracts/contracts/world-field-evidence';

let projectDir: string;
let projectId: string;
let doc: ReturnType<typeof projectDocumentSchema.parse>;
const episodes = [
  { id: 'old', index: 2, title: 'old' },
  { id: 'additional', index: 10, title: 'additional' },
  { id: 'target', index: 20, title: 'target' },
  { id: 'future', index: 90, title: 'future' },
];
const chapters = ['old-source', 'additional-source', 'target-source', 'future-source'];
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const outcomes = {
  physical: { outcome: 'succeeded' },
  cognitive: { outcome: 'succeeded' },
  emotional: { outcome: 'succeeded' },
  relational: { outcome: 'succeeded' },
  factional: { outcome: 'succeeded' },
} as const;
type TimedPatch = { time: number; patch: WorldPatchInput };
function patch(
  subjectId: string,
  value: unknown,
  axis: WorldPatchInput['axis'] = 'relational',
  field = '/affiliation',
): WorldPatchInput {
  return { subjectId, path: field, op: 'replace', value, axis };
}
function publish(patches: TimedPatch[], episode = 'old', basisWorkId?: string | null) {
  const chapterId = chapters[episodes.findIndex((value) => value.id === episode)];
  const file = path.join(projectDir, 'chapters', `${chapterId}.md`);
  writeFileSync(file, 'Actual derived source chapter. No name scan establishes disclosure.');
  const source = observeSourceLive(projectDir, {
    work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
    domain: 'chapter-file',
    sourceId: chapterId,
  });
  if (!source.ok) throw new Error(source.message);
  const ref = source.observation.ref;
  if (ref.work.namespace !== 'project') throw new Error('project fixture required');
  // Public generation producer, not hand-inserted rows. The mismatched case is an untrusted input boundary.
  return publishWorldGeneration(
    projectId,
    episode,
    [...new Set(patches.map((value) => value.time))].map((time) => ({
      slice: {
        id: `${episode}:${time}`,
        episodeId: episode,
        storyTime: time,
        title: 'source event',
      },
      patches: patches.filter((value) => value.time === time).map((value) => value.patch),
      subjects: [],
    })),
    outcomes,
    basisWorkId === null
      ? {}
      : {
          basis: {
            sourceRefs: [
              basisWorkId ? { ...ref, work: { ...ref.work, workId: basisWorkId } } : ref,
            ],
          },
        },
  );
}
function host(pov: 'reader' | 'character' = 'reader', time?: number): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov,
      ...(time === undefined ? {} : { storyTime: time }),
      ...(pov === 'character' ? { characterSubjectId: 'card-a' } : {}),
    },
    projectPath: projectDir,
    workId: doc.meta.id,
    sessionId: 'qualified-world',
    originalRequestId: 'original',
    targetEpisodeId: 'target',
    episodeOutlines: episodes,
    novelChapters: doc.novel!.chapters,
    characterCardIds: ['card-a'],
    characterSubjects: [{ cardId: 'card-a', subjectId: 'a' }],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'host-boundary-fixture' },
    hash,
  });
  if (!built.ok) throw new Error(built.reason);
  // Trusted-host boundary fixture; no claim to produce a native original request or a disclosure receipt.
  return {
    projectDir,
    sessionId: 'qualified-world',
    params: {},
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext: vi.fn(async () => undefined),
  };
}
const opts = { depth: 4, budget: 20, maxEdges: 128 };

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'qualified-world-'));
  mkdirSync(path.join(fixture.home, '.orison', 'data'), { recursive: true });
  projectDir = path.join(fixture.home, 'project');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Composition', 'novel'),
    episode_outlines: episodes,
    novel: {
      chapters: chapters.map((id, index) => ({
        id,
        title: id,
        sort_order: index,
        sections: [{ id: `section-${index}`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    },
  });
  allowPath(projectDir);
  saveProject(projectDir, doc);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    path: path.resolve(projectDir),
    localFingerprint: path.resolve(projectDir),
  });
  projectId = getProject(path.resolve(projectDir))!.projectId;
  getDb();
});
afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  resetSqliteVecState();
});

describe('source-qualified historical relation composition', () => {
  it('selects registered character field histories before source and patch caps without losing replacements/removes', async () => {
    doc.asset_cards = projectDocumentSchema.parse({
      ...doc,
      asset_cards: [
        { id: 'card-a', name: 'A', type: 'character' },
        { id: 'card-b', name: 'B', type: 'character' },
        { id: 'prop-card', name: 'Object', type: 'prop' },
      ],
    }).asset_cards;
    saveProject(projectDir, doc);
    for (const [id, type, sourceCardId] of [
      ['a', 'character', 'card-a'],
      ['b', 'character', 'card-b'],
      ['prop', 'object', 'prop-card'],
      ['uncarded', 'character', undefined],
    ] as const)
      upsertWorldSubject(projectId, { id, type, sourceCardId, firstSeenStoryTime: 0 });
    publish([
      ...Array.from({ length: 180 }, (_, i) => ({
        time: 1,
        patch: patch('a', 'subject://prop', 'relational', `/prop-${i}`),
      })),
      { time: 1, patch: patch('prop', 'subject://a') },
      { time: 1, patch: patch('a', 'subject://uncarded', 'relational', '/uncarded') },
      { time: 1, patch: patch('a', 'subject://prop', 'relational', '/future-only') },
      { time: 30, patch: patch('a', 'subject://b', 'relational', '/future-only') },
      { time: 2, patch: patch('b', 'subject://a') },
      { time: 3, patch: patch('b', 'subject://prop') },
      {
        time: 4,
        patch: { subjectId: 'b', path: '/affiliation', op: 'remove', axis: 'relational' },
      },
    ]);
    publish([{ time: 1, patch: patch('a', 'subject://b', 'relational', '/outside-h') }], 'future');
    const ctx = host('reader', 10),
      work = new GraphWorkBudget(1200, ctx.abort);
    const scope = await NarrativeReadScope.open(projectId, ctx, work);
    const qualified = await readQualifiedWorld(projectId, ctx, {
      scope,
      maxPatches: 4,
      allowPartial: true,
      characterRelations: { cardIds: ['card-a', 'card-b'] },
    });
    expect(qualified.patches.map((value) => [value.subjectId, value.op, value.value])).toEqual([
      ['b', 'replace', 'subject://a'],
      ['b', 'replace', 'subject://prop'],
      ['b', 'remove', undefined],
    ]);
    expect(qualified.truncated).toBe(false);
    expect(qualified.patchWitnesses.size).toBe(3);
    const graph = await searchQualifiedWorldRelations(projectId, 'card-a', ctx, {
      depth: 1,
      budget: 4,
      maxEdges: 4,
      maxNodes: 4,
      graphProjection: {
        seeds: ['card-a'],
        direction: 'incoming',
        work,
        scope,
        characterCardIds: ['card-a', 'card-b'],
      },
    });
    expect(graph.projection!.links.map((link) => [link.from, link.to])).toEqual([['b', 'a']]);
    expect(graph.projection!.subjectIds).toEqual(['a', 'b']);
    expect(graph.support.map((value) => value.op)).toEqual(['replace', 'replace', 'remove']);
    expect(graph.diagnostics).toMatchObject({ visited: 2, edgesWalked: 1, truncated: false });
    // The existing non-character consumer remains broad when no graph constraint is supplied.
    expect(
      (await searchQualifiedWorldRelations(projectId, 'a', host('reader', 10), opts)).hits.some(
        (hit) => hit.id === 'prop',
      ),
    ).toBe(true);
    upsertWorldSubject(projectId, {
      id: 'second-b',
      type: 'character',
      sourceCardId: 'card-b',
      firstSeenStoryTime: 0,
    });
    expect(() => graph.assertSupportingSourcesCurrent()).toThrow('read-world-selection-changed');
  });

  it('reaches an uncarded subject, organization and old event after unrelated rows, with every path witness in the actual handler', async () => {
    publish([
      ...Array.from({ length: 180 }, (_, index) => ({
        time: index,
        patch: patch(`unrelated-${index}`, 'noise', 'physical'),
      })),
      { time: 200, patch: patch('a', 'subject://uncarded') },
      { time: 210, patch: patch('uncarded', 'subject://guild') },
      { time: 220, patch: patch('guild', 'old event', 'physical', '/location') },
      {
        time: 215,
        patch: patch(
          'guild',
          { belief: 'reported belief, not objective truth' },
          'cognitive',
          '/believes',
        ),
      },
    ]);
    const graph = await searchQualifiedWorldRelations(projectId, 'a', host('reader', 300), opts);
    const guild = graph.hits.find((hit) => hit.id === 'guild')!;
    expect(guild.viaPath).toEqual(['a', 'uncarded', 'guild']);
    const event = graph.hits.find((hit) => hit.id === 'event:old:220')!;
    expect(event.viaPath).toEqual(['a', 'uncarded', 'guild', 'event:old:220']);
    expect(event.supportingPatchIds).toHaveLength(3);
    expect(graph.support.some((value) => value.axis === 'cognitive')).toBe(true);
    expect(graph.support.some((value) => value.subjectId.startsWith('unrelated-'))).toBe(false);
    const ctx = host('reader', 300);
    ctx.params = {
      seed_entry_id: 'a',
      depth: 4,
      budget: 20,
      total_tokens: 32768,
      output_reserve: 256,
    };
    const result = await queryRelationsHandler(ctx);
    expect(result.metadata?.ok).toBe(true);
    const hits = result.metadata!.hits as typeof graph.hits;
    const support = result.metadata!.support as WorldPatch[];
    const witnesses = result.metadata!.supportWitnesses as Record<
      string,
      WorldFieldGenerationWitness
    >;
    const delivered = hits.find((hit) => hit.id === 'event:old:220')!;
    expect(delivered.supportingPatchIds).toHaveLength(3);
    for (const id of delivered.supportingPatchIds) {
      expect(support.find((value) => value.id === id)).toBeDefined();
      expect(witnesses[id]).toMatchObject({
        episodeId: 'old',
        generation: 1,
        sourceRef: { domain: 'world-generation' },
      });
      expect(result.output).toContain(id);
    }
    expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(32512);
    expect(ctx.assertSourceOccurrenceDelivery).toBeTypeOf('function');
    ctx.assertSourceOccurrenceDelivery!();
    ctx.params = { ...ctx.params, total_tokens: 2048, output_reserve: 128 };
    const bounded = await queryRelationsHandler(ctx);
    expect(bounded.metadata?.ok).toBe(true);
    expect((bounded.metadata!.budget as { omitted: number }).omitted).toBeGreaterThan(0);
    expect(estimateTextTokens(JSON.stringify(bounded))).toBeLessThanOrEqual(1920);
    for (const hit of bounded.metadata!.hits as typeof graph.hits) {
      for (const id of hit.supportingPatchIds) {
        expect((bounded.metadata!.support as WorldPatch[]).some((value) => value.id === id)).toBe(
          true,
        );
        expect(
          (bounded.metadata!.supportWitnesses as Record<string, WorldFieldGenerationWitness>)[id],
        ).toBeDefined();
      }
    }
  });

  it('keeps incoming exact-reference field history, including conflicting replacement and removal, without co-occurrence edges', async () => {
    publish([
      { time: 1, patch: patch('uncarded', 'subject://a') },
      { time: 2, patch: patch('uncarded', 'subject://other') },
      {
        time: 3,
        patch: { subjectId: 'uncarded', path: '/affiliation', op: 'remove', axis: 'relational' },
      },
      { time: 1, patch: patch('co-occurring-only', 'text mentioning a', 'physical') },
    ]);
    const graph = await searchQualifiedWorldRelations(projectId, 'a', host('reader', 20), opts);
    const hit = graph.hits.find((value) => value.id === 'uncarded')!;
    const history = graph.support.filter((value) => hit.supportingPatchIds.includes(value.id));
    expect(history.map((value) => value.op)).toEqual(['replace', 'replace', 'remove']);
    expect(history.map((value) => value.value)).toEqual([
      'subject://a',
      'subject://other',
      undefined,
    ]);
    expect(graph.hits.map((value) => value.id)).not.toContain('co-occurring-only');
    expect(graph.diagnostics.unverified).toContain('promise-plan-not-event');
  });

  it('qualifies only the selected character cognitive history and refuses literal prose without a disclosure producer', async () => {
    publish([
      { time: 1, patch: patch('a', 'subject://uncarded', 'cognitive', '/believes') },
      { time: 2, patch: patch('uncarded', 'HIDDEN PHYSICAL IDENTITY', 'physical') },
      { time: 3, patch: patch('other', 'OTHER CHARACTER SECRET', 'cognitive') },
    ]);
    upsertWorldSubject(projectId, {
      id: 'a',
      type: 'character',
      sourceCardId: 'card-a',
      firstSeenStoryTime: 0,
    });
    const graph = await searchQualifiedWorldRelations(projectId, 'a', host('character', 20), opts);
    expect(graph.hits.find((value) => value.id === 'uncarded')).toMatchObject({
      domain: 'character-belief',
    });
    expect(
      graph.support.every((value) => value.subjectId === 'a' && value.axis === 'cognitive'),
    ).toBe(true);
    expect(JSON.stringify(graph)).not.toMatch(/HIDDEN PHYSICAL IDENTITY|OTHER CHARACTER SECRET/);
    await reindexChapter(projectId, projectDir, chapters[0], { resolveModel: () => null });
    const scope = await NarrativeReadScope.open(projectId, host('character', 20));
    expect(await scope.prepareEntries()).toEqual([]);
    expect(scope.diagnostics.exclusions['character-disclosure-span-unverified']).toBeGreaterThan(0);
    upsertWorldSubject(projectId, {
      id: 'impostor',
      type: 'character',
      sourceCardId: 'card-a',
      firstSeenStoryTime: 0,
    });
    expect(() => graph.assertSupportingSourcesCurrent()).toThrow('read-world-selection-changed');
    await expect(
      searchQualifiedWorldRelations(projectId, 'a', host('character', 20), opts),
    ).rejects.toThrow('character-subject-ambiguous-or-missing');
  });

  it('separates H from T and leaves unsupported plans, missing source and foreign dependency closure unqualified', async () => {
    publish([
      { time: 1, patch: patch('a', 'subject://past') },
      { time: 30, patch: patch('a', 'subject://beyond-t') },
    ]);
    publish([{ time: 1, patch: patch('a', 'subject://beyond-h') }], 'future');
    const graph = await searchQualifiedWorldRelations(projectId, 'a', host('reader', 10), opts);
    expect(graph.hits.map((value) => value.id)).toContain('past');
    expect(graph.hits.map((value) => value.id)).not.toContain('beyond-t');
    expect(graph.hits.map((value) => value.id)).not.toContain('beyond-h');
    expect(graph.diagnostics.unverified).toEqual(
      expect.arrayContaining(['promise-plan-not-event', 'arc-plan-not-event']),
    );
    publish([{ time: 1, patch: patch('a', 'subject://foreign-proof') }], 'old', 'different-work');
    const mismatched = await searchQualifiedWorldRelations(
      projectId,
      'a',
      host('reader', 10),
      opts,
    );
    expect(mismatched.hits).toEqual([]);
    expect(mismatched.diagnostics.exclusions['dependency-other-work']).toBeGreaterThan(0);
    publish([{ time: 1, patch: patch('a', 'subject://missing-proof') }], 'old', null);
    const missing = await searchQualifiedWorldRelations(projectId, 'a', host('reader', 10), opts);
    expect(missing.hits).toEqual([]);
    expect(missing.diagnostics.exclusions['generation-unverified']).toBeGreaterThan(0);
    await expect(searchQualifiedWorldRelations(projectId, 'a', host(), opts)).rejects.toThrow(
      'read-context-t-unknown',
    );
  });

  it.each(['source', 'identity', 'membership', 'cancel'] as const)(
    'retains real final-await %s checks for all composed path support',
    async (drift) => {
      publish([
        { time: 1, patch: patch('a', 'subject://uncarded') },
        { time: 2, patch: patch('uncarded', 'subject://guild') },
      ]);
      upsertWorldSubject(projectId, {
        id: 'a',
        type: 'character',
        sourceCardId: 'card-a',
        firstSeenStoryTime: 0,
      });
      const ctx = host('reader', 10),
        controller = new AbortController();
      ctx.abort = controller.signal;
      const graph = await searchQualifiedWorldRelations(projectId, 'card-a', ctx, opts);
      expect(graph.hits.find((hit) => hit.id === 'guild')).toBeDefined();
      await ctx.validateReadContext!();
      if (drift === 'source')
        writeFileSync(
          path.join(projectDir, 'chapters', `${chapters[0]}.md`),
          'changed original source',
        );
      else if (drift === 'identity')
        upsertWorldSubject(projectId, {
          id: 'impostor',
          type: 'character',
          sourceCardId: 'card-a',
          firstSeenStoryTime: 0,
        });
      else if (drift === 'membership')
        publish([{ time: 0, patch: patch('new-subject', 'subject://a') }], 'additional');
      else controller.abort(new Error('exact-original-test-abort'));
      expect(() => graph.assertSupportingSourcesCurrent()).toThrow(
        drift === 'source'
          ? /read-source-changed|SOURCE_READ/
          : drift === 'identity' || drift === 'membership'
            ? 'read-world-selection-changed'
            : 'exact-original-test-abort',
      );
    },
  );

  it('refuses changed adjacency membership during the real qualification await instead of substituting a fresh graph', async () => {
    publish([{ time: 1, patch: patch('a', 'subject://uncarded') }]);
    const original = NarrativeReadScope.prototype.qualifyEpisode;
    vi.spyOn(NarrativeReadScope.prototype, 'qualifyEpisode').mockImplementationOnce(async function (
      this: NarrativeReadScope,
      episode,
    ) {
      const okay = await original.call(this, episode);
      publish([{ time: 0, patch: patch('new-subject', 'subject://a') }], 'additional');
      return okay;
    });
    await expect(
      searchQualifiedWorldRelations(projectId, 'a', host('reader', 10), opts),
    ).rejects.toThrow('read-world-selection-changed');
  });

  it('BUG-P1-05: allows whole-book-author-plan with unknown T in readQualifiedWorld, query_cognition_graph, and build_world_snapshot while keeping non-plan unknown T fail-closed', async () => {
    publish([
      { time: 10, patch: patch('char-a', '铁剑', 'physical', '/weapon') },
      { time: 15, patch: patch('char-a', '怀疑反派身份', 'cognitive', '/suspects') },
    ]);
    const wholeBookAuthorHost = (params: Record<string, unknown> = {}): ToolHandlerContext => {
      const built = buildNativeReadContext({
        selection: {
          version: 1,
          hBoundary: 'whole-book-author-plan',
          pov: 'author',
        },
        projectPath: projectDir,
        sessionId: 'author-plan-session',
        workId: doc.meta.id,
        originalRequestId: 'author-plan-req',
        targetEpisodeId: 'target',
        episodeOutlines: episodes,
        novelChapters: doc.novel!.chapters,
        characterCardIds: ['card-a'],
        characterSubjects: [{ cardId: 'card-a', subjectId: 'a' }],
        storyTimeEndByEpisode: [],
        provenance: { source: 'manual-chapter', manualActionId: 'author-plan-fixture' },
        hash,
      });
      if (!built.ok) throw new Error(built.reason);
      return {
        params,
        projectDir,
        sessionId: 'author-plan-session',
        abort: new AbortController().signal,
        readContext: built.context,
        validateReadContext: vi.fn(async () => undefined),
      };
    };

    // 1. readQualifiedWorld succeeds for whole-book-author-plan + t.kind === 'unknown'
    const qualified = await readQualifiedWorld(projectId, wholeBookAuthorHost(), {
      captureProjection: true,
    });
    expect(qualified.at).toBeUndefined();
    expect(qualified.patches.length).toBeGreaterThanOrEqual(2);
    expect(qualified.slices.length).toBeGreaterThanOrEqual(2);

    // 2. query_cognition_graph succeeds and compiles latest cognitive patches without NaN/undefined
    const cogRes = await queryCognitionGraphHandler(wholeBookAuthorHost());
    expect(cogRes.metadata?.ok).toBe(true);
    expect(cogRes.metadata?.characterCount).toBe(1);
    expect(cogRes.output).not.toContain('storyTime undefined');
    expect(JSON.stringify(cogRes.metadata?.cognition)).toContain('怀疑反派身份');

    // 3. build_world_snapshot succeeds without NaN cutoff or read-context-t-unknown failure
    const snapRes = await buildWorldSnapshotHandler(wholeBookAuthorHost({ readOnly: true }));
    expect(snapRes.metadata?.ok).toBe(true);
    expect(snapRes.output).not.toContain('storyTime undefined');
    expect(snapRes.output).toContain('铁剑');

    // 4. Non-plan unknown T (reader / target-chapter) MUST remain Fail-Closed
    await expect(readQualifiedWorld(projectId, host('reader'))).rejects.toThrow(
      'read-context-t-unknown',
    );
    const refusedCog = await queryCognitionGraphHandler(host('reader'));
    expect(refusedCog.metadata?.ok).toBe(false);
    expect(refusedCog.metadata?.error).toBe('read-context-t-unknown');
    const refusedSnap = await buildWorldSnapshotHandler({
      ...host('reader'),
      params: { readOnly: true },
    });
    expect(refusedSnap.metadata?.ok).toBe(false);
    expect(refusedSnap.metadata?.error).toBe('read-context-t-unknown');
  });
});
