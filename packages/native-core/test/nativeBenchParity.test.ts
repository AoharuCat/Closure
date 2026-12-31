import { describe, expect, it } from 'vitest';
import {
  alignExcerptToCompleteRhythmUnitNative,
  computeCrossChapterEightGramOverlapNative,
  computeLiteraryStylometricsNative,
  computeScreenwritingProseScalesNative,
  computeThreeLayerRangesNative,
  detectPseudoTransitionFormulasNative,
  detectVerbatimPassageCopies,
  evaluateFiveGramSimilarity,
  hasConcretePhysicalActionNative,
  normalizeForFiveGramScan,
  runDeconPlagiarismGuardNative,
  scanCrossChapterRepetitionRadar,
  scanDeconProperNounLeaks,
  scanProseFullFused,
} from '../index.js';

describe('R2a/R2b/R3 native parity and performance', () => {
  it('R2a: detects cross-chapter repetition radar with 3-layer masking, ignoreTerms, and 1-based code-point spans', () => {
    const text =
      '🔥沈寒川缓步踏入大殿，瞳孔微缩。廊灯摇曳间他再度停步，瞳孔微缩。\n' +
      '“瞳孔微缩和沈寒川都在对话里，不该计入叙述层。”\n' +
      '心想：瞳孔微缩真是怪事。\n' +
      '沈寒川抬手按住剑柄，瞳孔微缩。雨声敲打窗棂，瞳孔微缩。';

    const ranges = computeThreeLayerRangesNative(text);
    expect(ranges.dialogueRanges.length).toBeGreaterThanOrEqual(1);
    expect(ranges.innerMonologueRanges.length).toBeGreaterThanOrEqual(1);

    const report = scanCrossChapterRepetitionRadar({
      currentChapter: { chapterId: 'ch04', text },
      recentChapters: [
        { chapterId: 'ch03', text: '黑夜漫长，他瞳孔微缩着退后两步。' },
        { chapterId: 'ch02', text: '城墙上警钟响起，众人瞳孔微缩。' },
      ],
      ignoreTerms: ['沈寒川'],
      narrativeOnly: true,
    });

    const hit = report.items.find((it) => it.term === '瞳孔微缩');
    expect(hit).toBeDefined();
    expect(hit!.kind).toBe('both');
    expect(hit!.currentCount).toBe(4);
    expect(hit!.chapterSpread).toBe(3);
    // Line 1: 🔥(1)沈(2)寒(3)川(4)缓(5)步(6)踏(7)入(8)大(9)殿(10)，(11)瞳(12)孔(13)微(14)缩(15)
    expect(hit!.currentChapterSpans[0]).toEqual({
      line: 1,
      column: 12,
      endLine: 1,
      endColumn: 15,
    });
    expect(report.items.some((it) => it.term === '沈寒川' || it.term === '寒川')).toBe(false);
  });

  it('R2b: scans proper nouns with ASCII boundaries, 18-char verbatim copies, and 5-gram similarity', () => {
    expect(normalizeForFiveGramScan('Hello, 世界！123')).toBe('hello世界123');

    const shared = '北境星门在寒冬子夜缓缓开启，守门长老点燃了青铜古灯照亮石阶。';
    const draft = `🔥萧炎面对Alice而非Alicia。\n${shared}众人齐步向前。`;

    const leaks = scanDeconProperNounLeaks(draft, ['萧炎', 'Alice', '允许词'], ['允许词']);
    expect(leaks).toHaveLength(2);
    expect(leaks[0]!.term).toBe('萧炎');
    expect(leaks[0]!.sampleOffsets[0]).toBe(2); // after 🔥 (2 UTF-16 code units)
    expect(leaks[1]!.term).toBe('Alice');
    expect(leaks[1]!.count).toBe(1);

    const excerpts = [{ label: 'style:excerpt', text: shared }];
    const copies = detectVerbatimPassageCopies(draft, excerpts);
    expect(copies).toHaveLength(1);
    expect(copies[0]!.paragraphId).toBe('P2');
    expect(copies[0]!.charCount).toBeGreaterThanOrEqual(18);

    const overlaps = evaluateFiveGramSimilarity(draft, excerpts);
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]!.flagged).toBe(true);

    const fused = runDeconPlagiarismGuardNative({
      draftText: draft,
      sourceProperNouns: ['萧炎', 'Alice'],
      sourceExcerpts: excerpts,
      allowedTerms: [],
    });
    expect(fused.hasWarnings).toBe(true);
    expect(fused.nonBlocking).toBe(true);
    expect(fused.advisoryMessages.length).toBeGreaterThanOrEqual(3);
  });

  it('R3: fused prose scan produces Slop6, Burstiness, MTLD, ScreenwritingScales, and steady_cool exemption', () => {
    const prose = [
      '空气仿佛凝固，他的眼中闪过一丝难以言喻的复杂情绪。气氛骤然一变。',
      '“走吧！”她说道，“前面就是渡口。”她又说道。她再次说道。她冷冷说道。',
      '他推开铁门，迈步走入雨中，伸手扣住门环。这一刻，他终于懂得，一切才刚刚开始。',
    ].join('\n\n');

    expect(hasConcretePhysicalActionNative(prose)).toBe(true);
    expect(hasConcretePhysicalActionNative('因为事实上历来如此。')).toBe(false);

    const fused = scanProseFullFused(prose, {
      expressionLight: 'steady_cool',
      previousChapterText: '他推开铁门，迈步走入雨中，伸手扣住门环。',
    });
    expect(fused.dimensions.clicheDensity.hits).toBeGreaterThanOrEqual(2);
    expect(fused.dimensions.preachyEnding.hits).toBeGreaterThanOrEqual(1);
    expect(fused.pseudoTransitionFormula.detected).toBe(true);
    expect(fused.crossChapterEightGram?.matchedGrams).toBeGreaterThanOrEqual(5);
    expect(
      fused.literaryStylometrics.screenwritingScales.emotionalPunctuationDensity
        .restrainedStyleExempt,
    ).toBe(true);

    const standaloneStylo = computeLiteraryStylometricsNative(prose, {
      expressionLight: 'steady_cool',
    });
    expect(standaloneStylo.visibleChars).toBe(fused.literaryStylometrics.visibleChars);
    expect(standaloneStylo.lexicalDiversity.mtld).toBe(
      fused.literaryStylometrics.lexicalDiversity.mtld,
    );

    const standaloneScreen = computeScreenwritingProseScalesNative(prose, {
      expressionLight: 'steady_cool',
    });
    expect(standaloneScreen.triadUniformityScore).toBe(
      fused.literaryStylometrics.screenwritingScales.triadUniformityScore,
    );

    const pt = detectPseudoTransitionFormulasNative(prose);
    expect(pt.detected).toBe(true);
    const eg = computeCrossChapterEightGramOverlapNative(
      prose,
      '他推开铁门，迈步走入雨中，伸手扣住门环。',
    );
    expect(eg.matchedGrams).toBe(fused.crossChapterEightGram?.matchedGrams);

    const aligned = alignExcerptToCompleteRhythmUnitNative(prose, 0, 12, 2400);
    expect(aligned.excerpt.length).toBeGreaterThan(12);
    expect(aligned.expandedToUnitBoundary).toBe(true);
  });
});
