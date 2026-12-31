import { createHash } from 'node:crypto';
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

// Story 5.2 EmotionCurve tool handlers（mirror infoReleaseHandlers.test.ts）。
// Locks the creative-field write pattern (bounded action → autoApply dual-mode / field_patch envelope)。
// emotion_curve 是目标轨 creative field（Director per-scene 前向产），区别于 info_release_map：
// - emotionPoint 用 refId（非 id）作识别键；emotion_curve 无 in-data version/updatedBy（field_metadata 管 sync version）。
// - emotionCurveSchema.unit required（无 default）—— absent 时 fresh curve 显式 unit:'scene'（D-5.1-1）。

// loadProject / onFieldEdited 动态 import（handler 内）；top-level mock，per-test vi.mocked 控制。
// Default loadProject = valid project doc 无 emotion_curve 字段（absent -> fresh empty curve 是正确基底）。
vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'P' }, storyboard: { shots: [] } })),
  onFieldEdited: vi.fn(() => ({ syncEvent: { id: 'evt' }, staleFields: [] })),
}));

import { loadProject, onFieldEdited } from '../main/sync';
import {
  emotionCurveReadHandler,
  emotionCurveUpdateHandler,
  pacingCurveReadHandler,
} from '../main/ipc/toolHandlers/emotionCurveHandlers';
import {
  sanitizeEmotionCurvePointForWrite,
  sanitizeEmotionCurvePointsForRead,
} from '../main/ipc/toolHandlers/emotionCurveSanitizer';

const ctx = (params: Record<string, unknown>, projectDir = '/proj') => ({
  params,
  projectDir,
  sessionId: 's1',
  abort: new AbortController().signal,
});

const ABSENT_DOC = { meta: { name: 'P' }, storyboard: { shots: [] } };

const FULL_POINT = {
  refId: 's_court',
  sceneMood: '压抑',
  characters: [
    {
      characterId: 'char_main',
      emotion: '恐惧',
      emotionEnd: '决心',
      vad: { v: -0.7, a: 0.8, d: -0.3 },
    },
  ],
};

describe('emotionCurveUpdateHandler (Story 5.2，non-autoApply field_patch 路径)', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    vi.mocked(onFieldEdited).mockClear();
  });

  it('合法 add_point → 投影 schema-valid → 产 field_patch metadata', async () => {
    const res = await emotionCurveUpdateHandler(
      ctx({ actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );

    expect(res.metadata).toBeDefined();
    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.field).toBe('emotion_curve');
    expect(res.metadata?.action).toBe('set');
    const data = res.metadata?.data as any;
    expect(data.points).toHaveLength(1);
    expect(data.points[0]).toMatchObject({ refId: 's_court', sceneMood: '压抑' });
    expect(data.unit).toBe('scene'); // absent → fresh curve unit:scene（D-5.1-1）
  });

  it('absent emotion_curve（项目无该字段）→ 当空 curve 投影（fresh unit:scene 基底），产 field_patch', async () => {
    const res = await emotionCurveUpdateHandler(
      ctx({ actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );
    expect(res.metadata?.type).toBe('field_patch');
    expect((res.metadata?.data as any).points).toHaveLength(1);
  });

  it('corrupt emotion_curve（字段存在但 schema-invalid）→ 拒绝 update + 不产 field_patch', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      emotion_curve: { points: 'not-an-array' },
    } as any);
    const res = await emotionCurveUpdateHandler(
      ctx({ actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );
    expect(res.metadata?.type).toBeUndefined(); // 非 field_patch
    expect(res.output).toContain('被拒');
  });

  it('loadProject 返 null（整文档 corrupt/missing）→ 拒绝 update（跨字段污染防护）', async () => {
    vi.mocked(loadProject).mockReturnValue(null);
    const res = await emotionCurveUpdateHandler(
      ctx({ actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );
    expect(res.metadata?.type).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('无法读取');
  });

  it('add_point：refId 已存在 → 覆盖（幂等）；update_point 既有覆盖 + 新 refId 追加', async () => {
    const existing = {
      ...ABSENT_DOC,
      emotion_curve: {
        unit: 'scene',
        points: [
          {
            refId: 's_court',
            sceneMood: '旧氛围',
            characters: [{ characterId: 'char_main', emotion: '焦虑' }],
          },
        ],
      },
    };
    vi.mocked(loadProject).mockReturnValue(existing as any);
    const res = await emotionCurveUpdateHandler(
      ctx({
        actions: [
          { op: 'update_point', point: FULL_POINT }, // 既有 s_court 覆盖
          {
            op: 'add_point',
            point: { refId: 's_new', characters: [{ characterId: 'char_main', emotion: '愤怒' }] },
          }, // 新追加
        ],
      }),
    );
    expect(res.metadata?.type).toBe('field_patch');
    const data = res.metadata?.data as any;
    expect(data.points).toHaveLength(2);
    const court = data.points.find((p: any) => p.refId === 's_court');
    expect(court.sceneMood).toBe('压抑'); // 覆盖为 FULL_POINT
    expect(data.points.find((p: any) => p.refId === 's_new')).toBeDefined();
  });

  it('remove_point：存在 → 删；不存在 → 幂等跳过', async () => {
    const existing = {
      ...ABSENT_DOC,
      emotion_curve: {
        unit: 'scene',
        points: [
          { refId: 's_court', characters: [{ characterId: 'c1', emotion: '恐惧' }] },
          { refId: 's_other', characters: [{ characterId: 'c1', emotion: '愤怒' }] },
        ],
      },
    };
    vi.mocked(loadProject).mockReturnValue(existing as any);
    const res = await emotionCurveUpdateHandler(
      ctx({
        actions: [
          { op: 'remove_point', refId: 's_court' },
          { op: 'remove_point', refId: '不存在' },
        ],
      }),
    );
    const data = res.metadata?.data as any;
    expect(data.points).toHaveLength(1);
    expect(data.points[0].refId).toBe('s_other');
  });

  it('非法 action shape（缺 point / 缺 refId）→ surfaced 非 persist', async () => {
    const res = await emotionCurveUpdateHandler(ctx({ actions: [{ op: 'add_point' }] })); // 缺 point
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('操作格式无效');
  });
});

describe('emotionCurveReadHandler (Story 5.2)', () => {
  it('读 emotion_curve.points（无 filter）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      emotion_curve: {
        unit: 'scene',
        points: [
          { refId: 's1', characters: [{ characterId: 'c1', emotion: '恐惧' }] },
          { refId: 's2', characters: [{ characterId: 'c1', emotion: '愤怒' }] },
        ],
      },
    } as any);
    const res = await emotionCurveReadHandler(ctx({}));
    expect(res.metadata?.count).toBe(2);
    expect(res.metadata?.points as any[]).toHaveLength(2);
  });

  it('按 sceneId（refId）filter', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      emotion_curve: {
        unit: 'scene',
        points: [
          { refId: 's1', characters: [{ characterId: 'c1', emotion: '恐惧' }] },
          { refId: 's2', characters: [{ characterId: 'c1', emotion: '愤怒' }] },
        ],
      },
    } as any);
    const res = await emotionCurveReadHandler(ctx({ sceneId: 's1' }));
    expect(res.metadata?.count).toBe(1);
    expect((res.metadata?.points as any[])[0].refId).toBe('s1');
  });

  it('absent emotion_curve → 空 points（additive）', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await emotionCurveReadHandler(ctx({}));
    expect(res.metadata?.count).toBe(0);
    expect(res.output).toContain('为空');
  });

  it('loadProject 返 null → 友好不可读提示（永不抛）', async () => {
    vi.mocked(loadProject).mockReturnValue(null);
    const res = await emotionCurveReadHandler(ctx({}));
    expect(res.output).toContain('无法读取');
  });
});

// Story 5.2 DW-4：Director 自动 authoring autoApply 落盘路径（mirror infoReleaseMapUpdateHandler autoApply）。
// Director 传 autoApply:true → handler 直接 onFieldEdited(source:'agent') 落盘 emotion_curve（不经 PatchReview）。
describe('emotionCurveUpdateHandler autoApply (Story 5.2 — Director 自动 authoring)', () => {
  beforeEach(() => {
    vi.mocked(onFieldEdited).mockClear();
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
  });

  it('DW-4：autoApply=true → 调 onFieldEdited（source=agent，projected curve）→ 返 applied metadata（非 field_patch）', async () => {
    const res = await emotionCurveUpdateHandler(
      ctx({ autoApply: true, actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );

    expect(onFieldEdited).toHaveBeenCalledTimes(1);
    const [pDir, field, data, options] = vi.mocked(onFieldEdited).mock.calls[0];
    expect(pDir).toBe('/proj');
    expect(field).toBe('emotion_curve');
    expect((data as any).points).toHaveLength(1);
    expect((data as any).points[0]).toMatchObject({ refId: 's_court' });
    expect((options as { source?: string }).source).toBe('agent');
    expect(typeof (options as { reason?: string }).reason).toBe('string');

    expect(res.metadata).toMatchObject({ ok: true, applied: true, pointCount: 1 });
    expect(res.metadata?.type).toBeUndefined(); // 非 field_patch
    expect(res.output).toContain('已生效');
  });

  it('DW-4：autoApply 缺省 false → 不调 onFieldEdited，走 field_patch envelope（leader PatchReview 路径）', async () => {
    const res = await emotionCurveUpdateHandler(
      ctx({ actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.action).toBe('set');
    expect((res.metadata?.data as any).points).toHaveLength(1);
  });

  it('DW-4：autoApply=true on corrupt emotion_curve → 拒绝（不调 onFieldEdited，不 overwrite）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      emotion_curve: { points: 'not-an-array' },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await emotionCurveUpdateHandler(
      ctx({ autoApply: true, actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(res.output).toContain('被拒');
    warn.mockRestore();
  });

  it('DW-4 graceful：onFieldEdited 抛错（locked field / save fail）→ 不破 handler，返失败提示', async () => {
    vi.mocked(onFieldEdited).mockImplementation(() => {
      throw new Error('Field emotion_curve is locked and cannot be edited');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await emotionCurveUpdateHandler(
      ctx({ autoApply: true, actions: [{ op: 'add_point', point: FULL_POINT }] }),
    );
    expect(onFieldEdited).toHaveBeenCalledTimes(1);
    expect(res.metadata?.applied).toBeUndefined();
    expect(res.output).toContain('自动生效失败');
    expect(res.output).toContain('locked');
    warn.mockRestore();
  });
});

describe('emotionCurveHandlers Wave 1B 三轨字段双轨脱敏与 POV 剥离', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    vi.mocked(onFieldEdited).mockClear();
  });

  const AUTHORIAL_POINT = {
    ...FULL_POINT,
    plotSignificance: 'turning_point' as const,
    authorPulse: 'obsessed' as const,
    authorImpulseNote: '此处留足战后余韵再收束',
    dualClimaxInChapterMode: 'split_beats' as const,
    expandWordBudget: true,
  };

  it('allows valid three-track authorial fields in suggest mode and blocks adult signal in authorImpulseNote', async () => {
    const ok = await emotionCurveUpdateHandler(
      ctx({ actions: [{ op: 'add_point', point: AUTHORIAL_POINT }] }),
    );
    expect(ok.metadata?.type).toBe('field_patch');
    const saved = (ok.metadata?.data as any).points[0];
    expect(saved.plotSignificance).toBe('turning_point');
    expect(saved.authorPulse).toBe('obsessed');
    expect(saved.authorImpulseNote).toBe('此处留足战后余韵再收束');
    expect(saved.dualClimaxInChapterMode).toBe('split_beats');
    expect(saved.expandWordBudget).toBe(true);

    const blocked = await emotionCurveUpdateHandler(
      ctx({
        actions: [
          {
            op: 'add_point',
            point: { ...AUTHORIAL_POINT, authorImpulseNote: 'R18 NSFW explicit cue' },
          },
        ],
      }),
    );
    expect((blocked as { isError?: boolean }).isError).toBe(true);
    expect(blocked.metadata?.ok).toBe(false);
    expect(blocked.metadata?.applied).toBe(false);
    expect(blocked.metadata?.reason).toBe('dual-track-isolated');
  });

  it('prunes restricted blocks via sanitizeEmotionCurvePointForWrite when !allowAdult', () => {
    const sanitized = sanitizeEmotionCurvePointForWrite(
      {
        ...AUTHORIAL_POINT,
        authorImpulseNote: '正常备忘 [ADULT_ONLY]秘密段[/ADULT_ONLY]',
      } as any,
      false,
    );
    expect(sanitized.authorImpulseNote).toBe('正常备忘');
    expect(sanitized.authorPulse).toBe('obsessed');
    expect(sanitized.expandWordBudget).toBe(true);
  });

  it('strips all 5 author god-view fields for reader/character POV while keeping strict author-plan-scope-required on emotionCurveReadHandler', async () => {
    for (const povKind of ['reader', 'character'] as const) {
      const stripped = sanitizeEmotionCurvePointsForRead([AUTHORIAL_POINT as any], {
        allowAdult: true,
        povKind,
      });
      expect(stripped[0].refId).toBe('s_court');
      expect(stripped[0].sceneMood).toBe('压抑');
      expect(stripped[0].plotSignificance).toBeUndefined();
      expect(stripped[0].authorPulse).toBeUndefined();
      expect(stripped[0].authorImpulseNote).toBeUndefined();
      expect(stripped[0].dualClimaxInChapterMode).toBeUndefined();
      expect(stripped[0].expandWordBudget).toBeUndefined();
    }

    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      emotion_curve: { unit: 'scene', points: [AUTHORIAL_POINT] },
    } as any);
    const readRes = await emotionCurveReadHandler({
      ...ctx({}),
      readContext: { h: { kind: 'unbounded' }, pov: { kind: 'reader' } } as any,
    });
    expect(readRes.metadata).toMatchObject({ ok: false, reason: 'author-plan-scope-required' });
  });

  it('resolves mixed scene + episode + chapter points under unit:scene without blanking byChapter or dropping chapter points under chapter-bounded horizon', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      episode_outlines: [
        { id: 'ep1', index: 0, title: '第一章' },
        { id: 'ep2', index: 1, title: '第二章' },
        { id: 'ep3', index: 2, title: '第三章' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 's_ep1',
            episodeId: 'ep1',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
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
      emotion_curve: {
        unit: 'scene',
        points: [
          { refId: 's_ep1', sceneMood: '开篇', author_pulse: 'fond', characters: [] },
          { refId: 'ep2', sceneMood: '转折', authorPulse: 'obsessed', characters: [] },
          { refId: 'ep3', sceneMood: '未来剧透', authorPulse: 'craft', characters: [] },
        ],
      },
      pacing_curve: {
        unit: 'scene',
        points: [
          { refId: 's_ep1', intensity: 4 },
          { refId: 'ep2', intensity: 8 },
          { refId: 'ep3', intensity: 10 },
        ],
        risks: [],
      },
    } as any);

    const boundedCtx = {
      h: { kind: 'chapter-bounded', targetOrdinal: 1 },
      pov: { kind: 'author' },
      presentationOrder: { orderedEpisodeIds: ['ep1', 'ep2', 'ep3'] },
    } as any;

    const emoRes = await emotionCurveReadHandler({ ...ctx({}), readContext: boundedCtx });
    expect(emoRes.metadata?.count).toBe(2);
    expect(emoRes.metadata?.resolvedChapterCount).toBe(2);
    const emoPoints = emoRes.metadata?.points as any[];
    expect(emoPoints.map((p) => p.refId)).toEqual(['s_ep1', 'ep2']);
    expect(emoPoints[0].authorPulse).toBe('fond'); // legacy snake_case double-read preserved

    const pacingRes = await pacingCurveReadHandler({ ...ctx({}), readContext: boundedCtx });
    expect(pacingRes.metadata?.count).toBe(2);
    expect(pacingRes.metadata?.resolvedChapterCount).toBe(2);
    expect((pacingRes.metadata?.curve as any).points.map((p: any) => p.refId)).toEqual([
      's_ep1',
      'ep2',
    ]);
  });

  it('blocks update_point targeting an adult episode via chapter alias (ch-2 / 第2章 / 2)', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      episode_outlines: [
        { id: 'ep1', index: 0, title: '第一章' },
        { id: 'ep2_adult', index: 1, title: '第二章' },
      ],
      novel: {
        chapters: [
          { id: 'ch1', title: '第一章', sort_order: 1, episodeRefs: ['ep1'], sections: [] },
          {
            id: 'ch2',
            title: '第二章',
            sort_order: 2,
            episodeRefs: ['ep2_adult'],
            chapter_kind: 'interlude',
            distribution_mode: 'internal_unlocked',
            sections: [],
          },
        ],
      },
      emotion_curve: { unit: 'chapter', points: [] },
    } as any);

    for (const refId of ['ch-2', '第2章', '2']) {
      const blocked = await emotionCurveUpdateHandler(
        ctx({
          actions: [{ op: 'add_point', point: { refId, sceneMood: '紧张', characters: [] } }],
        }),
      );
      expect((blocked as { isError?: boolean }).isError).toBe(true);
      expect(blocked.metadata?.reason).toBe('dual-track-isolated');
    }
  });
});
