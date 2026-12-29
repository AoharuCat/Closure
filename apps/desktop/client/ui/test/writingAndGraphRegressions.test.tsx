import type { CharacterAssetCard } from '@closure/shared-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCharacterLoreIndex,
  findCharacterLoreAtOffset,
  findCharacterLoreAtPointer,
} from '../src/features/editor/characterLoreHoverExtension';

describe('characterLoreHoverExtension (dot-separated names & pointer fallback)', () => {
  it('indexes dot-separated short names and derivedTerms, drops cross-card collisions, and preserves hidden masquerade precedence', () => {
    const cards: CharacterAssetCard[] = [
      {
        id: 'char-mira',
        type: 'character',
        name: '米拉·科瓦尔',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
        namingProfile: {
          derivedTerms: ['米拉小姐', '灰枭'],
        },
      },
      {
        id: 'char-irina',
        type: 'character',
        name: '伊琳娜·科瓦尔',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
      {
        id: 'char-beata',
        type: 'character',
        name: '贝娅塔·卢比茨',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
        masqueradeIdentities: [
          {
            personaId: 'p-owl',
            codename: '灰枭',
            layer: 'hidden_mastermind',
            isolationAnchors: [],
            knownByCharacterIds: [],
            status: 'tightly_hidden',
          },
        ],
      },
      {
        id: 'char-collision-primary',
        type: 'character',
        name: '卢比茨',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ];

    const index = buildCharacterLoreIndex(cards);

    // (a) Full dot-separated name resolves on short given name without polluting fallback aliases
    const miraHit = findCharacterLoreAtOffset('灯下，米拉低头核对账本。', 4, index);
    expect(miraHit?.entry.cardId).toBe('char-mira');
    expect(miraHit?.matchedTerm).toBe('米拉');
    expect(miraHit?.entry.aliases).toEqual([]);

    const miraDerivedHit = findCharacterLoreAtOffset('门外传来米拉小姐的脚步声。', 5, index);
    expect(miraDerivedHit?.entry.cardId).toBe('char-mira');
    expect(miraDerivedHit?.matchedTerm).toBe('米拉小姐');

    // (b) Shared surname '科瓦尔' colliding across >= 2 cards is dropped; non-colliding given name resolves
    expect(index.bindings.some((b) => b.term === '科瓦尔')).toBe(false);
    expect(findCharacterLoreAtOffset('科瓦尔站在窗边。', 1, index)).toBeNull();
    expect(findCharacterLoreAtOffset('伊琳娜转身合上卷宗。', 1, index)?.entry.cardId).toBe(
      'char-irina',
    );

    // Derived segment matching another card's explicit primary name resolves strictly to that explicit card
    const explicitHit = findCharacterLoreAtOffset('卢比茨推门而入。', 1, index);
    expect(explicitHit?.entry.cardId).toBe('char-collision-primary');
    expect(findCharacterLoreAtOffset('贝娅塔记下时间。', 1, index)?.entry.cardId).toBe(
      'char-beata',
    );

    // (c) Derived term colliding with another card's hidden masquerade preserves anti-spoiler precedence
    const masqHit = findCharacterLoreAtOffset('暗线签收人写着灰枭。', 8, index);
    expect(masqHit?.entry.cardId).toBe('char-beata');
    expect(masqHit?.matchedTerm).toBe('灰枭');
    expect(masqHit?.matchedHiddenMasquerade).toBe(true);
  });

  it('falls back to caretRangeFromPoint when caretPositionFromPoint returns a non-text node', () => {
    const index = buildCharacterLoreIndex([
      {
        id: 'char-mira',
        type: 'character',
        name: '米拉·科瓦尔',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ]);
    const textNode = document.createTextNode('夜风里，米拉收起怀表。');
    const div = document.createElement('div');
    div.appendChild(textNode);

    const docAny = document as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const origPos = docAny.caretPositionFromPoint;
    const origRange = docAny.caretRangeFromPoint;
    const rangeSpy = vi.fn(
      () => ({ startContainer: textNode, startOffset: 5 }) as unknown as Range,
    );

    docAny.caretPositionFromPoint = vi.fn(() => ({ offsetNode: div, offset: 0 }));
    docAny.caretRangeFromPoint = rangeSpy;
    try {
      const hit = findCharacterLoreAtPointer(120, 80, div, index);
      expect(rangeSpy).toHaveBeenCalledWith(120, 80);
      expect(hit?.entry.cardId).toBe('char-mira');
      expect(hit?.matchedTerm).toBe('米拉');
    } finally {
      if (origPos === undefined) delete docAny.caretPositionFromPoint;
      else docAny.caretPositionFromPoint = origPos;
      if (origRange === undefined) delete docAny.caretRangeFromPoint;
      else docAny.caretRangeFromPoint = origRange;
    }
  });
});
