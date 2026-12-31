import { describe, expect, it } from 'vitest';
import {
  sceneGraphSchema,
  structureOnlyProjection,
  sceneGraphStructureSchema,
  assertScenePlanStateUnchanged,
  retainScenePlanState,
  commitSceneGraphStructureInputSchema,
  withinSceneGraphStructureEnvelope,
} from '../src';
import { authorGraph } from './narrative-time/author-fixtures';
const source = {
  work: { namespace: 'project', registryId: '00001', workId: 'work' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '1',
  contentHash: 'a'.repeat(64),
  locator: { kind: 'project-document', key: 'project.yaml' },
} as const;
describe('derived structural graph boundary', () => {
  it('preserves all existing structural schema fields and detaches the intentional projection', () => {
    const graph = authorGraph('work');
    graph.art_overrides = [{ check: 'test', reason: 'keep' }];
    graph.nodes[0].presentationSpans = [{ episodeId: 'episode', pos: 2 }];
    graph.nodes[0].assetRefs = ['asset'];
    const next = structureOnlyProjection(graph);
    expect(sceneGraphStructureSchema.parse(next)).toEqual(next);
    expect(next).not.toHaveProperty('narrativeTime');
    expect(next.nodes.every((node) => !Object.hasOwn(node, 'timePlanRef'))).toBe(true);
    expect(next.art_overrides).toEqual(graph.art_overrides);
    expect(next.nodes[0].presentationSpans).toEqual(graph.nodes[0].presentationSpans);
    next.nodes[0].title = 'detached';
    expect(graph.nodes[0].title).not.toBe('detached');
  });
  it.each([
    'carrier',
    'binding',
    'literary-binding',
    'undefined-carrier',
    'undefined-binding',
    'undefined-literary-binding',
    'duplicate',
  ] as const)('rejects forbidden/ambiguous %s rather than stripping', (kind) => {
    const next = structureOnlyProjection(authorGraph('work'));
    if (kind === 'carrier')
      Object.assign(next, { narrativeTime: authorGraph('work').narrativeTime });
    if (kind === 'binding') Object.assign(next.nodes[0], { timePlanRef: { planId: 'point' } });
    if (kind === 'literary-binding')
      Object.assign(next.nodes[0], {
        literaryTime: {
          tier: 3,
          timePlanRef: { planId: 'point' },
          rawLabel: 'point',
          orderKey: 0,
        },
      });
    if (kind === 'undefined-carrier') Object.assign(next, { narrativeTime: undefined });
    if (kind === 'undefined-binding') Object.assign(next.nodes[0], { timePlanRef: undefined });
    if (kind === 'undefined-literary-binding')
      Object.assign(next.nodes[0], {
        literaryTime: { tier: 3, timePlanRef: undefined, rawLabel: 'point', orderKey: 0 },
      });
    if (kind === 'duplicate') next.nodes.push(structuredClone(next.nodes[0]));
    expect(sceneGraphStructureSchema.safeParse(next).success).toBe(false);
  });
  it('canonical protected state ignores object insertion order but refuses binding/carrier absence and duplicate IDs', () => {
    const graph = authorGraph('work');
    // Reverse keys recursively without deleting nested data.
    const reverse = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reverse)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([key, value]) => [key, reverse(value)]),
            )
          : v;
    expect(() => assertScenePlanStateUnchanged(graph, reverse(graph))).not.toThrow();
    expect(() => assertScenePlanStateUnchanged(graph, structureOnlyProjection(graph))).toThrow(
      'protected-state',
    );
    expect(() => assertScenePlanStateUnchanged(graph, undefined)).toThrow('protected-state');
    const duplicate = sceneGraphSchema.parse({ nodes: [graph.nodes[0], graph.nodes[0]] });
    expect(() => assertScenePlanStateUnchanged(duplicate, duplicate)).toThrow('duplicate-id');
  });
  it('reconstitutes protected state from the same current graph and refuses bound deletion', () => {
    const graph = authorGraph('work');
    const next = structureOnlyProjection(graph);
    next.nodes[0].title = 'new';
    expect(retainScenePlanState(graph, next).narrativeTime).toEqual(graph.narrativeTime);
    expect(() =>
      assertScenePlanStateUnchanged(graph, retainScenePlanState(graph, next)),
    ).not.toThrow();
    next.nodes = next.nodes.filter((node) => node.id !== 'scene');
    expect(() => retainScenePlanState(graph, next)).toThrow('bound-scene-removal');
  });
  it('wrapper admits a valid payload at the aggregate character ceiling plus the actual source and max project path', () => {
    const next = sceneGraphSchema.parse({});
    let remaining = 6291456;
    // Account for all graph and node string values exactly; keys do not consume walker characters.
    remaining -= next.updatedBy.length;
    for (let i = 0; remaining > 20; i++) {
      const id = String(i);
      const role = 'normal';
      const budget = Math.min(16000, remaining - id.length - role.length);
      if (budget < 1) break;
      next.nodes.push({
        id,
        lineTags: [],
        storyTime: i,
        presentationOrder: { chapter: 1, pos: i },
        role: 'normal',
        summary: 'x'.repeat(budget),
      });
      remaining -= id.length + role.length + budget;
    }
    // Spend residual via a schema string with no per-field semantic cap.
    next.nodes[0].storyTimeLabel = 'x'.repeat(remaining);
    const input = { projectDir: 'p'.repeat(4096), expectedSource: source, next };
    expect(commitSceneGraphStructureInputSchema.safeParse(input).success).toBe(true);
    next.nodes[0].storyTimeLabel += 'x';
    expect(commitSceneGraphStructureInputSchema.safeParse(input).success).toBe(false);
    expect(withinSceneGraphStructureEnvelope(input)).toBe(true); // wrapper headroom cannot enlarge next's ceiling
  });
  it('bounds cyclic/deep and per-string transport inputs before schema traversal', () => {
    const cycle: { next?: unknown } = {};
    cycle.next = cycle;
    expect(withinSceneGraphStructureEnvelope(cycle)).toBe(false);
    expect(withinSceneGraphStructureEnvelope({ next: { title: 'x'.repeat(16001) } })).toBe(false);
  });
  it('admits the numeric value ceiling plus wrapper headroom, but wrapper headroom cannot enlarge the payload', () => {
    const next = sceneGraphSchema.parse({});
    // Graph has seven values (object plus six fields); each node has eight before its tags.
    let remaining = 1500000 - 7;
    for (let i = 0; remaining >= 8; i++) {
      const tags = Math.min(400, remaining - 8);
      next.nodes.push({
        id: String(i),
        lineTags: Array.from({ length: tags }, () => 'x'),
        storyTime: i,
        presentationOrder: { chapter: 1, pos: i },
        role: 'normal',
      });
      remaining -= tags + 8;
    }
    expect(remaining).toBe(0);
    const input = { projectDir: 'p'.repeat(4096), expectedSource: source, next };
    expect(commitSceneGraphStructureInputSchema.safeParse(input).success).toBe(true);
    next.nodes[next.nodes.length - 1].lineTags.push('x');
    expect(commitSceneGraphStructureInputSchema.safeParse(input).success).toBe(false);
    expect(withinSceneGraphStructureEnvelope(input)).toBe(true);
  });

  it('compares exact distinct Unicode scene IDs without locale collation making reorder look like binding changes', () => {
    const graph = authorGraph('work');
    graph.nodes[1].id = '\u00e9';
    graph.nodes.push({ ...structuredClone(graph.nodes[1]), id: 'e\u0301' });
    const reordered = structuredClone(graph);
    reordered.nodes.reverse();
    expect(() => assertScenePlanStateUnchanged(graph, reordered)).not.toThrow();
    expect(() =>
      assertScenePlanStateUnchanged(
        graph,
        retainScenePlanState(graph, structureOnlyProjection(reordered)),
      ),
    ).not.toThrow();
  });

  it('unlocks AI writes to Tier 1/2 literaryTime while locking lockedByAuthor:true and aligning literaryTime.timePlanRef', () => {
    const base = authorGraph('work');
    const boundIdx = base.nodes.findIndex((n) => n.timePlanRef !== undefined);
    const unboundIdx = base.nodes.findIndex((n) => n.timePlanRef === undefined);
    const unbound = base.nodes[unboundIdx]!;

    // Tier 1/2 unlocked writes succeed
    const withTier1 = structuredClone(base);
    withTier1.nodes[unboundIdx] = {
      ...unbound,
      literaryTime: {
        tier: 1,
        anchorEvent: '火夜',
        dayOffset: 3,
        timeOfDay: '黄昏',
        timeOfDayRank: 71,
        rawLabel: '火夜后第3天黄昏',
        orderKey: 371,
      },
    };
    expect(() => assertScenePlanStateUnchanged(base, withTier1)).not.toThrow();

    const withTier2 = structuredClone(withTier1);
    withTier2.nodes[unboundIdx] = {
      ...unbound,
      literaryTime: {
        tier: 2,
        fuzzyLabel: '霜降前夕',
        rawLabel: '霜降前夕',
        orderKey: 500,
        lockedByAuthor: false,
      },
    };
    expect(() => assertScenePlanStateUnchanged(withTier1, withTier2)).not.toThrow();

    // lockedByAuthor:true blocks mutation, deletion, unlocking, and unauthorized locking
    const locked = structuredClone(base);
    locked.nodes[unboundIdx] = {
      ...unbound,
      literaryTime: {
        tier: 1,
        dayOffset: 3,
        rawLabel: '第3天',
        orderKey: 300,
        lockedByAuthor: true,
      },
    };
    expect(() => assertScenePlanStateUnchanged(base, locked)).toThrow('protected-state');
    expect(() => assertScenePlanStateUnchanged(locked, withTier2)).toThrow('protected-state');
    const deletedLocked = structuredClone(locked);
    deletedLocked.nodes = [deletedLocked.nodes[boundIdx]!];
    expect(() => assertScenePlanStateUnchanged(locked, deletedLocked)).toThrow('protected-state');

    // Align literaryTime.timePlanRef with top-level timePlanRef
    const aligned = structuredClone(base);
    const bound = aligned.nodes[boundIdx]!;
    aligned.nodes[boundIdx] = {
      ...bound,
      literaryTime: {
        tier: 3,
        timePlanRef: { planId: bound.timePlanRef!.planId },
        rawLabel: bound.timePlanRef!.planId,
        orderKey: 0,
      },
    };
    expect(() => assertScenePlanStateUnchanged(base, aligned)).not.toThrow();

    const mismatched = structuredClone(aligned);
    mismatched.nodes[boundIdx]!.literaryTime!.timePlanRef = { planId: 'other-plan' };
    expect(() => assertScenePlanStateUnchanged(aligned, mismatched)).toThrow('conflicts');

    const stripped = structureOnlyProjection(aligned);
    expect(stripped.nodes[boundIdx]!.literaryTime).not.toHaveProperty('timePlanRef');
    const restored = retainScenePlanState(aligned, stripped);
    expect(restored.nodes[boundIdx]!.literaryTime?.timePlanRef).toEqual(bound.timePlanRef);
  });
});
