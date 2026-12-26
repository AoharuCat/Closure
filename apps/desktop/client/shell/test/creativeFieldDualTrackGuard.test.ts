import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkCreativeFieldWriteAllowedForTrack,
  collectProjectAdultIsolationScope,
} from '../main/ipc/toolHandlers/creativeFieldDualTrackGuard';

const tempDirs: string[] = [];

function createTempProjectDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-cf-dual-track-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    'meta:\n  id: proj-cf-guard\n  title: Guard Test\n  version: 1\n',
    'utf8',
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('creativeFieldDualTrackGuard scene_graph and promise_registry isolation', () => {
  it('detects R18 character cards referenced via scene node assetRefs, location_refs, and locationIds', () => {
    const dir = createTempProjectDir();
    const doc: Record<string, unknown> = {
      asset_cards: [
        { id: 'char-public', type: 'character', name: '林青', tags: ['主角'] },
        { id: 'char-r18', type: 'character', name: '暗影角色', ratingScope: 'adult_only' },
        { id: 'loc-r18', type: 'location', name: '密室', tags: ['R18'] },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-public',
            episodeId: 'ep-01',
            assetRefs: ['char-public'],
          },
          {
            id: 'sc-via-asset-refs',
            episodeId: 'ep-01',
            assetRefs: ['char-public', 'char-r18'],
          },
          {
            id: 'sc-via-location-refs',
            episodeId: 'ep-01',
            location_refs: ['loc-r18'],
          },
          {
            id: 'sc-via-location-ids',
            episodeId: 'ep-01',
            locationIds: ['loc-r18'],
          },
        ],
      },
    };

    const scope = collectProjectAdultIsolationScope(dir, doc);
    expect(scope.adultCardIds.has('char-r18')).toBe(true);
    expect(scope.adultCardIds.has('loc-r18')).toBe(true);
    expect(scope.adultSceneIds.has('sc-public')).toBe(false);
    expect(scope.adultSceneIds.has('sc-via-asset-refs')).toBe(true);
    expect(scope.adultSceneIds.has('sc-via-location-refs')).toBe(true);
    expect(scope.adultSceneIds.has('sc-via-location-ids')).toBe(true);

    const blockedByTarget = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: { op: 'update_scene', scene: { id: 'sc-via-asset-refs', summary: 'edit' } },
      targetIds: ['sc-via-asset-refs'],
      allowAdultOverride: false,
      fieldLabel: 'scene_graph_update',
    });
    expect(blockedByTarget.allowed).toBe(false);
    expect(blockedByTarget.reason).toBe('dual-track-isolated');

    const blockedByPayloadRef = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: {
        op: 'add_scene',
        scene: { id: 'sc-new', episodeId: 'ep-01', assetRefs: ['char-r18'] },
      },
      allowAdultOverride: false,
      fieldLabel: 'scene_graph_update',
    });
    expect(blockedByPayloadRef.allowed).toBe(false);
    expect(blockedByPayloadRef.reason).toBe('dual-track-isolated');

    const allowedPublic = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: {
        op: 'update_scene',
        scene: { id: 'sc-public', episodeId: 'ep-01', assetRefs: ['char-public'] },
      },
      targetIds: ['sc-public'],
      allowAdultOverride: false,
      fieldLabel: 'scene_graph_update',
    });
    expect(allowedPublic.allowed).toBe(true);
  });

  it('isolates cross-chapter scenes whose presentationSpans or placement.episodeIds touch an adult episode', () => {
    const dir = createTempProjectDir();
    const doc: Record<string, unknown> = {
      episode_outlines: [
        { id: 'ep-public', index: 0, title: '公开集' },
        { id: 'ep-adult', index: 1, title: '限定集', ratingScope: 'adult_only' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-span-cross',
            episodeId: 'ep-public',
            presentationSpans: [
              { episodeId: 'ep-public', pos: 0 },
              { episodeId: 'ep-adult', pos: 1 },
            ],
          },
          {
            id: 'sc-placement-cross',
            episodeId: 'ep-public',
            placement: { episodeIds: ['ep-public', 'ep-adult'] },
          },
          {
            id: 'sc-clean-span',
            episodeId: 'ep-public',
            presentationSpans: [{ episodeId: 'ep-public', pos: 0 }],
          },
        ],
      },
    };

    const scope = collectProjectAdultIsolationScope(dir, doc);
    expect(scope.adultEpisodeIds.has('ep-adult')).toBe(true);
    expect(scope.adultSceneIds.has('sc-span-cross')).toBe(true);
    expect(scope.adultSceneIds.has('sc-placement-cross')).toBe(true);
    expect(scope.adultSceneIds.has('sc-clean-span')).toBe(false);

    const blocked = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: { op: 'update_scene', scene: { id: 'sc-span-cross', summary: 'touch' } },
      targetIds: ['sc-span-cross'],
      allowAdultOverride: false,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('dual-track-isolated');
  });

  it('isolates promise_registry arrangements, occurrences, milestones, first-class ratingScope, and legacy meta comments', () => {
    const dir = createTempProjectDir();
    const doc: Record<string, unknown> = {
      episode_outlines: [
        { id: 'ep-pub', index: 0, title: '常规集' },
        { id: 'ep-r18', index: 1, title: '成人集', ratingScope: 'adult_only' },
      ],
      scene_graph: {
        nodes: [{ id: 'sc-r18', episodeId: 'ep-r18' }],
      },
      promise_registry: {
        promises: [
          { id: 'p-pub', title: '普通伏笔', summary: '公开线索' },
          {
            id: 'p-first-class-r18',
            title: '一等字段伏笔',
            summary: '普通描述',
            ratingScope: 'adult_only',
          },
          {
            id: 'p-legacy-comment-r18',
            title: '旧注释伏笔',
            summary: '普通描述',
            notes: '说明文字\n<!-- closure-foreshadow-meta:{"ratingScope":"adult_only"} -->',
          },
          { id: 'p-via-arrangement', title: '安排挂成人集', summary: '公开描述' },
          { id: 'p-via-occurrence', title: '实发挂成人场', summary: '公开描述' },
          {
            id: 'p-via-milestone',
            title: '里程碑挂成人',
            summary: '公开描述',
            milestones: [{ id: 'ms-r18', episodeId: 'ep-r18' }],
          },
        ],
        beats: [],
        arrangements: [
          { id: 'arr-pub', promiseId: 'p-pub', episodeId: 'ep-pub', kind: 'plant' },
          { id: 'arr-r18', promiseId: 'p-via-arrangement', episodeId: 'ep-r18', kind: 'plant' },
          {
            id: 'arr-of-r18-p',
            promiseId: 'p-first-class-r18',
            episodeId: 'ep-pub',
            kind: 'plant',
          },
        ],
        occurrences: [
          {
            id: 'occ-r18',
            promiseId: 'p-via-occurrence',
            episodeId: 'ep-pub',
            sceneRef: 'sc-r18',
            kind: 'payoff',
          },
        ],
      },
    };

    const scope = collectProjectAdultIsolationScope(dir, doc);
    expect(scope.adultPromiseIds.has('p-pub')).toBe(false);
    expect(scope.adultPromiseIds.has('arr-pub')).toBe(false);
    expect(scope.adultPromiseIds.has('p-first-class-r18')).toBe(true);
    expect(scope.adultPromiseIds.has('arr-of-r18-p')).toBe(true);
    expect(scope.adultPromiseIds.has('p-legacy-comment-r18')).toBe(true);
    expect(scope.adultPromiseIds.has('p-via-arrangement')).toBe(true);
    expect(scope.adultPromiseIds.has('arr-r18')).toBe(true);
    expect(scope.adultPromiseIds.has('p-via-occurrence')).toBe(true);
    expect(scope.adultPromiseIds.has('occ-r18')).toBe(true);
    expect(scope.adultPromiseIds.has('p-via-milestone')).toBe(true);
    expect(scope.adultPromiseIds.has('ms-r18')).toBe(true);

    for (const targetId of [
      'p-first-class-r18',
      'p-legacy-comment-r18',
      'p-via-arrangement',
      'arr-r18',
      'p-via-occurrence',
      'occ-r18',
      'p-via-milestone',
    ]) {
      const res = checkCreativeFieldWriteAllowedForTrack({
        projectDir: dir,
        doc,
        payload: { op: 'update_promise', promiseId: targetId, note: 'probe' },
        targetIds: [targetId],
        allowAdultOverride: false,
      });
      expect(res.allowed, `expected ${targetId} to be blocked`).toBe(false);
      expect(res.reason).toBe('dual-track-isolated');
    }

    const blockedFirstClassPayload = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: { id: 'p-new', title: '新伏笔', ratingScope: 'adult_only' },
      allowAdultOverride: false,
    });
    expect(blockedFirstClassPayload.allowed).toBe(false);

    const blockedLegacyCommentPayload = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: {
        id: 'p-new-2',
        notes: 'ok\n<!-- closure-foreshadow-meta:{"ratingScope":"adult_only"} -->',
      },
      allowAdultOverride: false,
    });
    expect(blockedLegacyCommentPayload.allowed).toBe(false);

    const blockedSpaceCommentPayload = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: {
        id: 'p-new-3',
        notes: 'ok\n<!-- closure-foreshadow-meta {"ratingScope":"adult_only"} -->',
      },
      allowAdultOverride: false,
    });
    expect(blockedSpaceCommentPayload.allowed).toBe(false);

    const blockedTruncatedCommentPayload = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: {
        id: 'p-new-4',
        notes: 'ok\n<!-- closure-foreshadow-meta:{"ratingScope":',
      },
      allowAdultOverride: false,
    });
    expect(blockedTruncatedCommentPayload.allowed).toBe(false);

    const allowedPublic = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: { op: 'update_promise', promiseId: 'p-pub', note: 'safe update' },
      targetIds: ['p-pub'],
      allowAdultOverride: false,
    });
    expect(allowedPublic.allowed).toBe(true);
  });

  it('blocks multi-comment bypass, uppercase truncated comments, chapterIndex-only adult anchors, and mismatched nested milestone promiseIds', () => {
    const dir = createTempProjectDir();
    const doc: Record<string, unknown> = {
      episode_outlines: [
        { id: 'ep-0', index: 0, title: '普通章' },
        { id: 'ep-1-r18', index: 1, title: '成人章', ratingScope: 'adult_only' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-legacy-index-r18',
            presentationOrder: { chapter: 1, pos: 0 },
          },
          {
            id: 'sc-legacy-index-pub',
            presentationOrder: { chapter: 0, pos: 0 },
          },
        ],
      },
      promise_registry: {
        promises: [
          {
            id: 'p-ch-idx-only',
            title: '仅按章节索引锚定',
            summary: '普通描述',
            milestones: [{ id: 'ms-ch-idx-1', chapterIndex: 1 }],
          },
          {
            id: 'p-host',
            title: '宿主伏笔',
            summary: '普通描述',
            milestones: [
              {
                id: 'ms-cross-owner',
                promiseId: 'p-other',
                summary: '<!-- CLOSURE-FORESHADOW-META:{"ratingScope":',
              },
            ],
          },
          {
            id: 'p-other',
            title: '子项指向的伏笔',
            summary: '普通描述',
          },
          {
            id: 'p-multi-comment',
            title: '双注释伏笔',
            summary: '普通描述',
            notes:
              '<!-- closure-foreshadow-meta:{"ratingScope":"general"} -->\n<!-- closure-foreshadow-meta: invalid -->',
          },
        ],
        beats: [],
      },
    };

    const scope = collectProjectAdultIsolationScope(dir, doc);
    expect(scope.adultSceneIds.has('sc-legacy-index-r18')).toBe(true);
    expect(scope.adultSceneIds.has('sc-legacy-index-pub')).toBe(false);
    expect(scope.adultPromiseIds.has('p-ch-idx-only')).toBe(true);
    expect(scope.adultPromiseIds.has('ms-ch-idx-1')).toBe(true);
    expect(scope.adultPromiseIds.has('p-host')).toBe(true);
    expect(scope.adultPromiseIds.has('p-other')).toBe(true);
    expect(scope.adultPromiseIds.has('ms-cross-owner')).toBe(true);
    expect(scope.adultPromiseIds.has('p-multi-comment')).toBe(true);

    for (const notes of [
      '<!-- closure-foreshadow-meta:{"ratingScope":"general"} -->\n<!-- closure-foreshadow-meta:{"ratingScope":',
      '<!-- closure-foreshadow-meta:{"ratingScope":"general"} -->\n<!-- closure-foreshadow-meta: invalid -->',
      '<!-- CLOSURE-FORESHADOW-META:{"ratingScope":"adult_only"} -->',
      '<!-- CLOSURE-FORESHADOW-META:{"ratingScope":',
      '<!-- closure-foreshadow-meta:{"ratingScope":"r18"} -->',
    ]) {
      const res = checkCreativeFieldWriteAllowedForTrack({
        projectDir: dir,
        doc,
        payload: { id: 'p-probe', notes },
        allowAdultOverride: false,
      });
      expect(res.allowed, `expected notes to fail-closed: ${notes}`).toBe(false);
    }

    const mixedScopePayload = checkCreativeFieldWriteAllowedForTrack({
      projectDir: dir,
      doc,
      payload: { id: 'p-probe-mixed', ratingScope: 'general', rating_scope: 'adult_only' },
      allowAdultOverride: false,
    });
    expect(mixedScopePayload.allowed).toBe(false);
  });

  it('propagates chapter index into adultEpisodeIndices when adult episodeId is referenced only via novel.chapters', () => {
    const dir = createTempProjectDir();
    writeFileSync(
      path.join(dir, 'chapters', 'ch-02.md'),
      '---\nid: ch-02\nratingScope: adult_only\n---\n\n正文内容\n',
      'utf8',
    );
    const doc: Record<string, unknown> = {
      novel: {
        chapters: [
          { id: 'ch-01', index: 0, episodeRefs: ['ep-pub'] },
          { id: 'ch-02', index: 1, episodeRefs: ['ep-db-only-adult'] },
        ],
      },
      scene_graph: {
        nodes: [{ id: 'sc-idx-1', presentationOrder: { chapter: 1, pos: 0 } }],
      },
      promise_registry: {
        promises: [
          {
            id: 'p-ms-idx-1',
            title: '按索引挂载',
            summary: '普通描述',
            milestones: [
              { id: 'ms-idx-1', track: 'manuscript_claimed', beat: 'plant', chapterIndex: 1 },
            ],
          },
        ],
        beats: [],
      },
    };
    const scope = collectProjectAdultIsolationScope(dir, doc);
    expect(scope.adultChapterIds.has('ch-02')).toBe(true);
    expect(scope.adultEpisodeIds.has('ep-db-only-adult')).toBe(true);
    expect(scope.adultSceneIds.has('sc-idx-1')).toBe(true);
    expect(scope.adultPromiseIds.has('p-ms-idx-1')).toBe(true);
    expect(scope.adultPromiseIds.has('ms-idx-1')).toBe(true);
  });
});
