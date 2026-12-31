import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject, loadProject } from '../main/sync';
import {
  buildNativeReadContext,
  projectDocumentSchema,
  worldGenerationBasisSchema,
  sameSourceRevision,
  type SourceRef,
  type WorldGenerationWrite,
  type WorldGenerationAxisOutcomes,
} from '@closure/shared-contracts';
import { rippleSourceImpactSchema } from '@closure/shared-contracts/agent-tools';
import { worldFieldEvidenceProjectionSchema } from '@closure/shared-contracts/contracts/world-field-evidence';
import { readQualifiedWorld } from '../main/db/qualifiedWorldRead';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import type { ToolContext } from '../../../agent/src/types';

const fixture = vi.hoisted(() => ({ home: '', get: vi.fn() }));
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
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));
vi.mock('../../../agent/src/tool/registry', () => ({ registry: { get: fixture.get } }));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  publishWorldGeneration,
  latestPublishedWorldGeneration,
} from '../main/db/worldStateRepository';
import {
  queryWorldSliceHandler,
  queryWorldStateHandler,
  buildWorldSnapshotHandler,
  writeWorldEventsHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { diagnoseImpactsTool } from '../../../agent/src/tool/diagnose-impacts';

let projectDir: string, projectId: string, workId: string;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const axes: WorldGenerationAxisOutcomes = {
  physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
  cognitive: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
  emotional: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
  relational: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
  factional: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
};
function write(card = 'a', value = 1, evidenceSceneId?: string): WorldGenerationWrite {
  return {
    slice: { id: 'ep-old:1', episodeId: 'ep-old', storyTime: 1, title: 'actual old chapter' },
    subjects: [
      {
        id: `subject-${card}`,
        type: 'character',
        name: card,
        firstSeenStoryTime: 1,
        ...(card === 'uncarded' ? {} : { sourceCardId: card }),
      },
    ],
    patches: [
      {
        subjectId: `subject-${card}`,
        path: '/location',
        op: 'replace',
        value,
        axis: 'physical',
        ...(evidenceSceneId ? { evidenceSceneId } : {}),
      },
    ],
  };
}
function chapterRef(): SourceRef {
  const observed = observeSourceLive(projectDir, {
    work: { namespace: 'project', registryId: projectId, workId },
    domain: 'chapter-file',
    sourceId: 'old',
  });
  if (!observed.ok) throw new Error(observed.message);
  return observed.observation.ref;
}
function publish(writes: WorldGenerationWrite[] = [write()]) {
  return publishWorldGeneration(projectId, 'ep-old', writes, axes, {
    captureSource: true,
    basis: { sourceRefs: [chapterRef()] },
  });
}
function sourceOf(record: ReturnType<typeof publish>): SourceRef {
  const source = record.rippleImpact?.after;
  if (!source) throw new Error('actual producer impact missing');
  return source;
}
function host(
  source: SourceRef,
  validate = async () => undefined,
  storyTime?: number,
): ToolHandlerContext {
  const doc = loadProject(projectDir)!;
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'whole-book-author-plan',
      pov: 'author',
      ...(storyTime === undefined ? {} : { storyTime }),
    },
    projectPath: projectDir,
    workId,
    sessionId: 'scope',
    originalRequestId: 'original',
    targetEpisodeId: 'target',
    episodeOutlines: doc.episode_outlines!,
    novelChapters: doc.novel!.chapters,
    characterCardIds: ['a', 'b'],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'trusted-host-fixture' },
    hash,
  });
  if (!built.ok) throw new Error(built.reason);
  // Existing trusted-host fixture boundary: no native original/permission receipt is fabricated.
  return {
    projectDir,
    sessionId: 'scope',
    params: { sourceChange: source },
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext: validate,
  };
}
async function diagnose(
  source: SourceRef,
  mutate?: (ctx: ToolContext, read: ToolHandlerContext) => void,
  storyTime?: number,
) {
  const read = host(source, undefined, storyTime);
  const ctx: ToolContext = {
    projectPath: projectDir,
    sessionId: 'scope',
    abort: read.abort,
    readContext: read.readContext,
    nativeTurnReference: { sessionId: 'scope', originalRequestId: 'original' },
    skillExecutor: {
      resolveNativeReadContext: async () => ({ status: 'qualified', context: read.readContext! }),
      runAgentWithExplicitSystem: async () => {
        throw new Error('unknown T must not call semantic model');
      },
      executeSkillByName: async () => {
        throw new Error('no skill');
      },
      runSubagent: async () => {
        throw new Error('no child');
      },
      runChapterChain: async () => {
        throw new Error('no chain');
      },
    },
  };
  fixture.get.mockImplementation((id: string) => {
    const handler =
      id === 'query_world_slice'
        ? queryWorldSliceHandler
        : id === 'build_world_snapshot'
          ? buildWorldSnapshotHandler
          : undefined;
    return handler
      ? { execute: (params: Record<string, unknown>) => handler({ ...read, params }) }
      : undefined;
  });
  mutate?.(ctx, read);
  return diagnoseImpactsTool.execute({ sourceChange: source }, ctx);
}

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'external-ripple-'));
  projectDir = path.join(fixture.home, 'project');
  mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  const doc = createEmptyProjectDocument('External ripple');
  workId = doc.meta.id;
  doc.episode_outlines = projectDocumentSchema.shape.episode_outlines.parse(
    ['ep-old', 'ep-other', 'target'].map((id, index) => ({ id, index, title: id })),
  );
  doc.novel = {
    chapters: ['old', 'other', 'target'].map((id, index) => ({
      id,
      title: id,
      sort_order: index,
      sections: [{ id: `section-${id}`, sort_order: 0, content_file: `chapters/${id}.md` }],
    })),
  };
  doc.asset_cards = ['a', 'b'].map((id) => ({
    id,
    type: 'character',
    name: id,
    tags: [],
    relationships: [],
    sourceRefs: [],
    status: 'active',
    locked: false,
  }));
  doc.scene_graph = {
    nodes: ['a', 'b', 'c'].map((id, index) => ({
      id: `s-${id}`,
      role: 'normal',
      episodeId: 'ep-old',
      storyTime: index + 1,
      presentationOrder: { chapter: 0, pos: index },
      assetRefs: [id],
      lineTags: id === 'a' ? ['line-a'] : [],
    })),
    edges: [],
    lines: [
      {
        id: 'line-a',
        name: 'A line',
        thread_ref: 'a',
        topology_role: 'converging',
        displacement: 'none',
        visibility: { status: 'open' },
      },
    ],
    art_overrides: [],
    version: 1,
    updatedBy: 'user',
  };
  allowPath(projectDir);
  saveProject(projectDir, doc);
  for (const id of ['old', 'other', 'target'])
    writeFileSync(path.join(projectDir, 'chapters', `${id}.md`), `# ${id}\noriginal\n`);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    path: projectDir,
    localFingerprint: path.resolve(projectDir),
  });
  projectId = getProject(path.resolve(projectDir))!.projectId;
  getDb();
  fixture.get.mockReset();
});
afterEach(() => {
  closeDb();
  resetSqliteVecState();
  vi.restoreAllMocks();
  rmSync(fixture.home, { recursive: true, force: true });
});

describe('actual source publication to author-plan dependency diagnosis', () => {
  it('captures actual prior/new revisions and narrows a real changed source to its explicit scene/line', async () => {
    const first = publish();
    writeFileSync(path.join(projectDir, 'chapters/old.md'), '# old\nreal new source bytes\n');
    const second = publish([write('a', 2)]);
    const source = sourceOf(second);
    expect(second.rippleImpact).toMatchObject({
      before: sourceOf(first),
      after: source,
      coverage: 'explicit',
      changedCardIds: ['a'],
    });
    const result = await diagnose(source);
    expect(result.metadata).toMatchObject({
      ok: true,
      diagnosticMode: 'author-plan-only',
      candidateScope: {
        kind: 'reverse-reference',
        sourceField: 'world-generation',
        sourceChange: source,
        sourceBefore: sourceOf(first),
        candidateScenes: 1,
        candidateLines: 1,
        changedCardIds: ['a'],
        omittedScenes: 0,
      },
    });
    expect(result.metadata?.planCandidates).toMatchObject([{ sceneId: 's-a' }]);
  });
  it('unrelated actual entity revisions select their own dependency instead of the former source', async () => {
    publish([write('b')]);
    const source = sourceOf(publish([write('b', 2)]));
    const result = await diagnose(source);
    expect(result.metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', changedCardIds: ['b'], candidateScenes: 1 },
    });
    expect(result.metadata?.planCandidates).toMatchObject([{ sceneId: 's-b' }]);
  });
  it('zero-event replacement retains removed source contributions as candidates', async () => {
    publish();
    const empty = publish([]);
    expect(empty.zeroEvent).toBe(true);
    expect(empty.rippleImpact).toMatchObject({ coverage: 'explicit', changedCardIds: ['a'] });
    expect((await diagnose(sourceOf(empty))).metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', changedCardIds: ['a'], candidateScenes: 1 },
    });
  });
  it('an explicit evidence scene works without guessing an uncarded subject identity', async () => {
    publish([write('uncarded', 1, 's-b')]);
    const next = publish([write('uncarded', 2, 's-b')]);
    expect(next.rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: [],
      changedSceneIds: ['s-b'],
    });
    expect((await diagnose(sourceOf(next))).metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', candidateScenes: 1, changedSceneIds: ['s-b'] },
    });
  });
  it('missing explicit dependencies stay coarse even when the subject name looks like a card', async () => {
    const input = write('a');
    delete input.subjects[0].sourceCardId;
    const next = publish([input]);
    expect(next.rippleImpact).toMatchObject({
      coverage: 'coarse',
      reason: 'source-explicit-dependency-unavailable',
    });
    expect((await diagnose(sourceOf(next))).metadata).toMatchObject({
      candidateScope: {
        kind: 'coarse',
        reason: 'source-explicit-dependency-unavailable',
        candidateScenes: 3,
      },
    });
  });
  it('stale, forged and other-work selectors never become exact source facts', async () => {
    const first = publish(),
      old = sourceOf(first);
    const current = sourceOf(publish([write('a', 2)]));
    expect((await diagnose(old)).metadata).toMatchObject({ ok: false });
    expect((await diagnose({ ...current, revision: '999:published' })).metadata).toMatchObject({
      ok: false,
    });
    expect(
      (
        await diagnose({
          ...current,
          work: { namespace: 'project', workId: 'another', registryId: projectId },
        })
      ).metadata,
    ).toMatchObject({ ok: false });
  });
  it('changed or deleted source bytes invalidate the actual current generation basis', async () => {
    const source = sourceOf(publish());
    writeFileSync(path.join(projectDir, 'chapters/old.md'), 'unpublished bytes');
    expect((await diagnose(source)).metadata).toMatchObject({ ok: false });
    rmSync(path.join(projectDir, 'chapters/old.md'));
    expect((await diagnose(source)).metadata).toMatchObject({ ok: false });
  });
  it('legacy publication without captured transition remains an explicit coarse diagnosis', async () => {
    const record = publishWorldGeneration(projectId, 'ep-old', [write()], axes, {
      basis: { sourceRefs: [chapterRef()] },
    });
    const source: SourceRef = {
      work: { namespace: 'project', workId, registryId: projectId },
      domain: 'world-generation',
      sourceId: 'ep-old',
      clock: 'source-generation',
      revision: `${record.generation}:published`,
    };
    expect((await diagnose(source)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse', reason: 'stored-source-impact-unavailable' },
    });
  });
  it('real oversized source deltas retain counts and coarse fallback instead of dropping changed IDs', async () => {
    const input = write();
    input.subjects = Array.from({ length: 129 }, (_, i) => ({
      id: `subject-${i}`,
      type: 'character',
      sourceCardId: `card-${i}`,
      firstSeenStoryTime: 1,
    }));
    input.patches = input.subjects.map((subject) => ({
      subjectId: subject.id,
      path: '/location',
      op: 'replace',
      value: 'new',
      axis: 'physical',
    }));
    const record = publish([input]);
    expect(record.rippleImpact).toMatchObject({
      coverage: 'coarse',
      reason: 'source-delta-id-budget-or-identity',
      scannedSubjects: 129,
      scannedSlices: 1,
      scannedPatches: 129,
    });
    expect((await diagnose(sourceOf(record))).metadata).toMatchObject({
      candidateScope: { kind: 'coarse', candidateScenes: 3 },
    });
  });
  it('a real uncaptured legacy prior generation cannot acquire invented before-work provenance', async () => {
    publishWorldGeneration(projectId, 'ep-old', [write()], axes);
    const record = publish([write('a', 2)]);
    expect(record.rippleImpact).toMatchObject({
      before: null,
      coverage: 'coarse',
      reason: 'previous-source-work-unavailable',
    });
    expect((await diagnose(sourceOf(record))).metadata).toMatchObject({
      candidateScope: { kind: 'coarse', reason: 'previous-source-work-unavailable' },
    });
  });
  it('a source change during final qualification refuses delivery', async () => {
    const source = sourceOf(publish());
    let validations = 0;
    const read = host(source, async () => {
      if (++validations === 2)
        writeFileSync(path.join(projectDir, 'chapters/old.md'), 'late drift');
    });
    expect((await queryWorldSliceHandler(read)).metadata?.ok).toBe(false);
  });
  it('an absent author-plan graph stays an explicit coarse dependency gap', async () => {
    const doc = loadProject(projectDir)!;
    delete doc.scene_graph;
    saveProject(projectDir, doc);
    const source = sourceOf(publish());
    expect((await diagnose(source)).metadata).toMatchObject({
      ok: true,
      candidateScope: {
        kind: 'coarse',
        reason: 'diagnostic-scene-graph-unavailable',
        sourceChange: source,
      },
    });
  });
  it('reader/character scope cannot expose author-plan source diagnostics', async () => {
    const source = sourceOf(publish()),
      read = host(source);
    read.readContext = { ...read.readContext!, pov: { kind: 'reader' } };
    expect((await queryWorldSliceHandler(read)).metadata?.ok).toBe(false);
  });
  it('cycles and real work counts survive the external source adapter', async () => {
    const doc = loadProject(projectDir)!;
    doc.scene_graph!.edges = [
      { id: 'ab', from: 's-a', to: 's-b', type: 'CAUSAL' },
      { id: 'ba', from: 's-b', to: 's-a', type: 'SUSPENSE' },
    ];
    saveProject(projectDir, doc);
    const source = sourceOf(publish());
    expect((await diagnose(source)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        scannedEdges: 2,
        traversedEdges: 2,
        visitedScenes: 2,
        candidateScenes: 2,
      },
    });
  });
  it('actual handler publishes the discoverable diagnostic source without accepting input impact', async () => {
    const text = '# old\noriginal\n';
    const request = {
      generation: {
        episodeId: 'ep-old',
        axisOutcomes: axes,
        basis: {
          sourceRefs: [chapterRef()],
          draftSha256: createHash('sha256').update(text).digest('hex'),
        },
      },
      writes: [write()],
    };
    const result = await writeWorldEventsHandler({
      projectDir,
      sessionId: 'producer',
      abort: new AbortController().signal,
      params: request,
    });
    expect(result.metadata).toMatchObject({
      ok: true,
      published: true,
      diagnosticSource: { domain: 'world-generation', sourceId: 'ep-old', revision: '1:published' },
    });
    const forged = {
      ...request,
      generation: {
        ...request.generation,
        basis: {
          ...request.generation.basis,
          rippleImpact: { coverage: 'explicit', changedCardIds: ['b'] },
        },
      },
    };
    expect(
      (
        await writeWorldEventsHandler({
          projectDir,
          sessionId: 'producer',
          abort: new AbortController().signal,
          params: forged,
        })
      ).metadata?.ok,
    ).toBe(false);
    expect(latestPublishedWorldGeneration(projectId, 'ep-old')?.generation).toBe(1);
  });
  it('cancellation and final original read revocation discard source candidates', async () => {
    const source = sourceOf(publish());
    const controller = new AbortController();
    controller.abort();
    const read = host(source);
    read.abort = controller.signal;
    expect((await queryWorldSliceHandler(read)).metadata?.ok).toBe(false);
    let calls = 0;
    const result = await diagnose(source, (ctx) => {
      ctx.skillExecutor!.resolveNativeReadContext = async () =>
        ++calls === 1 ? { status: 'qualified', context: ctx.readContext! } : undefined;
    });
    expect(result.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-ripple-native-scope-changed',
    });
  });

  it('keeps stored impact outside the strict public basis through the actual qualified reader and state handler', async () => {
    const record = publish(),
      source = sourceOf(record);
    const stored = getDb()
      .prepare(
        'SELECT basis_json FROM closure_world_generation WHERE project_id=? AND episode_id=? AND generation=?',
      )
      .get(projectId, 'ep-old', record.generation) as { basis_json: string };
    expect(JSON.parse(stored.basis_json).rippleImpact.after).toEqual(source);
    for (const basis of [
      record.basis,
      latestPublishedWorldGeneration(projectId, 'ep-old')!.basis,
    ]) {
      expect(worldGenerationBasisSchema.parse(basis)).toEqual({ sourceRefs: [chapterRef()] });
      expect(basis).not.toHaveProperty('rippleImpact');
    }
    const read = host(source, undefined, 10);
    const qualified = await readQualifiedWorld(projectId, read, { subjectIds: ['subject-a'] });
    expect(qualified.patches).toHaveLength(1);
    expect(qualified.patchWitnesses.get(qualified.patches[0].id)?.basis).toEqual(record.basis);
    const result = await queryWorldStateHandler({
      ...read,
      params: { subjectId: 'subject-a', attrs: ['location'] },
    });
    expect(result.metadata).toMatchObject({ ok: true, state: { location: 1 } });
    const projection = worldFieldEvidenceProjectionSchema.parse(result.metadata?.fieldEvidence);
    expect(projection.fields[0].claims[0].generationWitness.basis).toEqual(record.basis);
  });
  it('republishing unchanged A alongside changed B selects only B despite new patch row IDs', async () => {
    const a = write('a'),
      b = write('b');
    const input = {
      ...a,
      subjects: [...a.subjects, ...b.subjects],
      patches: [...a.patches, ...b.patches],
    };
    const prior = publish([input]);
    const changed = publish([{ ...input, patches: [a.patches[0], { ...b.patches[0], value: 2 }] }]);
    expect(
      changed.transition!.after.patches.every(
        (patch) => !prior.transition!.after.patches.some((old) => old.id === patch.id),
      ),
    ).toBe(true);
    expect(changed.rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: ['b'],
      changedSceneIds: [],
    });
    expect((await diagnose(sourceOf(changed))).metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', candidateScenes: 1 },
      planCandidates: [{ sceneId: 's-b' }],
    });
  });
  it('an unchanged uncarded peer does not coarsen a captured change to B', async () => {
    const peer = write('uncarded'),
      b = write('b');
    const input = {
      ...b,
      subjects: [...peer.subjects, ...b.subjects],
      patches: [...peer.patches, ...b.patches],
    };
    publish([input]);
    const next = publish([{ ...input, patches: [peer.patches[0], { ...b.patches[0], value: 2 }] }]);
    expect(next.rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: ['b'],
      changedSceneIds: [],
    });
  });
  it('65 actual patches with one changed logical history do not exhaust the changed-ID budget', async () => {
    const inputs = Array.from({ length: 65 }, (_, i) => write(`card-${i}`));
    const input = {
      ...inputs[0],
      subjects: inputs.flatMap((item) => item.subjects),
      patches: inputs.flatMap((item) => item.patches),
    };
    publish([input]);
    const next = publish([
      {
        ...input,
        patches: input.patches.map((patch, i) => (i === 64 ? { ...patch, value: 2 } : patch)),
      },
    ]);
    expect(next.rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: ['card-64'],
      changedSceneIds: [],
      scannedSubjects: 130,
      scannedSlices: 2,
      scannedPatches: 130,
      omittedRows: 0,
    });
  });
  it('duplicate operation removal and same-field operation order remain real changes', () => {
    const input = write();
    input.patches = [input.patches[0], input.patches[0]];
    publish([input]);
    expect(publish([write()]).rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: ['a'],
    });
    const ordered = write();
    ordered.patches = [
      { ...ordered.patches[0], value: 1 },
      { ...ordered.patches[0], value: 2 },
    ];
    publish([ordered]);
    expect(
      publish([{ ...ordered, patches: [...ordered.patches].reverse() }]).rippleImpact,
    ).toMatchObject({ coverage: 'explicit', changedCardIds: ['a'] });
    const overlap = write();
    overlap.patches = [
      { ...overlap.patches[0], value: { x: 0 } },
      { ...overlap.patches[0], path: '/location/x', value: 1 },
    ];
    publish([overlap]);
    expect(
      publish([{ ...overlap, patches: [...overlap.patches].reverse() }]).rippleImpact,
    ).toMatchObject({ coverage: 'explicit', changedCardIds: ['a'] });
  });
  it('a changed global subject retains explicit evidence-scene dependencies across episodes', () => {
    publish();
    const peer = write('a', 1, 's-b');
    publishWorldGeneration(
      projectId,
      'ep-other',
      [
        {
          ...peer,
          slice: { ...peer.slice, id: 'ep-other:1', episodeId: 'ep-other', storyTime: 2 },
        },
      ],
      axes,
      { captureSource: true, basis: { sourceRefs: [chapterRef()] } },
    );
    const renamed = write();
    renamed.subjects[0].name = 'renamed global subject';
    expect(publish([renamed]).rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: ['a'],
      changedSceneIds: ['s-b'],
    });
  });
  it('a valid stored impact with another identity and the same generation revision is refused', async () => {
    const record = publish(),
      source = sourceOf(record);
    const wrong = rippleSourceImpactSchema.parse({
      ...record.rippleImpact!,
      before: null,
      after: {
        ...source,
        sourceId: 'another-episode',
        work: { namespace: 'project', registryId: '00002', workId: 'other-work' },
      },
    });
    expect(sameSourceRevision(wrong.after, source)).toBe(true);
    getDb()
      .prepare(
        'UPDATE closure_world_generation SET basis_json=? WHERE project_id=? AND episode_id=? AND generation=?',
      )
      .run(
        JSON.stringify({ ...record.basis, rippleImpact: wrong }),
        projectId,
        'ep-old',
        record.generation,
      );
    const result = await queryWorldSliceHandler(host(source));
    expect(result.metadata).toMatchObject({ ok: false });
    expect(result.output).toContain('ripple-source-impact-revision-mismatch');
  });
  it('genuine zero observed delta stays explicit with zero candidates for populated and empty graphs', async () => {
    publish();
    const next = publish();
    expect(next.rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: [],
      changedSceneIds: [],
    });
    const source = sourceOf(next);
    for (const empty of [false, true]) {
      if (empty) {
        const doc = loadProject(projectDir)!;
        doc.scene_graph = { ...doc.scene_graph!, nodes: [], edges: [], lines: [] };
        saveProject(projectDir, doc);
      }
      const result = await diagnose(source);
      expect(result.metadata).toMatchObject({
        ok: true,
        diagnosticFields: [],
        diagnosticOrigin: { sourceChange: source },
        candidateScope: { kind: 'reverse-reference', candidateScenes: 0, candidateLines: 0 },
      });
      expect(result.output).toContain(source.revision);
      expect(result.output).not.toContain('待诊断字段（）');
    }
  });
  it('sourceChange-only ordinal diagnosis supplies the actual selector to L2 without inventing stale field keys', async () => {
    publish();
    const source = sourceOf(publish([write('b', 2)]));
    let vars: Record<string, string> | undefined;
    const result = await diagnose(
      source,
      (ctx) => {
        ctx.skillExecutor!.runAgentWithExplicitSystem = async (_session, _name, input) => {
          vars = input;
          return {
            content: JSON.stringify({
              findings: [],
              summary: 'fixture semantic result',
              degraded: false,
            }),
          };
        };
      },
      10,
    );
    expect(result.metadata).toMatchObject({
      ok: true,
      staleFields: [],
      diagnosticFields: [],
      diagnosticOrigin: { sourceChange: source },
    });
    expect(vars).toBeDefined();
    expect(vars!.staleFields).toContain(JSON.stringify(source));
    expect(vars!.changeDiff).toContain(JSON.stringify({ sourceChange: source }).slice(0, -1));
    expect(result.output).toContain(source.revision);
    expect(result.output).not.toContain('0 个待诊断字段');
  });

  it('same-time cross-slice reversal follows the actual qualified reducer tie order and selects the dependency', async () => {
    const first = write('a', 1),
      second = { ...write('a', 2), slice: { ...first.slice, id: 'ep-old:2' } };
    const prior = publish([first, second]);
    const before = await queryWorldStateHandler({
      ...host(sourceOf(prior), undefined, 10),
      params: { subjectId: 'subject-a', attrs: ['location'] },
    });
    expect(before.metadata).toMatchObject({ ok: true, state: { location: 2 } });
    const next = publish([second, first]);
    const after = await queryWorldStateHandler({
      ...host(sourceOf(next), undefined, 10),
      params: { subjectId: 'subject-a', attrs: ['location'] },
    });
    expect(after.metadata).toMatchObject({ ok: true, state: { location: 1 } });
    expect(next.rippleImpact).toMatchObject({
      coverage: 'explicit',
      before: sourceOf(prior),
      changedCardIds: ['a'],
      changedSceneIds: [],
      scannedSubjects: 2,
      scannedSlices: 4,
      scannedPatches: 4,
      omittedRows: 0,
    });
    const diagnosis = await diagnose(sourceOf(next));
    expect(diagnosis.metadata).toMatchObject({
      ok: true,
      candidateScope: {
        kind: 'reverse-reference',
        candidateScenes: 1,
        candidateLines: 1,
        changedCardIds: ['a'],
      },
      planCandidates: [{ sceneId: 's-a' }],
    });
  });
  it('cross-slice publication reversal at distinct times preserves the actual reducer order and genuine zero delta', async () => {
    const first = write('a', 1),
      second = { ...write('a', 2), slice: { ...first.slice, id: 'ep-old:2', storyTime: 2 } };
    const prior = publish([first, second]);
    const before = await queryWorldStateHandler({
      ...host(sourceOf(prior), undefined, 10),
      params: { subjectId: 'subject-a', attrs: ['location'] },
    });
    expect(before.metadata).toMatchObject({ ok: true, state: { location: 2 } });
    const next = publish([second, first]);
    const after = await queryWorldStateHandler({
      ...host(sourceOf(next), undefined, 10),
      params: { subjectId: 'subject-a', attrs: ['location'] },
    });
    expect(after.metadata).toMatchObject({ ok: true, state: { location: 2 } });
    expect(next.rippleImpact).toMatchObject({
      coverage: 'explicit',
      changedCardIds: [],
      changedSceneIds: [],
      scannedPatches: 4,
      omittedRows: 0,
    });
    expect((await diagnose(sourceOf(next))).metadata).toMatchObject({
      ok: true,
      candidateScope: { kind: 'reverse-reference', candidateScenes: 0, candidateLines: 0 },
    });
  });
});
