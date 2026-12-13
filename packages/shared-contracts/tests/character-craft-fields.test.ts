import { describe, expect, it } from 'vitest';
import {
  applyAssetCardActions,
  applyAssetCardActionsWithGuard,
  assetCardSchema,
  characterAppearanceSchema,
  characterFieldsSchema,
  characterIdleActionsSchema,
  checkCharacterTierCompleteness,
  type CharacterAssetCard,
} from '../src/contracts/creative-fields';

describe('Wave 9 (Plan B): characterFieldsSchema 3 lightweight optional craft fields', () => {
  it('remains 100% backward compatible with legacy character cards lacking the 3 new fields', () => {
    const parsed = assetCardSchema.safeParse({
      id: 'char-legacy',
      type: 'character',
      name: '沈清河',
      personality: {
        coreTraits: ['冷静', '克制'],
        surface: '温文尔雅的观星官',
        innerTruth: '背负灭门旧案的复仇者',
      },
      appearance: {
        visualSignature: '眉尾一痕旧疤',
        attireAndDemeanor: '青灰长衫，步履无声',
        habitualGesture: '思索时轻叩玉尺',
      },
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success || parsed.data.type !== 'character') return;
    expect(parsed.data.personality?.socialMask).toBeUndefined();
    expect(parsed.data.appearance?.ironicProp).toBeUndefined();
    expect(parsed.data.appearance?.idleActions).toBeUndefined();
  });

  it('parses personality.socialMask, appearance.ironicProp, and three-state appearance.idleActions', () => {
    const parsed = assetCardSchema.safeParse({
      id: 'char-layered',
      type: 'character',
      name: '砂金式角色',
      personality: {
        coreTraits: ['敏锐', '赌性'],
        surface: '浮夸爱笑的高阶掮客',
        socialMask: '用漫不经心的豪赌与自嘲做社交防线，把所有人都拖入他预设的筹码局',
        innerTruth: '深信自己是被幸运遗弃的幸存者，随时准备押上性命证明存在',
      },
      appearance: {
        visualSignature: '颈侧一道被高领半遮的旧烙印',
        attireAndDemeanor: '剪裁张扬的丝绒礼服，左袖口故意多解一颗扣子',
        habitualGesture: '谈判时指尖翻转筹码',
        ironicProp: '一枚刻着早已失效的奴隶编号、却镶满宝石的镀金怀表',
        idleActions: {
          relaxed: '靠在窗边漫无目的地抛接一枚缺口筹码，眼神放空',
          tenseOrLying: '笑意反而加深半寸，左手拇指无意识摩挲颈侧高领边缘',
          combatResolve: '停止转币，将筹码稳稳扣入掌心并摘下左腕手套',
        },
      },
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success || parsed.data.type !== 'character') return;
    expect(parsed.data.personality?.socialMask).toContain('社交防线');
    expect(parsed.data.appearance?.ironicProp).toContain('镀金怀表');
    expect(parsed.data.appearance?.idleActions).toEqual({
      relaxed: '靠在窗边漫无目的地抛接一枚缺口筹码，眼神放空',
      tenseOrLying: '笑意反而加深半寸，左手拇指无意识摩挲颈侧高领边缘',
      combatResolve: '停止转币，将筹码稳稳扣入掌心并摘下左腕手套',
    });
  });

  it('accepts partial idleActions (only 1 or 2 states filled) and standalone sub-schemas', () => {
    expect(characterIdleActionsSchema.parse({ relaxed: '转笔发呆' })).toEqual({
      relaxed: '转笔发呆',
    });
    expect(
      characterAppearanceSchema.parse({
        ironicProp: '磨损的廉价塑料发卡',
        idleActions: { tenseOrLying: '反复扯平裙摆褶皱' },
      }),
    ).toEqual({
      ironicProp: '磨损的廉价塑料发卡',
      idleActions: { tenseOrLying: '反复扯平裙摆褶皱' },
    });
    expect(
      characterFieldsSchema.parse({ personality: { socialMask: '礼貌疏离的笑面虎' } }),
    ).toEqual({
      personality: { socialMask: '礼貌疏离的笑面虎' },
    });
  });

  it('deep-merges update_card via agent_tool without clobbering sibling personality / appearance / idleActions keys', () => {
    const initial = assetCardSchema.parse({
      id: 'char-merge',
      type: 'character',
      name: '林雾',
      personality: {
        coreTraits: ['沉稳'],
        surface: '冷淡寡言',
        innerTruth: '极度怕失去同伴',
      },
      appearance: {
        visualSignature: '银灰短发',
        idleActions: {
          relaxed: '低头擦拭镜片',
          tenseOrLying: '下意识按住左腕旧伤',
        },
      },
    }) as CharacterAssetCard;

    const updated = applyAssetCardActions(
      [initial],
      [
        {
          op: 'update_card',
          cardId: 'char-merge',
          patch: {
            personality: {
              socialMask: '用公事公办的冷幽默把所有试探挡在三尺之外',
            },
            appearance: {
              ironicProp: '挂在战术腰带上的掉漆招财猫挂件',
              idleActions: {
                combatResolve: '单手摘下眼镜收进胸袋，肩线骤然压低',
              },
            },
          },
        },
      ],
      { actor: 'agent_tool', now: '2026-11-29T05:40:00.000Z' },
    )[0] as CharacterAssetCard;

    expect(updated.personality).toEqual({
      coreTraits: ['沉稳'],
      surface: '冷淡寡言',
      socialMask: '用公事公办的冷幽默把所有试探挡在三尺之外',
      innerTruth: '极度怕失去同伴',
    });
    expect(updated.appearance).toEqual({
      visualSignature: '银灰短发',
      ironicProp: '挂在战术腰带上的掉漆招财猫挂件',
      idleActions: {
        relaxed: '低头擦拭镜片',
        tenseOrLying: '下意识按住左腕旧伤',
        combatResolve: '单手摘下眼镜收进胸袋，肩线骤然压低',
      },
    });
    expect(updated.aiSupplement?.updatedPaths).toEqual(
      expect.arrayContaining([
        'personality.socialMask',
        'appearance.ironicProp',
        'appearance.idleActions.combatResolve',
      ]),
    );

    const reverted = applyAssetCardActions(
      [updated],
      [{ op: 'revert_ai_supplement', cardId: 'char-merge' }],
      { actor: 'author_ui' },
    )[0] as CharacterAssetCard;

    expect(reverted.personality?.socialMask).toBeUndefined();
    expect(reverted.appearance?.ironicProp).toBeUndefined();
    expect(reverted.appearance?.idleActions).toEqual({
      relaxed: '低头擦拭镜片',
      tenseOrLying: '下意识按住左腕旧伤',
    });
  });

  it('protects the 3 new fields under core_identity lock against agent_tool while allowing author_ui', () => {
    const lockedCard = assetCardSchema.parse({
      id: 'char-locked',
      type: 'character',
      name: '白鸦',
      locked: true,
      lockScope: 'core_identity',
    }) as CharacterAssetCard;

    const aiRes = applyAssetCardActionsWithGuard(
      [lockedCard],
      [
        {
          op: 'update_card',
          cardId: 'char-locked',
          patch: {
            personality: { socialMask: '强行改写' },
            appearance: {
              ironicProp: '强行加道具',
              idleActions: { relaxed: '强行加微动作' },
            },
          },
        },
      ],
      { actor: 'agent_tool' },
    );

    expect(aiRes.hasBlocked).toBe(true);
    expect(aiRes.blocked[0]?.blockedPaths).toEqual(
      expect.arrayContaining([
        'personality.socialMask',
        'appearance.ironicProp',
        'appearance.idleActions.relaxed',
      ]),
    );

    const authorRes = applyAssetCardActionsWithGuard(
      [lockedCard],
      [
        {
          op: 'update_card',
          cardId: 'char-locked',
          patch: {
            personality: { socialMask: '作者亲手写的假面' },
            appearance: { ironicProp: '作者亲手写的信物' },
          },
        },
      ],
      { actor: 'author_ui' },
    );
    expect(authorRes.hasBlocked).toBe(false);
    const saved = authorRes.cards[0] as CharacterAssetCard;
    expect(saved.personality?.socialMask).toBe('作者亲手写的假面');
    expect(saved.appearance?.ironicProp).toBe('作者亲手写的信物');
  });

  it('recognizes socialMask, ironicProp, and idleActions in Tier S completeness checks', () => {
    const sCard = assetCardSchema.parse({
      id: 'char-s',
      type: 'character',
      name: '陆沉',
      characterTier: 'S',
      desireAndBottomline: { coreDesire: '守住旧城', coreFear: '再次失约' },
      personality: {
        coreTraits: ['克制'],
        socialMask: '永远笑脸迎人的旧书店老板',
      },
      appearance: {
        ironicProp: '指针永远停在午夜的铜怀表',
      },
      voice: { speechStyle: '慢半拍的冷笑话' },
      abilities: { core: ['回溯三秒'], cost: '耳鸣失聪' },
      narrative: { storyFunction: '主角' },
    }) as CharacterAssetCard;

    const report = checkCharacterTierCompleteness(sCard, [
      { character_id: 'char-s', start_state: '隐居旧书店的冷面老板' },
    ]);
    expect(report.complete).toBe(true);
    expect(report.missingAnchors).toEqual([]);

    const idleOnlyCard = assetCardSchema.parse({
      ...sCard,
      id: 'char-s-idle',
      appearance: {
        idleActions: { combatResolve: '反手扣上袖扣' },
      },
    }) as CharacterAssetCard;
    const idleReport = checkCharacterTierCompleteness(idleOnlyCard, [
      { character_id: 'char-s-idle', start_state: '旧城守夜人' },
    ]);
    expect(idleReport.complete).toBe(true);
    expect(idleReport.missingAnchors).toEqual([]);
  });
});
