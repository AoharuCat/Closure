import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildNativeReadContext,
  chapterReadEligibility,
  nativeReadContextSchema,
  narrowReadContext,
  orderedEpisodeWitness,
  readContextSelectionSchema,
  storyTimeCeiling,
  type NativeReadContext,
  type ReadContextSelection,
} from '../src';

// ─────────────────────────────────────────────────────────────────────────────
// 2026-10-22 read-context（backend macro Task4 Q1/Q12/CR6）：typed request-local
// 阅读上下文契约的纯函数面。设计见 research/backend-read-context-20261022/design.md §1：
// witness 保留 gap/reorder、H 闸纯序位（倒叙：H 序位在 target 后不因 T 早而合格）、
// target 预编辑基底仅 author、whole-book 恒 plan-mode、narrow 只收窄、构建点深冻结。
// ─────────────────────────────────────────────────────────────────────────────

/** 确定性测试 hash（sha256 over canonical JSON——与 reference impl nativeSourceHash 同形，64 hex）。 */
function testHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

// 集纲刻意 gap（index 0/5/10）+ 数组顺序打乱（ep-c 在前）——canonical 序 = index 序，非数组序。
const OUTLINES = [
  { id: 'ep-c', index: 10 },
  { id: 'ep-a', index: 0 },
  { id: 'ep-b', index: 5 },
];
// novel.chapters：sort_order = 完整集纲排序后的 0-based 序位（dense ordinal ≠ raw index）。
const CHAPTERS = [
  { id: 'ch-a', sort_order: 0 },
  { id: 'ch-b', sort_order: 1 },
  { id: 'ch-c', sort_order: 2 },
];

const AUTHOR_SELECTION: ReadContextSelection = {
  version: 1,
  hBoundary: 'target-chapter',
  pov: 'author',
};

function build(
  selection: ReadContextSelection,
  over: Partial<Parameters<typeof buildNativeReadContext>[0]> = {},
) {
  return buildNativeReadContext({
    selection,
    projectPath: '/proj/alpha',
    sessionId: 's1',
    workId: 'w1',
    originalRequestId: 'req-1',
    targetEpisodeId: 'ep-b',
    episodeOutlines: OUTLINES,
    novelChapters: CHAPTERS,
    characterCardIds: ['asset-A', 'asset-B'],
    characterSubjects: [
      { cardId: 'asset-A', subjectId: 'world-A' },
      { cardId: 'asset-B', subjectId: 'world-B' },
    ],
    storyTimeEndByEpisode: [],
    provenance: {
      source: 'workbench-answer',
      questionEntryId: 'q1',
      answerEntryId: 'a1',
      grantedAtMs: 1,
    },
    hash: testHash,
    ...over,
  });
}

describe('Graph whole-work target before the first episode', () => {
  const graphOriginal = {
    source: 'character-graph',
    conversationId: '11',
    actionEntryId: '22',
  } as const;
  const wholeWork = { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' } as const;

  it('preserves real work/original/order identity without inventing an episode, ordinal or clock', () => {
    const result = build(wholeWork, {
      targetEpisodeId: undefined,
      episodeOutlines: [],
      novelChapters: [],
      provenance: graphOriginal,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.context.target).toEqual({});
    expect(result.context.presentationOrder).toEqual({
      orderedEpisodeIds: [],
      witnessSha256: testHash([]),
    });
    expect(result.context.h).toEqual({ kind: 'whole-book-author-plan' });
    expect(result.context.t).toEqual({ kind: 'unknown', reason: 'author-story-time-unspecified' });
    expect(result.context.pov).toEqual({ kind: 'author' });
    expect(result.context.provenance).toEqual(graphOriginal);
    expect(result.context.workId).toBe('w1');
    expect(nativeReadContextSchema.parse(result.context)).toEqual(result.context);
    expect(Object.isFrozen(result.context.target)).toBe(true);
  });

  it.each([
    { source: 'native-question', questionEntryId: '11', answerEntryId: '22' },
    { source: 'manual-chapter', manualActionId: 'manual' },
    { source: 'workbench-answer', questionEntryId: 'q', answerEntryId: 'a', grantedAtMs: 1 },
  ] as const)('retains the actual episode requirement for $source', (provenance) => {
    expect(
      build(wholeWork, { targetEpisodeId: undefined, episodeOutlines: [], provenance }),
    ).toEqual({ ok: false, reason: 'unknown-episode' });
  });

  it('does not admit a missing Graph target into chapter-bounded or non-author scopes', () => {
    expect(
      build(AUTHOR_SELECTION, { targetEpisodeId: undefined, provenance: graphOriginal }),
    ).toEqual({ ok: false, reason: 'unknown-episode' });
    const result = build(wholeWork, {
      targetEpisodeId: undefined,
      episodeOutlines: [],
      provenance: graphOriginal,
    });
    if (!result.ok) throw new Error(result.reason);
    for (const override of [
      { h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false } },
      { pov: { kind: 'reader' } },
      { pov: { kind: 'character', subjectId: 'world-A' } },
      { target: { chapterId: 'chapter' } },
      { target: { targetOrdinal: 0 } },
      { provenance: { source: 'native-question', questionEntryId: '11', answerEntryId: '22' } },
      { provenance: { source: 'manual-chapter', manualActionId: 'manual' } },
    ])
      expect(nativeReadContextSchema.safeParse({ ...result.context, ...override }).success).toBe(
        false,
      );
  });
});

describe('orderedEpisodeWitness — gap/reorder 保留', () => {
  it('gap 集纲按 index 排序（非数组序）：ep-a, ep-b, ep-c；hash 为 id 序列指纹', () => {
    const witness = orderedEpisodeWitness(OUTLINES, testHash);
    expect(witness).toBeDefined();
    expect(witness!.orderedEpisodeIds).toEqual(['ep-a', 'ep-b', 'ep-c']);
    expect(witness!.witnessSha256).toBe(testHash(['ep-a', 'ep-b', 'ep-c']));
  });

  it('顺序变化 → witness hash 变化（漂移可检）', () => {
    const reordered = [
      { id: 'ep-c', index: 10 },
      { id: 'ep-b', index: 5 },
      { id: 'ep-a', index: 0 },
    ];
    // 同 index 集 → canonical 序相同 → hash 相同（数组序不影响 canonical 序）。
    expect(orderedEpisodeWitness(reordered, testHash)!.witnessSha256).toBe(
      orderedEpisodeWitness(OUTLINES, testHash)!.witnessSha256,
    );
    // 真顺序变化（ep-a 与 ep-b 的 index 互换）→ canonical id 序列变化 → hash 变化。
    const drifted = [
      { id: 'ep-a', index: 5 },
      { id: 'ep-b', index: 0 },
      { id: 'ep-c', index: 10 },
    ];
    expect(orderedEpisodeWitness(drifted, testHash)!.orderedEpisodeIds).toEqual([
      'ep-b',
      'ep-a',
      'ep-c',
    ]);
    expect(orderedEpisodeWitness(drifted, testHash)!.witnessSha256).not.toBe(
      orderedEpisodeWitness(OUTLINES, testHash)!.witnessSha256,
    );
  });

  it('畸形集纲（重复 id / 重复 index / 坏条 / 非数组）→ undefined（不猜顺序）', () => {
    expect(
      orderedEpisodeWitness(
        [
          { id: 'x', index: 0 },
          { id: 'x', index: 1 },
        ],
        testHash,
      ),
    ).toBeUndefined();
    expect(
      orderedEpisodeWitness(
        [
          { id: 'x', index: 0 },
          { id: 'y', index: 0 },
        ],
        testHash,
      ),
    ).toBeUndefined();
    expect(orderedEpisodeWitness([{ id: 'x', index: -1 }], testHash)).toBeUndefined();
    expect(orderedEpisodeWitness('nope', testHash)).toBeUndefined();
  });
});

describe('buildNativeReadContext — membership + 冻结形状', () => {
  it('target-chapter：target 序位/章映射/h/pov/t/provenance 齐备，schema 往返存活', () => {
    const result = build(
      { ...AUTHOR_SELECTION, storyTime: 12 },
      {
        storyTimeEndByEpisode: [{ episodeId: 'ep-a', storyTimeEnd: 999 }],
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ctx = result.context;
    expect(ctx.target).toEqual({ episodeId: 'ep-b', chapterId: 'ch-b', targetOrdinal: 1 });
    expect(ctx.presentationOrder.orderedEpisodeIds).toEqual(['ep-a', 'ep-b', 'ep-c']);
    expect(ctx.h).toEqual({
      kind: 'chapter-bounded',
      targetOrdinal: 1,
      includeTargetPreEdit: true,
    });
    expect(ctx.t).toEqual({ kind: 'ordinal-bound', ceiling: 12 }); // 仅 prior（ep-a）；target 窗不计入
    expect(ctx.pov).toEqual({ kind: 'author' });
    // transport 边界复核：完整对象（含 64-hex 指纹）schema parse 存活。
    expect(() => nativeReadContextSchema.parse(ctx)).not.toThrow();
  });

  it('contextSha256 = 内容（不含自身）的注入 hash 指纹', () => {
    const result = build(AUTHOR_SELECTION);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { contextSha256, ...content } = result.context;
    expect(contextSha256).toBe(testHash(content));
    expect(contextSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('extracted prior and future maxima cannot manufacture a target story time', () => {
    const result = build(AUTHOR_SELECTION, {
      storyTimeEndByEpisode: [
        { episodeId: 'ep-a', storyTimeEnd: 7 },
        { episodeId: 'ep-b', storyTimeEnd: 99 }, // target——不计入
        { episodeId: 'ep-c', storyTimeEnd: 500 }, // 后章——不计入
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.t).toEqual({ kind: 'unknown', reason: 'author-story-time-unspecified' });
  });

  it('无任何 prior 窗 → t unknown（不猜「最新」；storyTimeCeiling 返 undefined 是契约语义）', () => {
    const result = build(AUTHOR_SELECTION, {
      storyTimeEndByEpisode: [{ episodeId: 'ep-c', storyTimeEnd: 99 }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.t).toEqual({ kind: 'unknown', reason: 'author-story-time-unspecified' });
    expect(storyTimeCeiling(result.context.t)).toBeUndefined();
  });

  it('目标 episode 不在集纲 / 集纲畸形 → unknown-episode', () => {
    expect(build(AUTHOR_SELECTION, { targetEpisodeId: 'ep-zzz' })).toEqual({
      ok: false,
      reason: 'unknown-episode',
    });
    expect(
      build(AUTHOR_SELECTION, {
        episodeOutlines: [
          { id: 'x', index: 0 },
          { id: 'x', index: 1 },
        ],
      }),
    ).toEqual({ ok: false, reason: 'unknown-episode' });
  });

  it('episode→chapter 映射失败（章未注册/歧义）→ chapter-unresolved', () => {
    expect(build(AUTHOR_SELECTION, { novelChapters: [] })).toEqual({
      ok: false,
      reason: 'chapter-unresolved',
    });
    const dupSort = [
      { id: 'ch-a', sort_order: 0 },
      { id: 'ch-a2', sort_order: 1 },
      { id: 'ch-b2', sort_order: 1 },
    ];
    expect(build(AUTHOR_SELECTION, { novelChapters: dupSort })).toEqual({
      ok: false,
      reason: 'chapter-unresolved',
    });
  });

  it('manual 直传 chapterId 优先（绕过映射推断）', () => {
    const result = build(AUTHOR_SELECTION, { directChapterId: 'ch-direct', novelChapters: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.target.chapterId).toBe('ch-direct');
  });
});

describe('character POV — 稳定身份精确匹配', () => {
  it('主体 id 不在稳定卡全集 → character-subject-unstable（别名/名字不在本层消歧）', () => {
    const result = build({
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: '李玄',
    });
    expect(result).toEqual({ ok: false, reason: 'character-subject-unstable' });
  });

  it('精确 id 命中 → qualified，pov 携带 subjectId', () => {
    const result = build({
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'asset-A',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.pov).toEqual({
      kind: 'character',
      cardId: 'asset-A',
      subjectId: 'world-A',
    });
  });

  it('selection 自身不合法（character 无 subject / 非 character 带 subject）→ invalid-selection', () => {
    expect(
      readContextSelectionSchema.safeParse({
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'character',
      }).success,
    ).toBe(false);
    expect(
      readContextSelectionSchema.safeParse({
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'author',
        characterSubjectId: 'asset-A',
      }).success,
    ).toBe(false);
    expect(
      build({
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'character',
      } as unknown as ReadContextSelection),
    ).toEqual({ ok: false, reason: 'invalid-selection' });
  });
});

describe('chapterReadEligibility — H 闸纯序位（倒叙防线）', () => {
  // 倒叙：第 30 章叙述第 3 章之前发生的事——T（故事时序）早，但 H（来源章序）在 target 之后
  // → 不合格。H 闸只看 ordinal，T 不参与救援。
  const h = { kind: 'chapter-bounded', targetOrdinal: 10, includeTargetPreEdit: false } as const;

  it('严格前章（ordinal < target）合格', () => {
    expect(chapterReadEligibility(h, 0)).toEqual({ eligible: true });
    expect(chapterReadEligibility(h, 9)).toEqual({ eligible: true });
  });

  it('倒叙：ordinal > target 不合格（regardless of early T）——reason after-target', () => {
    expect(chapterReadEligibility(h, 11)).toEqual({ eligible: false, reason: 'after-target' });
    expect(chapterReadEligibility(h, 30)).toEqual({ eligible: false, reason: 'after-target' });
  });

  it('target ordinal：author includeTargetPreEdit → 合格 + targetPreEdit 旗；否则不合格', () => {
    expect(chapterReadEligibility({ ...h, includeTargetPreEdit: true }, 10)).toEqual({
      eligible: true,
      targetPreEdit: true,
    });
    expect(chapterReadEligibility(h, 10)).toEqual({
      eligible: false,
      reason: 'target-chapter-requires-scene-boundary',
    });
  });

  it('whole-book → 合格 + planMode（可读但恒 plan，永不当 fact）', () => {
    expect(chapterReadEligibility({ kind: 'whole-book-author-plan' }, 999)).toEqual({
      eligible: true,
      planMode: true,
    });
  });

  it('h unavailable → 全不合格（reason 透出）', () => {
    expect(chapterReadEligibility({ kind: 'unavailable', reason: 'revoked' }, 0)).toEqual({
      eligible: false,
      reason: 'revoked',
    });
  });
});

describe('target pre-edit — 仅 author POV', () => {
  it('author 构建 → includeTargetPreEdit=true（target 章预编辑基底 = 改稿参考）', () => {
    const result = build(AUTHOR_SELECTION);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.h).toMatchObject({ includeTargetPreEdit: true });
  });

  it('reader 构建 → includeTargetPreEdit=false（同章 reader 知情需真实 scene 边界，context 级不授予）', () => {
    const result = build({ version: 1, hBoundary: 'target-chapter', pov: 'reader' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.h).toMatchObject({ includeTargetPreEdit: false });
  });
});

describe('whole-book plan-mode', () => {
  it('whole-book + author → h=whole-book-author-plan，target 不带序位/章映射（资格前置豁免）', () => {
    const result = build(
      { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
      {
        novelChapters: [], // whole-book 不因映射失败拒绝（计划不依赖映射）
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.h).toEqual({ kind: 'whole-book-author-plan' });
    expect(result.context.target).toEqual({ episodeId: 'ep-b' });
    expect(result.context.t).toEqual({ kind: 'unknown', reason: 'author-story-time-unspecified' });
  });

  it('whole-book planning still needs explicit T; future extracted maximum grants no time bound', () => {
    const result = build(
      { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
      {
        storyTimeEndByEpisode: [
          { episodeId: 'ep-a', storyTimeEnd: 7 },
          { episodeId: 'ep-c', storyTimeEnd: 500 },
        ],
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.t).toEqual({ kind: 'unknown', reason: 'author-story-time-unspecified' });
  });
});

// ── narrowReadContext 测试面：h/t/pov 三维组合（其余字段恒定填充）──

function mkCtx(over: {
  h?: NativeReadContext['h'];
  t?: NativeReadContext['t'];
  pov?: NativeReadContext['pov'];
}): NativeReadContext {
  return {
    version: 1,
    projectPath: '/proj/alpha',
    sessionId: 's1',
    workId: 'w1',
    originalRequestId: 'req-1',
    target: { episodeId: 'ep-b' },
    presentationOrder: {
      orderedEpisodeIds: ['ep-a', 'ep-b', 'ep-c'],
      witnessSha256: 'f'.repeat(64),
    },
    h: { kind: 'chapter-bounded', targetOrdinal: 5, includeTargetPreEdit: true },
    t: { kind: 'ordinal-bound', ceiling: 100 },
    pov: { kind: 'author' },
    provenance: {
      source: 'workbench-answer',
      questionEntryId: 'q1',
      answerEntryId: 'a1',
      grantedAtMs: 1,
    },
    contextSha256: 'a'.repeat(64),
    ...over,
  };
}

describe('narrowReadContext — 只收窄，拒绝放宽', () => {
  it('H：child target ≤ parent → ok；> parent → h-widened', () => {
    const parent = mkCtx({});
    expect(
      narrowReadContext(
        parent,
        mkCtx({ h: { kind: 'chapter-bounded', targetOrdinal: 3, includeTargetPreEdit: false } }),
      ),
    ).toEqual({ ok: true });
    expect(
      narrowReadContext(
        parent,
        mkCtx({ h: { kind: 'chapter-bounded', targetOrdinal: 9, includeTargetPreEdit: false } }),
      ),
    ).toEqual({ ok: false, reason: 'h-widened' });
  });

  it('H：parent whole-book → child chapter-bounded ok（收窄）；parent chapter-bounded → child whole-book 拒绝（放宽）', () => {
    const wholeBookParent = mkCtx({ h: { kind: 'whole-book-author-plan' } });
    expect(
      narrowReadContext(
        wholeBookParent,
        mkCtx({ h: { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false } }),
      ),
    ).toEqual({ ok: true });
    // design §1「Never widens」：parent H 视界有限，child 全书计划模式 = 放宽 → 拒绝。
    const boundedParent = mkCtx({});
    expect(
      narrowReadContext(boundedParent, mkCtx({ h: { kind: 'whole-book-author-plan' } })),
    ).toEqual({ ok: false, reason: 'h-widened' });
  });

  it('POV：author ⊇ reader ⊇ character；违反 → pov-widened', () => {
    const parent = mkCtx({ pov: { kind: 'reader' } });
    expect(narrowReadContext(parent, mkCtx({ pov: { kind: 'reader' } }))).toEqual({ ok: true });
    expect(
      narrowReadContext(parent, mkCtx({ pov: { kind: 'character', subjectId: 'asset-A' } })),
    ).toEqual({ ok: true });
    expect(narrowReadContext(parent, mkCtx({ pov: { kind: 'author' } }))).toEqual({
      ok: false,
      reason: 'pov-widened',
    });
    // parent character → child 必须同 character
    const charParent = mkCtx({ pov: { kind: 'character', subjectId: 'asset-A' } });
    expect(
      narrowReadContext(charParent, mkCtx({ pov: { kind: 'character', subjectId: 'asset-A' } })),
    ).toEqual({ ok: true });
    expect(
      narrowReadContext(charParent, mkCtx({ pov: { kind: 'character', subjectId: 'asset-B' } })),
    ).toEqual({ ok: false, reason: 'pov-widened' });
    expect(narrowReadContext(charParent, mkCtx({ pov: { kind: 'reader' } }))).toEqual({
      ok: false,
      reason: 'pov-widened',
    });
    // parent author → 任一 child POV ok
    expect(
      narrowReadContext(mkCtx({}), mkCtx({ pov: { kind: 'character', subjectId: 'asset-A' } })),
    ).toEqual({ ok: true });
  });

  it('T：child ceiling ≤ parent → ok；> parent / parent unknown 而 child bound → t-widened；双方 unknown ok', () => {
    const parent = mkCtx({});
    expect(narrowReadContext(parent, mkCtx({ t: { kind: 'ordinal-bound', ceiling: 40 } }))).toEqual(
      { ok: true },
    );
    expect(
      narrowReadContext(parent, mkCtx({ t: { kind: 'ordinal-bound', ceiling: 140 } })),
    ).toEqual({ ok: false, reason: 't-widened' });
    expect(
      narrowReadContext(
        parent,
        mkCtx({ t: { kind: 'unknown', reason: 'author-story-time-unspecified' } }),
      ),
    ).toEqual({ ok: true });
    // parent T unknown + child bound：不可比 → 拒绝（不猜）
    const unknownParent = mkCtx({
      t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    });
    expect(
      narrowReadContext(unknownParent, mkCtx({ t: { kind: 'ordinal-bound', ceiling: 1 } })),
    ).toEqual({ ok: false, reason: 't-widened' });
    expect(
      narrowReadContext(
        unknownParent,
        mkCtx({ t: { kind: 'unknown', reason: 'author-story-time-unspecified' } }),
      ),
    ).toEqual({ ok: true });
  });

  it('parent h/pov unavailable → parent-unavailable；child pov unavailable → pov-widened', () => {
    expect(
      narrowReadContext(mkCtx({ h: { kind: 'unavailable', reason: 'revoked' } }), mkCtx({})),
    ).toEqual({ ok: false, reason: 'parent-unavailable' });
    expect(
      narrowReadContext(mkCtx({ pov: { kind: 'unavailable', reason: 'x' } }), mkCtx({})),
    ).toEqual({ ok: false, reason: 'parent-unavailable' });
    expect(
      narrowReadContext(mkCtx({}), mkCtx({ pov: { kind: 'unavailable', reason: 'x' } })),
    ).toEqual({ ok: false, reason: 'pov-widened' });
  });
});

describe('immutable freeze — 构建点唯一可变窗口', () => {
  it('顶层与嵌套对象深冻结（严格模式赋值/数组变更 throw）', () => {
    const result = build(AUTHOR_SELECTION);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ctx = result.context;
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.h)).toBe(true);
    expect(Object.isFrozen(ctx.presentationOrder)).toBe(true);
    expect(Object.isFrozen(ctx.presentationOrder.orderedEpisodeIds)).toBe(true);
    expect(() => {
      (ctx as { h?: unknown }).h = { kind: 'whole-book-author-plan' };
    }).toThrow(TypeError);
    expect(() => {
      ctx.presentationOrder.orderedEpisodeIds.push('ep-d');
    }).toThrow(TypeError);
    expect(() => {
      (ctx.target as { chapterId?: string }).chapterId = 'ch-x';
    }).toThrow(TypeError);
  });
});
