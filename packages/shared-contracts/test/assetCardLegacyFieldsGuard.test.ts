import { describe, expect, it } from 'vitest';
import {
  applyAssetCardActionsWithGuard,
  assetCardsSchema,
  type AssetCard,
} from '../src/contracts/creative-fields';

function makeCharacterCard(overrides: Partial<AssetCard> = {}): AssetCard {
  return assetCardsSchema.parse([
    {
      id: 'char-1',
      type: 'character',
      name: '林雾',
      summary: '旧摘要',
      basics: { age: '22', gender: '女' },
      details: { customNote: '保留备注' },
      ...overrides,
    },
  ])[0]!;
}

describe('applyAssetCardActionsWithGuard legacyFields readonly & unknown key hygiene', () => {
  it('keeps existing legacyFields strictly untouched when agent_tool updates card with extra non-schema keys', () => {
    const existingLegacy = [{ path: '/historicalFlag', value: { keep: true } }];
    const existing = makeCharacterCard({ legacyFields: existingLegacy });

    const res = applyAssetCardActionsWithGuard(
      [existing],
      [
        {
          op: 'update_card',
          cardId: 'char-1',
          patch: {
            summary: '新摘要',
            basics: { age: '23', unknownNested: 'ignored-sub' },
            extraTopKey: 'ignored-top',
            details: { customNote: '更新备注', newDetail: '合法扩展' },
          },
        },
      ],
      { actor: 'agent_tool' },
    );

    expect(res.hasBlocked).toBe(false);
    expect(res.cards).toHaveLength(1);
    const updated = res.cards[0]!;
    expect(updated.summary).toBe('新摘要');
    expect(updated.type === 'character' && updated.basics?.age).toBe('23');
    expect(updated.type === 'character' && updated.basics?.gender).toBe('女');
    expect(updated.details).toEqual({ customNote: '更新备注', newDetail: '合法扩展' });
    expect(updated.legacyFields).toEqual(existingLegacy);
    expect((updated as Record<string, unknown>).extraTopKey).toBeUndefined();
    expect(res.ignoredUnknownFields).toEqual([
      {
        cardId: 'char-1',
        cardName: '林雾',
        ignoredPaths: expect.arrayContaining(['extraTopKey', 'basics.unknownNested']),
      },
    ]);
  });

  it('does not pollute legacyFields when existing card has legacyFields === undefined', () => {
    const existing = makeCharacterCard();
    expect(existing.legacyFields).toBeUndefined();

    const res = applyAssetCardActionsWithGuard(
      [existing],
      [
        {
          op: 'update_card',
          cardId: 'char-1',
          patch: {
            summary: '同步摘要',
            inventedKey: 'should-not-create-legacyFields',
          },
        },
      ],
      { actor: 'story_sync' },
    );

    expect(res.cards[0]?.summary).toBe('同步摘要');
    expect(res.cards[0]?.legacyFields).toBeUndefined();
    expect(res.ignoredUnknownFields).toEqual([
      { cardId: 'char-1', cardName: '林雾', ignoredPaths: ['inventedKey'] },
    ]);
  });

  it('ignores AI attempts to overwrite or fabricate legacyFields on update_card and add_card', () => {
    const existingLegacy = [{ path: '/origin', value: 'author' }];
    const existing = makeCharacterCard({ legacyFields: existingLegacy });

    const updateRes = applyAssetCardActionsWithGuard(
      [existing],
      [
        {
          op: 'update_card',
          cardId: 'char-1',
          patch: {
            summary: '合法更新',
            legacyFields: [{ path: '/tampered', value: 'bad' }],
          },
        },
      ],
      { actor: 'agent_tool' },
    );
    expect(updateRes.cards[0]?.summary).toBe('合法更新');
    expect(updateRes.cards[0]?.legacyFields).toEqual(existingLegacy);
    expect(updateRes.ignoredUnknownFields).toEqual([
      { cardId: 'char-1', cardName: '林雾', ignoredPaths: ['legacyFields'] },
    ]);

    const onlyLegacyRes = applyAssetCardActionsWithGuard(
      [existing],
      [
        {
          op: 'update_card',
          cardId: 'char-1',
          patch: { legacyFields: [{ path: '/only-tamper', value: 1 }] },
        },
      ],
      { actor: 'agent_tool' },
    );
    expect(onlyLegacyRes.cards[0]?.legacyFields).toEqual(existingLegacy);
    expect(onlyLegacyRes.ignoredUnknownFields).toEqual([
      { cardId: 'char-1', cardName: '林雾', ignoredPaths: ['legacyFields'] },
    ]);

    const addRes = applyAssetCardActionsWithGuard(
      [],
      [
        {
          op: 'add_card',
          card: makeCharacterCard({
            id: 'char-new',
            name: '新角色',
            legacyFields: [{ path: '/fabricated', value: true }],
          }),
        },
      ],
      { actor: 'agent_tool' },
    );
    expect(addRes.cards).toHaveLength(1);
    expect(addRes.cards[0]?.legacyFields).toBeUndefined();
    expect(addRes.ignoredUnknownFields).toEqual([
      { cardId: 'char-new', cardName: '新角色', ignoredPaths: ['legacyFields'] },
    ]);
  });

  it('does not falsely report legacyFields as ignored when update_card patch passes legacyFields: undefined', () => {
    const existingLegacy = [{ path: '/origin', value: 'author' }];
    const existing = makeCharacterCard({ legacyFields: existingLegacy });

    const res = applyAssetCardActionsWithGuard(
      [existing],
      [
        {
          op: 'update_card',
          cardId: 'char-1',
          patch: { summary: '仅改摘要', legacyFields: undefined },
        },
      ],
      { actor: 'agent_tool' },
    );

    expect(res.cards[0]?.summary).toBe('仅改摘要');
    expect(res.cards[0]?.legacyFields).toEqual(existingLegacy);
    expect(res.ignoredUnknownFields).toBeUndefined();
  });
});
