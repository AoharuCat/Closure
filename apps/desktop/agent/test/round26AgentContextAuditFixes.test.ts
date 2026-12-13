import { describe, expect, it, vi } from 'vitest';
import {
  buildPostCompactionRehydrationBlock,
  createDefaultContextState,
  prepareContext,
} from '../src/context/contextManager';
import {
  CONTEXT_REPLY_RESERVE_TOKENS,
  estimateMessagesTokens,
  estimateTokens,
  isProjectionOverflow,
} from '../src/context/tokenEstimator';
import { scanPlatformAuditRedlines } from '../src/writing-rules/auditRescue';
import type { SessionMessage } from '../src/types';

function makeMessages(count: number, charsPer = 200): SessionMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as SessionMessage['role'],
    content: '正'.repeat(charsPer),
    createdAt: Date.now() + i,
  }));
}

describe('Round 26 [Micro P1-3]: auditRescue empty frontmatter + prose --- divider handling', () => {
  it('flags redline prose immediately after empty frontmatter (---\\n---\\n) even when a prose --- divider follows', async () => {
    const emptyFm = '---\n---\n';
    const redlineSentence = '两人在榻间赤身裸体呻吟喘息。';
    const chapter = `${emptyFm}${redlineSentence}\n---\n破晓时分雨势渐歇，庭院青石板上落满海棠残瓣。`;

    const hits = await scanPlatformAuditRedlines(chapter);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.startOffset).toBe(emptyFm.length);
    expect(hits[0]?.originalText).toBe(redlineSentence);
    expect(hits[0]?.matchedTerms).toContain('赤身裸体');
  });

  it('handles UTF-8 BOM, trailing horizontal whitespace, and CRLF on empty frontmatter before a prose --- divider', async () => {
    const emptyFm = '\uFEFF---  \t\r\n--- \t \r\n';
    const safeLead = '前文平静无事。';
    const redlineSentence = '两人肉体交缠直至天明。';
    const chapter = `${emptyFm}${safeLead}${redlineSentence}\r\n---\r\n后文安全收尾。`;

    const hits = await scanPlatformAuditRedlines(chapter);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.startOffset).toBe(emptyFm.length + safeLead.length);
    expect(hits[0]?.originalText).toBe(redlineSentence);
    expect(hits[0]?.matchedTerms).toContain('肉体交缠');
  });

  it('handles EOF-closed empty frontmatter, unclosed leading ---, and non-empty frontmatter + prose divider cleanly', async () => {
    expect(await scanPlatformAuditRedlines('---\n---')).toHaveLength(0);
    expect(await scanPlatformAuditRedlines('\uFEFF--- \r\n---  \t')).toHaveLength(0);

    // Unclosed leading --- is NOT frontmatter -> prose redline must still be scanned
    const unclosed = '---\n两人在榻间赤身裸体呻吟喘息。';
    const unclosedHits = await scanPlatformAuditRedlines(unclosed);
    expect(unclosedHits).toHaveLength(1);
    expect(unclosedHits[0]?.originalText).toBe('两人在榻间赤身裸体呻吟喘息。');

    // Non-empty frontmatter metadata redlines remain skipped, while clean prose + divider yields 0 hits
    const nonEmptyClean =
      '\uFEFF---  \r\ntitle: 赤身裸体元数据\r\n--- \t \r\n夜雨敲打着旧宅青瓦。\r\n---\r\n破晓时分雨势渐歇。';
    expect(await scanPlatformAuditRedlines(nonEmptyClean)).toHaveLength(0);
  });
});

describe('Round 26 [Micro P2-4]: contextManager rehydration trim accounts for suffix in binary search', () => {
  it('never overflows the context window across tight budget boundaries when appending trim suffix', async () => {
    const systemPrompt = 'System prompt for budget boundary verification.';
    const messages = makeMessages(16, 400);
    const summaryText = '## Summary\n- Key plot facts preserved.';
    const activeSkillName = 'pacing-mastery';
    const activeSkillContent = '技法条目：保持镜头克制与动作锚点连贯。'.repeat(40);
    const recentChapterTail = '夜雨顺着青瓦滑落，窗棂微震，长街尽头的灯笼在风中明灭不定。'.repeat(
      25,
    );

    const fullRehydration = buildPostCompactionRehydrationBlock({
      activeSkillName,
      activeSkillContent,
      recentChapterTail,
    });
    expect(fullRehydration.block.length).toBeGreaterThan(500);

    // Measure post-compaction baseline tokens (system + retained 6 messages + summary)
    const retainedMessages = messages.slice(-6);
    const baseTokensWithoutRehydration =
      estimateTokens(systemPrompt) +
      estimateTokens(summaryText) +
      estimateMessagesTokens(retainedMessages);
    const fullRehydrationTokens = estimateTokens(fullRehydration.block);

    // Sweep tight headroom budgets from 0 tokens up to ~60% of full rehydration,
    // including the critical zone where prefix alone would fit right at the limit
    // while prefix + '\n…[rehydration trimmed to context budget]' + '\n\n' would overflow.
    const headroomBudgets = [
      0,
      1,
      5,
      10,
      11,
      12,
      13,
      15,
      20,
      25,
      40,
      80,
      150,
      Math.floor(fullRehydrationTokens * 0.5),
    ];
    let observedTrimmedCase = false;

    for (const headroomTokens of headroomBudgets) {
      // Ensure pre-compaction messages trigger compaction (redline 80% or overflow) while
      // post-compaction baseline fits with exact `headroomTokens` before reply reserve.
      const windowTokens =
        CONTEXT_REPLY_RESERVE_TOKENS + baseTokensWithoutRehydration + headroomTokens;
      // Add extra older messages if needed so pre-compaction exceeds window (guaranteed compaction)
      const triggerMessages: SessionMessage[] = [...makeMessages(20, 8_000), ...retainedMessages];

      const result = await prepareContext({
        systemPrompt,
        messages: triggerMessages,
        contextState: createDefaultContextState(),
        contextWindowTokens: windowTokens,
        activeSkillName,
        activeSkillContent,
        recentChapterTail,
        generate: vi.fn(async () => ({ content: summaryText })),
        abort: new AbortController().signal,
      });

      expect(result.compactionOccurred).toBe(true);
      const calibration = result.contextState.tokenCalibrationRatio;
      expect(
        isProjectionOverflow(result.loadTokens, calibration, windowTokens),
        `headroom=${headroomTokens} must never overflow window=${windowTokens} (loadTokens=${result.loadTokens})`,
      ).toBe(false);

      // Recompute actual loadTokens from returned artifacts to guarantee exact parity
      const recomputedLoad =
        estimateTokens(systemPrompt) +
        estimateTokens(result.contextState.compactedSummary ?? '') +
        estimateMessagesTokens(result.messages);
      expect(result.loadTokens).toBe(recomputedLoad);
      expect(isProjectionOverflow(recomputedLoad, calibration, windowTokens)).toBe(false);

      if (result.rehydratedContext?.block.includes('…[rehydration trimmed to context budget]')) {
        observedTrimmedCase = true;
        expect(
          result.rehydratedContext.block.endsWith('\n…[rehydration trimmed to context budget]'),
        ).toBe(true);
      }
    }

    expect(observedTrimmedCase).toBe(true);
  });

  it('safely drops rehydration (returns empty) when even 0 prose chars + trim suffix would overflow', async () => {
    const systemPrompt = 'System prompt.';
    const retainedMessages = makeMessages(6, 200);
    const triggerMessages: SessionMessage[] = [...makeMessages(20, 8_000), ...retainedMessages];
    const summaryText = '## Summary\n- Compact baseline.';
    const baseTokens =
      estimateTokens(systemPrompt) +
      estimateTokens(summaryText) +
      estimateMessagesTokens(retainedMessages);

    // Only 5 tokens of headroom — smaller than the trim suffix (~12 tokens) itself!
    const windowTokens = CONTEXT_REPLY_RESERVE_TOKENS + baseTokens + 5;

    const result = await prepareContext({
      systemPrompt,
      messages: triggerMessages,
      contextState: createDefaultContextState(),
      contextWindowTokens: windowTokens,
      activeSkillName: 'tight-skill',
      activeSkillContent: '方法论内容'.repeat(60),
      recentChapterTail: '章节尾段原文'.repeat(60),
      generate: vi.fn(async () => ({ content: summaryText })),
      abort: new AbortController().signal,
    });

    expect(result.compactionOccurred).toBe(true);
    expect(result.rehydratedContext).toBeUndefined();
    expect(result.contextState.compactedSummary).toBe(summaryText);
    expect(
      isProjectionOverflow(
        result.loadTokens,
        result.contextState.tokenCalibrationRatio,
        windowTokens,
      ),
    ).toBe(false);
  });
});
