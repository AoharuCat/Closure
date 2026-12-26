import { createHash } from 'node:crypto';
/**
 * Story 6.1 InfoReleaseMap shell handler tests (mirror sceneGraphHandlers.test.ts).
 *
 * Locks the creative-field write pattern (bounded action → field_patch envelope)
 * + corrupt-vs-absent guard + read filter + additive (field-not-yet-written).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// This is the existing in-memory business fixture, not physical writer proof.
vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  const bff = await import('../main/sync');
  const { readMockChapterProjectSource } = await import('./nativeChapterRawSourceMock');
  return {
    ...actual,
    readNativeChapterProjectDocument: (projectDir: string) =>
      readMockChapterProjectSource(bff, projectDir),
    readNativeChapterProjectDocumentWithSha: (projectDir: string) => {
      const doc = readMockChapterProjectSource(bff, projectDir);
      const text = JSON.stringify(doc);
      const sha256 = createHash('sha256').update(text).digest('hex');
      return {
        doc,
        sha256,
        source: {
          sha256,
          fingerprint: {
            dev: '0',
            ino: '0',
            size: String(Buffer.byteLength(text)),
            mtimeNs: '0',
            ctimeNs: '0',
          },
        },
      };
    },
  };
});

// loadProject / onFieldEdited are imported dynamically inside the handler; mock at top level and
// control per-test via vi.mocked. Default loadProject = a valid project doc with NO info_release_map
// field (absent -> fresh empty map is the correct base). Default onFieldEdited = no-op spy
// （autoApply 路径用，验证落盘调用；非 autoApply 路径不调 onFieldEdited 走 field_patch envelope）。
vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'P' }, storyboard: { shots: [] } })),
  onFieldEdited: vi.fn(() => ({ syncEvent: { id: 'evt' }, staleFields: [] })),
}));

import { loadProject, onFieldEdited } from '../main/sync';
import {
  infoReleaseMapReadHandler,
  infoReleaseMapUpdateHandler,
} from '../main/ipc/toolHandlers/infoReleaseHandlers';

const ctx = (params: Record<string, unknown>, projectDir = '/proj') => ({
  params,
  projectDir,
  sessionId: 's1',
  abort: new AbortController().signal,
});

const ABSENT_DOC = { meta: { name: 'P' }, storyboard: { shots: [] } };

const FULL_ENTRY = {
  id: 'irm-scene5-reveal',
  sceneRef: 's_court',
  episodeId: 'ep1',
  reveal: ['国王的密谋'],
  withhold: ['主角的真实身份'],
};

describe('infoReleaseMapUpdateHandler (Story 6.1)', () => {
  it('合法 add_entry → 投影 schema-valid → 产 field_patch metadata', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await infoReleaseMapUpdateHandler(
      ctx({ actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );

    expect(res.metadata).toBeDefined();
    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.field).toBe('info_release_map');
    expect(res.metadata?.action).toBe('set');
    const data = res.metadata?.data as any;
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]).toMatchObject({ id: 'irm-scene5-reveal', sceneRef: 's_court' });
  });

  it('absent info_release_map（项目无该字段）→ 当空 map 投影，产 field_patch', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await infoReleaseMapUpdateHandler(
      ctx({ actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );
    // absent = legit empty (new project); fresh map is the correct base.
    expect(res.metadata).toBeDefined();
    expect(res.metadata?.type).toBe('field_patch');
  });

  it('corrupt info_release_map（字段存在但 schema-invalid）→ 拒绝 update + 不产 field_patch', async () => {
    // entries 非 array → infoReleaseMapSchema.parse 抛
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: { entries: 'not-an-array', version: 0 },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await infoReleaseMapUpdateHandler(
      ctx({ actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('校验失败');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('loadProject 返 null（整文档 corrupt/missing）→ 拒绝 update（跨字段污染防护）', async () => {
    vi.mocked(loadProject).mockReturnValue(null);
    const res = await infoReleaseMapUpdateHandler(
      ctx({ actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('无法读取');
  });

  it('拒绝非法 op 名（schema 层拦截，非投影层）', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await infoReleaseMapUpdateHandler(ctx({ actions: [{ op: 'bogus_op', id: 'x' }] }));
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('操作格式无效');
  });

  it('拒绝缺 sceneRef 的 partial entry（infoReleaseEntrySchema 层拦截）', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await infoReleaseMapUpdateHandler(
      ctx({
        actions: [{ op: 'add_entry', entry: { id: 'x' } }], // 缺 sceneRef
      }),
    );
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
  });

  it('update_entry 覆盖同 id（幂等）；remove_entry 删；混合投影正确', async () => {
    const existing = {
      ...ABSENT_DOC,
      info_release_map: {
        entries: [
          { id: 'e1', sceneRef: 's1', reveal: ['旧'] },
          { id: 'e2', sceneRef: 's2' },
        ],
        version: 3,
        updatedBy: 'user',
      },
    };
    vi.mocked(loadProject).mockReturnValue(existing as any);
    const res = await infoReleaseMapUpdateHandler(
      ctx({
        actions: [
          { op: 'update_entry', entry: { id: 'e1', sceneRef: 's1', reveal: ['新'] } },
          { op: 'remove_entry', entryId: 'e2' },
          { op: 'add_entry', entry: { id: 'e3', sceneRef: 's3' } },
        ],
      }),
    );
    expect(res.metadata?.type).toBe('field_patch');
    const data = res.metadata?.data as any;
    const ids = data.entries.map((e: any) => e.id);
    expect(ids).toEqual(['e1', 'e3']);
    expect(data.entries.find((e: any) => e.id === 'e1').reveal).toEqual(['新']);
    // version/updatedBy preserved（onFieldEdited bumps version on save，非 projector 职责）
    expect(data.version).toBe(3);
    expect(data.updatedBy).toBe('user');
  });
});

describe('infoReleaseMapReadHandler (Story 6.1)', () => {
  it('读全部 entries（无 filter）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: {
        entries: [
          { id: 'e1', sceneRef: 's1', episodeId: 'ep1' },
          { id: 'e2', sceneRef: 's2', episodeId: 'ep2' },
        ],
        version: 1,
      },
    } as any);
    const res = await infoReleaseMapReadHandler(ctx({}));
    expect(res.metadata).toMatchObject({ ok: true, count: 2 });
    expect((res.metadata as any).entries).toHaveLength(2);
  });

  it('按 sceneId filter', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: {
        entries: [
          { id: 'e1', sceneRef: 's1', episodeId: 'ep1' },
          { id: 'e2', sceneRef: 's2', episodeId: 'ep1' },
        ],
        version: 1,
      },
    } as any);
    const res = await infoReleaseMapReadHandler(ctx({ sceneId: 's2' }));
    expect(res.metadata).toMatchObject({ ok: true, count: 1 });
    expect((res.metadata as any).entries[0].id).toBe('e2');
  });

  it('按 episodeId filter', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: {
        entries: [
          { id: 'e1', sceneRef: 's1', episodeId: 'ep1' },
          { id: 'e2', sceneRef: 's2', episodeId: 'ep2' },
        ],
        version: 1,
      },
    } as any);
    const res = await infoReleaseMapReadHandler(ctx({ episodeId: 'ep2' }));
    expect(res.metadata).toMatchObject({ ok: true, count: 1 });
    expect((res.metadata as any).entries[0].id).toBe('e2');
  });

  it('absent（项目无 info_release_map）→ 友好空提示 + count 0（additive，非 corrupt）', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await infoReleaseMapReadHandler(ctx({}));
    expect(res.metadata).toMatchObject({ ok: true, count: 0 });
    expect(res.output).toContain('空');
  });

  it('filter 无匹配 → 友好提示 + count 0', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: { entries: [{ id: 'e1', sceneRef: 's1' }], version: 0 },
    } as any);
    const res = await infoReleaseMapReadHandler(ctx({ sceneId: 'nope' }));
    expect(res.metadata).toMatchObject({ ok: true, count: 0 });
    expect(res.output).toContain('未找到');
  });

  it('corrupt info_release_map → 友好不可读提示（永不抛）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: { entries: 'not-an-array', version: 0 },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await infoReleaseMapReadHandler(ctx({}));
    expect(res.output).toContain('无法读取');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('loadProject 返 null → 友好不可读提示（永不抛）', async () => {
    vi.mocked(loadProject).mockReturnValue(null);
    const res = await infoReleaseMapReadHandler(ctx({}));
    expect(res.output).toContain('无法读取');
  });
});

describe('infoReleaseMapUpdateHandler autoApply (Story 6.3 R3 Step 7a — Director 自动 authoring)', () => {
  beforeEach(() => {
    vi.mocked(onFieldEdited).mockClear();
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
  });

  it('DW-4：autoApply=true → 调 onFieldEdited（source=agent，projected map）→ 返 applied metadata（非 field_patch）', async () => {
    const res = await infoReleaseMapUpdateHandler(
      ctx({ autoApply: true, actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );

    // onFieldEdited 被调一次，第一参 projectDir，第二参 'info_release_map'，第三参 projected full map，
    // 第四参 options.source='agent'（Director 自动 authoring，非 'user'）。
    expect(onFieldEdited).toHaveBeenCalledTimes(1);
    const [pDir, field, data, options] = vi.mocked(onFieldEdited).mock.calls[0];
    expect(pDir).toBe('/proj');
    expect(field).toBe('info_release_map');
    expect((data as any).entries).toHaveLength(1);
    expect((data as any).entries[0]).toMatchObject({
      id: 'irm-scene5-reveal',
      sceneRef: 's_court',
    });
    expect((options as { source?: string }).source).toBe('agent');
    expect(typeof (options as { reason?: string }).reason).toBe('string');

    // 返 applied metadata（非 field_patch envelope——DW-4 绕开 PatchReview 直接落盘）。
    expect(res.metadata).toMatchObject({
      ok: true,
      applied: true,
      entryCount: 1,
    });
    expect(res.metadata?.type).toBeUndefined(); // 非 field_patch
    expect(res.output).toContain('已生效');
  });

  it('DW-4：autoApply 缺省 false → 不调 onFieldEdited，走 field_patch envelope（leader PatchReview 路径不变）', async () => {
    // leader / 工作台手 authoring 走 PatchReview（非 Director 自动），autoApply 缺省 false（6.1 既有行为 backward compat）。
    const res = await infoReleaseMapUpdateHandler(
      ctx({ actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );

    // onFieldEdited 不被调（field_patch envelope → UI patch-review → 后续 syncField 才调 onFieldEdited）。
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.action).toBe('set');
    expect((res.metadata?.data as any).entries).toHaveLength(1);
  });

  it('DW-4：autoApply=true on corrupt info_release_map → 拒绝（不调 onFieldEdited，不 overwrite）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: { entries: 'not-an-array', version: 0 },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await infoReleaseMapUpdateHandler(
      ctx({ autoApply: true, actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );

    // corrupt on-disk → 拒绝投影（不 overwrite real data via fresh-map projection）。
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('校验失败');
    warn.mockRestore();
  });

  it('DW-4 graceful：onFieldEdited 抛错（locked field / save fail）→ 不破 handler，返失败提示（Director 记 writeError）', async () => {
    // Director 落盘遇 locked field（用户锁 info_release_map 拒自动改）→ onFieldEdited throw → handler catch
    // 返失败提示（非 reject），Director 不破 chain（in-memory 链段照跑，仅落盘失败）。
    vi.mocked(onFieldEdited).mockImplementation(() => {
      throw new Error('Field info_release_map is locked and cannot be edited');
    });

    const res = await infoReleaseMapUpdateHandler(
      ctx({ autoApply: true, actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );

    expect(onFieldEdited).toHaveBeenCalledTimes(1); // 被调（但抛错）
    expect(res.metadata?.applied).toBeUndefined(); // 未 applied
    expect(res.output).toContain('自动生效失败');
    expect(res.output).toContain('locked');
  });
});

describe('infoReleaseHandlers Wave 1C — 规范锚点与 infoGapHook 双向同步', () => {
  beforeEach(() => {
    vi.mocked(onFieldEdited).mockReset();
    vi.mocked(onFieldEdited).mockReturnValue({ syncEvent: { id: 'evt' }, staleFields: [] } as any);
  });

  it('normalizes legacy episode:<id> to real scene node id when present, or chapter-plan:<id> when no scene exists (no fabricated episode: ref)', async () => {
    // No scenes -> chapter-plan:ep2 + canonical episodeId
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      episode_outlines: [{ id: 'ep2', index: 1, title: '第二章' }],
    } as any);
    const noSceneRes = await infoReleaseMapUpdateHandler(
      ctx({
        actions: [
          {
            op: 'add_entry',
            entry: { id: 'irm-no-scene', sceneRef: 'episode:ep2', reveal: ['幕后黑手是管家'] },
          },
        ],
      }),
    );
    const noSceneEntry = (noSceneRes.metadata?.data as any).entries[0];
    expect(noSceneEntry.sceneRef).toBe('chapter-plan:ep2');
    expect(noSceneEntry.episodeId).toBe('ep2');

    // Scene exists for ep2 -> resolves directly to s_study
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      episode_outlines: [{ id: 'ep2', index: 1, title: '第二章' }],
      scene_graph: {
        nodes: [
          {
            id: 's_study',
            episodeId: 'ep2',
            storyTime: 1,
            presentationOrder: { chapter: 1, pos: 0 },
            role: 'normal',
            lineTags: [],
          },
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
    } as any);
    const withSceneRes = await infoReleaseMapUpdateHandler(
      ctx({
        actions: [
          {
            op: 'add_entry',
            entry: { id: 'irm-with-scene', sceneRef: 'episode:ep2', withhold: ['真正的遗嘱位置'] },
          },
        ],
      }),
    );
    const withSceneEntry = (withSceneRes.metadata?.data as any).entries[0];
    expect(withSceneEntry.sceneRef).toBe('s_study');
    expect(withSceneEntry.episodeId).toBe('ep2');
    expect(withSceneRes.metadata?.syncedSceneIds).toEqual(['s_study']);
    expect(
      (withSceneRes.metadata?.sceneGraphPatch as any).data.nodes[0].craftBlueprint.infoGapHook,
    ).toEqual({ characterBlinds: '真正的遗嘱位置' });
  });

  it('autoApply syncs info_release_map into scene_graph.nodes[].craftBlueprint.infoGapHook and clears orphan on remove_entry', async () => {
    const baseGraph = {
      nodes: [
        {
          id: 's_court',
          episodeId: 'ep1',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: [],
          craftBlueprint: { infoGapHook: { readerKnows: '旧情报' } },
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 2,
      updatedBy: 'user',
    };

    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      scene_graph: baseGraph,
    } as any);
    const addRes = await infoReleaseMapUpdateHandler(
      ctx({ autoApply: true, actions: [{ op: 'add_entry', entry: FULL_ENTRY }] }),
    );
    expect(addRes.metadata?.syncedSceneIds).toEqual(['s_court']);
    const sgAddCall = vi.mocked(onFieldEdited).mock.calls.find((c) => c[1] === 'scene_graph');
    expect((sgAddCall?.[2] as any).nodes[0].craftBlueprint.infoGapHook).toEqual({
      readerKnows: '国王的密谋',
      characterBlinds: '主角的真实身份',
    });

    vi.mocked(onFieldEdited).mockClear();
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: { entries: [FULL_ENTRY], version: 1, updatedBy: 'agent' },
      scene_graph: {
        ...baseGraph,
        nodes: [
          {
            ...baseGraph.nodes[0],
            craftBlueprint: {
              infoGapHook: { readerKnows: '国王的密谋', characterBlinds: '主角的真实身份' },
            },
          },
        ],
      },
    } as any);
    const rmRes = await infoReleaseMapUpdateHandler(
      ctx({
        autoApply: true,
        actions: [{ op: 'remove_entry', entryId: FULL_ENTRY.id }],
      }),
    );
    expect(rmRes.metadata?.syncedSceneIds).toEqual(['s_court']);
    const sgRmCall = vi.mocked(onFieldEdited).mock.calls.find((c) => c[1] === 'scene_graph');
    expect((sgRmCall?.[2] as any).nodes[0].craftBlueprint).toBeUndefined();
  });

  it('respects episodeId filter and bounded horizon on legacy episode:<id> entries', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: {
        entries: [
          { id: 'legacy-ep1', sceneRef: 'episode:ep1', reveal: ['第一章秘密'] },
          { id: 'legacy-ep2', sceneRef: 'episode:ep2', reveal: ['第二章秘密'] },
        ],
        version: 1,
        updatedBy: 'user',
      },
    } as any);
    const filtered = await infoReleaseMapReadHandler(ctx({ episodeId: 'ep1' }));
    expect(filtered.metadata?.count).toBe(1);
    expect((filtered.metadata?.entries as any[])[0].id).toBe('legacy-ep1');

    const bounded = await infoReleaseMapReadHandler({
      ...ctx({}),
      readContext: {
        h: { kind: 'chapter-bounded', targetOrdinal: 0 },
        pov: { kind: 'author' },
        presentationOrder: { orderedEpisodeIds: ['ep1', 'ep2'] },
      } as any,
    });
    expect(bounded.metadata?.count).toBe(1);
    expect((bounded.metadata?.entries as any[])[0].id).toBe('legacy-ep1');
  });

  it('blocks remove_entry/update_entry targeting adult entry or adult text, skips untouched/adult scene sync, and records scene_graph in nativeChapterSourceMutation', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      info_release_map: {
        entries: [
          {
            id: 'irm-adult-txt',
            sceneRef: 's_general',
            episodeId: 'ep1',
            reveal: ['R18 NSFW explicit secret'],
          },
          {
            id: 'irm-adult-sc',
            sceneRef: 's_adult',
            reveal: ['hidden scene secret'],
          },
        ],
        version: 1,
        updatedBy: 'user',
      },
      scene_graph: {
        nodes: [
          {
            id: 's_general',
            episodeId: 'ep1',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'normal',
            lineTags: [],
          },
          {
            id: 's_adult',
            storyTime: 1,
            presentationOrder: { chapter: 1, pos: 0 },
            role: 'normal',
            lineTags: [],
            summary: '[ADULT_ONLY]secret[/ADULT_ONLY]',
          },
          {
            id: 's_untouched',
            episodeId: 'ep1',
            storyTime: 2,
            presentationOrder: { chapter: 0, pos: 1 },
            role: 'normal',
            lineTags: [],
            craftBlueprint: { infoGapHook: { readerKnows: '既有钩子' } },
          },
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
    } as any);

    const rmAdultText = await infoReleaseMapUpdateHandler(
      ctx({ actions: [{ op: 'remove_entry', entryId: 'irm-adult-txt' }] }),
    );
    expect((rmAdultText as { isError?: boolean }).isError).toBe(true);
    expect(rmAdultText.metadata?.reason).toBe('dual-track-isolated');

    const rmAdultScene = await infoReleaseMapUpdateHandler(
      ctx({ actions: [{ op: 'remove_entry', entryId: 'irm-adult-sc' }] }),
    );
    expect((rmAdultScene as { isError?: boolean }).isError).toBe(true);
    expect(rmAdultScene.metadata?.reason).toBe('dual-track-isolated');

    // Sync touches only s_general, never s_untouched or s_adult, and records scene_graph in mutation targets
    vi.mocked(onFieldEdited).mockClear();
    const okRes = await infoReleaseMapUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          { op: 'add_entry', entry: { id: 'irm-gen', sceneRef: 's_general', reveal: ['新线索'] } },
        ],
      }),
    );
    expect(okRes.metadata?.syncedSceneIds).toEqual(['s_general']);
    const targets = ((okRes.metadata?.nativeChapterSourceMutation as any)?.targets ?? []).map(
      (t: any) => t.field,
    );
    expect(targets).toContain('info_release_map');
    expect(targets).toContain('scene_graph');
  });
});
