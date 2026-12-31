import { createHash } from 'node:crypto';
vi.mock('../main/ipc/toolHandlers/authorReferenceRead', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/toolHandlers/authorReferenceRead')>()),
  authorReferenceRead: (_tool: string, read: unknown) => read,
}));
import { beforeEach, describe, expect, it, vi } from 'vitest';
const qualificationGate = vi.hoisted(() => ({
  wait: undefined as (() => Promise<void>) | undefined,
  calls: 0,
}));
vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  const bff = await import('../main/sync');
  const { readMockChapterProjectSource } = await import('./nativeChapterRawSourceMock');
  return {
    ...actual,
    assertNativeChapterSourceCurrent: async (projectDir: string) => {
      const result = await actual.assertNativeChapterSourceCurrent(projectDir);
      if (qualificationGate.wait && ++qualificationGate.calls === 2) await qualificationGate.wait();
      return result;
    },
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

vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'P' }, storyboard: { shots: [] } })),
  onFieldEdited: vi.fn(() => ({ syncEvent: { id: 'evt' }, staleFields: [] })),
}));

import { loadProject, onFieldEdited } from '../main/sync';
import {
  promiseLedgerUpdateHandler,
  queryPromiseHandler,
} from '../main/ipc/toolHandlers/promiseLedgerHandlers';

const ctx = (params: Record<string, unknown>, projectDir = '/proj') => ({
  params,
  projectDir,
  sessionId: 's1',
  abort: new AbortController().signal,
});

const ABSENT_DOC = { meta: { name: 'P' }, storyboard: { shots: [] } };
const FULL_PROMISE = {
  id: 'p-kings-justice',
  title: '国王的正义',
  summary: '读者会逐渐发现国王并非表面所示的明君。',
  category: 'setup_payoff',
};
const FULL_BEAT = {
  promiseId: 'p-kings-justice',
  sceneRef: 's_court',
  episodeId: 'ep1',
  kind: 'plant' as const,
  note: '本章只许发烫，不许发光。',
};

describe('promiseLedgerUpdateHandler', () => {
  it('grounded repair: cancellation during final qualification prevents writer entry', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    vi.mocked(onFieldEdited).mockClear();
    const controller = new AbortController();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      release = resolve;
    });
    qualificationGate.calls = 0;
    qualificationGate.wait = async () => {
      enter();
      await resumed;
    };
    try {
      const pending = promiseLedgerUpdateHandler({
        ...ctx({ autoApply: true, actions: [{ type: 'add_promise', promise: FULL_PROMISE }] }),
        abort: controller.signal,
      });
      await entered;
      expect(onFieldEdited).not.toHaveBeenCalled();
      controller.abort(new Error('cancel while qualification is pending'));
      release();
      const result = await pending;
      expect(result.metadata).toEqual({ ok: false });
      expect(result.metadata?.nativeChapterSourceMutationUncertain).toBeUndefined();
      expect(onFieldEdited).not.toHaveBeenCalled();
      expect(loadProject('/proj')).toEqual(ABSENT_DOC);
    } finally {
      release();
      qualificationGate.wait = undefined;
      qualificationGate.calls = 0;
    }
  });

  it('合法 add_promise（带 firstBeat）→ 投影 schema-valid → 产 field_patch metadata', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await promiseLedgerUpdateHandler(
      ctx({ actions: [{ type: 'add_promise', promise: FULL_PROMISE, firstBeat: FULL_BEAT }] }),
    );
    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.field).toBe('promise_registry');
    expect(res.metadata?.action).toBe('set');
    const data = res.metadata?.data as any;
    expect(data.promises).toHaveLength(1);
    expect(data.promises[0]).toMatchObject({ id: 'p-kings-justice', title: '国王的正义' });
    expect(data.beats).toHaveLength(1);
    expect(data.beats[0]).toMatchObject({
      id: 'p-kings-justice::s_court',
      promiseId: 'p-kings-justice',
      sceneRef: 's_court',
      kind: 'plant',
    });
  });

  it('absent promise_registry → 当空 registry 投影，产 field_patch', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const res = await promiseLedgerUpdateHandler(
      ctx({ actions: [{ type: 'add_promise', promise: FULL_PROMISE }] }),
    );
    expect(res.metadata?.type).toBe('field_patch');
    expect((res.metadata?.data as any).promises).toHaveLength(1);
    expect((res.metadata?.data as any).beats).toHaveLength(0);
  });

  it('corrupt promise_registry → 拒绝 update + 不产 field_patch', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      promise_registry: { promises: 'not-an-array', beats: [], version: 0 },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await promiseLedgerUpdateHandler(
      ctx({ actions: [{ type: 'add_promise', promise: FULL_PROMISE }] }),
    );
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('校验失败');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('loadProject 返 null → 拒绝 update（跨字段污染防护）', async () => {
    vi.mocked(loadProject).mockReturnValue(null);
    const res = await promiseLedgerUpdateHandler(
      ctx({ actions: [{ type: 'add_promise', promise: FULL_PROMISE }] }),
    );
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('无法读取');
  });

  it('拒绝非法 type 名与缺 summary 的 promise', async () => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    const badOp = await promiseLedgerUpdateHandler(
      ctx({ actions: [{ type: 'bogus_op', id: 'x' }] }),
    );
    expect(badOp.metadata).toBeUndefined();
    expect(badOp.output).toContain('操作格式无效');

    const noSummary = await promiseLedgerUpdateHandler(
      ctx({ actions: [{ type: 'add_promise', promise: { id: 'x', title: 'T' } }] }),
    );
    expect(noSummary.metadata).toBeUndefined();
    expect(noSummary.output).toContain('被拒');
  });

  it('add_beat 幂等与 remove_promise 级联删 beats；update_beat / remove_beat 混合投影', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      promise_registry: {
        promises: [
          { id: 'p1', title: 'P1', summary: 'S1' },
          { id: 'p2', title: 'P2', summary: 'S2' },
        ],
        beats: [
          { id: 'p1::s1', promiseId: 'p1', sceneRef: 's1', kind: 'plant' },
          { id: 'p2-b1', promiseId: 'p2', sceneRef: 's2', kind: 'plant' },
        ],
        version: 3,
        updatedBy: 'user',
      },
    } as any);
    const res = await promiseLedgerUpdateHandler(
      ctx({
        actions: [
          {
            type: 'add_beat',
            beat: { promiseId: 'p1', sceneRef: 's1', kind: 'advance', note: '推进' },
          },
          { type: 'remove_promise', promiseId: 'p2' },
        ],
      }),
    );
    const data = res.metadata?.data as any;
    expect(data.promises.map((p: any) => p.id)).toEqual(['p1']);
    expect(data.beats.find((b: any) => b.promiseId === 'p1')).toMatchObject({
      id: 'p1::s1',
      kind: 'advance',
      note: '推进',
    });
    expect(data.version).toBe(3);

    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      promise_registry: {
        promises: [{ id: 'p1', title: 'P1', summary: 'S1' }],
        beats: [
          { id: 'b1', promiseId: 'p1', sceneRef: 's1', kind: 'plant', note: '旧' },
          { id: 'b2', promiseId: 'p1', sceneRef: 's2', kind: 'advance' },
        ],
        version: 1,
      },
    } as any);
    const res2 = await promiseLedgerUpdateHandler(
      ctx({
        actions: [
          { type: 'update_beat', beatId: 'b1', patch: { note: '新指示' } },
          { type: 'remove_beat', beatId: 'b2' },
        ],
      }),
    );
    expect((res2.metadata?.data as any).beats).toEqual([
      expect.objectContaining({ id: 'b1', kind: 'plant', note: '新指示' }),
    ]);
  });
});

describe('queryPromiseHandler', () => {
  it('读全部与按 sceneId / episodeId filter，并处理空与 corrupt', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      promise_registry: {
        promises: [
          { id: 'p1', title: 'P1', summary: 'S1' },
          { id: 'p2', title: 'P2', summary: 'S2' },
        ],
        beats: [
          { id: 'b1', promiseId: 'p1', sceneRef: 's1', episodeId: 'ep1', kind: 'plant' },
          { id: 'b2', promiseId: 'p2', sceneRef: 's2', episodeId: 'ep2', kind: 'plant' },
        ],
        version: 1,
      },
    } as any);
    expect((await queryPromiseHandler(ctx({}))).metadata).toMatchObject({
      ok: true,
      promiseCount: 2,
      beatCount: 2,
    });
    const byScene = await queryPromiseHandler(ctx({ sceneId: 's2' }));
    expect((byScene.metadata as any).promises.map((p: any) => p.id)).toEqual(['p2']);
    const byEp = await queryPromiseHandler(ctx({ episodeId: 'ep2' }));
    expect((byEp.metadata as any).promises.map((p: any) => p.id)).toEqual(['p2']);
    const noMatch = await queryPromiseHandler(ctx({ sceneId: 'nope' }));
    expect(noMatch.metadata).toMatchObject({ ok: true, promiseCount: 0, beatCount: 0 });

    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    expect((await queryPromiseHandler(ctx({}))).output).toContain('空');

    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      promise_registry: { promises: 'bad', beats: [] },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await queryPromiseHandler(ctx({}))).output).toContain('无法读取');
    warn.mockRestore();

    vi.mocked(loadProject).mockReturnValue(null);
    expect((await queryPromiseHandler(ctx({}))).output).toContain('无法读取');
  });

  it('全龄轨 Fail-Closed 隔离一等 adult_only、畸形注释与成人 milestone 伏笔', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      episode_outlines: [
        { id: 'ep1', index: 0, title: '公开集' },
        { id: 'ep-r18', index: 1, title: '成人集', ratingScope: 'adult_only' },
      ],
      promise_registry: {
        promises: [
          { id: 'p-pub', title: '公开伏笔', summary: '正常线索' },
          { id: 'p-r18', title: '一等成人', summary: '正常描述', ratingScope: 'adult_only' },
          {
            id: 'p-bad-meta',
            title: '畸形注释',
            summary: '正常描述',
            notes: '<!-- closure-foreshadow-meta:{"ratingScope":',
          },
          {
            id: 'p-adult-ms',
            title: '成人里程碑',
            summary: '正常描述',
            milestones: [
              { id: 'ms-r18', track: 'manuscript_claimed', beat: 'plant', episodeId: 'ep-r18' },
            ],
          },
        ],
        beats: [],
      },
    } as any);
    const res = await queryPromiseHandler(ctx({}));
    expect((res.metadata as any).promises.map((p: any) => p.id)).toEqual(['p-pub']);
  });
});

describe('promiseLedgerUpdateHandler autoApply, milestones & lockedFields', () => {
  beforeEach(() => {
    vi.mocked(onFieldEdited).mockClear();
    vi.mocked(onFieldEdited).mockImplementation(
      () => ({ syncEvent: { id: 'evt' }, staleFields: [] }) as any,
    );
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
  });

  it('compact_budgeted 路径：autoApply=true 落盘统一 manuscript_claimed milestones 且不走 field_patch', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      episode_outlines: [{ id: 'ep1', index: 0, title: '第一章' }],
    } as any);
    const res = await promiseLedgerUpdateHandler(
      ctx({
        autoApply: true,
        actions: [{ type: 'add_promise', promise: FULL_PROMISE, firstBeat: FULL_BEAT }],
      }),
    );
    expect(onFieldEdited).toHaveBeenCalledTimes(1);
    const [pDir, field, data, options] = vi.mocked(onFieldEdited).mock.calls[0]!;
    expect(pDir).toBe('/proj');
    expect(field).toBe('promise_registry');
    expect((options as { source?: string }).source).toBe('agent');
    expect((data as any).promises[0].milestones).toEqual([
      expect.objectContaining({
        id: 'p-kings-justice::s_court',
        track: 'manuscript_claimed',
        beat: 'plant',
        episodeId: 'ep1',
        sceneId: 's_court',
        chapterIndex: 0,
      }),
    ]);
    expect(res.metadata).toMatchObject({ ok: true, applied: true, promiseCount: 1, beatCount: 1 });
    expect(res.metadata?.type).toBeUndefined();
  });

  it('full_5axis 路径：autoApply=true + occurrences + fulfilledPromises 真实落盘 manuscript_claimed milestones（不丢弃）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      episode_outlines: [{ id: 'ep7', index: 6, title: '第七章' }],
      promise_registry: {
        promises: [
          {
            id: 'p-grounded',
            title: '虎符兑现',
            summary: '半枚虎符在第七章亮出兑现。',
            status: 'open',
            statusOrigin: 'initial',
          },
          {
            id: 'p-manual-lock',
            title: '作者手动锁止',
            summary: 'autoFulfill=false 时不得自动完结。',
            status: 'open',
            autoFulfill: false,
          },
          {
            id: 'p-ungrounded',
            title: '无引文兑现',
            summary: '缺少 payoff beat grounding 时不得完结。',
            status: 'open',
          },
        ],
        beats: [
          {
            id: 'b-locked-payoff',
            promiseId: 'p-manual-lock',
            sceneRef: 's7',
            episodeId: 'ep7',
            kind: 'payoff',
            grounding: '锁定。',
          },
          {
            id: 'b-ungrounded-payoff',
            promiseId: 'p-ungrounded',
            sceneRef: 's7',
            episodeId: 'ep7',
            kind: 'payoff',
          },
        ],
        version: 1,
      },
    } as any);

    const res = await promiseLedgerUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          {
            type: 'add_beat',
            beat: {
              id: 'b-grounded-payoff',
              promiseId: 'p-grounded',
              sceneRef: 's7',
              episodeId: 'ep7',
              kind: 'payoff',
              grounding: '他从袖中取出半枚虎符按在案上。',
            },
          },
        ],
        occurrences: [
          {
            id: 'occ:p-grounded:ep7:b-grounded-payoff',
            promiseId: 'p-grounded',
            kind: 'payoff',
            episodeId: 'ep7',
            sceneRef: 's7',
            grounding: '他从袖中取出半枚虎符按在案上。',
            note: '虎符亮出兑现',
          },
        ],
        fulfilledPromises: [
          {
            promiseId: 'p-grounded',
            status: 'fulfilled',
            resolvedChapter: 'ep7',
            payoffBeatId: 'b-grounded-payoff',
          },
          {
            promiseId: 'p-manual-lock',
            status: 'fulfilled',
            resolvedChapter: 'ep7',
            payoffBeatId: 'b-locked-payoff',
          },
          {
            promiseId: 'p-ungrounded',
            status: 'fulfilled',
            resolvedChapter: 'ep7',
            payoffBeatId: 'b-ungrounded-payoff',
          },
        ],
      }),
    );

    expect(res.metadata?.applied).toBe(true);
    const saved = vi.mocked(onFieldEdited).mock.calls[0]![2] as any;
    const grounded = saved.promises.find((p: any) => p.id === 'p-grounded');
    expect(grounded).toMatchObject({
      status: 'fulfilled',
      paused: false,
      resolvedChapter: 'ep7',
      statusOrigin: 'legacy-unknown',
    });
    expect(grounded.milestones).toHaveLength(1);
    expect(grounded.milestones[0]).toMatchObject({
      track: 'manuscript_claimed',
      beat: 'payoff',
      episodeId: 'ep7',
      sceneId: 's7',
      chapterIndex: 6,
      summary: '虎符亮出兑现',
    });
    expect(saved.promises.find((p: any) => p.id === 'p-manual-lock')?.status).toBe('open');
    expect(saved.promises.find((p: any) => p.id === 'p-ungrounded')?.status).toBe('open');
  });

  it('PromiseEntry.lockedFields 保护：autoApply 不得覆写作者锁定的 title/status/resolvedChapter/milestones', async () => {
    const lockedMilestone = {
      id: 'ms-author-locked',
      track: 'planned' as const,
      beat: 'plant' as const,
      episodeId: 'ep1',
    };
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      promise_registry: {
        promises: [
          {
            id: 'p-locked',
            title: '作者锁定标题',
            summary: '作者锁定摘要',
            status: 'open',
            statusOrigin: 'author',
            lockedFields: ['title', 'status', 'milestones'],
            milestones: [lockedMilestone],
          },
        ],
        beats: [],
        version: 1,
      },
    } as any);

    const res = await promiseLedgerUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          {
            type: 'add_promise',
            promise: { id: 'p-locked', title: 'AI 篡改标题', summary: 'AI 更新摘要' },
          },
          {
            type: 'add_beat',
            beat: {
              id: 'b-ai-payoff',
              promiseId: 'p-locked',
              sceneRef: 's9',
              episodeId: 'ep9',
              kind: 'payoff',
              grounding: 'AI 宣称已回收。',
            },
          },
        ],
        occurrences: [
          {
            id: 'occ-ai',
            promiseId: 'p-locked',
            kind: 'payoff',
            episodeId: 'ep9',
            sceneRef: 's9',
            grounding: 'AI 宣称已回收。',
          },
        ],
        fulfilledPromises: [
          {
            promiseId: 'p-locked',
            status: 'fulfilled',
            resolvedChapter: 'ep9',
            payoffBeatId: 'b-ai-payoff',
          },
        ],
      }),
    );

    expect(res.metadata?.applied).toBe(true);
    const saved = vi.mocked(onFieldEdited).mock.calls[0]![2] as any;
    const locked = saved.promises.find((p: any) => p.id === 'p-locked');
    expect(locked.title).toBe('作者锁定标题');
    expect(locked.summary).toBe('AI 更新摘要');
    expect(locked.status).toBe('open');
    expect(locked.resolvedChapter).toBeUndefined();
    expect(locked.milestones).toEqual([lockedMilestone]);
  });

  it('corrupt 拒绝与 onFieldEdited 抛错 graceful 返回', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      promise_registry: { promises: 'bad', beats: [] },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = await promiseLedgerUpdateHandler(
      ctx({ autoApply: true, actions: [{ type: 'add_promise', promise: FULL_PROMISE }] }),
    );
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(bad.output).toContain('校验失败');
    warn.mockRestore();

    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    vi.mocked(onFieldEdited).mockImplementation(() => {
      throw new Error('Field promise_registry is locked and cannot be edited');
    });
    const lockedErr = await promiseLedgerUpdateHandler(
      ctx({ autoApply: true, actions: [{ type: 'add_promise', promise: FULL_PROMISE }] }),
    );
    expect(lockedErr.metadata?.applied).toBeUndefined();
    expect(lockedErr.output).toContain('locked');
  });
});

it('author CAS cannot escape native execution through a field patch', async () => {
  vi.mocked(onFieldEdited).mockClear();
  const result = await promiseLedgerUpdateHandler(
    ctx({
      actions: [
        {
          type: 'set_arrangement',
          arrangementId: 'a',
          expected: null,
          next: { id: 'a', promiseId: 'p', episodeId: 'e', kind: 'plant' },
        },
      ],
    }),
  );
  expect(result.metadata).toEqual({ ok: false, reason: 'native-effect-required' });
  expect(onFieldEdited).not.toHaveBeenCalled();
});
