import { describe, expect, it } from 'vitest';
import {
  CHAPTER_SWIPE_CHANNELS,
  DEFAULT_MAX_CHAPTER_SWIPES,
  MIN_PARTIAL_ABORTED_SWIPE_CHARS,
  chapterSwipeEntrySchema,
  chapterSwipesSnapshotSchema,
  conditionalFeedbackRuleSchema,
  createDefaultWritingRulesConfig,
  doesEphemeralRevisionNoteApply,
  ephemeralRevisionNoteSchema,
  formatConditionalFeedbackPromptBlock,
  listChapterSwipesInputSchema,
  matchConditionalFeedbackRules,
  normalizeFeedbackChapterKind,
  switchChapterSwipeInputSchema,
  writingRulesConfigSchema,
  type ConditionalFeedbackRule,
  type EphemeralRevisionNote,
  type RevisionScope,
} from '../src/index';
import {
  REVISION_SCOPES,
  revisionIntentSchema,
  revisionScopeSchema,
} from '../src/contracts/revision-intent';
import * as browserEntry from '../src/browser-index';
import {
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_TOP_LEVEL_KEYS,
  getIpcChannelPolicy,
} from '../src/ipc/channelRegistry';

describe('chapter-swipes contracts & channel registry', () => {
  it('validates swipe entry, snapshot, and IPC input schemas', () => {
    expect(DEFAULT_MAX_CHAPTER_SWIPES).toBe(6);
    expect(MIN_PARTIAL_ABORTED_SWIPE_CHARS).toBe(80);
    expect(CHAPTER_SWIPE_CHANNELS).toEqual({
      list: 'chapter:list-swipes',
      switch: 'chapter:switch-swipe',
    });

    const entry = chapterSwipeEntrySchema.parse({
      swipeId: 'sw-1',
      index: 1,
      source: 'pre_revision',
      label: '改稿前原稿',
      createdAtIso: '2026-12-05T10:00:00.000Z',
      charCount: 1200,
      sha256: 'abc123',
      bodyMarkdown: '正文内容',
      ratingScope: 'general',
    });
    const snapshot = chapterSwipesSnapshotSchema.parse({
      chapterId: 'ch-0001',
      activeSwipeId: entry.swipeId,
      swipes: [entry],
    });
    expect(snapshot.maxSwipes).toBe(6);
    expect(snapshot.swipes).toHaveLength(1);

    expect(
      listChapterSwipesInputSchema.parse({ projectPath: '/proj', chapterId: 'ch-0001' }),
    ).toEqual({ projectPath: '/proj', chapterId: 'ch-0001' });
    expect(
      switchChapterSwipeInputSchema.parse({
        projectPath: '/proj',
        chapterId: 'ch-0001',
        swipeId: 'sw-1',
      }),
    ).toEqual({ projectPath: '/proj', chapterId: 'ch-0001', swipeId: 'sw-1' });
  });

  it('registers chapter swipe IPC channels with strict security policies and 25 top-level keys', () => {
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(25);
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBeLessThanOrEqual(PRELOAD_MAX_TOP_LEVEL_KEYS);
    expect(getIpcChannelPolicy('chapter:list-swipes')).toMatchObject({
      channel: 'chapter:list-swipes',
      domain: 'chapter-chain',
      risk: 'read',
      mainFrameOnly: true,
      sandboxPolicy: 'allow',
      preloadPaths: ['chapter.listChapterSwipes'],
    });
    expect(getIpcChannelPolicy('chapter:switch-swipe')).toMatchObject({
      channel: 'chapter:switch-swipe',
      domain: 'chapter-chain',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-write',
      preloadPaths: ['chapter.switchChapterSwipe'],
    });
  });
});

describe('conditional-feedback matcher, Zod schema & browser entry parity', () => {
  const sampleRules: ConditionalFeedbackRule[] = [
    {
      id: 'r-always',
      title: '动作替代心理总结',
      instruction: '禁止直接总结情绪，改用具体物理动作表现。',
      enabled: true,
      applyTo: ['write', 'revise', 'inline_edit'],
      condition: { always: true },
      priority: 5,
    },
    {
      id: 'r-char-scene',
      title: '林岚审讯张力',
      instruction: '林岚在审讯戏中保持短句压迫感，不要突然说教。',
      enabled: true,
      applyTo: ['write', 'revise'],
      condition: { characterIds: ['char-linlan'], sceneTags: ['interrogation'] },
      priority: 10,
    },
    {
      id: 'r-adult',
      title: '成人轨亲密节奏',
      instruction: '仅在成人轨生效的感官节拍要求。',
      enabled: true,
      applyTo: ['write', 'revise', 'inline_edit'],
      condition: { always: true },
      ratingScope: 'adult_only',
      priority: 20,
    },
    {
      id: 'r-disabled',
      title: '停用规则',
      instruction: '不应命中。',
      enabled: false,
      applyTo: ['write', 'revise'],
      condition: { always: true },
      priority: 99,
    },
    {
      id: 'r-empty-cond',
      title: '空条件规则',
      instruction: '未配置任何条件不应静默全命中。',
      enabled: true,
      applyTo: ['write'],
      condition: {},
      priority: 50,
    },
  ];

  it('matches by scope, condition AND-dimensions, priority, and fail-closed adult_only filter', () => {
    const allAges = matchConditionalFeedbackRules(sampleRules, {
      applyTo: 'write',
      allowAdult: false,
      characterIds: ['CHAR-LINLAN'],
      sceneTags: ['Interrogation'],
    });
    expect(allAges.map((r) => r.id)).toEqual(['r-char-scene', 'r-always']);

    const defaultNoAllowFlag = matchConditionalFeedbackRules(sampleRules, {
      applyTo: 'write',
      characterIds: ['char-linlan'],
      sceneTags: ['interrogation'],
    });
    expect(defaultNoAllowFlag.map((r) => r.id)).toEqual(['r-char-scene', 'r-always']);

    const adultAllowed = matchConditionalFeedbackRules(sampleRules, {
      applyTo: 'write',
      allowAdult: true,
      characterIds: ['char-linlan'],
      sceneTags: ['interrogation'],
    });
    expect(adultAllowed.map((r) => r.id)).toEqual(['r-adult', 'r-char-scene', 'r-always']);

    const inlineOnly = matchConditionalFeedbackRules(sampleRules, {
      applyTo: 'inline_edit',
      allowAdult: false,
      characterIds: ['char-linlan'],
      sceneTags: ['interrogation'],
    });
    expect(inlineOnly.map((r) => r.id)).toEqual(['r-always']);
  });

  it('normalizes chapter kinds and enforces 8-rule / 1800-char caps', () => {
    expect(normalizeFeedbackChapterKind('mainline')).toBe('normal');
    expect(normalizeFeedbackChapterKind('interlude_bonus')).toBe('interlude');
    expect(normalizeFeedbackChapterKind('side_story')).toBe('interlude');
    expect(normalizeFeedbackChapterKind('prologue')).toBe('prologue');

    const manyRules: ConditionalFeedbackRule[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `r-${idx}`,
      title: `规则 ${idx}`,
      instruction: '测'.repeat(300),
      enabled: true,
      applyTo: ['revise'],
      condition: { chapterKinds: ['normal'] },
      priority: idx,
    }));
    const capped = matchConditionalFeedbackRules(manyRules, {
      applyTo: 'revise',
      chapterKind: 'mainline',
    });
    expect(capped).toHaveLength(6); // 6 * 300 = 1800 chars cap
    expect(capped[0]!.id).toBe('r-11');
  });

  it('formats prompt block with ephemeral note gating and supports browser-index pure exports', () => {
    const note: EphemeralRevisionNote = {
      text: '把结尾的对话压缩为两句留白。',
      createdAtIso: '2026-12-05T10:00:00.000Z',
      targetChapterId: 'ch-0002',
    };
    expect(doesEphemeralRevisionNoteApply(note, 'ch-0002')).toBe(true);
    expect(doesEphemeralRevisionNoteApply(note, 'ch-0003')).toBe(false);

    const blockForCh2 = formatConditionalFeedbackPromptBlock({
      matchedRules: [sampleRules[0]!],
      ephemeralNote: note,
      chapterId: 'ch-0002',
    });
    expect(blockForCh2).toContain('【动作替代心理总结】');
    expect(blockForCh2).toContain('把结尾的对话压缩为两句留白。');

    const inlineBlock = formatConditionalFeedbackPromptBlock({
      matchedRules: [sampleRules[0]!],
      ephemeralNote: note,
      chapterId: 'ch-0002',
      includeEphemeralNote: false,
    });
    expect(inlineBlock).not.toContain('把结尾的对话压缩为两句留白。');

    // Pure TS matcher functions are value-exported in browser-index (Rule 9 compliant).
    expect(typeof browserEntry.matchConditionalFeedbackRules).toBe('function');
    expect(typeof browserEntry.formatConditionalFeedbackPromptBlock).toBe('function');
  });

  it('keeps writingRulesConfigSchema backward-compatible and adds revisionScope to revisionIntentSchema', () => {
    const legacyParsed = writingRulesConfigSchema.parse({});
    expect(legacyParsed.conditionalFeedbackRules).toEqual([]);
    expect(legacyParsed.ephemeralRevisionNote).toBeUndefined();

    const defaultCfg = createDefaultWritingRulesConfig();
    expect(defaultCfg.conditionalFeedbackRules).toEqual([]);

    const validatedRule = conditionalFeedbackRuleSchema.parse(sampleRules[0]);
    const validatedNote = ephemeralRevisionNoteSchema.parse({
      text: '收紧中段节奏',
      createdAtIso: '2026-12-05T10:00:00.000Z',
    });
    const withNewFields = writingRulesConfigSchema.parse({
      conditionalFeedbackRules: [validatedRule],
      ephemeralRevisionNote: validatedNote,
    });
    expect(withNewFields.conditionalFeedbackRules).toHaveLength(1);
    expect(withNewFields.ephemeralRevisionNote?.text).toBe('收紧中段节奏');

    expect(REVISION_SCOPES).toEqual(['surgical', 'whole_chapter_reshape']);
    const parsedScope: RevisionScope = revisionScopeSchema.parse('whole_chapter_reshape');
    expect(parsedScope).toBe('whole_chapter_reshape');

    const intent = revisionIntentSchema.parse({
      change: { summary: '重塑整章叙事节奏' },
      lockedItems: [],
      rationale: { source: 'user-directive', note: '作者要求整体重构节奏' },
      provenance: { rawUserInstruction: '整章重写节奏', compilerNote: 'LLM 理解' },
      revisionScope: 'whole_chapter_reshape',
    });
    expect(intent.revisionScope).toBe('whole_chapter_reshape');
  });
});
