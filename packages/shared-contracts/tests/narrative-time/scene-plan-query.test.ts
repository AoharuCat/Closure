import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryScenePlanTime } from '../../src/contracts/narrative-time/scene-plan-query';
import {
  parseScenePlanTimeQuery,
  scenePlanTimeQuerySchema,
} from '../../src/contracts/narrative-time/scene-plan-query-contract';
import type { ScenePlanTimeQuestion } from '../../src/contracts/narrative-time/scene-plan-query-contract';
import * as solver from '../../src/contracts/narrative-time/constraints';
import * as mappingEngine from '../../src/contracts/narrative-time/mapping';
import * as arithmetic from '../../src/contracts/narrative-time/arithmetic';
import { authorGraph } from './author-fixtures';

afterEach(() => vi.restoreAllMocks());
const ref = (anchorId = 'scene-a:time', revision = '1') => ({ anchorId, revision });
function run(query: ScenePlanTimeQuestion, graph = authorGraph(), signal?: AbortSignal) {
  return queryScenePlanTime(graph, scenePlanTimeQuerySchema.parse({ workId: 'novel-a', query }), {
    signal,
  });
}
function answer(query: ScenePlanTimeQuestion, graph = authorGraph(), signal?: AbortSignal) {
  const result = run(query, graph, signal);
  if (!result.ok) throw new Error(result.message);
  return result.value;
}
function withOtherDomain() {
  const graph = authorGraph();
  const calendar = structuredClone(graph.narrativeTime!.calendars[0]);
  calendar.calendarId = 'other';
  calendar.domain.domainId = 'other';
  graph.narrativeTime!.calendars.push(calendar);
  const anchor = structuredClone(graph.narrativeTime!.anchors[1]);
  anchor.anchorId = 'other';
  anchor.domain = calendar.domain;
  anchor.calendar = { calendarId: 'other', revision: '1' };
  anchor.value = { kind: 'exact', tick: '4010', quantum: '2' };
  graph.narrativeTime!.anchors.push(anchor);
  const mapping = {
    mappingId: 'worlds',
    revision: '1',
    from: structuredClone(graph.narrativeTime!.anchors[0].domain),
    to: structuredClone(calendar.domain),
    scale: { numerator: '2', denominator: '1' },
    offset: { numerator: '10', denominator: '1' },
  };
  return { graph, mapping, target: { calendarId: 'other', revision: '1' } };
}
function relativeGraph(base = ref(), unit = 'day', amount = '3') {
  const graph = authorGraph();
  const plan = graph.narrativeTime!.plans.find((item) => item.planId === 'relative');
  if (plan?.kind !== 'relative') throw new Error('Expected relative plan fixture');
  plan.relative.relativeTo = base;
  plan.relative.offset = { amount, unit };
  plan.relative.original = {
    text: `${amount} ${unit} after base`,
    unit,
    precision: unit === 'day' || unit === 'month' || unit === 'year' ? unit : 'tick',
  };
  plan.original = { ...plan.relative.original };
  graph.nodes[1].timePlanRef = { planId: plan.planId };
  return graph;
}

describe('typed author time query', () => {
  it('resolves exact scene and plan identities with retained versions domains and expressions', () => {
    const graph = authorGraph();
    const result = answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph);
    expect(result).toMatchObject({
      status: 'resolved',
      carrierRevision: 'plans-1',
      scene: { sceneId: 'scene', storyTime: 9 },
      material: {
        plan: { planId: 'point', revision: '1', provenance: { kind: 'author-plan' } },
        anchors: [
          {
            anchorId: 'scene-a:time',
            revision: '1',
            domain: { workId: 'novel-a', domainId: 'story', revision: '1' },
            original: { text: '第三天夜晚' },
            value: { kind: 'exact', tick: '0', quantum: '1' },
          },
        ],
      },
    });
    expect(
      answer({ kind: 'resolve', target: { kind: 'plan', planId: 'interval' } }, graph),
    ).toMatchObject({
      status: 'resolved',
      material: { plan: { planId: 'interval', revision: '1' }, anchors: expect.any(Array) },
    });
    if (result.status !== 'resolved') throw new Error('Expected resolution');
    result.material.anchors[0].original.text = 'local change';
    expect(graph.narrativeTime!.anchors[0].original.text).toBe('第三天夜晚');
  });
  it('keeps same-T parallel scenes independent of their reading order', () => {
    const graph = authorGraph();
    const before = structuredClone(graph);
    graph.nodes[0].storyTime = 9;
    graph.nodes[0].timePlanRef = { planId: 'point' };
    const early = answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'fork' } }, graph);
    const late = answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph);
    if (early.status !== 'resolved' || late.status !== 'resolved')
      throw new Error('Expected parallel plans');
    expect(early.material).toEqual(late.material);
    expect(early.scene!.presentationOrder.chapter).toBe(0);
    expect(late.scene!.presentationOrder.chapter).toBe(5);
    expect(graph.nodes[1]).toEqual(before.nodes[1]);
  });
  it('returns unknown for missing scenes plans and unplanned legacy ordinals without mutation', () => {
    const graph = authorGraph();
    const before = structuredClone(graph);
    expect(
      answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'missing' } }, graph),
    ).toMatchObject({ status: 'unknown' });
    expect(
      answer({ kind: 'resolve', target: { kind: 'plan', planId: 'missing' } }, graph),
    ).toMatchObject({ status: 'unknown' });
    expect(
      answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'fork' } }, graph),
    ).toMatchObject({ status: 'unknown', scene: { storyTime: 0 } });
    expect(graph).toEqual(before);
  });
  it('retains relative plan offsets without turning an unknown base into a date', () => {
    expect(answer({ kind: 'resolve', target: { kind: 'plan', planId: 'relative' } })).toMatchObject(
      {
        status: 'resolved',
        material: {
          plan: { kind: 'relative', relative: { offset: { amount: '3', unit: 'day' } } },
          anchors: [{ anchorId: 'unknown', value: { kind: 'unknown' } }],
        },
        effective: {
          kind: 'point',
          at: {
            status: 'unknown',
            interpretation: 'author-intent',
            derived: true,
            value: { kind: 'unknown' },
          },
        },
      },
    );
  });
  it('resolves a relative scene to an effective point with exact stored plan anchor and calendar basis', () => {
    const graph = relativeGraph();
    const before = structuredClone(graph);
    const result = answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph);
    expect(result).toMatchObject({
      status: 'resolved',
      scene: { sceneId: 'scene', storyTime: 9 },
      effective: {
        kind: 'point',
        at: {
          status: 'exact',
          derived: true,
          interpretation: 'author-intent',
          value: { kind: 'exact', tick: '3000', quantum: '1' },
          domain: { workId: 'novel-a', domainId: 'story', revision: '1' },
          basis: {
            carrierRevision: 'plans-1',
            plan: {
              planId: 'relative',
              revision: '1',
              relative: { offset: { amount: '3', unit: 'day' } },
            },
            anchorReference: ref(),
            anchor: { anchorId: 'scene-a:time', revision: '1', value: { tick: '0' } },
            calendar: { calendarId: 'four-suns', revision: '1' },
          },
        },
      },
    });
    if (result.status !== 'resolved' || result.effective.kind !== 'point')
      throw new Error('Expected effective point');
    expect(result.effective.at).not.toHaveProperty('anchorId');
    expect(result.effective.at).not.toHaveProperty('revision');
    result.effective.at.value = { kind: 'exact', tick: '999', quantum: '1' };
    expect(graph).toEqual(before);
  });
  it('computes elapsed between a relative scene and chosen plan endpoints without model arithmetic', () => {
    const graph = relativeGraph();
    const before = structuredClone(graph);
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'anchor', anchor: ref() },
          to: { kind: 'scene', sceneId: 'scene' },
        },
        graph,
      ),
    ).toMatchObject({
      status: 'endpoint-difference',
      interpretation: 'author-intent',
      relation: 'before',
      elapsed: { kind: 'exact', tick: '3000' },
      to: { basis: { scene: { sceneId: 'scene', storyTime: 9 } } },
    });
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'scene', sceneId: 'scene', endpoint: 'at' },
          to: { kind: 'plan', planId: 'interval', endpoint: 'end' },
        },
        graph,
      ),
    ).toMatchObject({ relation: 'after', elapsed: { kind: 'exact', tick: '-1000' } });
    expect(graph).toEqual(before);
  });
  it('preserves shifted approximate and unknown relative timing in endpoint differences', () => {
    const approximate = relativeGraph(ref('approximate'));
    expect(
      answer({ kind: 'resolve', target: { kind: 'plan', planId: 'relative' } }, approximate),
    ).toMatchObject({
      effective: {
        kind: 'point',
        at: {
          status: 'approximate',
          value: { kind: 'approximate', lower: '3000', upper: '5000', quantum: '1000' },
        },
      },
    });
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'plan', planId: 'point' },
          to: { kind: 'scene', sceneId: 'scene' },
        },
        approximate,
      ),
    ).toMatchObject({
      relation: 'before',
      elapsed: { kind: 'approximate', lower: '3000', upper: '5000' },
    });
    const unknown = relativeGraph(ref('unknown'));
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'anchor', anchor: ref() },
          to: { kind: 'scene', sceneId: 'scene' },
        },
        unknown,
      ),
    ).toMatchObject({
      relation: 'undetermined',
      elapsed: { kind: 'unknown' },
      to: { status: 'unknown', value: { kind: 'unknown' } },
    });
  });
  it('uses the stored calendar for month offsets and retains uncertain calendar arithmetic as ambiguous', () => {
    const exact = relativeGraph(ref(), 'month', '1');
    expect(
      answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, exact),
    ).toMatchObject({
      effective: {
        kind: 'point',
        at: {
          status: 'exact',
          value: { tick: '2000' },
          basis: {
            calendar: { calendarId: 'four-suns', revision: '1' },
            plan: { relative: { offset: { unit: 'month', amount: '1' } } },
          },
        },
      },
    });
    const uncertain = relativeGraph(ref('approximate'), 'month', '1');
    expect(
      answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, uncertain),
    ).toMatchObject({ effective: { at: { status: 'ambiguous', derived: true } } });
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'anchor', anchor: ref() },
          to: { kind: 'scene', sceneId: 'scene' },
        },
        uncertain,
      ),
    ).toMatchObject({
      limitation: 'ambiguous',
      elapsed: { kind: 'unknown' },
      relation: 'undetermined',
      to: { status: 'ambiguous' },
    });
  });
  it('keeps unsupported relative units and missing explicit calendars unavailable without borrowing another calendar', () => {
    const unit = relativeGraph(ref(), 'unlisted-unit');
    expect(
      answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, unit),
    ).toMatchObject({
      effective: {
        at: { status: 'unsupported', basis: { calendar: { calendarId: 'four-suns' } } },
      },
    });
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'anchor', anchor: ref() },
          to: { kind: 'scene', sceneId: 'scene' },
        },
        unit,
      ),
    ).toMatchObject({
      limitation: 'unsupported',
      elapsed: { kind: 'unknown' },
      to: { status: 'unsupported' },
    });
    const missing = relativeGraph();
    delete missing.narrativeTime!.anchors[0].calendar;
    const result = answer(
      { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } },
      missing,
    );
    expect(result).toMatchObject({ effective: { at: { status: 'unsupported' } } });
    if (result.status !== 'resolved' || result.effective.kind !== 'point')
      throw new Error('Expected effective point');
    expect(result.effective.at.basis).not.toHaveProperty('calendar');
    expect(result.effective.at).not.toHaveProperty('value');
  });
  it('requires an explicit interval endpoint and rejects start or end selection on point plans', () => {
    const graph = authorGraph();
    graph.nodes[1].timePlanRef = { planId: 'interval' };
    expect(
      answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph),
    ).toMatchObject({
      effective: {
        kind: 'interval',
        start: { status: 'exact', value: { tick: '0' } },
        end: { status: 'exact', value: { tick: '2000' } },
      },
    });
    expect(
      run(
        {
          kind: 'endpoint-difference',
          from: { kind: 'anchor', anchor: ref() },
          to: { kind: 'scene', sceneId: 'scene' },
        },
        graph,
      ),
    ).toMatchObject({ ok: false, code: 'ambiguous' });
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'scene', sceneId: 'scene', endpoint: 'start' },
          to: { kind: 'plan', planId: 'interval', endpoint: 'end' },
        },
        graph,
      ),
    ).toMatchObject({ elapsed: { kind: 'exact', tick: '2000' }, relation: 'before' });
    expect(
      run(
        {
          kind: 'endpoint-difference',
          from: { kind: 'plan', planId: 'point', endpoint: 'start' },
          to: { kind: 'anchor', anchor: ref() },
        },
        graph,
      ),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
  });
  it('keeps ordinal bases and missing scene endpoints unknown without changing old storyTime', () => {
    const graph = relativeGraph();
    graph.narrativeTime!.anchors[0].original.precision = 'ordinal';
    const before = structuredClone(graph);
    expect(
      answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph),
    ).toMatchObject({ effective: { at: { status: 'unknown', value: { kind: 'unknown' } } } });
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'plan', planId: 'point' },
          to: { kind: 'scene', sceneId: 'missing' },
        },
        graph,
      ),
    ).toMatchObject({
      elapsed: { kind: 'unknown' },
      to: { status: 'unknown', basis: { selection: { sceneId: 'missing' } } },
    });
    expect(graph).toEqual(before);
    expect(graph.nodes[1].storyTime).toBe(9);
  });
  it('shifts a shared relative plan once per endpoint query and retains direct-anchor difference compatibility', () => {
    const graph = relativeGraph();
    const spy = vi.spyOn(arithmetic, 'shiftAnchor');
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'scene', sceneId: 'scene' },
          to: { kind: 'plan', planId: 'relative' },
        },
        graph,
      ),
    ).toMatchObject({ elapsed: { kind: 'exact', tick: '0' }, relation: 'simultaneous' });
    expect(spy).toHaveBeenCalledTimes(1);
    const direct = answer({ kind: 'difference', from: ref(), to: ref('end') }, graph);
    expect(direct).toMatchObject({
      status: 'difference',
      from: { anchorId: 'scene-a:time', revision: '1' },
      to: { anchorId: 'end', revision: '1' },
      elapsed: { kind: 'exact', tick: '2000' },
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('computes signed before after simultaneous and interval duration only from explicit anchors', () => {
    const forward = answer({ kind: 'difference', from: ref(), to: ref('end') });
    expect(forward).toMatchObject({
      status: 'difference',
      unit: 'tick',
      relation: 'before',
      elapsed: { kind: 'exact', tick: '2000', quantum: '1' },
    });
    expect(answer({ kind: 'difference', from: ref('end'), to: ref() })).toMatchObject({
      relation: 'after',
      elapsed: { tick: '-2000' },
    });
    expect(answer({ kind: 'difference', from: ref(), to: ref() })).toMatchObject({
      relation: 'simultaneous',
      elapsed: { tick: '0' },
    });
  });
  it('preserves unknown approximate and one-sided elapsed ranges', () => {
    expect(answer({ kind: 'difference', from: ref(), to: ref('unknown') })).toMatchObject({
      status: 'difference',
      relation: 'undetermined',
      elapsed: { kind: 'unknown' },
    });
    expect(answer({ kind: 'difference', from: ref(), to: ref('approximate') })).toMatchObject({
      elapsed: { kind: 'approximate', lower: '0', upper: '2000' },
    });
    const graph = authorGraph();
    graph.narrativeTime!.anchors[3].value = { kind: 'approximate', lower: '100', quantum: '1000' };
    const range = answer({ kind: 'difference', from: ref(), to: ref('approximate') }, graph);
    expect(range).toMatchObject({
      relation: 'before',
      elapsed: { kind: 'approximate', lower: '100' },
    });
    if (range.status !== 'difference') throw new Error('Expected difference');
    expect(range.elapsed).not.toHaveProperty('upper');
  });
  it('reports missing and stale anchor revisions as unknown', () => {
    expect(answer({ kind: 'difference', from: ref('missing'), to: ref('end') })).toMatchObject({
      status: 'unknown',
    });
    expect(
      answer({ kind: 'difference', from: ref(undefined, 'old'), to: ref('end') }),
    ).toMatchObject({ status: 'unknown' });
  });
  it('never interprets explicit ordinal anchors as elapsed ticks or calendar dates', () => {
    const graph = authorGraph();
    graph.narrativeTime!.anchors[0].original.precision = 'ordinal';
    expect(answer({ kind: 'difference', from: ref(), to: ref('end') }, graph)).toMatchObject({
      elapsed: { kind: 'unknown' },
    });
    expect(
      answer(
        {
          kind: 'convert',
          anchor: ref(),
          target: { calendarId: 'four-suns', revision: '1' },
          mappings: [],
        },
        graph,
      ),
    ).toMatchObject({ status: 'unknown' });
  });
  it('refuses cross-domain elapsed comparisons even when legacy ordinals coincide', () => {
    const { graph } = withOtherDomain();
    expect(run({ kind: 'difference', from: ref(), to: ref('other') }, graph)).toMatchObject({
      ok: false,
      code: 'incomparable',
    });
  });
  it('solves once against persisted anchor bounds and returns conflict constraint attribution', () => {
    const spy = vi.spyOn(solver, 'solveConstraints');
    const result = answer({
      kind: 'solve',
      variables: [
        { variableId: 'a', anchor: ref() },
        { variableId: 'b', anchor: ref('end') },
      ],
      constraints: [{ constraintId: 'too-close', from: 'a', to: 'b', max: '100' }],
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: 'solved',
      carrierRevision: 'plans-1',
      solution: { status: 'conflict', constraintIds: expect.arrayContaining(['too-close']) },
      anchorSources: [
        expect.objectContaining({
          variableId: 'a',
          anchor: expect.objectContaining({ anchorId: 'scene-a:time', revision: '1' }),
        }),
        expect.objectContaining({
          variableId: 'b',
          anchor: expect.objectContaining({ anchorId: 'end', revision: '1' }),
        }),
      ],
    });
  });
  it('keeps unbounded solver answers unknown and respects a lower work budget', () => {
    expect(
      answer({
        kind: 'solve',
        variables: [{ variableId: 'u', anchor: ref('unknown') }],
        constraints: [],
      }),
    ).toMatchObject({
      solution: {
        status: 'unknown',
        bounds: [{ variableId: 'u', range: { lower: null, upper: null } }],
      },
    });
    expect(
      answer({
        kind: 'solve',
        variables: [{ variableId: 'a', anchor: ref() }],
        constraints: [],
        maxWork: 5,
      }),
    ).toMatchObject({ solution: { status: 'limit', work: 5 } });
  });
  it('returns bounded feasible ranges from uncertain anchors without inventing exact values', () => {
    expect(
      answer({
        kind: 'solve',
        variables: [{ variableId: 'r', anchor: ref('approximate') }],
        constraints: [],
      }),
    ).toMatchObject({
      solution: {
        status: 'feasible',
        bounds: [{ variableId: 'r', range: { lower: '0', upper: '2000' } }],
      },
    });
  });
  it('rejects duplicate solver identities and reports missing endpoints without guessing', () => {
    const variable = { variableId: 'a', anchor: ref() };
    expect(run({ kind: 'solve', variables: [variable, variable], constraints: [] })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    });
    expect(
      run({
        kind: 'solve',
        variables: [variable, { ...variable, variableId: 'alias' }],
        constraints: [],
      }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    const constraint = { constraintId: 'duplicate', from: 'a', to: null, min: '0' };
    expect(
      run({ kind: 'solve', variables: [variable], constraints: [constraint, constraint] }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      answer({
        kind: 'solve',
        variables: [variable],
        constraints: [{ ...constraint, from: 'missing' }],
      }),
    ).toMatchObject({ solution: { status: 'invalid' } });
  });
  it('refuses combined seed and query constraint overflow before engine work', () => {
    const spy = vi.spyOn(solver, 'solveConstraints');
    const constraints = Array.from({ length: 256 }, (_, index) => ({
      constraintId: `c${index}`,
      from: null,
      to: 'a',
      min: '0',
    }));
    expect(
      run({ kind: 'solve', variables: [{ variableId: 'a', anchor: ref() }], constraints }),
    ).toMatchObject({ ok: false, code: 'range' });
    expect(spy).not.toHaveBeenCalled();
  });
  it('keeps cross-domain constraints incomparable and missing anchors unknown', () => {
    const { graph } = withOtherDomain();
    expect(
      answer(
        {
          kind: 'solve',
          variables: [
            { variableId: 'a', anchor: ref() },
            { variableId: 'b', anchor: ref('other') },
          ],
          constraints: [],
        },
        graph,
      ),
    ).toMatchObject({ solution: { status: 'incomparable' } });
    expect(
      answer({
        kind: 'solve',
        variables: [{ variableId: 'a', anchor: ref('missing') }],
        constraints: [],
      }),
    ).toMatchObject({ status: 'unknown' });
  });
  it('round-trips explicit calendar dates and ticks using the stored calendar revision', () => {
    const calendar = { calendarId: 'four-suns', revision: '1' };
    const date = { year: '0', segmentId: 'leap', day: 1, subday: '25' };
    expect(answer({ kind: 'calendar-date', calendar, date })).toMatchObject({
      status: 'calendar',
      calendar,
      domain: { workId: 'novel-a', revision: '1' },
      date,
      tick: '2025',
    });
    expect(answer({ kind: 'calendar-tick', calendar, tick: '2025' })).toMatchObject({
      status: 'calendar',
      date,
    });
    expect(run({ kind: 'calendar-date', calendar, date: { ...date, year: '1' } })).toMatchObject({
      ok: false,
      code: 'invalid-date',
    });
  });
  it('does not substitute a calendar revision or normalize invalid dates and extreme ticks', () => {
    expect(
      answer({
        kind: 'calendar-tick',
        calendar: { calendarId: 'four-suns', revision: 'missing' },
        tick: '0',
      }),
    ).toMatchObject({ status: 'unknown' });
    expect(
      run({
        kind: 'calendar-tick',
        calendar: { calendarId: 'four-suns', revision: '1' },
        tick: '9'.repeat(40),
      }),
    ).toMatchObject({ ok: false, code: 'range' });
  });
  it('requires explicit unique mappings and supports their forward and reverse directions', () => {
    const { graph, mapping, target } = withOtherDomain();
    const spy = vi.spyOn(mappingEngine, 'mapCoordinate');
    expect(run({ kind: 'convert', anchor: ref('end'), target, mappings: [] }, graph)).toMatchObject(
      { ok: false, code: 'incomparable' },
    );
    const before = spy.mock.calls.length;
    expect(
      answer({ kind: 'convert', anchor: ref('end'), target, mappings: [mapping] }, graph),
    ).toMatchObject({
      status: 'converted',
      precision: 'exact',
      coordinates: {
        exact: {
          tick: { numerator: '4010', denominator: '1' },
          mapping: { mappingId: 'worlds', revision: '1' },
        },
      },
      date: { subday: '10' },
    });
    expect(spy.mock.calls.length).toBe(before + 1);
    expect(
      answer(
        {
          kind: 'convert',
          anchor: ref('other'),
          target: { calendarId: 'four-suns', revision: '1' },
          mappings: [mapping],
        },
        graph,
      ),
    ).toMatchObject({ coordinates: { exact: { tick: { numerator: '2000', denominator: '1' } } } });
    expect(
      run({ kind: 'convert', anchor: ref(), target, mappings: [mapping, mapping] }, graph),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      run(
        {
          kind: 'convert',
          anchor: ref(),
          target,
          mappings: [mapping, { ...mapping, mappingId: 'ambiguous' }],
        },
        graph,
      ),
    ).toMatchObject({ ok: false, code: 'incomparable' });
  });
  it('preserves approximate and fractional conversions instead of rounding to exact dates', () => {
    const { graph, mapping, target } = withOtherDomain();
    const range = answer(
      { kind: 'convert', anchor: ref('approximate'), target, mappings: [mapping] },
      graph,
    );
    expect(range).toMatchObject({
      status: 'converted',
      precision: 'approximate',
      coordinates: {
        lower: { tick: { numerator: '10', denominator: '1' } },
        upper: { tick: { numerator: '4010', denominator: '1' } },
      },
    });
    expect(range).not.toHaveProperty('date');
    graph.narrativeTime!.anchors[0].value = { kind: 'exact', tick: '1', quantum: '1' };
    const interval = graph.narrativeTime!.plans.find((plan) => plan.kind === 'interval');
    if (interval?.kind === 'interval') interval.duration = { amount: '1999', unit: 'tick' };
    const fractional = {
      ...mapping,
      scale: { numerator: '1', denominator: '2' },
      offset: { numerator: '0', denominator: '1' },
    };
    expect(
      answer({ kind: 'convert', anchor: ref(), target, mappings: [fractional] }, graph),
    ).toMatchObject({
      dateUnavailable: 'fractional',
      coordinates: { exact: { tick: { numerator: '1', denominator: '2' } } },
    });
  });
  it('does not invent coordinates for unknown or wholly unbounded anchors', () => {
    const { graph, mapping, target } = withOtherDomain();
    expect(
      answer({ kind: 'convert', anchor: ref('unknown'), target, mappings: [mapping] }, graph),
    ).toMatchObject({ status: 'unknown' });
    graph.narrativeTime!.anchors[3].value = { kind: 'approximate', quantum: '1' };
    expect(
      answer({ kind: 'convert', anchor: ref('approximate'), target, mappings: [mapping] }, graph),
    ).toMatchObject({ status: 'converted', precision: 'approximate', coordinates: {} });
  });
  it('rejects wrong-work carriers and foreign mappings', () => {
    const graph = authorGraph('other-work');
    expect(
      run({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph),
    ).toMatchObject({ ok: false, code: 'wrong-work' });
    const other = withOtherDomain();
    other.mapping.from.workId = 'foreign';
    expect(
      run(
        { kind: 'convert', anchor: ref(), target: other.target, mappings: [other.mapping] },
        other.graph,
      ),
    ).toMatchObject({ ok: false, code: 'wrong-work' });
  });
  it('requires actual-world and cognition interfaces without using author intent as evidence', () => {
    expect(answer({ kind: 'actual-world', subjectId: 'hero' })).toMatchObject({
      status: 'unavailable',
      requiredInterface: {
        tool: 'query_world_state',
        params: { subjectId: 'hero' },
        requires: expect.any(Array),
      },
    });
    expect(answer({ kind: 'character-knowledge', characterSubjectId: 'hero' })).toMatchObject({
      status: 'unavailable',
      requiredInterface: {
        tool: 'query_cognition',
        params: { characterSubjectId: 'hero' },
        requires: expect.any(Array),
      },
    });
  });
  it('preflights aggregate limits and rejects malformed noncanonical or excess query fields', () => {
    expect(
      parseScenePlanTimeQuery({
        workId: 'novel-a',
        query: {
          kind: 'calendar-tick',
          calendar: { calendarId: 'four-suns', revision: '1' },
          tick: '01',
        },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      parseScenePlanTimeQuery({
        workId: 'novel-a',
        query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' }, hidden: true },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      parseScenePlanTimeQuery({
        workId: 'novel-a',
        query: { kind: 'solve', variables: [], constraints: [], maxWork: 1000001 },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      parseScenePlanTimeQuery({
        workId: 'novel-a',
        query: {
          kind: 'solve',
          variables: new Array(65).fill({ variableId: 'x', anchor: ref() }),
          constraints: [],
        },
      }),
    ).toMatchObject({ ok: false, code: 'range' });
    expect(parseScenePlanTimeQuery({ workId: 'x'.repeat(262145) })).toMatchObject({
      ok: false,
      code: 'range',
    });
  });
  it('rejects a duplicate scene identity instead of selecting the first scene', () => {
    const graph = authorGraph();
    graph.nodes.push(structuredClone(graph.nodes[1]));
    expect(
      run({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
  });
  it('honors real pre-abort and forwards the real AbortSignal instance to the solver', () => {
    const aborted = new AbortController();
    aborted.abort();
    expect(
      run(
        { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } },
        authorGraph(),
        aborted.signal,
      ),
    ).toMatchObject({ ok: false, code: 'cancelled' });
    const spy = vi.spyOn(solver, 'solveConstraints');
    const controller = new AbortController();
    expect(
      answer(
        { kind: 'solve', variables: [{ variableId: 'a', anchor: ref() }], constraints: [] },
        authorGraph(),
        controller.signal,
      ),
    ).toMatchObject({ status: 'solved', solution: { status: 'feasible' } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(controller.signal).toBeInstanceOf(AbortSignal);
    expect(controller.signal.aborted).toBe(false);
  });
  it('honors controlled solver polling without claiming queued JavaScript interruption', () => {
    const spy = vi.spyOn(solver, 'solveConstraints');
    let observations = 0;
    // A controlled polling seam, not a real asynchronous abort. The synchronous engine
    // cannot be preempted by a queued same-thread JavaScript AbortController callback.
    const signal = {
      get aborted() {
        return ++observations > 10;
      },
    } as AbortSignal;
    const result = answer(
      { kind: 'solve', variables: [{ variableId: 'a', anchor: ref() }], constraints: [] },
      authorGraph(),
      signal,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]?.signal).toBe(signal);
    expect(result).toMatchObject({ solution: { status: 'cancelled', work: expect.any(Number) } });
    if (result.status !== 'solved') throw new Error('Expected solver result');
    expect(result.solution.work).toBeGreaterThan(0);
    expect(result.solution.work).toBeLessThan(solver.MAX_SOLVER_WORK);
  });
  it('keeps about-three-day offsets unknown for either stored relative expression without inventing bounds', () => {
    for (const precision of ['approximate', 'unknown'] as const) {
      for (const qualified of ['plan', 'relative'] as const) {
        const graph = relativeGraph();
        const plan = graph.narrativeTime!.plans.find((item) => item.planId === 'relative');
        if (plan?.kind !== 'relative') throw new Error('Expected relative plan');
        const original = qualified === 'plan' ? plan.original : plan.relative.original;
        original.precision = precision;
        original.text = 'about three days after base';
        const before = structuredClone(graph);
        const result = answer(
          { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } },
          graph,
        );
        expect(result).toMatchObject({
          status: 'resolved',
          effective: {
            at: {
              status: 'unknown',
              value: { kind: 'unknown' },
              basis: { anchor: { value: { kind: 'exact', tick: '0' } } },
            },
          },
        });
        if (result.status !== 'resolved' || result.effective.kind !== 'point')
          throw new Error('Expected point');
        expect(result.effective.at.value).not.toHaveProperty('tick');
        expect(result.effective.at.value).not.toHaveProperty('lower');
        expect(result.effective.at.value).not.toHaveProperty('upper');
        expect(result.material.plan).toEqual(plan);
        expect(graph).toEqual(before);
      }
    }
  });
  it('does not upgrade uncertain bases or qualified relative offsets into correlated exact elapsed', () => {
    for (const base of [ref(), ref('approximate'), ref('unknown')]) {
      const graph = relativeGraph(base);
      const plan = graph.narrativeTime!.plans.find((item) => item.planId === 'relative');
      if (plan?.kind !== 'relative') throw new Error('Expected relative plan');
      plan.relative.original.precision = 'approximate';
      const before = structuredClone(graph);
      expect(
        answer(
          {
            kind: 'endpoint-difference',
            from: { kind: 'anchor', anchor: base },
            to: { kind: 'scene', sceneId: 'scene' },
          },
          graph,
        ),
      ).toMatchObject({
        elapsed: { kind: 'unknown' },
        relation: 'undetermined',
        to: { status: 'unknown' },
      });
      expect(
        answer(
          {
            kind: 'endpoint-difference',
            from: { kind: 'plan', planId: 'relative' },
            to: { kind: 'scene', sceneId: 'scene' },
          },
          graph,
        ),
      ).toMatchObject({ elapsed: { kind: 'unknown' }, relation: 'undetermined' });
      expect(graph).toEqual(before);
    }
  });
  it('cancels the same stored approximate revision while keeping distinct equal ranges independent', () => {
    const graph = authorGraph();
    const other = structuredClone(graph.narrativeTime!.anchors[3]);
    other.anchorId = 'same-range-other';
    graph.narrativeTime!.anchors.push(other);
    const before = structuredClone(graph);
    expect(
      answer({ kind: 'difference', from: ref('approximate'), to: ref('approximate') }, graph),
    ).toMatchObject({
      relation: 'simultaneous',
      elapsed: { kind: 'exact', tick: '0', quantum: '1000' },
    });
    expect(
      answer({ kind: 'difference', from: ref('approximate'), to: ref(other.anchorId) }, graph),
    ).toMatchObject({
      relation: 'undetermined',
      elapsed: { kind: 'approximate', lower: '-2000', upper: '2000' },
    });
    expect(graph).toEqual(before);
    graph.narrativeTime!.anchors[3].value = { kind: 'approximate', lower: '100', quantum: '1000' };
    const openBefore = structuredClone(graph);
    expect(
      answer({ kind: 'difference', from: ref('approximate'), to: ref('approximate') }, graph),
    ).toMatchObject({ elapsed: { kind: 'exact', tick: '0', quantum: '1000' } });
    expect(
      answer({ kind: 'difference', from: ref('unknown'), to: ref('unknown') }, graph),
    ).toMatchObject({ elapsed: { kind: 'unknown' } });
    expect(graph).toEqual(openBefore);
  });
  it('cancels a shared uncertain endpoint across scene and plan selectors without changing anchor precision', () => {
    const graph = authorGraph();
    const plan = graph.narrativeTime!.plans.find((item) => item.planId === 'point');
    if (plan?.kind !== 'point') throw new Error('Expected point');
    plan.at = ref('approximate');
    const before = structuredClone(graph);
    const result = answer(
      {
        kind: 'endpoint-difference',
        from: { kind: 'scene', sceneId: 'scene' },
        to: { kind: 'plan', planId: 'point' },
      },
      graph,
    );
    expect(result).toMatchObject({
      elapsed: { kind: 'exact', tick: '0', quantum: '1000' },
      relation: 'simultaneous',
      from: { value: { kind: 'approximate', lower: '0', upper: '2000' } },
      to: { value: { kind: 'approximate' } },
    });
    expect(graph).toEqual(before);
  });
  it('preserves shared-base correlation for fixed relative offsets and open-sided uncertainty', () => {
    for (const open of [false, true]) {
      const graph = relativeGraph(ref('approximate'));
      if (open)
        graph.narrativeTime!.anchors[3].value = {
          kind: 'approximate',
          lower: '0',
          quantum: '1000',
        };
      const plan = structuredClone(
        graph.narrativeTime!.plans.find((item) => item.planId === 'relative')!,
      );
      if (plan.kind !== 'relative') throw new Error('Expected relative plan');
      plan.planId = 'five-days';
      plan.relative.offset.amount = '5';
      plan.original.text = plan.relative.original.text = 'five days after base';
      graph.narrativeTime!.plans.push(plan);
      const before = structuredClone(graph);
      expect(
        answer(
          {
            kind: 'endpoint-difference',
            from: { kind: 'anchor', anchor: ref('approximate') },
            to: { kind: 'scene', sceneId: 'scene' },
          },
          graph,
        ),
      ).toMatchObject({
        elapsed: { kind: 'exact', tick: '3000', quantum: '1000' },
        correlationBasis: {
          kind: 'shared-anchor-fixed-offset',
          anchor: ref('approximate'),
          fromOffsetTicks: '0',
          toOffsetTicks: '3000',
        },
      });
      expect(
        answer(
          {
            kind: 'endpoint-difference',
            from: { kind: 'scene', sceneId: 'scene' },
            to: { kind: 'plan', planId: 'five-days' },
          },
          graph,
        ),
      ).toMatchObject({ elapsed: { kind: 'exact', tick: '2000', quantum: '1000' } });
      expect(graph).toEqual(before);
    }
    const ambiguous = relativeGraph(ref('approximate'), 'month', '1');
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'scene', sceneId: 'scene' },
          to: { kind: 'plan', planId: 'relative' },
        },
        ambiguous,
      ),
    ).toMatchObject({ elapsed: { kind: 'unknown' }, limitation: 'ambiguous' });
  });
  it('compares cross-domain anchors through one explicit reversible query hypothesis with exact mapping basis', () => {
    const { graph, mapping } = withOtherDomain();
    const before = structuredClone(graph);
    expect(
      answer(
        { kind: 'difference', from: ref('end'), to: ref('other'), mappings: [mapping] },
        graph,
      ),
    ).toMatchObject({
      status: 'difference',
      domain: mapping.to,
      elapsed: { kind: 'exact', tick: '0', quantum: '2' },
      mappingBasis: {
        interpretation: 'author-hypothesis',
        mappedEndpoint: 'from',
        mapping,
        coordinates: {
          exact: { tick: { numerator: '4010', denominator: '1' }, domain: mapping.to },
        },
      },
    });
    const reverse = answer(
      { kind: 'difference', from: ref('other'), to: ref('end'), mappings: [mapping] },
      graph,
    );
    expect(reverse).toMatchObject({
      domain: mapping.from,
      elapsed: { kind: 'exact', tick: '0', quantum: '1' },
    });
    expect(JSON.stringify(reverse)).not.toContain('projectId');
    expect(graph).toEqual(before);
  });
  it('compares mapped effective scene endpoints while retaining uncertainty and the stored source basis', () => {
    const { graph, mapping } = withOtherDomain();
    const relative = relativeGraph(ref('approximate')).narrativeTime!.plans.find(
      (item) => item.planId === 'relative',
    )!;
    graph.narrativeTime!.plans = graph.narrativeTime!.plans.map((item) =>
      item.planId === 'relative' ? relative : item,
    );
    graph.nodes[1].timePlanRef = { planId: 'relative' };
    const before = structuredClone(graph);
    expect(
      answer(
        {
          kind: 'endpoint-difference',
          from: { kind: 'scene', sceneId: 'scene' },
          to: { kind: 'anchor', anchor: ref('other') },
          mappings: [mapping],
        },
        graph,
      ),
    ).toMatchObject({
      domain: mapping.to,
      elapsed: { kind: 'approximate', lower: '-6000', upper: '-2000', quantum: '2' },
      mappingBasis: { interpretation: 'author-hypothesis', mapping },
      from: { basis: { anchorReference: ref('approximate') } },
    });
    expect(graph).toEqual(before);
  });
  it('refuses fractional mapped coordinates or quantum instead of rounding elapsed comparisons', () => {
    const { graph, mapping } = withOtherDomain();
    const fractional = {
      ...mapping,
      scale: { numerator: '1', denominator: '2' },
      offset: { numerator: '0', denominator: '1' },
    };
    expect(
      run(
        { kind: 'difference', from: ref('end'), to: ref('other'), mappings: [fractional] },
        graph,
      ),
    ).toMatchObject({
      ok: false,
      code: 'fractional',
      message: expect.stringContaining('ticks and quantum'),
    });
    graph.narrativeTime!.anchors[0].value = { kind: 'exact', tick: '1', quantum: '2' };
    expect(
      run(
        {
          kind: 'endpoint-difference',
          from: { kind: 'anchor', anchor: ref() },
          to: { kind: 'anchor', anchor: ref('other') },
          mappings: [fractional],
        },
        graph,
      ),
    ).toMatchObject({ ok: false, code: 'fractional' });
  });
  it('refuses missing ambiguous stale duplicate and foreign elapsed mappings', () => {
    const { graph, mapping } = withOtherDomain();
    const questions: Extract<
      ScenePlanTimeQuestion,
      { kind: 'difference' | 'endpoint-difference' }
    >[] = [
      { kind: 'difference', from: ref(), to: ref('other') },
      {
        kind: 'endpoint-difference',
        from: { kind: 'anchor', anchor: ref() },
        to: { kind: 'anchor', anchor: ref('other') },
      },
    ];
    for (const question of questions) {
      expect(run(question, graph)).toMatchObject({ ok: false, code: 'incomparable' });
      expect(
        run({ ...question, mappings: [mapping, { ...mapping, mappingId: 'second' }] }, graph),
      ).toMatchObject({ ok: false, code: 'incomparable' });
      expect(
        run(
          { ...question, mappings: [{ ...mapping, from: { ...mapping.from, revision: 'old' } }] },
          graph,
        ),
      ).toMatchObject({ ok: false, code: 'incomparable' });
      expect(run({ ...question, mappings: [mapping, mapping] }, graph)).toMatchObject({
        ok: false,
        code: 'invalid-input',
      });
      expect(
        run(
          { ...question, mappings: [{ ...mapping, to: { ...mapping.to, workId: 'foreign' } }] },
          graph,
        ),
      ).toMatchObject({ ok: false, code: 'wrong-work' });
    }
  });
  it('projects unknown compact resolutions without verbose reasons labels or raw material', () => {
    const graph = authorGraph();
    graph.narrativeTime!.anchors[0].value = {
      kind: 'unknown',
      reason: 'PRIVATE-REASON'.repeat(60),
    };
    graph.nodes[1].storyTimeLabel = 'PRIVATE-LABEL';
    graph.narrativeTime!.plans[0].original.text = 'PRIVATE-ORIGINAL';
    graph.nodes[0].storyTimeLabel = 'PRIVATE-UNPLANNED-LABEL';
    const before = structuredClone(graph);
    const full = answer({ kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } }, graph);
    expect(
      answer(
        { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' }, projection: 'full' },
        graph,
      ),
    ).toEqual(full);
    expect(JSON.stringify(full)).toContain('PRIVATE-REASON');
    expect(JSON.stringify(full)).toContain('PRIVATE-LABEL');
    const compact = answer(
      { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' }, projection: 'compact' },
      graph,
    );
    expect(compact).toMatchObject({
      status: 'resolved-compact',
      outcome: 'resolved',
      effective: {
        at: {
          status: 'unknown',
          value: { kind: 'unknown' },
          sourceRefs: { anchor: ref(), calendar: { calendarId: 'four-suns', revision: '1' } },
        },
      },
      omittedFields: expect.arrayContaining([
        'originals',
        'calendarDefinitions',
        'provenance',
        'reasons',
        'sceneLabels',
      ]),
    });
    expect(JSON.stringify(compact)).not.toContain('PRIVATE-');
    expect(
      answer(
        { kind: 'resolve', target: { kind: 'scene', sceneId: 'missing' }, projection: 'compact' },
        graph,
      ),
    ).toMatchObject({ status: 'resolved-compact', outcome: 'unknown' });
    expect(
      answer(
        { kind: 'resolve', target: { kind: 'plan', planId: 'missing' }, projection: 'compact' },
        graph,
      ),
    ).toMatchObject({ status: 'resolved-compact', outcome: 'unknown' });
    const unplanned = answer(
      { kind: 'resolve', target: { kind: 'scene', sceneId: 'fork' }, projection: 'compact' },
      graph,
    );
    expect(unplanned).toMatchObject({
      status: 'resolved-compact',
      outcome: 'unknown',
      scene: { sceneId: 'fork', storyTime: 0 },
    });
    expect(JSON.stringify(unplanned)).not.toContain('PRIVATE-');
    expect(graph).toEqual(before);
  });
  it('keeps ordinal solver variables unseeded while allowing explicit read-only author hypotheses', () => {
    const graph = authorGraph();
    graph.narrativeTime!.anchors[0].original.precision = 'ordinal';
    const before = structuredClone(graph);
    const result = answer(
      {
        kind: 'solve',
        variables: [{ variableId: 'hypothesis', anchor: ref() }],
        constraints: [
          { constraintId: 'caller-hypothesis', from: null, to: 'hypothesis', min: '50', max: '60' },
        ],
      },
      graph,
    );
    expect(result).toMatchObject({
      status: 'solved',
      solution: {
        status: 'feasible',
        bounds: [{ variableId: 'hypothesis', range: { lower: '50', upper: '60' } }],
      },
      constraints: [{ constraintId: 'caller-hypothesis' }],
      anchorSources: [{ variableId: 'hypothesis', anchor: { original: { precision: 'ordinal' } } }],
    });
    if (result.status !== 'solved') throw new Error('Expected author hypothesis result');
    expect(result.constraints).toHaveLength(1);
    expect(result.anchorSources[0]).not.toHaveProperty('constraintId');
    expect(graph).toEqual(before);
  });
  it('admits declared solver and mapping maxima through the actual request preflight and refuses one over', () => {
    const variables = Array.from({ length: 64 }, (_, index) => ({
      variableId: `v${index}`,
      anchor: ref(`a${index}`),
    }));
    const constraints = Array.from({ length: 256 }, (_, index) => ({
      constraintId: `c${index}`,
      from: null,
      to: 'v0',
      min: '0',
    }));
    const solve = {
      workId: 'novel-a',
      query: { kind: 'solve', variables, constraints, maxWork: 1000000 },
    };
    expect(parseScenePlanTimeQuery(solve)).toMatchObject({ ok: true });
    expect(
      parseScenePlanTimeQuery({
        ...solve,
        query: {
          ...solve.query,
          variables: [...variables, { variableId: 'overflow', anchor: ref() }],
        },
      }),
    ).toMatchObject({ ok: false, code: 'range' });
    expect(
      parseScenePlanTimeQuery({
        ...solve,
        query: {
          ...solve.query,
          constraints: [...constraints, { ...constraints[0], constraintId: 'overflow' }],
        },
      }),
    ).toMatchObject({ ok: false, code: 'range' });
    const { mapping, target } = withOtherDomain();
    const mappings = Array.from({ length: 256 }, (_, index) => ({
      ...mapping,
      mappingId: `m${index}`,
    }));
    const convert = {
      workId: 'novel-a',
      query: { kind: 'convert', anchor: ref(), target, mappings },
    };
    expect(parseScenePlanTimeQuery(convert)).toMatchObject({ ok: true });
    expect(
      parseScenePlanTimeQuery({
        ...convert,
        query: { ...convert.query, mappings: [...mappings, { ...mapping, mappingId: 'overflow' }] },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
  });
});
