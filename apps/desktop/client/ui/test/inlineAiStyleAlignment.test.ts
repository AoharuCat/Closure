import { describe, expect, it } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type ProjectStyleExemplarLibrary,
  type StyleExemplarItem,
} from '@closure/shared-contracts';
import {
  INLINE_CAMERA_DISCIPLINE_MAX_CHARS,
  formatInlineCameraDisciplineBlock,
  formatInlinePinnedExemplarsBlock,
} from '../src/features/editor/inlineStyleContext';
import { formatInlineCraftContextBlock } from '../src/features/editor/inlineAiEdit';

function makeExemplar(overrides: Partial<StyleExemplarItem> & { id: string }): StyleExemplarItem {
  const baseText =
    '夜雨落在青石巷口，灯笼被风吹得晃动不定。她收紧袖口，没有回头看身后那扇半掩的木门。'.repeat(6);
  return {
    sceneType: 'atmosphere_desc',
    secondarySceneTypes: [],
    moodTags: ['冷峻'],
    title: `范段-${overrides.id}`,
    excerptText: baseText,
    charCount: baseText.length,
    score: 80,
    pinned: false,
    excluded: false,
    origin: 'decon_auto',
    ratingScope: 'general',
    ...overrides,
  };
}

function makeLibrary(
  overrides: Partial<ProjectStyleExemplarLibrary> = {},
): ProjectStyleExemplarLibrary {
  return {
    schemaVersion: 1,
    enabled: true,
    muteAbstractStyleRules: true,
    densityTier: 'deep',
    ratingScope: 'general',
    exemplars: [
      makeExemplar({ id: 'e1', pinned: false, score: 90, title: '高分未置顶' }),
      makeExemplar({ id: 'e2', pinned: true, score: 70, title: '常驻锚点一' }),
      makeExemplar({ id: 'e3', pinned: true, score: 85, title: '常驻锚点二' }),
      makeExemplar({ id: 'e4', pinned: true, score: 60, title: '常驻锚点三' }),
      makeExemplar({
        id: 'e5',
        pinned: true,
        score: 99,
        ratingScope: 'adult_only',
        title: '成人锚点',
      }),
    ],
    sourceProperNouns: [],
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('inlineStyleContext', () => {
  it('formats camera discipline with POV lock, mental blackbox, distance, and top-30 taboo lexicon within 450 chars', () => {
    const rules = createDefaultWritingRulesConfig();
    rules.cameraDiscipline.rhetoric.projectCustomLexicon = Array.from(
      { length: 40 },
      (_, idx) => `禁词${idx + 1}`,
    );

    const block = formatInlineCameraDisciplineBlock(rules);
    expect(block).toContain('【镜头硬纪律】');
    expect(block).toContain('视角锁');
    expect(block).toContain('视距');
    expect(block).toContain('心理边界');
    expect(block).toContain('禁词1');
    expect(block).toContain('禁词30');
    expect(block).not.toContain('禁词31');
    expect(block.length).toBeLessThanOrEqual(INLINE_CAMERA_DISCIPLINE_MAX_CHARS);
  });

  it('selects at most 2 pinned non-adult exemplars on all-ages track with neutral framing', () => {
    const block = formatInlinePinnedExemplarsBlock(makeLibrary(), { allowAdult: false });
    expect(block).toContain(
      '以下为文风参考范段，仅用于学习行文质感、句法节奏、对话密度与叙事笔触，与当前项目的剧情内容、人物和世界观没有关系',
    );
    expect(block).toContain('常驻锚点二');
    expect(block).toContain('常驻锚点一');
    expect(block).not.toContain('常驻锚点三');
    expect(block).not.toContain('成人锚点');
    expect(block.length).toBeLessThanOrEqual(2400);
  });

  it('returns empty string when library is disabled or adult-only on all-ages track', () => {
    expect(formatInlinePinnedExemplarsBlock(makeLibrary({ enabled: false }))).toBe('');
    expect(
      formatInlinePinnedExemplarsBlock(makeLibrary({ ratingScope: 'adult_only' }), {
        allowAdult: false,
      }),
    ).toBe('');
  });

  it('includes camera discipline and exemplar anchors within expanded 4800-char craft budget', () => {
    const rules = createDefaultWritingRulesConfig();
    rules.cameraDiscipline.rhetoric.projectCustomLexicon = ['油腻套话'];
    const combined = formatInlineCraftContextBlock({
      authorOpinionsMarkdown: '作者偏好：短句干脆，少形容词。',
      cameraDiscipline: rules.cameraDiscipline,
      styleExemplarLibrary: makeLibrary(),
      allowAdult: false,
    });
    expect(combined).toContain('【镜头硬纪律】');
    expect(combined).toContain('油腻套话');
    expect(combined).toContain('常驻锚点二');
    expect(combined.length).toBeLessThanOrEqual(4800);
  });
});
