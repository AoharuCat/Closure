import { describe, expect, it } from 'vitest';
import { derivePatternGuide } from '../src/engine/contextBuilder';

describe('derivePatternGuide（Story 1.4 §4 / Story 8.6 D10）', () => {
  it('无 projectDocument 时返回 undefined', () => {
    expect(derivePatternGuide(undefined)).toBeUndefined();
    expect(derivePatternGuide(null)).toBeUndefined();
  });

  it('projectDocument 无 creative_brief 时返回 undefined', () => {
    expect(
      derivePatternGuide({ meta: { id: 'p1' }, outline_v2: { central_conflict: 'x' } }),
    ).toBeUndefined();
  });

  it('structure_pattern 为 blank 时返回 undefined（无注入）', () => {
    expect(
      derivePatternGuide({ creative_brief: { structure_pattern: 'blank', rawRequirement: 'x' } }),
    ).toBeUndefined();
  });

  it('structure_pattern 缺省时返回 undefined', () => {
    expect(derivePatternGuide({ creative_brief: { rawRequirement: 'x' } })).toBeUndefined();
  });

  it('structure_pattern 非法时返回 undefined（safeParse 兜底，不抛错）', () => {
    expect(
      derivePatternGuide({
        creative_brief: { structure_pattern: 'not-a-pattern', rawRequirement: 'x' },
      }),
    ).toBeUndefined();
  });

  it('structure_pattern 非 blank 时包含 pattern 中文名与生长规则', () => {
    const guide = derivePatternGuide({
      creative_brief: { structure_pattern: 'lotus-converging', rawRequirement: 'x' },
    });
    expect(guide).toContain('总分总莲花');
    expect(guide).toContain('生长规则');
    expect(guide).toContain('CAUSAL');
  });
});
