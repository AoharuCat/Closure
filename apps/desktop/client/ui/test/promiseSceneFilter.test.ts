import { describe, expect, it } from 'vitest';
import {
  episodeOutlinesSchema,
  promiseRegistrySchema,
  sceneGraphSchema,
  type SourceRef,
} from '@closure/shared-contracts';
import type { SceneGraphSnapshot } from '../src/shared/store/creativeFieldsSlice';
import { buildPromiseSceneFilter } from '../src/features/structure/promiseSceneFilter';

const source: SourceRef = {
  work: { namespace: 'project', workId: 'work', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '1',
  contentHash: 'a'.repeat(64),
};
function snapshot(): SceneGraphSnapshot {
  return {
    source,
    episodeOutlines: episodeOutlinesSchema.parse([
      { id: 'e1', index: 10, title: 'One' },
      { id: 'e2', index: 1, title: 'Two' },
    ]),
    graph: sceneGraphSchema.parse({
      nodes: [
        { id: 'direct', episodeId: 'e1', storyTime: 0, presentationOrder: { chapter: 1, pos: 0 } },
        {
          id: 'spanning',
          storyTime: 0,
          presentationOrder: { chapter: 10, pos: 0 },
          presentationSpans: [{ episodeId: 'e2', pos: 0 }],
        },
        {
          id: 'unrelated',
          episodeId: 'e2',
          storyTime: 0,
          presentationOrder: { chapter: 10, pos: 1 },
        },
        {
          id: 'legacy-only',
          episodeId: 'e1',
          storyTime: 0,
          presentationOrder: { chapter: 1, pos: 1 },
        },
      ],
    }),
    promiseRegistry: promiseRegistrySchema.parse({
      promises: [
        { id: 'p', title: 'Key', summary: 'A promise' },
        { id: 'q', title: 'Other', summary: 'Other promise' },
      ],
      arrangements: [
        { id: 'a', promiseId: 'p', episodeId: 'e1', sceneRef: 'direct', kind: 'plant' },
        { id: 'b', promiseId: 'p', episodeId: 'e2', sceneRef: 'spanning', kind: 'advance' },
        { id: 'c', promiseId: 'p', episodeId: 'e1', sceneRef: 'unrelated', kind: 'payoff' },
        { id: 'd', promiseId: 'p', episodeId: 'e1', sceneRef: 'deleted', kind: 'plant' },
        { id: 'e', promiseId: 'p', episodeId: 'deleted', sceneRef: 'direct', kind: 'plant' },
        { id: 'f', promiseId: 'p', episodeId: 'e1', kind: 'plant' },
        { id: 'g', promiseId: 'q', episodeId: 'e2', sceneRef: 'unrelated', kind: 'plant' },
      ],
      beats: [{ id: 'legacy', promiseId: 'p', sceneRef: 'legacy-only', kind: 'payoff' }],
    }),
  };
}
describe('current author-plan promise scene filter', () => {
  it('joins only explicit same-chapter direct or spanning arrangements, never chapter order or legacy beats', () => {
    const pair = snapshot(),
      before = structuredClone(pair);
    expect(buildPromiseSceneFilter(pair, 'p').sceneIds).toEqual(new Set(['direct', 'spanning']));
    expect(buildPromiseSceneFilter(pair, 'q').sceneIds).toEqual(new Set(['unrelated']));
    expect(buildPromiseSceneFilter(pair, 'foreign-promise').sceneIds).toEqual(new Set());
    expect(pair).toEqual(before);
  });
  it('clears the promise constraint without replacing existing line/asset constraints', () => {
    const pair = snapshot();
    expect(buildPromiseSceneFilter(pair).sceneIds).toBeNull();
    expect(buildPromiseSceneFilter(pair).promises).toEqual([
      { id: 'p', title: 'Key' },
      { id: 'q', title: 'Other' },
    ]);
    const lineAndAssetCandidates = ['direct', 'unrelated'];
    const selected = buildPromiseSceneFilter(pair, 'p').sceneIds;
    expect(lineAndAssetCandidates.filter((id) => !selected || selected.has(id))).toEqual([
      'direct',
    ]);
    const cleared = buildPromiseSceneFilter(pair).sceneIds;
    expect(lineAndAssetCandidates.filter((id) => !cleared || cleared.has(id))).toEqual(
      lineAndAssetCandidates,
    );
  });
  it('distinguishes unavailable, absent and genuinely empty registry; missing chapter evidence never binds', () => {
    expect(buildPromiseSceneFilter(null, 'p')).toMatchObject({
      status: 'unavailable',
      promises: [],
      sceneIds: new Set(),
    });
    const pair = snapshot();
    delete pair.promiseRegistry;
    expect(buildPromiseSceneFilter(pair, 'p')).toMatchObject({
      status: 'absent',
      promises: [],
      sceneIds: new Set(),
    });
    pair.promiseRegistry = promiseRegistrySchema.parse({});
    expect(buildPromiseSceneFilter(pair)).toMatchObject({ status: 'available', promises: [] });
    const unbound = snapshot();
    delete unbound.episodeOutlines;
    expect(buildPromiseSceneFilter(unbound, 'p').sceneIds).toEqual(new Set());
  });
  it('recomputes associations from the next complete source snapshot rather than retaining old matches', () => {
    const pair = snapshot();
    expect(buildPromiseSceneFilter(pair, 'p').sceneIds?.has('direct')).toBe(true);
    const next = snapshot();
    next.source = { ...source, revision: '2', contentHash: 'b'.repeat(64) };
    next.promiseRegistry!.arrangements = [];
    expect(buildPromiseSceneFilter(next, 'p').sceneIds).toEqual(new Set());
  });
});
