import { describe, expect, it } from 'vitest';
import type { SessionMessage } from '../src/types';
import { pruneContextDeterministically } from '../src/context/contextManager';
import {
  STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO,
  STEPPED_WINDOW_DEFAULT_K,
  computeHysteresisTargetTokens,
  computeSteppedCutoff,
  selectSteppedFoldPrefix,
} from '../src/context/steppedSlidingWindow';

function makeBigToolMessage(idx: number): SessionMessage {
  const big = `HEAD_${idx} ${'x'.repeat(2_000)} TAIL_${idx}`;
  return {
    id: `tool-${idx}`,
    role: 'tool',
    content: big,
    toolResults: [{ toolCallId: `tc-${idx}`, toolName: 'read_chapters', output: big }],
    createdAt: idx + 1,
  };
}

function makeAssistantCall(idx: number, signed = false): SessionMessage {
  return {
    id: `asst-${idx}`,
    role: 'assistant',
    content: `step ${idx}`,
    ...(signed ? { reasoning: 'chain', reasoningSignature: `sig-${idx}` } : {}),
    toolCalls: [{ id: `tc-${idx}`, name: 'read_chapters', arguments: '{}' }],
    createdAt: idx + 1,
  };
}

describe('steppedSlidingWindow + contextManager K-stepped pruning (P1-12B)', () => {
  it('quantizes cutoffs in K=4 steps and computes 0.85 hysteresis target tokens', () => {
    expect(STEPPED_WINDOW_DEFAULT_K).toBe(4);
    expect(STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO).toBe(0.85);
    expect(computeSteppedCutoff(7, 6)).toBe(0);
    expect(computeSteppedCutoff(9, 6)).toBe(0);
    expect(computeSteppedCutoff(10, 6)).toBe(4);
    expect(computeSteppedCutoff(11, 6)).toBe(4);
    expect(computeSteppedCutoff(12, 6)).toBe(4);
    expect(computeSteppedCutoff(13, 6)).toBe(4);
    expect(computeSteppedCutoff(14, 6)).toBe(8);
    expect(computeHysteresisTargetTokens(10_000)).toBe(8_500);
    expect(computeHysteresisTargetTokens(0)).toBe(0);
  });

  it('selectSteppedFoldPrefix is a no-op under maxTokens and snaps fold boundaries to multiples of K above maxTokens', () => {
    const noOp = selectSteppedFoldPrefix({
      totalItems: 12,
      currentTokens: 9_000,
      maxTokens: 10_000,
      candidates: [
        { index: 0, reducibleTokens: 1_500 },
        { index: 1, reducibleTokens: 1_500 },
      ],
    });
    expect(noOp.triggered).toBe(false);
    expect(noOp.selectedIndices).toEqual([]);

    const plan = selectSteppedFoldPrefix({
      totalItems: 12,
      currentTokens: 10_500,
      maxTokens: 10_000,
      candidates: [
        { index: 0, reducibleTokens: 1_200 },
        { index: 1, reducibleTokens: 1_200 },
        { index: 2, reducibleTokens: 800 },
        { index: 3, reducibleTokens: 600 },
        { index: 5, reducibleTokens: 900 },
      ],
    });
    expect(plan.triggered).toBe(true);
    expect(plan.targetTokens).toBe(8_500);
    // Reaching <= 8500 happens at index 1 -> quantized up to K=4 => foldEndExclusive = 4
    expect(plan.foldEndExclusive).toBe(4);
    expect(plan.selectedIndices).toEqual([0, 1, 2, 3]);
    expect(plan.projectedTokens).toBeLessThanOrEqual(8_500);
  });

  it('keeps pruned prefix byte-identical across K-1 turns in pruneContextDeterministically while protecting critical & signed reasoning', () => {
    const baseHistory: SessionMessage[] = [
      makeAssistantCall(0, true),
      makeBigToolMessage(1),
      {
        id: 'crit-2',
        role: 'tool',
        retention: 'critical',
        content: 'CRITICAL '.repeat(300),
        toolResults: [
          { toolCallId: 'tc-crit', toolName: 'inspect_world', output: 'CRITICAL '.repeat(300) },
        ],
        createdAt: 3,
      },
      makeBigToolMessage(3),
      makeAssistantCall(4),
      makeBigToolMessage(5),
      makeAssistantCall(6),
      makeBigToolMessage(7),
      { id: 'u-8', role: 'user', content: 'turn 8', createdAt: 9 },
      { id: 'a-9', role: 'assistant', content: 'reply 9', createdAt: 10 },
    ];

    // Lengths 10, 11, 12, 13 with preserveRecent=6 => rawCutoff 4,5,6,7 => quantized cutoff stays at 4!
    const snap10 = pruneContextDeterministically({ messages: baseHistory, preserveRecent: 6 });
    const history11: SessionMessage[] = [
      ...baseHistory,
      { id: 'u-10', role: 'user', content: 'turn 10', createdAt: 11 },
    ];
    const history12: SessionMessage[] = [
      ...history11,
      { id: 'a-11', role: 'assistant', content: 'reply 11', createdAt: 12 },
    ];
    const history13: SessionMessage[] = [
      ...history12,
      { id: 'u-12', role: 'user', content: 'turn 12', createdAt: 13 },
    ];

    const snap11 = pruneContextDeterministically({ messages: history11, preserveRecent: 6 });
    const snap12 = pruneContextDeterministically({ messages: history12, preserveRecent: 6 });
    const snap13 = pruneContextDeterministically({ messages: history13, preserveRecent: 6 });

    const prefix10 = JSON.stringify(snap10.messages.slice(0, 10));
    expect(JSON.stringify(snap11.messages.slice(0, 10))).toBe(prefix10);
    expect(JSON.stringify(snap12.messages.slice(0, 10))).toBe(prefix10);
    expect(JSON.stringify(snap13.messages.slice(0, 10))).toBe(prefix10);
    // Index 5 was NOT yet pruned at len 10..13 because quantized cutoff stayed at 4
    expect(snap13.messages[5]?.toolResults?.[0]?.output).not.toContain('50% 确定性剪枝');

    // Length 14 => rawCutoff=8 => quantized cutoff jumps cleanly to 8, now pruning indices 5 and 7!
    const history14: SessionMessage[] = [
      ...history13,
      { id: 'a-13', role: 'assistant', content: 'reply 13', createdAt: 14 },
    ];
    const snap14 = pruneContextDeterministically({ messages: history14, preserveRecent: 6 });
    expect(snap14.messages[5]?.toolResults?.[0]?.output).toContain('50% 确定性剪枝');
    expect(snap14.messages[7]?.toolResults?.[0]?.output).toContain('50% 确定性剪枝');

    // Invariants preserved: signed reasoning untouched, critical untouched, toolCallId intact
    expect(snap14.messages[0]).toBe(baseHistory[0]);
    expect(snap14.messages[2]).toBe(baseHistory[2]);
    expect(snap14.messages[1]?.toolResults?.[0]?.toolCallId).toBe('tc-1');
    expect(snap14.messages[5]?.toolResults?.[0]?.toolCallId).toBe('tc-5');
  });
});
