import { sceneGraphSchema } from '../../src/contracts/creative-fields';
import {
  fromEngineAnchor,
  fromEngineCalendar,
  sceneNarrativeTimeSchema,
} from '../../src/contracts/narrative-time/scene-plan';
import type { SceneNarrativeTime } from '../../src/contracts/narrative-time/scene-plan';
import { anchor, fixtureCalendar } from './fixtures';

export function authorCarrier(workId = 'novel-a') {
  const calendar = fromEngineCalendar(fixtureCalendar());
  calendar.domain.workId = workId;
  const point = fromEngineAnchor(anchor());
  point.domain.workId = workId;
  const end = structuredClone(point);
  end.anchorId = 'end';
  end.value = { kind: 'exact', tick: '2000', quantum: '1' };
  const unknown = structuredClone(point);
  unknown.anchorId = 'unknown';
  unknown.value = { kind: 'unknown', reason: '原文未给日期' };
  const approximate = structuredClone(point);
  approximate.anchorId = 'approximate';
  approximate.value = { kind: 'approximate', lower: '0', upper: '2000', quantum: '1000' };
  return sceneNarrativeTimeSchema.parse({
    workId,
    revision: 'plans-1',
    calendars: [calendar],
    anchors: [point, end, unknown, approximate],
    plans: [
      {
        planId: 'point',
        revision: '1',
        kind: 'point',
        at: { anchorId: point.anchorId, revision: '1' },
        original: point.original,
        provenance: { kind: 'author-plan' },
      },
      {
        planId: 'interval',
        revision: '1',
        kind: 'interval',
        start: { anchorId: point.anchorId, revision: '1' },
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
  });
}
export function authorGraph(workId = 'novel-a') {
  return sceneGraphSchema.parse({
    narrativeTime: authorCarrier(workId),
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

/** An ordinary whole-work plan set beyond the retired 256 cap (count = planned scenes; ~150 chapters
 * × 4 scenes at the default). One shared calendar, one exact anchor and one point plan per scene. */
export function scaledCarrier(workId = 'novel-a', count = 600): SceneNarrativeTime {
  const base = authorCarrier(workId);
  const anchors = Array.from({ length: count }, (_, index) => {
    const item = structuredClone(base.anchors[0]);
    item.anchorId = `scene-${String(index).padStart(4, '0')}:time`;
    item.original = { ...item.original, text: `第${index}天夜晚` };
    return item;
  });
  const plans = anchors.map((item, index) => ({
    planId: `plan-${String(index).padStart(4, '0')}`,
    revision: '1',
    kind: 'point' as const,
    at: { anchorId: item.anchorId, revision: '1' },
    original: { ...item.original },
    provenance: { kind: 'author-plan' as const },
  }));
  return sceneNarrativeTimeSchema.parse({ ...base, anchors, plans });
}
