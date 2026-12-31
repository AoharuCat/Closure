import { describe, expect, it } from 'vitest';
import { normalizeLlmBriefPatch } from '../src/nodes/briefPatchNormalizer';

describe('briefPatchNormalizer — manipulationDirectives enum hygiene', () => {
  it('normalizes close mode/action aliases and drops malformed directive items while preserving valid entries', () => {
    const normalized = normalizeLlmBriefPatch({
      manipulationDirectives: [
        {
          mode: 'suspense-unknown',
          actions: ['withhold', 'dramaticIrony', 'bogus_action'],
          forbiddenMoves: ['  剧透真凶  ', ''],
          target: ['线索甲', '线索乙'],
        },
        {
          mode: 'totally_invented_mode',
          actions: ['plant'],
        },
        {
          mode: 'subjective_misdirection',
          actions: ['plant', 'release'],
          forbiddenMoves: '  不要剧透真凶  ',
        },
        {
          mode: 'protagonist_advantage',
          actions: ['plant'],
          forbiddenMoves: { bad: true },
        },
        {
          mode: 'reveal_first',
          actions: ['not_valid'],
        },
      ],
    });
    expect(normalized.manipulationDirectives).toEqual([
      {
        mode: 'sustain_unknown',
        actions: ['withhold', 'dramatic_irony'],
        forbiddenMoves: ['剧透真凶'],
        target: '线索甲；线索乙',
      },
      {
        mode: 'subjective_mislead',
        actions: ['plant', 'release'],
        forbiddenMoves: ['不要剧透真凶'],
      },
      {
        mode: 'protagonist_advantage',
        actions: ['plant'],
      },
    ]);
  });

  it('returns undefined when every manipulationDirective item is malformed so base brief stays valid', () => {
    const normalized = normalizeLlmBriefPatch({
      manipulationDirectives: [{ mode: 'bad_mode', actions: ['plant'] }, null],
    });
    expect(normalized.manipulationDirectives).toBeUndefined();
  });
});
