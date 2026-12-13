import { describe, expect, it } from 'vitest';
import {
  analyzeProjectDeleteImpact,
  applyProjectDeleteCascade,
  type SafeDeleteProjectInput,
} from '../src/contracts/safe-delete';
import {
  applyPromiseActions,
  promiseActionSchema,
  type PromiseRegistry,
} from '../src/contracts/creative-fields';

describe('safe-delete P1 Batch 2 cascade fixes', () => {
  it('clears episode_outlines[].unit_ref and story_unit_id when deleting story_unit', () => {
    const project: SafeDeleteProjectInput = {
      outline_v2: {
        phases: [
          {
            id: 'phase-1',
            title: '第一卷',
            story_units: [{ id: 'unit-1', title: '开篇单元' }],
          },
        ],
      },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第1集', unit_ref: 'unit-1' },
        { id: 'ep-2', index: 1, title: '第2集', story_unit_id: 'unit-1' },
        { id: 'ep-3', index: 2, title: '第3集', unit_ref: 'unit-other' },
      ],
    };

    const impact = analyzeProjectDeleteImpact(project, null, { kind: 'story_unit', id: 'unit-1' });
    expect(impact.autoCleanableRefs.some((r) => r.path === 'episode_outlines.ep-1.unit_ref')).toBe(
      true,
    );
    expect(impact.autoCleanableRefs.some((r) => r.path === 'episode_outlines.ep-2.unit_ref')).toBe(
      true,
    );

    const res = applyProjectDeleteCascade(project, { kind: 'story_unit', id: 'unit-1' });
    expect(res.applied).toBe(true);
    expect(res.nextProject.episode_outlines?.[0]?.unit_ref).toBeUndefined();
    expect(res.nextProject.episode_outlines?.[1]?.story_unit_id).toBeUndefined();
    expect(res.nextProject.episode_outlines?.[2]?.unit_ref).toBe('unit-other');
    expect(res.updatedRefs).toContain('episode_outlines.ep-1.unit_ref');
    expect(res.updatedRefs).toContain('episode_outlines.ep-2.story_unit_id');
  });

  it('clears both episodeId and relatedEpisodeId on story_decisions when deleting episode', () => {
    const project: SafeDeleteProjectInput = {
      episode_outlines: [{ id: 'ep-1', index: 0, title: '第1集' }],
      novel: {
        story_decisions: [
          { id: 'dec-1', episodeId: 'ep-1', question: '旧键' },
          { id: 'dec-2', relatedEpisodeId: 'ep-1', question: '新键' },
          { id: 'dec-3', relatedEpisodeId: 'ep-keep', question: '保留' },
        ],
      },
    };

    const res = applyProjectDeleteCascade(project, { kind: 'episode', id: 'ep-1' });
    expect(res.applied).toBe(true);
    expect(res.nextProject.novel?.story_decisions?.[0]?.episodeId).toBeUndefined();
    expect(res.nextProject.novel?.story_decisions?.[1]?.relatedEpisodeId).toBeUndefined();
    expect(res.nextProject.novel?.story_decisions?.[2]?.relatedEpisodeId).toBe('ep-keep');
    expect(res.updatedRefs).toContain('novel.story_decisions.dec-1.episodeId');
    expect(res.updatedRefs).toContain('novel.story_decisions.dec-2.relatedEpisodeId');
  });

  it('reverts fulfilled promise status to open and cleans chapter beats/occurrences on chapter delete', () => {
    const project: SafeDeleteProjectInput = {
      novel: {
        chapters: [
          { id: 'ch-1', title: '第一章', sort_order: 0, episodeRefs: ['ep-1'] },
          { id: 'ch-2', title: '第二章', sort_order: 1, episodeRefs: ['ep-2'] },
        ],
      },
      promise_registry: {
        promises: [
          { id: 'p-1', title: '青铜钥匙', status: 'fulfilled', resolvedChapter: 'ch-2' },
          { id: 'p-2', title: '另一伏笔', status: 'abandoned', resolvedChapter: 'ch-2' },
          { id: 'p-3', title: '前章伏笔', status: 'fulfilled', resolvedChapter: 'ch-1' },
        ],
        beats: [
          { id: 'b-1', promiseId: 'p-1', sceneRef: 'sc-1', episodeId: 'ep-1' },
          { id: 'b-2', promiseId: 'p-1', sceneRef: 'sc-2', episodeId: 'ep-2' },
          { id: 'b-3', promiseId: 'p-1', sceneRef: 'ch-2', episodeId: 'ep-other' },
        ],
        occurrences: [
          { id: 'o-1', promiseId: 'p-1', episodeId: 'ep-1', sceneRef: 'sc-1' },
          { id: 'o-2', promiseId: 'p-1', episodeId: 'ep-2', sceneRef: 'sc-2' },
        ],
      },
    };

    const res = applyProjectDeleteCascade(
      project,
      { kind: 'chapter', id: 'ch-2' },
      {
        chapterPolicy: 'rollback_latest_keep_episode',
      },
    );
    expect(res.applied).toBe(true);
    const p1 = res.nextProject.promise_registry?.promises?.find((p) => p.id === 'p-1');
    const p2 = res.nextProject.promise_registry?.promises?.find((p) => p.id === 'p-2');
    const p3 = res.nextProject.promise_registry?.promises?.find((p) => p.id === 'p-3');
    expect(p1?.resolvedChapter).toBeUndefined();
    expect(p1?.status).toBe('open');
    expect(p2?.resolvedChapter).toBeUndefined();
    expect(p2?.status).toBe('abandoned');
    expect(p3?.resolvedChapter).toBe('ch-1');
    expect(p3?.status).toBe('fulfilled');

    expect(res.nextProject.promise_registry?.beats?.map((b) => b.id)).toEqual(['b-1']);
    expect(res.nextProject.promise_registry?.occurrences?.map((o) => o.id)).toEqual(['o-1']);
  });

  it('applyPromiseActions supports cadenceChapters: null semantic clear while keeping omitted fields intact', () => {
    const base: PromiseRegistry = {
      promises: [],
      beats: [],
      arrangements: [],
      occurrences: [],
      version: 0,
      updatedBy: 'user',
    };

    // Creating a promise with cadenceChapters: null omits the field cleanly
    const createdNull = applyPromiseActions(base, [
      {
        type: 'add_promise',
        promise: { id: 'p-null', title: '无步频伏笔', summary: '测试', cadenceChapters: null },
      },
    ]);
    expect(createdNull.promises[0]?.cadenceChapters).toBeUndefined();

    // Set cadenceChapters = 5, verify omitted preserves 5, then cadenceChapters: null clears it
    const withCadence = applyPromiseActions(createdNull, [
      {
        type: 'add_promise',
        promise: { id: 'p-null', title: '有步频伏笔', summary: '测试', cadenceChapters: 5 },
      },
    ]);
    expect(withCadence.promises[0]?.cadenceChapters).toBe(5);

    const preserved = applyPromiseActions(withCadence, [
      {
        type: 'add_promise',
        promise: { id: 'p-null', title: '改标题不改步频', summary: '测试' },
      },
    ]);
    expect(preserved.promises[0]?.cadenceChapters).toBe(5);

    // Explicit null survives JSON serialization and clears cadenceChapters
    const parsedClear = promiseActionSchema.parse(
      JSON.parse(
        JSON.stringify({
          type: 'add_promise',
          promise: { id: 'p-null', title: '清空步频', summary: '测试', cadenceChapters: null },
        }),
      ),
    );
    const cleared = applyPromiseActions(preserved, [parsedClear]);
    expect(cleared.promises[0]?.cadenceChapters).toBeUndefined();
    expect('cadenceChapters' in (cleared.promises[0] ?? {})).toBe(false);
  });
});
