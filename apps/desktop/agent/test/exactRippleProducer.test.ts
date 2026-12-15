import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { buildNativeReadContext, changedRippleCardIds } from '@closure/shared-contracts';
import {
  createEmptyProjectDocument,
  saveProject,
  loadProject,
  applyFieldPatchesWithSkipped,
} from '../../client/shell/main/sync';
import {
  onFieldEdited,
  prepareSceneGraphStructureEdit,
} from '../../client/shell/main/sync/fieldSyncBridge';
import type { ToolContext } from '../src/types';
const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../src/tool/registry', () => ({ registry: { get } }));
import { diagnoseImpactsTool } from '../src/tool/diagnose-impacts';

function parseCandidateScenesKv(raw: string): {
  scenes: Array<{ sceneId: string }>;
  lines: Array<Record<string, string>>;
} {
  const rows = raw.replace(/\r\n/g, '\n').split('\n');
  const scenes: Array<{ sceneId: string }> = [];
  const lines: Array<Record<string, string>> = [];
  let section: 'none' | 'scenes' | 'lines' = 'none';
  let currentLine: Record<string, string> | null = null;

  const flushLine = () => {
    if (currentLine) {
      lines.push(currentLine);
      currentLine = null;
    }
  };

  for (const row of rows) {
    if (row === 'scenes: []') {
      flushLine();
      section = 'none';
      continue;
    }
    if (row === 'scenes:') {
      flushLine();
      section = 'scenes';
      continue;
    }
    if (row === 'lines: []') {
      flushLine();
      section = 'none';
      continue;
    }
    if (row === 'lines:') {
      flushLine();
      section = 'lines';
      continue;
    }
    if (row.length > 0 && !row.startsWith(' ')) {
      flushLine();
      section = 'none';
      continue;
    }
    if (section === 'scenes') {
      if (row.startsWith('  - sceneId: ')) {
        scenes.push({ sceneId: row.slice('  - sceneId: '.length) });
      }
      continue;
    }
    if (section === 'lines') {
      if (row.startsWith('  - lineId: ')) {
        flushLine();
        currentLine = { lineId: row.slice('  - lineId: '.length) };
      } else if (row.startsWith('  - lineId:')) {
        flushLine();
        const entry: Record<string, string> = {};
        for (const token of row.slice('  - '.length).split(' ')) {
          const idx = token.indexOf(':');
          if (idx > 0) entry[token.slice(0, idx)] = token.slice(idx + 1);
        }
        lines.push(entry);
      } else if (currentLine && row.startsWith('    ')) {
        const trimmed = row.slice(4);
        const idx = trimmed.indexOf(': ');
        if (idx > 0) {
          currentLine[trimmed.slice(0, idx)] = trimmed.slice(idx + 2);
        }
      }
    }
  }
  flushLine();
  return { scenes, lines };
}

const card = (id: string, summary = 'old') => ({
  id,
  type: 'character' as const,
  name: id,
  summary,
  tags: [],
  relationships: [],
  sourceRefs: [],
  status: 'active' as const,
  locked: false,
});
function setup() {
  const projectPath = mkdtempSync(path.join(os.tmpdir(), 'exact-ripple-'));
  const project = createEmptyProjectDocument('Ripple');
  project.meta.id = 'p1';
  project.asset_cards = [card('a'), card('b')];
  project.scene_graph = {
    nodes: ['a', 'b', 'c'].map((id, index) => ({
      id: `s-${id}`,
      role: 'normal' as const,
      episodeId: 'ep1',
      storyTime: index + 1,
      presentationOrder: { chapter: 0, pos: index },
      lineTags: [],
      assetRefs: [id],
    })),
    edges: [],
    lines: [],
    art_overrides: [],
    version: 1,
    updatedBy: 'user',
  };
  saveProject(projectPath, project);
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author', storyTime: 100 },
    projectPath,
    sessionId: 's',
    workId: 'p1',
    originalRequestId: 'o',
    targetEpisodeId: 'ep1',
    episodeOutlines: [{ id: 'ep1', index: 0 }],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  const run = vi.fn().mockResolvedValue({
    content: JSON.stringify({ findings: [], summary: 'partial', degraded: false }),
  });
  get.mockImplementation(() => ({
    execute: vi.fn().mockResolvedValue({
      title: 'world',
      output: 'qualified',
      metadata: { ok: true, slices: [] },
    }),
  }));
  const ctx: ToolContext = {
    projectPath,
    sessionId: 's',
    abort: new AbortController().signal,
    readContext: built.context,
    nativeTurnReference: { sessionId: 's', originalRequestId: 'o' },
    skillExecutor: {
      resolveNativeReadContext: async () => ({ status: 'qualified', context: ctx.readContext! }),
      runAgentWithExplicitSystem: run,
      executeSkillByName: async () => {
        throw new Error('unexpected skill');
      },
      runSubagent: async () => {
        throw new Error('unexpected child');
      },
      runChapterChain: async () => {
        throw new Error('unexpected chain');
      },
    },
  };
  return { projectPath, ctx, run };
}
describe('Q10 actual producer to bounded reverse diagnostic', () => {
  function sceneEdit(
    projectPath: string,
    edit: (graph: NonNullable<ReturnType<typeof loadProject>>['scene_graph'] & {}) => void,
  ) {
    const graph = loadProject(projectPath)!.scene_graph!;
    edit(graph);
    onFieldEdited(projectPath, 'scene_graph', graph);
  }
  function relationshipProject(projectPath: string) {
    const doc = loadProject(projectPath)!;
    doc.relationship_graph = {
      nodes: ['a', 'b', 'c'].map((id) => ({
        id: `r-${id}`,
        assetCardId: id,
        label: id,
        type: 'character',
        locked: false,
      })),
      edges: [
        {
          id: 'ab',
          from: 'r-a',
          to: 'r-b',
          relationType: 'alliance',
          sourceRefs: ['chapter-old'],
          locked: false,
        },
      ],
      version: 1,
      updatedBy: 'user',
    };
    saveProject(projectPath, doc);
    return doc.relationship_graph;
  }
  it('persists actual edited ID and sends only its explicit scene references', async () => {
    const { projectPath, ctx, run } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    const before = readFileSync(path.join(projectPath, 'project.yaml'), 'utf8');
    const result = await diagnoseImpactsTool.execute({}, ctx);
    expect(result.metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        changedCardIds: ['a'],
        dependencyCoverage: 'partial',
        scannedScenes: 3,
      },
      degraded: true,
    });
    expect(
      parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes).scenes.map(
        (s: { sceneId: string }) => s.sceneId,
      ),
    ).toEqual(['s-a']);
    expect(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8')).toBe(before);
  });
  it('unions repeated edits and retains removed and added stable IDs', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b', 'changed')]);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', changedCardIds: ['a', 'b'] },
    });
    expect(changedRippleCardIds([card('a')], [card('b')])).toEqual(['a', 'b']);
    expect(changedRippleCardIds([card('a'), card('b')], [card('b'), card('a')])).toEqual([]);
    expect(
      changedRippleCardIds(
        [{ ...card('a'), customFields: { diagnosticBasis: 'old' } }],
        [{ ...card('a'), customFields: { diagnosticBasis: 'new' } }],
      ),
    ).toEqual(['a']);
  });
  it('unknown prior stale evidence stays coarse and oversized or duplicate IDs cannot be exact', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'world_setting', {});
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse' },
    });
    expect(
      changedRippleCardIds(
        [],
        Array.from({ length: 129 }, (_, i) => card(String(i))),
      ),
    ).toBeUndefined();
    expect(changedRippleCardIds([card('a'), card('a')], [])).toBeUndefined();
  });
  it('untracked save and absent dependency references invalidate precision', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    const loaded = loadProject(projectPath)!;
    loaded.scene_graph!.nodes[1].assetRefs = undefined;
    saveProject(projectPath, loaded);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse' },
    });
  });
  it('alternate patch producer clears exact provenance before reusing stale metadata', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    applyFieldPatchesWithSkipped(projectPath, {
      runId: 'diagnostic-test',
      createdAt: new Date().toISOString(),
      patches: [
        {
          field: 'asset_cards',
          action: 'set',
          data: [card('a', 'again'), card('b')],
          fieldVersion: 2,
          generatedBy: 'leader',
        },
      ],
    });
    expect(loadProject(projectPath)?.field_metadata?.scene_graph?.diagnosticBasis).toBeUndefined();
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse' },
    });
  });
  it('refuses a narrower historical or character graph projection before semantic IO', async () => {
    const { projectPath, ctx, run } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    ctx.readContext = { ...ctx.readContext!, pov: { kind: 'reader' } };
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      ok: false,
      reason: 'read-context-ripple-plan-projection-unavailable',
    });
    expect(run).not.toHaveBeenCalled();
  });
  it('late source drift discards semantic findings without writeback', async () => {
    const { projectPath, ctx, run } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    run.mockImplementation(async () => {
      const file = path.join(projectPath, 'project.yaml');
      writeFileSync(file, readFileSync(file, 'utf8') + '\n# changed bytes\n');
      const doc = loadProject(projectPath)!;
      doc.meta.name = 'drift';
      saveProject(projectPath, doc);
      return { content: JSON.stringify({ findings: [], summary: 'old', degraded: false }) };
    });
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      ok: false,
      reason: 'diagnostic-source-changed',
      findings: [],
    });
  });
  it('real deletion and addition keep both IDs and do not seed unchanged cards', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('b'), card('c')]);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', changedCardIds: ['a', 'c'] },
    });
  });
  it('a real reorder does not invent changed-card provenance', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('b'), card('a')]);
    expect(loadProject(projectPath)?.field_metadata?.scene_graph?.diagnosticBasis).toBeUndefined();
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse' },
    });
  });
  it('current source-version mismatch and a full-graph reference set stay coarse', async () => {
    const first = setup();
    onFieldEdited(first.projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    const loaded = loadProject(first.projectPath)!;
    loaded.field_metadata!.asset_cards!.version++;
    saveProject(first.projectPath, loaded);
    expect((await diagnoseImpactsTool.execute({}, first.ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse' },
    });
    const second = setup();
    const graph = loadProject(second.projectPath)!;
    for (const node of graph.scene_graph!.nodes) node.assetRefs = ['a'];
    saveProject(second.projectPath, graph);
    onFieldEdited(second.projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    expect((await diagnoseImpactsTool.execute({}, second.ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse', reason: 'reverse-references-do-not-narrow' },
    });
  });
  it('bounded union overflow loses precision instead of silently dropping changed IDs', async () => {
    const { projectPath, ctx } = setup();
    const cards = Array.from({ length: 128 }, (_, i) => card(`x${i}`));
    onFieldEdited(projectPath, 'asset_cards', cards);
    // Initial removal+addition exceeds the fixed changed-ID budget.
    expect(loadProject(projectPath)?.field_metadata?.scene_graph?.diagnosticBasis).toBeUndefined();
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse' },
    });
  });

  it.each(['tracked', 'coarse'] as const)(
    'unknown T keeps %s author-plan navigation with zero world or semantic IO',
    async (mode) => {
      const { projectPath, ctx, run } = setup();
      if (mode === 'tracked')
        onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
      else onFieldEdited(projectPath, 'world_setting', {});
      ctx.readContext = {
        ...ctx.readContext!,
        t: { kind: 'unknown', reason: 'author-has-not-selected-time' },
      };
      get.mockClear();
      const before = readFileSync(path.join(projectPath, 'project.yaml'), 'utf8');
      const result = await diagnoseImpactsTool.execute({}, ctx);
      expect(result.metadata).toMatchObject({
        ok: true,
        degraded: true,
        findings: [],
        diagnosticMode: 'author-plan-only',
        worldStateStatus: 'time-unknown',
        candidateScope: { kind: mode === 'tracked' ? 'reverse-reference' : 'coarse' },
      });
      expect(result.metadata?.planCandidates).toEqual(
        mode === 'tracked'
          ? [
              {
                sceneId: 's-a',
                episodeId: 'ep1',
                assetRefs: ['a'],
                plannedStoryOrdinal: 1,
                timeMeaning: 'author-plan-ordinal',
              },
            ]
          : expect.arrayContaining([
              {
                sceneId: 's-b',
                episodeId: 'ep1',
                assetRefs: ['b'],
                plannedStoryOrdinal: 2,
                timeMeaning: 'author-plan-ordinal',
              },
            ]),
      );
      expect(result.output).toContain('不代表物理日期');
      expect(get).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8')).toBe(before);
    },
  );
  it('known T still calls the qualified world path and semantic diagnosis', async () => {
    const { projectPath, ctx, run } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    const world = {
      execute: vi.fn().mockResolvedValue({
        title: 'world',
        output: 'qualified',
        metadata: { ok: true, slices: [] },
      }),
    };
    get.mockClear();
    get.mockImplementation(() => world);
    const result = await diagnoseImpactsTool.execute({}, ctx);
    expect(result.metadata).toMatchObject({ candidateScope: { kind: 'reverse-reference' } });
    expect(result.metadata).not.toHaveProperty('diagnosticMode');
    expect(get).toHaveBeenCalledWith('query_world_slice');
    expect(world.execute).toHaveBeenCalledWith(
      { withPatches: true, at: 100 },
      expect.objectContaining({
        readContext: ctx.readContext,
        abort: ctx.abort,
        nativeTurnReference: ctx.nativeTurnReference,
      }),
    );
    expect(run).toHaveBeenCalledOnce();
  });

  it('actual tracked line anchor includes its scene and bounded line report', async () => {
    const { projectPath, ctx, run } = setup();
    const doc = loadProject(projectPath)!;
    doc.scene_graph!.lines = [
      {
        id: 'line-a',
        name: 'A line',
        topology_role: 'converging',
        thread_ref: 'a',
        displacement: 'none',
        visibility: { status: 'open' },
      },
    ];
    doc.scene_graph!.nodes[1].lineTags = ['line-a'];
    saveProject(projectPath, doc);
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    const result = await diagnoseImpactsTool.execute({}, ctx);
    expect(result.metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', dependencyCoverage: 'partial', omittedLines: 0 },
    });
    const delivered = parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes);
    expect(delivered.scenes.map((scene: { sceneId: string }) => scene.sceneId)).toEqual([
      's-a',
      's-b',
    ]);
    expect(delivered.lines).toEqual([
      { lineId: 'line-a', name: 'A line', topology_role: 'converging', thread_ref: 'a' },
    ]);
  });
  it('unknown T re-resolves the actual child turn while retaining inherited parent context', async () => {
    const { projectPath, ctx, run } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    ctx.readContext = {
      ...ctx.readContext!,
      t: { kind: 'unknown', reason: 'author-has-not-selected-time' },
    };
    ctx.sessionId = 'child';
    ctx.nativeTurnReference = { sessionId: 'child', originalRequestId: 'child-input' };
    const resolve = vi.fn(async () => ({
      status: 'qualified' as const,
      context: ctx.readContext!,
    }));
    ctx.skillExecutor!.resolveNativeReadContext = resolve;
    get.mockClear();
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      ok: true,
      diagnosticMode: 'author-plan-only',
    });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith('child', ctx.nativeTurnReference, 'ep1');
    expect(ctx.readContext.sessionId).toBe('s');
    expect(get).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
  it('revoked original scope at the final native read refuses unknown-T plan delivery', async () => {
    const { projectPath, ctx, run } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    ctx.readContext = {
      ...ctx.readContext!,
      t: { kind: 'unknown', reason: 'author-has-not-selected-time' },
    };
    ctx.skillExecutor!.resolveNativeReadContext = vi
      .fn()
      .mockResolvedValueOnce({ status: 'qualified', context: ctx.readContext })
      .mockResolvedValueOnce(undefined);
    const result = await diagnoseImpactsTool.execute({}, ctx);
    expect(result.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-ripple-native-scope-changed',
    });
    expect(result.metadata).not.toHaveProperty('planCandidates');
    expect(run).not.toHaveBeenCalled();
  });
  it('real project edit during final native resolution invalidates unknown-T plan candidates', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    ctx.readContext = {
      ...ctx.readContext!,
      t: { kind: 'unknown', reason: 'author-has-not-selected-time' },
    };
    let calls = 0;
    ctx.skillExecutor!.resolveNativeReadContext = async () => {
      if (++calls === 2) {
        const doc = loadProject(projectPath)!;
        doc.meta.name = 'changed while host validated';
        saveProject(projectPath, doc);
      }
      return { status: 'qualified', context: ctx.readContext! };
    };
    const result = await diagnoseImpactsTool.execute({}, ctx);
    expect(result.metadata).toMatchObject({ ok: false, reason: 'diagnostic-source-changed' });
    expect(result.metadata).not.toHaveProperty('planCandidates');
  });

  it('actual relationship endpoint edits select its old and new card dependencies', async () => {
    const { projectPath, ctx, run } = setup();
    const graph = relationshipProject(projectPath);
    graph.edges[0].label = 'changed alliance';
    onFieldEdited(projectPath, 'relationship_graph', graph);
    const result = await diagnoseImpactsTool.execute({}, ctx);
    expect(result.metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        sourceField: 'relationship_graph',
        changedCardIds: ['a', 'b'],
        candidateScenes: 2,
        scannedScenes: 3,
      },
    });
    expect(
      parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes).scenes.map(
        (s: { sceneId: string }) => s.sceneId,
      ),
    ).toEqual(['s-a', 's-b']);
  });
  it('actual relationship source-reference replacement and removal stay narrow without claiming source truth', async () => {
    const { projectPath, ctx } = setup();
    const graph = relationshipProject(projectPath);
    graph.edges[0].sourceRefs = ['chapter-new'];
    onFieldEdited(projectPath, 'relationship_graph', graph);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      degraded: true,
      candidateScope: {
        kind: 'reverse-reference',
        sourceField: 'relationship_graph',
        changedCardIds: ['a', 'b'],
      },
    });
    graph.edges = [];
    onFieldEdited(projectPath, 'relationship_graph', graph);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', changedCardIds: ['a', 'b'] },
    });
  });
  it('unknown relationship endpoints cannot manufacture an entity bridge', async () => {
    const { projectPath } = setup();
    const graph = relationshipProject(projectPath);
    graph.edges[0].from = 'unregistered';
    expect(() => onFieldEdited(projectPath, 'relationship_graph', graph)).toThrow(
      'project-edit/relation-endpoint-missing',
    );
    expect(loadProject(projectPath)?.field_metadata?.scene_graph?.diagnosticBasis).toBeUndefined();
  });
  it('actual current-source card reference edit retains the existing exact path', async () => {
    const { projectPath, ctx } = setup();
    onFieldEdited(projectPath, 'asset_cards', [
      { ...card('a'), sourceRefs: ['source-v2'] },
      card('b'),
    ]);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        sourceField: 'asset_cards',
        changedCardIds: ['a'],
        candidateScenes: 1,
      },
    });
  });
  it('scene producer diagnoses a captured source delta without inventing a stale field', async () => {
    const { projectPath, ctx, run } = setup();
    sceneEdit(projectPath, (graph) => {
      graph.nodes[0].summary = 'changed scene';
    });
    expect(loadProject(projectPath)?.field_metadata?.scene_graph).toMatchObject({
      stale: false,
      diagnosticBasis: { sourceField: 'scene_graph', changedSceneIds: ['s-a'] },
    });
    const result = await diagnoseImpactsTool.execute({}, ctx);
    expect(result.metadata).toMatchObject({
      staleFields: [],
      diagnosticFields: ['scene_graph'],
      candidateScope: {
        kind: 'reverse-reference',
        sourceField: 'scene_graph',
        changedSceneIds: ['s-a'],
        candidateScenes: 1,
      },
    });
    expect(
      parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes).scenes.map(
        (s: { sceneId: string }) => s.sceneId,
      ),
    ).toEqual(['s-a']);
  });
  it('real prepared structure writer preserves source CAS and produces the scene delta', async () => {
    const { projectPath, ctx } = setup();
    const doc = loadProject(projectPath)!;
    const bytes = readFileSync(path.join(projectPath, 'project.yaml'));
    const expected = {
      work: { namespace: 'project' as const, workId: doc.meta.id, registryId: '12345' },
      domain: 'project-document' as const,
      sourceId: 'project.yaml',
      clock: 'project-document-version' as const,
      revision: String(doc.meta.version),
      contentHash: createHash('sha256').update(bytes).digest('hex'),
    };
    doc.scene_graph!.nodes[0].title = 'current title';
    const prepared = prepareSceneGraphStructureEdit(projectPath, doc.scene_graph!, expected, {
      source: 'user',
      reason: 'structural edit',
    });
    const firstCommit = prepared.commit();
    expect(firstCommit).toMatchObject({ applied: true, stale: false, resyncRequired: false });
    const expiredCommit = prepared.commit();
    expect(expiredCommit).toMatchObject({ applied: false, stale: true, resyncRequired: true });
    expect(expiredCommit.syncEvent.reason).toContain('stale-cas-noop:already-committed');
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        sourceField: 'scene_graph',
        changedSceneIds: ['s-a'],
      },
    });
    expect(() =>
      prepareSceneGraphStructureEdit(projectPath, doc.scene_graph!, expected, {
        source: 'user',
        reason: 'stale',
      }),
    ).toThrow('scene-plan-source-conflict');
  });
  it('repeated scene edits union actual IDs and directed cycles visit each node once', async () => {
    const { projectPath, ctx, run } = setup();
    const doc = loadProject(projectPath)!;
    doc.scene_graph!.edges = [
      { id: 'ab', from: 's-a', to: 's-b', type: 'CAUSAL' },
      { id: 'ba', from: 's-b', to: 's-a', type: 'SUSPENSE' },
    ];
    saveProject(projectPath, doc);
    sceneEdit(projectPath, (graph) => {
      graph.nodes[0].summary = 'a changed';
    });
    sceneEdit(projectPath, (graph) => {
      graph.nodes[1].summary = 'b changed';
    });
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        changedSceneIds: ['s-a', 's-b'],
        scannedScenes: 3,
        scannedEdges: 2,
        traversedEdges: 2,
        visitedScenes: 2,
        referenceWork: 10,
        candidateScenes: 2,
        omittedScenes: 0,
      },
    });
    expect(
      parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes).scenes.map(
        (s: { sceneId: string }) => s.sceneId,
      ),
    ).toEqual(['s-a', 's-b']);
  });
  it('real line edit uses line membership and leaves unrelated lines outside the candidates', async () => {
    const { projectPath, ctx, run } = setup();
    const doc = loadProject(projectPath)!;
    doc.scene_graph!.lines = ['a', 'b'].map((id) => ({
      id: `line-${id}`,
      name: id,
      topology_role: 'converging',
      displacement: 'none',
      visibility: { status: 'open' },
    }));
    for (const node of doc.scene_graph!.nodes)
      node.lineTags = [node.id === 's-c' ? 'line-b' : 'line-a'];
    saveProject(projectPath, doc);
    sceneEdit(projectPath, (graph) => {
      graph.lines[0].name = 'changed line';
    });
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        changedLineIds: ['line-a'],
        changedSceneIds: ['s-a', 's-b'],
        candidateScenes: 2,
        candidateLines: 1,
        scannedLines: 2,
        omittedLines: 0,
      },
    });
    const sent = parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes);
    expect(sent.scenes.map((s: { sceneId: string }) => s.sceneId)).toEqual(['s-a', 's-b']);
    expect(sent.lines.map((s: { lineId: string }) => s.lineId)).toEqual(['line-a']);
  });
  it('removed scenes, duplicate graph IDs and uncaptured graph-wide changes keep coarse evidence', async () => {
    const first = setup();
    sceneEdit(first.projectPath, (graph) => {
      graph.nodes.shift();
    });
    expect((await diagnoseImpactsTool.execute({}, first.ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse', reason: 'reverse-reference-removed-scene' },
    });
    const second = setup();
    expect(() =>
      sceneEdit(second.projectPath, (graph) => {
        graph.nodes[1].id = 's-a';
      }),
    ).toThrow('scene-graph-duplicate-id');
    const third = setup();
    sceneEdit(third.projectPath, (graph) => {
      graph.art_overrides = [{ check: 'causal-cycle' }];
    });
    expect((await diagnoseImpactsTool.execute({}, third.ctx)).metadata).toMatchObject({
      staleFields: [],
      diagnosticFields: ['scene_graph'],
      candidateScope: { kind: 'coarse' },
    });
  });
  it('new producer version drift and a different work refuse precision or the read itself', async () => {
    const { projectPath, ctx, run } = setup();
    sceneEdit(projectPath, (graph) => {
      graph.nodes[0].summary = 'change';
    });
    const doc = loadProject(projectPath)!;
    doc.field_metadata!.scene_graph!.version++;
    saveProject(projectPath, doc);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'coarse' },
    });
    run.mockClear();
    ctx.readContext = { ...ctx.readContext!, workId: 'other' };
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      ok: false,
      reason: 'read-context-ripple-plan-projection-unavailable',
    });
    expect(run).not.toHaveBeenCalled();
  });
  it('actual reverse-reference candidates report output omissions instead of pretending to scan fewer scenes', async () => {
    const { projectPath, ctx, run } = setup();
    const doc = loadProject(projectPath)!;
    const template = doc.scene_graph!.nodes[0];
    doc.scene_graph!.nodes = Array.from({ length: 132 }, (_, i) => ({
      ...template,
      id: `s-${i}`,
      assetRefs: [i < 130 ? 'a' : 'b'],
    }));
    saveProject(projectPath, doc);
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        scannedScenes: 132,
        candidateScenes: 130,
        omittedScenes: 2,
      },
    });
    expect(parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes).scenes).toHaveLength(128);
  });
  it('reference work is capped on actual graph references and overflow stays coarse', async () => {
    const { projectPath, ctx } = setup();
    const doc = loadProject(projectPath)!;
    doc.scene_graph!.nodes[0].assetRefs = Array.from({ length: 32769 }, (_, i) => `ref-${i}`);
    saveProject(projectPath, doc);
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'coarse',
        reason: 'reverse-reference-work-budget',
        referenceWork: 32768,
        scannedScenes: 1,
      },
    });
  });
  it('late native scope revocation discards a new scene-source semantic result', async () => {
    const { projectPath, ctx, run } = setup();
    sceneEdit(projectPath, (graph) => {
      graph.nodes[0].summary = 'changed';
    });
    ctx.skillExecutor!.resolveNativeReadContext = vi
      .fn()
      .mockResolvedValueOnce({ status: 'qualified', context: ctx.readContext })
      .mockResolvedValueOnce(undefined);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      ok: false,
      reason: 'read-context-ripple-native-scope-changed',
      findings: [],
    });
    expect(run).toHaveBeenCalledOnce();
  });
  it('actual scene membership removal retains the former line reference', async () => {
    const { projectPath, ctx, run } = setup();
    const doc = loadProject(projectPath)!;
    doc.scene_graph!.lines = [
      {
        id: 'line-a',
        name: 'A',
        topology_role: 'converging',
        displacement: 'none',
        visibility: { status: 'open' },
      },
    ];
    doc.scene_graph!.nodes[0].lineTags = ['line-a'];
    doc.scene_graph!.nodes[1].lineTags = ['line-a'];
    saveProject(projectPath, doc);
    sceneEdit(projectPath, (graph) => {
      graph.nodes[0].lineTags = [];
    });
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        changedLineIds: ['line-a'],
        changedSceneIds: ['s-a', 's-b'],
        candidateScenes: 2,
        candidateLines: 1,
      },
    });
    expect(
      parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes).scenes.map(
        (s: { sceneId: string }) => s.sceneId,
      ),
    ).toEqual(['s-a', 's-b']);
  });
  it('line-only references reach diagnosis and actual line omissions stay explicit', async () => {
    const { projectPath, ctx, run } = setup();
    const doc = loadProject(projectPath)!;
    for (const node of doc.scene_graph!.nodes) node.assetRefs = [];
    doc.scene_graph!.lines = Array.from({ length: 129 }, (_, i) => ({
      id: `line-${i}`,
      name: `L${i}`,
      thread_ref: 'a',
      topology_role: 'converging',
      displacement: 'none',
      visibility: { status: 'open' },
    }));
    saveProject(projectPath, doc);
    onFieldEdited(projectPath, 'asset_cards', [card('a', 'changed'), card('b')]);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: {
        kind: 'reverse-reference',
        candidateScenes: 0,
        candidateLines: 129,
        omittedScenes: 0,
        omittedLines: 1,
      },
    });
    const sent = parseCandidateScenesKv(run.mock.calls[0][2].candidateScenes);
    expect(sent.scenes).toEqual([]);
    expect(sent.lines).toHaveLength(128);
  });
  it('actual relationship retargeting retains both prior and current endpoint IDs', async () => {
    const { projectPath, ctx } = setup();
    const graph = relationshipProject(projectPath);
    graph.edges[0].from = 'r-b';
    graph.edges[0].to = 'r-b';
    onFieldEdited(projectPath, 'relationship_graph', graph);
    expect((await diagnoseImpactsTool.execute({}, ctx)).metadata).toMatchObject({
      candidateScope: { kind: 'reverse-reference', changedCardIds: ['a', 'b'], candidateScenes: 2 },
    });
  });
  it('prepared scene mutation retains the current document check at commit', () => {
    const { projectPath } = setup();
    const doc = loadProject(projectPath)!;
    const bytes = readFileSync(path.join(projectPath, 'project.yaml'));
    const expected = {
      work: { namespace: 'project' as const, workId: doc.meta.id, registryId: '12345' },
      domain: 'project-document' as const,
      sourceId: 'project.yaml',
      clock: 'project-document-version' as const,
      revision: String(doc.meta.version),
      contentHash: createHash('sha256').update(bytes).digest('hex'),
    };
    doc.scene_graph!.nodes[0].title = 'pending';
    const prepared = prepareSceneGraphStructureEdit(projectPath, doc.scene_graph!, expected, {
      source: 'user',
      reason: 'pending',
    });
    const changed = loadProject(projectPath)!;
    changed.meta.name = 'new document';
    saveProject(projectPath, changed);
    const staleCommit = prepared.commit();
    expect(staleCommit).toMatchObject({ applied: false, stale: true, resyncRequired: true });
    expect(staleCommit.syncEvent.reason).toContain('stale-cas-noop:source-basis-changed');
    expect(loadProject(projectPath)?.scene_graph?.nodes[0].title).toBeUndefined();
  });
});
