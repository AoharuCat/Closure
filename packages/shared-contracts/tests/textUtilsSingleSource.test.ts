import { describe, expect, it, beforeEach } from 'vitest';
import {
  MODEL_CJK_TOKENS_PER_CHAR,
  TOKEN_ESTIMATE_LRU_CAPACITY,
  TOKEN_FINGERPRINT_SAMPLE_THRESHOLD,
  alignUtf16SafeBoundary,
  alignUtf8ByteBoundary,
  chunkTextUtf8Safe,
  clearTokenEstimateCache,
  doubleFnv1aFingerprint,
  estimateTextTokens,
  estimateTokensAccurate,
  estimateTokensUpperBound,
  fitsTokenBudgetFast,
  formatChapterLabel,
  getTokenEstimateCacheStats,
  normalizeChapterId,
  normalizeChapterTitle,
  resolveTokenModelFamily,
  truncateTextUtf8Safe,
  utf8ByteLength,
} from '../src/utils/text';

describe('@closure/shared-contracts/utils/text single-source helpers', () => {
  beforeEach(() => {
    clearTokenEstimateCache();
  });

  it('calibrates CJK token ratios by model family (DeepSeek/Qwen 0.75, GLM/Kimi 0.80, GPT/Gemini 1.0, Claude 1.5, unknown 1.0)', () => {
    expect(MODEL_CJK_TOKENS_PER_CHAR.deepseek).toBe(0.75);
    expect(MODEL_CJK_TOKENS_PER_CHAR.qwen).toBe(0.75);
    expect(MODEL_CJK_TOKENS_PER_CHAR.glm).toBe(0.8);
    expect(MODEL_CJK_TOKENS_PER_CHAR.kimi).toBe(0.8);
    expect(MODEL_CJK_TOKENS_PER_CHAR.gpt).toBe(1.0);
    expect(MODEL_CJK_TOKENS_PER_CHAR.gemini).toBe(1.0);
    expect(MODEL_CJK_TOKENS_PER_CHAR.claude).toBe(1.5);
    expect(MODEL_CJK_TOKENS_PER_CHAR.unknown).toBe(1.0);

    expect(resolveTokenModelFamily('deepseek-reasoner')).toBe('deepseek');
    expect(resolveTokenModelFamily('qwen2.5-72b')).toBe('qwen');
    expect(resolveTokenModelFamily('glm-4-plus')).toBe('glm');
    expect(resolveTokenModelFamily('moonshot-v1-128k')).toBe('kimi');
    expect(resolveTokenModelFamily('gpt-4.1')).toBe('gpt');
    expect(resolveTokenModelFamily('gemini-4-neon-high')).toBe('gemini');
    expect(resolveTokenModelFamily('claude-sonnet-4')).toBe('claude');
    expect(resolveTokenModelFamily('mystery-local-model')).toBe('unknown');

    const hundredHan = '剑'.repeat(100);
    expect(estimateTokensAccurate(hundredHan, 'deepseek-chat')).toBe(75);
    expect(estimateTokensAccurate(hundredHan, 'qwen-max')).toBe(75);
    expect(estimateTokensAccurate(hundredHan, 'glm-4')).toBe(80);
    expect(estimateTokensAccurate(hundredHan, 'kimi-k2')).toBe(80);
    expect(estimateTokensAccurate(hundredHan, 'gpt-4o')).toBe(100);
    expect(estimateTokensAccurate(hundredHan, 'gemini-2.5-pro')).toBe(100);
    expect(estimateTokensAccurate(hundredHan, 'claude-3-7-sonnet')).toBe(150);
    expect(estimateTokensAccurate(hundredHan, 'custom-unknown')).toBe(100);
    expect(estimateTokensAccurate('')).toBe(0);
    // Legacy 1-arg estimateTextTokens stays backward-compatible
    expect(estimateTextTokens('设定'.repeat(7))).toBe(4);
  });

  it('enforces sound UTF-8 byte upper-bound fast-path across all scripts and model families', () => {
    const samples = [
      'Hello, world!',
      '深夜雨落，长街灯火微明。',
      '混合文本 Mixed 12345 🚀🔥𠀀 кириллица',
      'a',
      '字',
      '🚀',
    ];
    const models = ['deepseek-chat', 'glm-4', 'gpt-4o', 'claude-opus-4', undefined];

    for (const sample of samples) {
      const expectedBytes = new TextEncoder().encode(sample).byteLength;
      expect(utf8ByteLength(sample)).toBe(expectedBytes);
      for (const model of models) {
        const accurate = estimateTokensAccurate(sample, model);
        const upper = estimateTokensUpperBound(sample, model);
        expect(upper).toBeGreaterThanOrEqual(accurate);
        expect(fitsTokenBudgetFast(sample, upper, model)).toBe(true);
        expect(fitsTokenBudgetFast(sample, accurate, model)).toBe(true);
        if (accurate > 0) {
          expect(fitsTokenBudgetFast(sample, accurate - 1, model)).toBe(false);
        }
      }
    }
  });

  it('uses 4096-entry double FNV-1a bounded LRU cache and sampled fingerprinting for >64KB text', () => {
    expect(TOKEN_ESTIMATE_LRU_CAPACITY).toBe(4096);
    expect(TOKEN_FINGERPRINT_SAMPLE_THRESHOLD).toBe(65_536);

    const text = '第一章 风起云涌，少年拔剑出鞘。';
    const first = estimateTokensAccurate(text, 'deepseek-chat');
    const second = estimateTokensAccurate(text, 'deepseek-chat');
    expect(second).toBe(first);
    expect(getTokenEstimateCacheStats().hits).toBe(1);
    expect(getTokenEstimateCacheStats().misses).toBe(1);

    // Different model family must not collide with cached entry
    const claudeEst = estimateTokensAccurate(text, 'claude-sonnet-4');
    expect(claudeEst).toBeGreaterThan(first);
    expect(getTokenEstimateCacheStats().misses).toBe(2);

    // >64KB sampled fingerprint distinguishes edits at head, middle, and tail
    const bigBase = '甲'.repeat(70_000);
    const bigHead = '乙' + bigBase.slice(1);
    const bigMid = bigBase.slice(0, 35_000) + '丙' + bigBase.slice(35_001);
    const bigTail = bigBase.slice(0, 69_999) + '丁';
    const fps = new Set([
      doubleFnv1aFingerprint(bigBase),
      doubleFnv1aFingerprint(bigHead),
      doubleFnv1aFingerprint(bigMid),
      doubleFnv1aFingerprint(bigTail),
    ]);
    expect(fps.size).toBe(4);

    // Verify strict 4,096 LRU eviction ceiling
    clearTokenEstimateCache();
    for (let i = 0; i < TOKEN_ESTIMATE_LRU_CAPACITY + 128; i++) {
      estimateTokensAccurate(`unique-entry-${i}-文`, 'gpt-4o');
    }
    const stats = getTokenEstimateCacheStats();
    expect(stats.size).toBe(TOKEN_ESTIMATE_LRU_CAPACITY);
    expect(stats.misses).toBe(TOKEN_ESTIMATE_LRU_CAPACITY + 128);
  });

  it('aligns UTF-8 lead bytes and UTF-16 surrogate pairs without ever splitting Han chars or Emoji', () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const mixed = '剑客🚀踏雪寻梅🔥𠀀归来';
    const rawBytes = encoder.encode(mixed);

    for (let offset = 0; offset <= rawBytes.length; offset++) {
      const aligned = alignUtf8ByteBoundary(rawBytes, offset);
      expect(aligned).toBeLessThanOrEqual(offset);
      // Must decode cleanly with fatal UTF-8 decoder (zero broken multi-byte sequences)
      expect(() => decoder.decode(rawBytes.subarray(0, aligned))).not.toThrow();
    }

    // Surrogate pair index safety
    const emojiStr = 'A🚀B𠀀C';
    for (let idx = 0; idx <= emojiStr.length; idx++) {
      const safeIdx = alignUtf16SafeBoundary(emojiStr, idx);
      const prefix = emojiStr.slice(0, safeIdx);
      const encoded = encoder.encode(prefix);
      expect(decoder.decode(encoded)).toBe(prefix);
    }

    // Chunking with tight byte budget preserves every character cleanly (zero U+FFFD, lossless round-trip)
    const chunks = chunkTextUtf8Safe(mixed.repeat(8), { maxBytes: 16, preferBoundary: false });
    expect(chunks.length).toBeGreaterThan(4);
    for (const c of chunks) {
      expect(c.byteLength).toBeLessThanOrEqual(16);
      expect(c.text.includes('\uFFFD')).toBe(false);
      expect(() => decoder.decode(encoder.encode(c.text))).not.toThrow();
    }
    expect(chunks.map((c) => c.text).join('')).toBe(mixed.repeat(8));

    // Boundary preference & budget truncation
    const prose = '第一段结束。这里有第二句！\n\n第二段开始，讲述新的故事。第三句收尾。';
    const proseChunks = chunkTextUtf8Safe(prose, {
      maxTokens: 16,
      model: 'gpt-4o',
      preferBoundary: true,
    });
    expect(proseChunks.length).toBeGreaterThanOrEqual(2);
    expect(proseChunks[0]!.text.endsWith('\n\n') || proseChunks[0]!.text.endsWith('！')).toBe(true);
    expect(proseChunks.map((c) => c.text).join('')).toBe(prose);

    const truncated = truncateTextUtf8Safe('剑客🚀踏雪寻梅🔥归来', { maxBytes: 15, ellipsis: '…' });
    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(15);
    expect(truncated.endsWith('…')).toBe(true);
    expect(() => decoder.decode(encoder.encode(truncated))).not.toThrow();
  });

  it('normalizes chapter IDs/titles and formats display labels without duplicated quantifiers', () => {
    expect(normalizeChapterId('  ch-0003.MD  ')).toBe('ch-0003');
    expect(normalizeChapterTitle('  风起\r\n\t云涌   之夜  ')).toBe('风起 云涌 之夜');

    expect(formatChapterLabel('ch-0003')).toBe('第 3 章');
    expect(formatChapterLabel('0007')).toBe('第 7 章');
    expect(formatChapterLabel('第02章')).toBe('第02章');
    expect(formatChapterLabel('第 第02章 章')).toBe('第02章');
    expect(formatChapterLabel('第第02章章')).toBe('第02章');
    expect(formatChapterLabel('第 2 章 章')).toBe('第2章');
    expect(formatChapterLabel('ch-0002', '风雨夜归')).toBe('第 2 章 · 风雨夜归');
    expect(formatChapterLabel('第02章', '第02章 风雨夜归')).toBe('第02章 风雨夜归');
  });
});
