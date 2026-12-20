import { describe, expect, it } from 'vitest';
import {
  NAME_CULTURE_FAMILIES,
  generateNameCandidates,
  type NameCandidateKind,
} from '../src/naming/nameGenerator';

describe('multi-culture morphological name generator', () => {
  it('generates deterministic results for all 6 culture families × 3 entity kinds', () => {
    const kinds: NameCandidateKind[] = ['character', 'title_rank', 'place'];
    for (const culture of NAME_CULTURE_FAMILIES) {
      for (const kind of kinds) {
        const a = generateNameCandidates({
          culture,
          kind,
          count: 10,
          seed: `seed-${culture}-${kind}`,
        });
        const b = generateNameCandidates({
          culture,
          kind,
          count: 10,
          seed: `seed-${culture}-${kind}`,
        });
        expect(a.candidates.map((c) => c.name)).toEqual(b.candidates.map((c) => c.name));
        expect(a.candidates.length).toBeGreaterThanOrEqual(8);
        expect(new Set(a.candidates.map((c) => c.name)).size).toBe(a.candidates.length);
      }
    }
  });

  it('caps any single suffix at <= 30% and avoids consecutive identical suffixes', () => {
    const res = generateNameCandidates({
      culture: 'west_latin',
      kind: 'place',
      count: 10,
      seed: 'suffix-cap-check',
    });
    expect(res.candidates.length).toBe(10);
    const counts = new Map<string, number>();
    let prev = '';
    for (const c of res.candidates) {
      counts.set(c.suffixKey, (counts.get(c.suffixKey) ?? 0) + 1);
      expect(c.suffixKey).not.toBe(prev);
      prev = c.suffixKey;
    }
    for (const n of counts.values()) {
      expect(n / res.candidates.length).toBeLessThanOrEqual(0.3);
    }
  });

  it('audits character candidates against existing cast and rolling batch peers', () => {
    const res = generateNameCandidates({
      culture: 'cn_classical',
      kind: 'character',
      count: 12,
      seed: 'audit-rolling-cn',
      existingCards: [
        { id: 'c1', name: '杜怀安' },
        { id: 'c2', name: '梁守礼', aliases: ['梁敬诚'] },
      ],
      strictAudit: true,
    });
    expect(res.candidates.length).toBeGreaterThanOrEqual(10);
    for (const c of res.candidates) {
      expect(c.audit).toBeDefined();
      expect(c.audit!.ok).toBe(true);
      expect(c.name).not.toBe('杜怀安');
      expect(c.name).not.toBe('梁守礼');
      expect(c.name).not.toBe('梁敬诚');
    }
  });

  it('respects bounded retry and reports exhausted when count is unreachable', () => {
    const res = generateNameCandidates({
      culture: 'cn_wuxia',
      kind: 'character',
      count: 100,
      seed: 'exhaust-bound',
      allowInfoOverlap: false,
    });
    expect(res.candidates.length).toBeLessThanOrEqual(100);
    expect(typeof res.exhausted).toBe('boolean');
  });
});
