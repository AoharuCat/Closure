import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS,
  applyAcpByteBudgetToBrief,
  isAntigravityAcpModelRef,
  judgeAcpCompileByteTier,
  sliceUtf8Tail,
  truncateUtf8HeadTail,
  utf8ByteLength,
  type ChapterBrief,
} from '../src';

describe('compile-report ACP UTF-8 byte budget ladder', () => {
  it('detects built-in Antigravity ACP providers accurately (key_001 + protocol authoritative)', () => {
    expect(
      isAntigravityAcpModelRef({
        keyId: 'key_001',
        modelId: 'gemini-4',
        protocol: 'antigravity-cli',
      }),
    ).toBe(true);
    expect(isAntigravityAcpModelRef({ keyId: 'antigravity-cli', modelId: 'gemini-4' })).toBe(true);
    expect(isAntigravityAcpModelRef({ keyId: 'agy-builtin', modelId: 'gemini-4' })).toBe(true);
    expect(isAntigravityAcpModelRef({ keyId: 'openai-main', acpByteBudget: true })).toBe(true);

    // Authoritative non-ACP protocol must NEVER fall through to keyId substring heuristics.
    expect(
      isAntigravityAcpModelRef({
        keyId: 'antigravity-http-proxy',
        modelId: 'agy:custom',
        protocol: 'openai-compatible',
      }),
    ).toBe(false);
    expect(
      isAntigravityAcpModelRef({
        keyId: 'key_001',
        modelId: 'gpt-5',
        protocol: 'openai-compatible',
      }),
    ).toBe(false);
    expect(
      isAntigravityAcpModelRef({
        keyId: 'antigravity-cli',
        acpByteBudget: false,
      }),
    ).toBe(false);
    expect(isAntigravityAcpModelRef(undefined)).toBe(false);
  });

  it('computes exact UTF-8 bytes, exports sliceUtf8Tail, and safely handles tiny/non-finite truncate inputs', () => {
    const emoji = '🔥';
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('中文')).toBe(6);
    expect(utf8ByteLength(emoji)).toBe(4);
    expect(sliceUtf8Tail('甲乙丙丁', 6)).toBe('丙丁');

    const payload = `HEAD_${'甲'.repeat(400)}_${emoji.repeat(100)}_${'乙'.repeat(400)}_TAIL`;
    const result = truncateUtf8HeadTail(payload, 500, '\n[TRUNC]\n', 0.7, 0.25);
    expect(result.truncated).toBe(true);
    expect(result.finalBytes).toBeLessThanOrEqual(500);
    expect(utf8ByteLength(result.text)).toBe(result.finalBytes);
    expect(result.text.startsWith('HEAD_')).toBe(true);
    expect(result.text.endsWith('_TAIL')).toBe(true);
    expect(result.text).toContain('[TRUNC]');
    expect(() => encodeURIComponent(result.text)).not.toThrow();

    // When safeMax <= markerBytes, slice source text instead of returning a half-cut marker.
    const tiny = truncateUtf8HeadTail('ABCDEFGHIJ', 5, '[LONG_MARKER_STRING]');
    expect(tiny.text).toBe('ABCDE');
    expect(tiny.finalBytes).toBe(5);
    expect(tiny.text).not.toContain('LONG');

    const nonFinite = truncateUtf8HeadTail('abcdef', Number.NaN, '[M]');
    expect(nonFinite.text).toBe('');
    expect(nonFinite.finalBytes).toBe(0);
    const badRatios = truncateUtf8HeadTail('abcdefghij', 8, '!', Number.NaN, -5);
    expect(badRatios.finalBytes).toBeLessThanOrEqual(8);
  });

  it('judges L0/L1/L2 tiers using default ACP byte thresholds (110K / 140K / 165K)', () => {
    expect(DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS).toEqual({
      warnBytes: 110_000,
      moveToRetrievalBytes: 140_000,
      hardBytes: 165_000,
    });
    expect(judgeAcpCompileByteTier(109_999)).toBe('L0');
    expect(judgeAcpCompileByteTier(110_000)).toBe('L1');
    expect(judgeAcpCompileByteTier(139_999)).toBe('L1');
    expect(judgeAcpCompileByteTier(140_000)).toBe('L2');
  });

  it('under L2 trims stateAtT subjects first before dropping plot_points_state whole, preserving iron-law skeleton', () => {
    const subjects = Array.from({ length: 12 }, (_, i) => ({
      id: `char-${i}`,
      notes: '状态记录'.repeat(300),
    }));
    const briefWithState: ChapterBrief = {
      goal: '主角揭穿内奸身份并反杀',
      mustHide: '幕后黑手的真名',
      doNotWrite: '禁止提前暴露最终Boss',
      emotionTarget: {
        emotion: '压抑隐忍',
        emotionEnd: '反杀爽感拉满',
        steer: '先抑后扬，终局爆发',
      },
      plotPoints: [{ sceneId: 's1', stateAtT: { subjects } }],
    };

    const trimOnly = applyAcpByteBudgetToBrief({ brief: briefWithState, baseBytes: 115_000 });
    expect(trimOnly.tier).toBe('L2');
    expect(trimOnly.totalBytesAfter).toBeLessThan(
      DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.moveToRetrievalBytes,
    );
    const remainingSubjects = (
      trimOnly.brief.plotPoints?.[0]?.stateAtT as { subjects?: unknown[] } | undefined
    )?.subjects;
    expect(remainingSubjects).toHaveLength(6);

    const bigPreload = '设定参考'.repeat(10_000);
    const brief: ChapterBrief = {
      goal: '主角揭穿内奸身份并反杀',
      mustHide: '幕后黑手的真名',
      doNotWrite: '禁止提前暴露最终Boss',
      emotionTarget: {
        emotion: '压抑隐忍',
        emotionEnd: '反杀爽感拉满',
        steer: '先抑后扬，终局爆发',
      },
      preloadedSections: {
        feedbackAndMemory: bigPreload,
        canonAndTerms: '术语参考'.repeat(4_000),
      },
      promiseTasks: [
        {
          promiseId: 'p1',
          title: '玉佩伏笔',
          summary: '兑现玉佩伏笔',
          beatKind: 'payoff',
          sceneRef: 'scene-10',
        },
      ],
    };

    const res = applyAcpByteBudgetToBrief({ brief, baseBytes: 30_000 });
    expect(res.tier).toBe('L2');
    expect(res.degraded.length).toBeGreaterThan(0);
    expect(res.degraded[0]?.segment).toBe('preload_feedback_memory');
    expect(res.totalBytesAfter).toBeLessThan(
      DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.moveToRetrievalBytes,
    );
    expect(res.overloaded).toBe(false);
    expect(res.brief.goal).toBe(brief.goal);
    expect(res.brief.mustHide).toEqual(brief.mustHide);
    expect(res.brief.doNotWrite).toEqual(brief.doNotWrite);
    expect(res.brief.emotionTarget).toEqual(brief.emotionTarget);
  });

  it('flags overloaded=true when total bytes remain > hardBytes after all L2 demotions', () => {
    const brief: ChapterBrief = {
      goal: '核心目标',
      emotionTarget: { emotion: '紧张悬疑' },
    };
    const res = applyAcpByteBudgetToBrief({ brief, baseBytes: 170_000 });
    expect(res.tier).toBe('L2');
    expect(res.overloaded).toBe(true);
  });
});
