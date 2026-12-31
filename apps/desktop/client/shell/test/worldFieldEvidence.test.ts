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
  narrativeReadUsageSchema,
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
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import { readQualifiedWorld } from '../main/db/qualifiedWorldRead';
import {
  insertWorldSlice,
  publishWorldGeneration,
  upsertWorldSubject,
  upsertChapterSummary,
  readChapterSummaryGeneration,
} from '../main/db/worldStateRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import {
  queryWorldStateHandler,
  queryWorldSliceHandler,
  queryChapterSummaryHandler,
  buildWorldSnapshotHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import type { WorldPatchInput } from '@closure/shared-contracts';
import {
  worldFieldEvidenceProjectionSchema,
  type WorldFieldEvidenceProjection,
} from '../../../../../packages/shared-contracts/src/contracts/world-field-evidence';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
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
  pov: 'author' | 'reader' | 'character' = 'reader',
  at?: number,
  targetEpisodeId = 'ep-b',
): ToolHandlerContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov,
      ...(pov === 'character' ? { characterSubjectId: 'card-a' } : {}),
      ...(at !== undefined ? { storyTime: at } : {}),
    },
    projectPath: projectDir,
    workId: doc.meta.id,
    sessionId: 'native-seam',
    originalRequestId: 'original',
    targetEpisodeId,
    episodeOutlines: episodes,
    novelChapters: doc.novel!.chapters,
    characterCardIds: ['card-a'],
    characterSubjects: [{ cardId: 'card-a', subjectId: 'a' }],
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

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'retrieval-evidence-'));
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
  getDb();
});
afterEach(() => {
  fixture.afterRead = undefined;
  closeDb();
  resetSqliteVecState();
});

const outcomes = {
  physical: { outcome: 'succeeded' },
  cognitive: { outcome: 'succeeded' },
  emotional: { outcome: 'succeeded' },
  relational: { outcome: 'succeeded' },
  factional: { outcome: 'succeeded' },
} as const;
function publish(
  patches: Array<{ time: number; patch: WorldPatchInput }>,
  episodeId = 'ep-a',
  chapterId = 'ch-a',
) {
  writeFileSync(
    path.join(projectDir, 'chapters', `${chapterId}.md`),
    'Qualified original chapter text.',
  );
  const source = observeSourceLive(projectDir, {
    work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
    domain: 'chapter-file',
    sourceId: chapterId,
  });
  if (!source.ok) throw new Error(source.message);
  const times = [...new Set(patches.map((p) => p.time))];
  return publishWorldGeneration(
    projectId,
    episodeId,
    times.map((time) => ({
      slice: {
        id: `${episodeId}:${time}`,
        episodeId,
        storyTime: time,
        title: 'not a field authority',
      },
      patches: patches.filter((p) => p.time === time).map((p) => p.patch),
      subjects: [],
    })),
    outcomes,
    { basis: { sourceRefs: [source.observation.ref] } },
  );
}
function patch(
  path: string,
  value?: unknown,
  op: WorldPatchInput['op'] = 'replace',
  axis: WorldPatchInput['axis'] = 'physical',
): WorldPatchInput {
  return {
    subjectId: 'a',
    path,
    op,
    ...(value === undefined ? {} : { value }),
    axis,
    summary: 'UNREQUESTED SECRET summary',
  };
}
async function query(attrs: string[], at = 100, pov: 'reader' | 'character' = 'reader') {
  const ctx = host(pov, at);
  ctx.params = { subjectId: 'a', attrs };
  const response = await queryWorldStateHandler(ctx);
  expect(response.metadata?.ok).toBe(true);
  const usage = narrativeReadUsageSchema.parse(response.metadata?.narrativeReadUsage);
  expect(usage).toMatchObject({
    kind: 'world',
    actualTime: 'unverified',
    assertionCount: (response.metadata!.support as unknown[]).length,
    scope: {
      workId: ctx.readContext!.workId,
      contextSha256: ctx.readContext!.contextSha256,
      h: ctx.readContext!.h,
      t: ctx.readContext!.t,
      pov: ctx.readContext!.pov,
    },
  });
  expect(usage).not.toHaveProperty('sdk');
  return { response, evidence: response.metadata!.fieldEvidence as WorldFieldEvidenceProjection };
}

describe('qualified requested world field history, actual SQLite/source consumers', () => {
  it('reads source-qualified existing root records without rewriting their proof and bounds a 1025-key root', async () => {
    // Repository-level compatibility fixture: public writeWorldState/worldPatchInput schemas
    // still reject ''. This checks an existing published row, not new public root production.
    publish([{ time: 1, patch: patch('', { location: 'room', injury: 4 }) }]);
    const ctx = host('reader', 100);
    ctx.params = { subjectId: 'a' };
    const small = await queryWorldStateHandler(ctx);
    expect(small.metadata?.state).toEqual({ location: 'room', injury: 4 });
    const full = small.metadata?.fieldEvidence as WorldFieldEvidenceProjection;
    expect(full.fields).toHaveLength(2);
    expect(
      full.fields.every(
        (field) =>
          field.status === 'supported' &&
          JSON.stringify(field.claims[0].patch.value) ===
            JSON.stringify({ location: 'room', injury: 4 }),
      ),
    ).toBe(true);
    expect(worldFieldEvidenceProjectionSchema.safeParse(full).success).toBe(true);
    expect(estimateTextTokens(JSON.stringify(small))).toBeLessThanOrEqual(3584);
    const original = full.fields[0].claims[0];
    for (const invalid of [
      { ...original.patch, source: 'amendment' },
      { ...original.patch, path: 17 },
      { ...original.patch, path: null },
    ]) {
      expect(
        worldFieldEvidenceProjectionSchema.safeParse({
          ...full,
          fields: [{ ...full.fields[0], claims: [{ ...original, patch: invalid }] }],
        }).success,
      ).toBe(false);
    }

    publish([
      {
        time: 1,
        patch: patch(
          '',
          Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`field-${i}`, i])),
        ),
      },
    ]);
    const bounded = await queryWorldStateHandler(ctx);
    expect(bounded.metadata?.ok).toBe(true);
    const projection = bounded.metadata?.fieldEvidence as WorldFieldEvidenceProjection;
    expect(projection.fields.length).toBeLessThanOrEqual(1024);
    expect(projection.truncated).toBe(true);
    expect(
      projection.fields.every((field) => field.status === 'unknown' && field.claims.length === 0),
    ).toBe(true);
    expect(
      Number(
        (bounded.metadata?.delivery as { omittedFieldOccurrences: number }).omittedFieldOccurrences,
      ),
    ).toBeGreaterThan(0);
    expect(worldFieldEvidenceProjectionSchema.safeParse(projection).success).toBe(true);
    expect(estimateTextTokens(JSON.stringify(bounded))).toBeLessThanOrEqual(3584);
  });

  it('keeps a malformed non-root pointer unresolved under the existing reducer contract', async () => {
    publish([{ time: 1, patch: patch('malformed-pointer', 1) }]);
    const ctx = host('reader', 100);
    ctx.params = { subjectId: 'a' };
    const result = await queryWorldStateHandler(ctx);
    const evidence = result.metadata?.fieldEvidence as WorldFieldEvidenceProjection;
    expect(result.metadata?.state).toEqual({});
    expect(result.metadata?.narrativeReadUsage).toMatchObject({
      status: 'partial',
      gaps: expect.arrayContaining(['reducer-unresolved']),
    });
    expect(evidence.fields[0]).toMatchObject({
      status: 'unknown',
      claims: [{ outcome: 'unresolved', issues: [{ code: 'invalid-op' }] }],
    });
    expect(worldFieldEvidenceProjectionSchema.safeParse(evidence).success).toBe(true);
  });

  it('does not pass a projected root value off as original proof for an attrs request', async () => {
    publish([
      { time: 1, patch: patch('', { location: 'room', secret: 'UNREQUESTED ROOT SECRET' }) },
    ]);
    const { response, evidence } = await query(['location']);
    expect(evidence.fields[0]).toMatchObject({
      status: 'unknown',
      claims: [],
      reasons: ['original-root-proof-outside-requested-fields'],
    });
    expect(JSON.stringify(response)).not.toContain('UNREQUESTED ROOT SECRET');
    expect(response.metadata?.state).toEqual({});
  });

  it('delivers qualified character cognitive patches without slice title/summary metadata', async () => {
    publish([
      { time: 1, patch: patch('/believes/key', 'owned', 'replace', 'cognitive') },
      { time: 2, patch: patch('/location', 'PHYSICAL SECRET') },
    ]);
    upsertWorldSubject(projectId, {
      id: 'a',
      type: 'character',
      sourceCardId: 'card-a',
      firstSeenStoryTime: 0,
    });
    const ctx = host('character', 100);
    ctx.params = { withPatches: true };
    const result = await queryWorldSliceHandler(ctx);
    expect(result.metadata).toMatchObject({
      ok: true,
      slices: [],
      patches: [expect.objectContaining({ axis: 'cognitive', subjectId: 'a' })],
    });
    expect(JSON.stringify(result)).not.toMatch(/not a field authority|PHYSICAL SECRET/);
  });

  it('applies subject type before unrelated source failures and actual patch work limits', async () => {
    publish([{ time: 10, patch: patch('/location', 'selected character') }]);
    upsertWorldSubject(projectId, { id: 'a', type: 'character', firstSeenStoryTime: 0 });
    upsertWorldSubject(projectId, { id: 'organization', type: 'faction', firstSeenStoryTime: 0 });
    insertWorldSlice(
      projectId,
      { id: 'unknown:0', episodeId: 'unknown', storyTime: 0, title: 'UNQUALIFIED OTHER TYPE' },
      [{ ...patch('/location', 'foreign type'), subjectId: 'organization' }],
      [],
      'derived',
    );
    const qualified = await readQualifiedWorld(projectId, host('reader', 100), {
      type: 'character',
      maxPatches: 1,
    });
    expect(qualified.patches.map((value) => value.value)).toEqual(['selected character']);
    expect(qualified.diagnostics).toMatchObject({ examined: 1, eligible: 1, exclusions: {} });
  });

  it('reasserts candidate slice T at hydration after real asynchronous qualification', async () => {
    publish([{ time: 1, patch: patch('/location', 'MOVED BEYOND T') }]);
    const original = NarrativeReadScope.prototype.qualifyEpisode;
    const qualify = vi
      .spyOn(NarrativeReadScope.prototype, 'qualifyEpisode')
      .mockImplementation(async function (this: NarrativeReadScope, episodeId) {
        const result = await original.call(this, episodeId);
        getDb()
          .prepare('UPDATE closure_world_slice SET story_time=500 WHERE project_id=?')
          .run(projectId);
        return result;
      });
    try {
      const result = await readQualifiedWorld(projectId, host('reader', 10), { maxPatches: 1 });
      expect(result.patches).toEqual([]);
      expect(result.slices).toEqual([]);
    } finally {
      qualify.mockRestore();
    }
  });

  function summaryFixture() {
    publish([{ time: 1, patch: patch('/location', 'room') }]);
    const observed = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'chapter-file',
      sourceId: 'ch-a',
    });
    if (!observed.ok) throw new Error(observed.message);
    const record = {
      episodeId: 'ep-a',
      episodeIndex: 7,
      storyTimeEnd: 1,
      summary: {
        episodeId: 'ep-a',
        episodeIndex: 7,
        storyTimeStart: 1,
        storyTimeEnd: 1,
        characterEndStates: [],
        oracleDormant: [],
        relationshipChanges: [],
        foreshadowChanges: [],
        newEntities: [],
        openPromises: [],
        nextChapterPayoffs: [],
        truncated: false,
      },
      tokenEstimate: 10,
      truncated: false,
      patchRowidHigh: 0,
      basis: { sourceRefs: [observed.observation.ref] },
    };
    upsertChapterSummary(projectId, record);
    return record;
  }

  it('memoizes the exact summary generation before duplicate closure charging and revalidates delivery', async () => {
    summaryFixture();
    const scope = await NarrativeReadScope.open(projectId, host('reader', 100));
    const qualify = vi.spyOn(scope, 'qualifyRefs');
    for (let i = 0; i < 5; i++) expect(await scope.qualifySummary('ep-a')).toBe(true);
    expect(qualify).toHaveBeenCalledOnce();
    await scope.revalidate();
    scope.assertSourcesCurrent();
    writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'changed consumed source');
    await expect(scope.revalidate()).rejects.toThrow('read-source-changed');
    expect(() => scope.assertSourcesCurrent()).toThrow('read-source-changed');
  });

  it('refuses summary generation replacement across the dependency await before attaching its product', async () => {
    const record = summaryFixture();
    const scope = await NarrativeReadScope.open(projectId, host('reader', 100));
    const original = scope.qualifyRefs.bind(scope);
    vi.spyOn(scope, 'qualifyRefs').mockImplementationOnce(async (...args) => {
      const okay = await original(...args);
      upsertChapterSummary(projectId, {
        ...record,
        summary: { ...record.summary, storyTimeEnd: 2 },
      });
      return okay;
    });
    await expect(scope.qualifySummary('ep-a')).rejects.toThrow(
      'read-summary-changed-during-qualification',
    );
  });

  it('refuses an old candidate even when a replacement generation qualifies successfully', async () => {
    const record = summaryFixture();
    const original = NarrativeReadScope.prototype.qualifySummary;
    const qualify = vi
      .spyOn(NarrativeReadScope.prototype, 'qualifySummary')
      .mockImplementationOnce(async function (this: NarrativeReadScope, episodeId) {
        upsertChapterSummary(projectId, {
          ...record,
          summary: { ...record.summary, storyTimeEnd: 2 },
        });
        return original.call(this, episodeId);
      });
    try {
      const ctx = host('reader', 100);
      ctx.params = { episodeIds: ['ep-a'] };
      const response = await queryChapterSummaryHandler(ctx);
      expect(response.metadata).toMatchObject({
        ok: false,
        error: 'read-summary-candidate-generation-changed',
      });
      expect(readChapterSummaryGeneration(projectId, 'ep-a')?.generation).toBe(2);
    } finally {
      qualify.mockRestore();
    }
  });

  it('folds every requested T from one real qualified source cohort', async () => {
    publish([
      { time: 1, patch: patch('/location', 'room') },
      { time: 3, patch: patch('/location', 'hall') },
    ]);
    const ctx = host('reader', 100);
    ctx.params = { ats: [1, 3, 1], attrs: ['location'], subjectCap: 1 };
    const result = await buildWorldSnapshotHandler(ctx);
    expect(result.metadata).toMatchObject({ ok: true, completeness: 'qualified-sources' });
    const snapshots = result.metadata?.snapshots as Array<{ subjects: Array<{ state: unknown }> }>;
    expect(snapshots.map((snapshot) => snapshot.subjects[0].state)).toEqual([
      { location: 'room' },
      { location: 'hall' },
      { location: 'room' },
    ]);
  });

  it.each(['source', 'basis', 'new-episode'] as const)(
    'final snapshot await refuses actual %s cohort drift',
    async (mode) => {
      publish([{ time: 1, patch: patch('/location', 'room') }]);
      const original = NarrativeReadScope.prototype.revalidate;
      let calls = 0;
      const triggerAt = mode === 'new-episode' ? 5 : 4;
      const revalidate = vi
        .spyOn(NarrativeReadScope.prototype, 'revalidate')
        .mockImplementation(async function (this: NarrativeReadScope) {
          await original.call(this);
          if (++calls === triggerAt) {
            if (mode === 'source')
              writeFileSync(
                path.join(projectDir, 'chapters/ch-a.md'),
                'source changed during final await',
              );
            else if (mode === 'basis') {
              const row = getDb()
                .prepare(
                  'SELECT basis_json FROM closure_world_generation WHERE project_id=? AND episode_id=? AND generation=1',
                )
                .get(projectId, 'ep-a') as { basis_json: string };
              getDb()
                .prepare(
                  'UPDATE closure_world_generation SET basis_json=? WHERE project_id=? AND episode_id=? AND generation=1',
                )
                .run(
                  JSON.stringify({
                    ...JSON.parse(row.basis_json),
                    sourceRefs: [
                      ...JSON.parse(row.basis_json).sourceRefs,
                      ...JSON.parse(row.basis_json).sourceRefs,
                    ],
                  }),
                  projectId,
                  'ep-a',
                );
            } else
              publish(
                [{ time: 2, patch: patch('/location', 'new eligible contributor') }],
                'ep-b',
                'ch-b',
              );
          }
        });
      try {
        const ctx = host('reader', 100, 'ep-c');
        ctx.params = { ats: [1, 2], attrs: ['location'], subjectCap: 1 };
        const result = await buildWorldSnapshotHandler(ctx);
        expect(calls).toBe(triggerAt);
        expect(result.metadata).toMatchObject({ ok: false, reason: 'snapshot_failed' });
        expect(result.metadata).not.toHaveProperty('snapshots');
        expect(String(result.metadata?.error)).toContain(
          mode === 'source'
            ? 'read-source-changed'
            : mode === 'basis'
              ? 'read-dependency-changed'
              : 'world-snapshot-projection-changed',
        );
      } finally {
        revalidate.mockRestore();
      }
    },
  );

  it('never replaces the first qualified generation witness with a later generation', async () => {
    publish([{ time: 1, patch: patch('/location', 'room') }]);
    const scope = await NarrativeReadScope.open(projectId, host('reader', 100));
    expect(await scope.qualifyEpisode('ep-a')).toBe(true);
    publish([{ time: 1, patch: patch('/location', 'hall') }]);
    await expect(scope.qualifyEpisode('ep-a')).rejects.toThrow('read-dependency-changed:ep-a');
    expect(() => scope.assertSourcesCurrent()).toThrow();
  });

  it('supplies bounded snapshot hydration and reports partial source history honestly', async () => {
    const cap = 8192;
    publish(
      Array.from({ length: cap + 1 }, (_, i) => ({
        time: 1,
        patch: patch('/location', `room-${i}`),
      })),
    );
    const ctx = host('reader', 100);
    ctx.params = { at: 100, subjectCap: 1 };
    const result = await buildWorldSnapshotHandler(ctx);
    expect(result.metadata).toMatchObject({ ok: true, completeness: 'partial-unverified' });
    expect(JSON.stringify(result)).not.toContain(`room-${cap}`);
  });

  it('keeps ordered set/update/remove, same-time alternatives and unresolved candidates without truth voting', async () => {
    const generation = publish([
      { time: 1, patch: patch('/location', 'room') },
      { time: 2, patch: patch('/location', 'hall') },
      { time: 2, patch: patch('/location', 'garden') },
      { time: 3, patch: patch('/injury', 4) },
      { time: 4, patch: patch('/injury', undefined, 'remove') },
      { time: 4, patch: patch('/energy', 1, 'increment') },
      { time: 5, patch: patch('/secret', 'UNREQUESTED SECRET value') },
    ]);
    const { response, evidence } = await query(['location', 'injury', 'energy', 'missing']);
    expect(response.metadata?.state).toEqual({ location: 'garden' });
    expect(evidence.fields.map(({ field, status }) => [field, status])).toEqual([
      ['location', 'supported'],
      ['injury', 'absent'],
      ['energy', 'unknown'],
      ['missing', 'unknown'],
    ]);
    const history = evidence.fields[0].claims;
    expect(history.map((c) => c.patch.value)).toEqual(['room', 'hall', 'garden']);
    expect(history.map((c) => c.relation)).toEqual([
      'initial',
      'temporal-successor',
      'same-time-candidate',
    ]);
    expect(history.every((c) => c.generationWitness.generation === generation.generation)).toBe(
      true,
    );
    expect(history[0].generationWitness.sourceRef).toMatchObject({
      domain: 'world-generation',
      sourceId: 'ep-a',
    });
    expect(history[0].generationWitness.basis.sourceRefs?.[0]).toMatchObject({
      domain: 'chapter-file',
      sourceId: 'ch-a',
    });
    expect(evidence.fields[2].claims[0]).toMatchObject({
      outcome: 'unresolved',
      issues: [{ code: 'broken-relative' }],
    });
    expect(evidence.counterevidenceStatus).toBe('not-evaluated');
    expect(worldFieldEvidenceProjectionSchema.safeParse(evidence).success).toBe(true);
    expect(
      worldFieldEvidenceProjectionSchema.safeParse({ ...evidence, truth: 'voted' }).success,
    ).toBe(false);
    expect(
      worldFieldEvidenceProjectionSchema.safeParse({
        ...evidence,
        fields: [
          { ...evidence.fields[0], claims: [{ ...history[0], semanticVerification: 'verified' }] },
        ],
      }).success,
    ).toBe(false);
    expect(JSON.stringify(response)).not.toContain('UNREQUESTED SECRET');
    expect(response.output).toContain('temporal-successor');
  });

  it('attaches each contributing episode generation rather than the latest unrelated lookup', async () => {
    publish([{ time: 1, patch: patch('/location', 'room') }]);
    publish([{ time: 2, patch: patch('/location', 'hall') }], 'ep-b', 'ch-b');
    publish([{ time: 2, patch: patch('/location', 'garden') }], 'ep-b', 'ch-b');
    const ctx = host('reader', 100, 'ep-c');
    ctx.params = { subjectId: 'a', attrs: ['location'] };
    const result = await queryWorldStateHandler(ctx);
    expect(result.metadata?.ok).toBe(true);
    const evidence = result.metadata?.fieldEvidence as WorldFieldEvidenceProjection;
    expect(
      evidence.fields[0].claims.map((c) => [
        c.patch.value,
        c.generationWitness.episodeId,
        c.generationWitness.generation,
      ]),
    ).toEqual([
      ['room', 'ep-a', 1],
      ['garden', 'ep-b', 2],
    ]);
    expect(
      evidence.fields[0].claims.map((c) => c.generationWitness.basis.sourceRefs?.[0].sourceId),
    ).toEqual(['ch-a', 'ch-b']);
  });

  it('projects requested fields and escaped pointer fields without unrelated values', async () => {
    publish([
      { time: 1, patch: patch('/location', 'room') },
      { time: 1, patch: patch('/secret', 'UNREQUESTED SECRET') },
      { time: 2, patch: patch('/a~1b', 3) },
    ]);
    const { response } = await query(['location', 'a/b']);
    expect(response.metadata?.state).toEqual({ location: 'room', 'a/b': 3 });
    expect(JSON.stringify(response)).not.toContain('UNREQUESTED SECRET');
  });

  it('clamps early T and excludes late H including early-time flashbacks', async () => {
    publish([
      { time: 1, patch: patch('/location', 'early') },
      { time: 8, patch: patch('/location', 'later') },
    ]);
    publish([{ time: 0, patch: patch('/location', 'FUTURE DISCLOSURE') }], 'ep-c', 'ch-c');
    const { response, evidence } = await query(['location'], 2);
    expect(response.metadata?.state).toEqual({ location: 'early' });
    expect(evidence.fields[0].claims).toHaveLength(1);
    expect(JSON.stringify(response)).not.toContain('FUTURE DISCLOSURE');
  });

  it('distinguishes a missing unqualified generation from removal and does not revive amendments', async () => {
    insertWorldSlice(
      projectId,
      { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 'unqualified' },
      [patch('/location', 'UNPROVED')],
      [],
      'derived',
    );
    const unknown = await query(['location']);
    expect(unknown.evidence.fields[0]).toMatchObject({
      status: 'unknown',
      reasons: ['source-qualification-incomplete', 'no-qualified-claim'],
      claims: [],
    });
    publish([{ time: 1, patch: patch('/location', 'room') }]);
    insertWorldSlice(
      projectId,
      { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 'amended' },
      [patch('/location', 'AMENDMENT')],
      [],
      'amendment',
    );
    const amended = await query(['location']);
    expect(JSON.stringify(amended.response)).not.toContain('AMENDMENT');
    expect(amended.evidence.fields[0].status).toBe('unknown');
  });

  it('keeps character beliefs on exact subject/cognitive axis, never physical or another subject', async () => {
    publish([
      { time: 1, patch: patch('/believes/location', 'believed room', 'replace', 'cognitive') },
      { time: 2, patch: patch('/location', 'PHYSICAL SECRET') },
      {
        time: 3,
        patch: {
          ...patch('/believes/location', 'OTHER SECRET', 'replace', 'cognitive'),
          subjectId: 'b',
        },
      },
    ]);
    upsertWorldSubject(projectId, {
      id: 'a',
      type: 'character',
      sourceCardId: 'card-a',
      firstSeenStoryTime: 0,
    });
    const { response, evidence } = await query(['believes', 'location'], 100, 'character');
    expect(response.metadata?.domain).toBe('character-belief');
    expect(response.metadata?.state).toEqual({ believes: { location: 'believed room' } });
    expect(
      evidence.fields[0].claims.every(
        (c) => c.patch.axis === 'cognitive' && c.patch.subjectId === 'a',
      ),
    ).toBe(true);
    expect(JSON.stringify(response)).not.toMatch(/PHYSICAL SECRET|OTHER SECRET/);
    expect(evidence.fields[1].status).toBe('unknown');
  });

  it('filters requested attributes before the work cap and exposes truncated history as unknown', async () => {
    publish([
      ...Array.from({ length: 520 }, () => ({
        time: 1,
        patch: patch('/secret', 'UNREQUESTED SECRET'),
      })),
      { time: 1, patch: patch('/location', 'room') },
    ]);
    const narrow = await query(['location']);
    expect(narrow.evidence.fields[0]).toMatchObject({ status: 'supported' });
    expect(narrow.evidence.fields[0].claims).toHaveLength(1);
    expect(JSON.stringify(narrow.response)).not.toContain('UNREQUESTED SECRET');
    publish(
      Array.from({ length: 514 }, (_, i) => ({ time: 1, patch: patch('/location', `room-${i}`) })),
    );
    const bounded = await query(['location']);
    expect(bounded.evidence.truncated).toBe(true);
    expect(bounded.evidence.fields[0]).toMatchObject({ status: 'unknown' });
    expect(bounded.evidence.fields[0].claims).toEqual([]);
    expect(bounded.response.metadata?.delivery).toMatchObject({ omittedHistories: 1 });
    expect(estimateTextTokens(JSON.stringify(bounded.response))).toBeLessThanOrEqual(3584);
    expect(bounded.response.output).toContain('结果不完整');
  });

  it('narrows subject/field/axis candidates before the actual source-work cap', async () => {
    publish(
      Array.from({ length: 128 }, (_, i) => ({
        time: i,
        patch:
          i % 3 === 0
            ? patch('/secret', 'unrelated')
            : i % 3 === 1
              ? { ...patch('/location', 'unrelated'), subjectId: 'b' }
              : patch('/location', 'unrelated', 'replace', 'cognitive'),
      })),
    );
    publish(
      [
        { time: 128, patch: { ...patch('/location', 'unrelated'), subjectId: 'b' } },
        { time: 200, patch: patch('/location', 'selected later field') },
      ],
      'ep-b',
      'ch-b',
    );
    publish(
      Array.from({ length: 128 }, (_, i) => ({
        time: i,
        patch: patch('/location', 'LATE H EARLY T'),
      })),
      'ep-c',
      'ch-c',
    );
    const result = await readQualifiedWorld(projectId, host('reader', 300, 'ep-c'), {
      subjectIds: ['a'],
      attrs: ['location'],
      axis: 'physical',
      maxPatches: 1,
    });
    expect(result.patches.map((p) => p.value)).toEqual(['selected later field']);
    expect(result.truncated).toBe(false);
    expect(result.diagnostics).toMatchObject({ examined: 1, eligible: 1, exclusions: {} });
    expect(result.patchWitnesses.get(result.patches[0].id)?.episodeId).toBe('ep-b');
  });

  it('retains explicit unknown/missing episode provenance gaps rather than treating them as outside H', async () => {
    publish([{ time: 5, patch: patch('/location', 'qualified room') }]);
    insertWorldSlice(
      projectId,
      { id: 'unknown-episode:1', episodeId: 'unknown-episode', storyTime: 1, title: 'unknown' },
      [patch('/location', 'UNPROVED UNKNOWN')],
      [],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'legacy', storyTime: 2, title: 'missing' },
      [patch('/location', 'UNPROVED MISSING')],
      [],
      'derived',
    );
    const result = await readQualifiedWorld(projectId, host('reader', 100), {
      subjectIds: ['a'],
      attrs: ['location'],
      maxPatches: 1,
      allowPartial: true,
    });
    expect(result.patches.map((p) => p.value)).toEqual(['qualified room']);
    expect(result.completeness).toBe('partial-unverified');
    expect(result.diagnostics.exclusions).toMatchObject({
      'slice-source-episode-unknown': 1,
      'slice-source-episode-missing': 1,
    });
    expect(result.diagnostics.exclusions['event-outside-published-h']).toBeUndefined();
  });

  it('excludes unrelated physical/other-subject amendments from character field diagnostics', async () => {
    publish([
      { time: 1, patch: patch('/believes/location', 'believed room', 'replace', 'cognitive') },
      { time: 1, patch: patch('/location', 'physical location') },
    ]);
    upsertWorldSubject(projectId, {
      id: 'a',
      type: 'character',
      sourceCardId: 'card-a',
      firstSeenStoryTime: 0,
    });
    insertWorldSlice(
      projectId,
      { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 'not field evidence' },
      [
        patch('/location', 'UNRELATED AMENDMENT'),
        {
          ...patch('/believes/location', 'OTHER AMENDMENT', 'replace', 'cognitive'),
          subjectId: 'b',
        },
      ],
      [],
      'amendment',
    );
    const result = await query(['believes', 'location'], 100, 'character');
    expect(result.response.metadata?.completeness).toBe('qualified-sources');
    expect(result.evidence.fields[0].status).toBe('supported');
    expect(result.response.metadata?.qualification).toMatchObject({ exclusions: {} });
    expect(JSON.stringify(result.response)).not.toMatch(
      /UNRELATED AMENDMENT|OTHER AMENDMENT|amendment-disclosure-unverified/,
    );
  });

  it('refuses source drift and actual generation replacement before delivery', async () => {
    publish([{ time: 1, patch: patch('/location', 'room') }]);
    const qualified = await readQualifiedWorld(projectId, host('reader', 10), {
      subjectIds: ['a'],
    });
    publish([{ time: 1, patch: patch('/location', 'new room') }]);
    await expect(qualified.scope.revalidate()).rejects.toThrow('read-dependency-changed');
    const again = await readQualifiedWorld(projectId, host('reader', 10), { subjectIds: ['a'] });
    writeFileSync(path.join(projectDir, 'chapters/ch-a.md'), 'retconned source');
    await expect(again.scope.revalidate()).rejects.toThrow('read-source-changed');
  });

  it('refuses foreign work, unknown T, host revocation and cancellation', async () => {
    publish([{ time: 1, patch: patch('/location', 'room') }]);
    const foreign = host('reader', 10);
    foreign.readContext = { ...foreign.readContext!, workId: 'foreign' };
    await expect(readQualifiedWorld(projectId, foreign)).rejects.toThrow(
      'read-context-work-mismatch',
    );
    await expect(readQualifiedWorld(projectId, host())).rejects.toThrow('read-context-t-unknown');
    const revoked = host('reader', 10);
    revoked.validateReadContext = async () => {
      throw new Error('revoked');
    };
    await expect(readQualifiedWorld(projectId, revoked)).rejects.toThrow('revoked');
    const cancelled = host('reader', 10);
    const controller = new AbortController();
    cancelled.abort = controller.signal;
    controller.abort(new Error('cancelled'));
    await expect(readQualifiedWorld(projectId, cancelled)).rejects.toThrow('cancelled');
    const active = host('reader', 10);
    const ioAbort = new AbortController();
    active.abort = ioAbort.signal;
    fixture.afterRead = () => ioAbort.abort(new Error('qualified-source-io-cancelled'));
    await expect(readQualifiedWorld(projectId, active)).rejects.toThrow(
      'qualified-source-io-cancelled',
    );
  });
});
