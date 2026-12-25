import { sceneGraphSchema, type SceneGraph } from '@closure/shared-contracts';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function authorGraph(workId = 'novel-a'): SceneGraph {
  const domain = { workId, domainId: 'story', revision: '1' };
  const calendar = {
    calendarId: 'four-suns',
    revision: '1',
    domain,
    cycleYears: 4,
    segments: [
      {
        segmentId: 'dawn',
        label: 'Dawn',
        kind: 'month',
        days: 2,
        outsideWeek: false,
        leapDays: [],
      },
      {
        segmentId: 'leap',
        label: 'Leap',
        kind: 'month',
        days: 1,
        outsideWeek: false,
        occurs: { period: 4, residues: [0] },
        leapDays: [],
      },
      {
        segmentId: 'dusk',
        label: 'Dusk',
        kind: 'month',
        days: 3,
        outsideWeek: false,
        leapDays: [{ days: 1, occurs: { period: 2, residues: [0] } }],
      },
      {
        segmentId: 'turn',
        label: 'Turning',
        kind: 'festival',
        days: 1,
        outsideWeek: true,
        leapDays: [],
      },
    ],
    week: { length: 5, dayZeroWeekday: 0 },
    ticksPerDay: '1000',
    units: [
      { unitId: 'hour', ticks: '100' },
      { unitId: 'minute', ticks: '10' },
    ],
    eras: [
      {
        eraId: 'old',
        label: 'Old',
        startYear: '-3',
        endYear: '-1',
        firstLabel: '3',
        direction: 'backward',
      },
      {
        eraId: 'new',
        label: 'New',
        startYear: '0',
        endYear: '2',
        firstLabel: '1',
        direction: 'forward',
      },
    ],
  };
  const baseAnchor = {
    anchorId: 'scene-a:time',
    revision: '1',
    domain,
    calendar: { calendarId: 'four-suns', revision: '1' },
    original: { text: '第三天夜晚', unit: 'day', precision: 'approximate' },
    value: { kind: 'exact', tick: '0', quantum: '1' },
  };
  return sceneGraphSchema.parse({
    narrativeTime: {
      workId,
      revision: 'plans-1',
      calendars: [calendar],
      anchors: [
        baseAnchor,
        { ...baseAnchor, anchorId: 'end', value: { kind: 'exact', tick: '2000', quantum: '1' } },
        { ...baseAnchor, anchorId: 'unknown', value: { kind: 'unknown', reason: '原文未给日期' } },
        {
          ...baseAnchor,
          anchorId: 'approximate',
          value: { kind: 'approximate', lower: '0', upper: '2000', quantum: '1000' },
        },
      ],
      plans: [
        {
          planId: 'point',
          revision: '1',
          kind: 'point',
          at: { anchorId: baseAnchor.anchorId, revision: '1' },
          original: baseAnchor.original,
          provenance: { kind: 'author-plan' },
        },
        {
          planId: 'interval',
          revision: '1',
          kind: 'interval',
          start: { anchorId: baseAnchor.anchorId, revision: '1' },
          end: { anchorId: 'end', revision: '1' },
          duration: { amount: '2000', unit: 'tick' },
          original: { text: '两小时之后', unit: 'hour', precision: 'subday' },
          provenance: { kind: 'author-plan' },
        },
        {
          planId: 'relative',
          revision: '1',
          kind: 'relative',
          relative: {
            relativeTo: { anchorId: 'unknown', revision: '1' },
            offset: { amount: '3', unit: 'day' },
            original: { text: '三天后', unit: 'day', precision: 'day' },
          },
          original: { text: '三天后', unit: 'day', precision: 'day' },
          provenance: { kind: 'author-plan' },
        },
      ],
    },
    nodes: [
      {
        id: 'fork',
        role: 'fork-point',
        lineTags: ['main'],
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
      },
      {
        id: 'scene',
        role: 'normal',
        lineTags: ['main'],
        storyTime: 9,
        storyTimeLabel: '第三天夜晚',
        presentationOrder: { chapter: 5, pos: 2 },
        presentationSpans: [
          { episodeId: 'episode', pos: 2 },
          { episodeId: 'later', pos: 0 },
        ],
        episodeId: 'episode',
        assetRefs: ['hero'],
        timePlanRef: { planId: 'point' },
      },
    ],
    lines: [{ id: 'main', name: 'Main', is_main_thread: true }],
    edges: [{ id: 'edge', type: 'CAUSAL', from: 'fork', to: 'scene' }],
  });
}
