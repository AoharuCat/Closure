import { describe, expect, it } from 'vitest';
import {
  PROTECTED_CORE_FIELD_PREFIXES,
  applyAssetCardActions,
  applyAssetCardActionsWithGuard,
  assetCardActionSchema,
  assetCardBaseSchema,
  assetCardSchema,
  assetCardTypeSchema,
  assetCardsSchema,
  checkLockedCardMutation,
  compileSettingPrefix,
  creativeBriefSchema,
  isAssetCardLocked,
  outlineV2Schema,
  resolveAssetCardLockScope,
  summarizeWorldGuardrails,
  worldGuardrailsSchema,
  worldSettingSchema,
  type AssetCard,
} from '../src';
import {
  ALL_GUARDRAIL_MODULE_KEYS,
  CORE_GUARDRAIL_MODULE_KEYS,
  GUARDRAIL_MODULE_CATALOG,
  SPECIALIZED_GUARDRAIL_MODULE_KEYS,
  buildRecommendedWorldGuardrails,
  resolveVisibleGuardrailModules,
} from '../src/contracts/world-guardrail-presets';

describe('Wave 1A creative-fields additive schemas & backward compatibility', () => {
  it('parses legacy minimal creative_brief, outline_v2, world_setting, and asset_cards without migration', () => {
    const brief = creativeBriefSchema.parse({
      rawRequirement: '写一部传统凡人流修仙小说',
    });
    expect(brief.narrative_perspective).toBeUndefined();
    expect(
      creativeBriefSchema.parse({
        rawRequirement: '兼容 LLM 输出 null',
        narrative_perspective: null,
      }).narrative_perspective,
    ).toBeNull();

    const outline = outlineV2Schema.parse({});
    expect(outline.opening_anchor).toBeUndefined();
    expect(outline.ending_anchor).toBeUndefined();
    expect(
      outlineV2Schema.parse({ opening_anchor: null, ending_anchor: null }).opening_anchor,
    ).toBeNull();

    const world = worldSettingSchema.parse({});
    expect(world.world_guardrails).toBeUndefined();
    expect(worldSettingSchema.parse({ world_guardrails: null }).world_guardrails).toBeNull();

    const cards = assetCardsSchema.parse([
      { id: 'char-linye', type: 'character', name: '林夜' },
      { id: 'gf-bell', type: 'golden_finger', name: '残响铜铃' },
    ]);
    expect(cards).toHaveLength(2);
    expect(cards[0].lockScope).toBeUndefined();
    expect(cards[0].aiSupplement).toBeUndefined();
  });

  it('validates narrative_perspective in creativeBriefSchema and 4x2 mirror anchors in outlineV2Schema', () => {
    const brief = creativeBriefSchema.parse({
      rawRequirement: '第一人称悬疑怪谈',
      narrative_perspective: {
        person: 'first_person',
        pov_mode: 'single_limited',
        protagonist_focus: 'male_lead',
        viewpoint_notes: '严守“我”的感官视野盲区，禁止上帝视角剧透幕后黑手心理',
      },
    });
    expect(brief.narrative_perspective?.person).toBe('first_person');
    expect(brief.narrative_perspective?.pov_mode).toBe('single_limited');
    expect(brief.narrative_perspective?.viewpoint_notes).toContain('感官视野盲区');

    const outline = outlineV2Schema.parse({
      main_goal: '揭穿残响怪谈真相并活着走出终焉车站',
      opening_anchor: {
        premise_snapshot: '雾港市午夜末班地铁驶入不存在的第14站',
        inciting_conflict: '车厢广播宣读三条自相矛盾的乘客守则，违者抹杀',
        protagonist_start_state: '失忆实习法医，仅携一把解剖刀与半页染血车票',
        opening_hook: '第三章末发现列车长尸体竟长着主角自己的脸',
      },
      ending_anchor: {
        finale_snapshot: '黎明阳光照进废弃十年的雾港旧站台',
        resolution_method: '利用底层真规则的因果闭环反向封印母体污染源',
        protagonist_end_state: '找回完整记忆并接任雾港守夜人，甘愿背负遗忘代价',
        emotional_aftertaste: '孤独却释然的克制救赎感',
      },
    });
    expect(outline.opening_anchor?.opening_hook).toContain('自己的脸');
    expect(outline.ending_anchor?.emotional_aftertaste).toBe('孤独却释然的克制救赎感');
  });

  it('validates world_guardrails six pillars and enforces reversal foreshadow count bounds', () => {
    const ws = worldSettingSchema.parse({
      premise: '灵气枯竭末法时代',
      world_guardrails: {
        presetPackId: 'male-progression',
        rationalAntagonistAndAntiSycophancy: {
          enabled: true,
          antiSycophancy: true,
          boundedRationalityVillains: true,
          independentNpcAgendas: true,
          defaultResourceHierarchyRule: '外门执事最多调动三名护卫，严禁私调护宗大阵',
        },
        reversalThreeConditions: {
          enabled: true,
          requireInterestOrCognitionShift: true,
          minForeshadowCount: 3,
          requireMatchingHeavyCost: true,
          customBottomLine: '血海深仇绝不因口头劝说和解',
        },
        antiDeusExMachinaAndSanderson: {
          enabled: true,
          forbidUnplantedSaviorOrPower: true,
          enforceThreeLegalEntrances: true,
          preferDepthOverNewSystems: true,
        },
        powerAndMapGuard: {
          enabled: true,
          ceilingSummary: '大乘期可碎百里山脉但无法逆转生死轮回',
          socialReferenceConstant: '凡俗王朝百万禁军可围杀筑基修士',
          tierAnchors: [
            {
              tierName: '筑基期',
              concreteBenchmark: '御剑日行千里，全力一击劈开城门楼',
              scarcityNote: '百里县城仅一两位坐镇',
            },
          ],
          crossTierRule: '越阶杀敌必碎本命法器并卧床修养三章以上',
          mapTransitionRule: '升入中州必须延续南疆血傀宗上宗暗线',
        },
        romanceAndPersonaGuard: { enabled: false },
        canonAndRuleGuard: { enabled: false },
      },
    });
    expect(ws.world_guardrails?.powerAndMapGuard?.tierAnchors).toHaveLength(1);
    expect(ws.world_guardrails?.reversalThreeConditions?.minForeshadowCount).toBe(3);

    expect(() =>
      worldGuardrailsSchema.parse({
        reversalThreeConditions: { minForeshadowCount: 0 },
      }),
    ).toThrow();
    expect(() =>
      worldGuardrailsSchema.parse({
        reversalThreeConditions: { minForeshadowCount: 6 },
      }),
    ).toThrow();
  });

  it('validates character masqueradeIdentities + npcAutonomy and golden_finger suppressionArcs', () => {
    const charCard = assetCardSchema.parse({
      id: 'char-linye',
      type: 'character',
      name: '林夜',
      lockScope: 'core_identity',
      masqueradeIdentities: [
        {
          personaId: 'mask-owl',
          codename: '灰鸮',
          layer: 'mid_alias',
          publicMask: '暗网悬赏榜第三的哑巴机械师',
          isolationAnchors: ['全程使用骨传导变声器', '左手法术习惯伪装成右撇子枪械师'],
          knownByCharacterIds: ['char-luchen'],
          status: 'tightly_hidden',
          unmaskCondition: '为救苏晚晴被迫在众目睽睽下动用本命古铃',
          plannedRevealEpisodeRef: 'ep-42',
        },
      ],
      npcAutonomy: {
        independentAgenda: '暗中搜集兄长失踪真相，不为主角无偿卖命',
        localSuperiority: '黑市情报网与古文字破译能力远胜主角',
        resourceCeiling: '仅能调动灰街三间安全屋与两条走私渠道',
        flipPrerequisites: '发现商会高层亲手献祭其兄长，且前文埋满两次账本异常伏笔',
      },
    });
    expect(charCard.type).toBe('character');
    if (charCard.type === 'character') {
      expect(charCard.masqueradeIdentities?.[0].codename).toBe('灰鸮');
      expect(charCard.masqueradeIdentities?.[0].knownByCharacterIds).toEqual(['char-luchen']);
      expect(charCard.npcAutonomy?.localSuperiority).toContain('黑市情报网');
    }

    const gfCard = assetCardSchema.parse({
      id: 'gf-bell',
      type: 'golden_finger',
      name: '残响铜铃',
      suppressionArcs: [
        {
          arcId: 'seal-vol3',
          title: '冥河反噬休眠期',
          currentlyActive: true,
          volumeIndex: 3,
          phaseRef: 'phase-3',
          fromEpisodeId: 'ep-31',
          toEpisodeId: 'ep-39',
          triggerCondition: '强行回溯城主死因导致器灵裂纹过载',
          suppressionMode: 'downgraded_subaccount',
          forbiddenCapabilities: ['时间回溯', '真名窥探'],
          protagonistFallbackMeans: '凭借前两卷积累的法医验尸功底与灰街人脉破局',
          breakthroughCondition: '集齐三枚忘川冥铁重铸铃舌',
          postEvolutionNote: '解封后进化为群体记忆共鸣且消除失明副作用',
        },
      ],
    });
    expect(gfCard.type).toBe('golden_finger');
    if (gfCard.type === 'golden_finger') {
      expect(gfCard.suppressionArcs?.[0].currentlyActive).toBe(true);
      expect(gfCard.suppressionArcs?.[0].suppressionMode).toBe('downgraded_subaccount');
    }

    const baseCheck = assetCardBaseSchema.parse({
      id: 'base-1',
      name: '基础卡',
      locked: true,
      lockScope: 'full_card',
      aiSupplement: {
        pendingReview: true,
        kind: 'new_card',
        source: 'story_sync',
        sourceChapterRef: 'ch-06',
        sourceChapterDisplayNumber: '6',
        updatedAt: '2026-11-15T00:00:00.000Z',
      },
    });
    expect(baseCheck.lockScope).toBe('full_card');
    expect(baseCheck.aiSupplement?.sourceChapterDisplayNumber).toBe('6');
  });
});

describe('Wave 1A card lock guard engine & AI supplement provenance', () => {
  const makeLockedHero = (lockScope?: 'core_identity' | 'full_card'): AssetCard =>
    assetCardSchema.parse({
      id: 'char-hero',
      type: 'character',
      name: '林夜',
      locked: true,
      ...(lockScope ? { lockScope } : {}),
      basics: {
        gender: '男',
        age: '19',
        aliases: ['阿夜'],
      },
      personality: {
        coreTraits: ['冷静克制', '护短'],
      },
      desireAndBottomline: {
        coreDesire: '查明雾港惨案真相',
        oocAnchors: ['绝不拿无辜同伴挡刀'],
      },
      details: {
        originNote: '作者手写初始备注',
      },
      tags: ['主角'],
    });

  it('defines PROTECTED_CORE_FIELD_PREFIXES for all 8 AssetCardType variants', () => {
    for (const cardType of assetCardTypeSchema.options) {
      expect(PROTECTED_CORE_FIELD_PREFIXES[cardType]).toBeDefined();
      expect(PROTECTED_CORE_FIELD_PREFIXES[cardType]).toContain('name');
    }
  });

  it('preserves 100% 2-arg applyAssetCardActions compatibility (defaults to author_ui)', () => {
    const hero = makeLockedHero('full_card');
    const updated = applyAssetCardActions(
      [hero],
      [
        {
          op: 'update_card',
          cardId: 'char-hero',
          patch: { name: '林夜·改', summary: '作者手动改名不受防AI锁阻拦' },
        },
      ],
    );
    expect(updated[0].name).toBe('林夜·改');
    expect(updated[0].aiSupplement).toBeUndefined();

    const afterRemove = applyAssetCardActions([hero], [{ op: 'remove_card', cardId: 'char-hero' }]);
    expect(afterRemove).toHaveLength(0);
  });

  it('recognizes legacy status="locked" and defaults lockScope to core_identity', () => {
    const legacyLocked = assetCardSchema.parse({
      id: 'rule-1',
      type: 'rule',
      name: '午夜禁行令',
      status: 'locked',
    });
    expect(isAssetCardLocked(legacyLocked)).toBe(true);
    expect(resolveAssetCardLockScope(legacyLocked)).toBe('core_identity');

    const check = checkLockedCardMutation(
      legacyLocked,
      { definition: { description: 'AI试图篡改铁律' } },
      'agent_tool',
    );
    expect(check.blocked).toBe(true);
    expect(check.code).toBe('LOCKED_CARD_PROTECTED');
    expect(check.blockedPaths).toContain('definition.description');
  });

  it('hard-blocks agent_tool and story_sync from removing locked cards or mutating full_card', () => {
    const fullLocked = makeLockedHero('full_card');

    for (const actor of ['agent_tool', 'story_sync'] as const) {
      const rmRes = applyAssetCardActionsWithGuard(
        [fullLocked],
        [{ op: 'remove_card', cardId: 'char-hero' }],
        { actor },
      );
      expect(rmRes.hasBlocked).toBe(true);
      expect(rmRes.cards).toHaveLength(1);
      expect(rmRes.blocked[0]).toMatchObject({
        blocked: true,
        code: 'LOCKED_CARD_PROTECTED',
        op: 'remove_card',
        cardId: 'char-hero',
        lockScope: 'full_card',
        blockedPaths: ['<card_removal>'],
      });

      const updRes = applyAssetCardActionsWithGuard(
        [fullLocked],
        [{ op: 'update_card', cardId: 'char-hero', patch: { tags: ['主角', '受重伤'] } }],
        { actor },
      );
      expect(updRes.hasBlocked).toBe(true);
      expect(updRes.cards[0].tags).toEqual(['主角']);
    }
  });

  it('enforces core_identity: hard-blocks agent_tool on core fields, allows dynamic fields without clobbering siblings', () => {
    const coreLocked = makeLockedHero('core_identity');

    // 1. agent_tool touching protected personality / masqueradeIdentities -> hard blocked
    const blockedRes = applyAssetCardActionsWithGuard(
      [coreLocked],
      [
        {
          op: 'update_card',
          cardId: 'char-hero',
          patch: {
            personality: { coreTraits: ['冲动恋爱脑'] },
            details: { injury: '左肩擦伤' },
          },
        },
      ],
      { actor: 'agent_tool', now: '2026-11-15T01:00:00.000Z' },
    );
    expect(blockedRes.hasBlocked).toBe(true);
    expect(blockedRes.blocked[0].blockedPaths).toContain('personality.coreTraits');
    // Entire action is rejected for agent_tool so partial unintended writes don't slip silently
    expect(blockedRes.cards[0].details).toEqual({ originNote: '作者手写初始备注' });

    // 2. agent_tool updating allowed dynamic fields (basics.aliases + details.injury + relationships) -> succeeds & preserves basics.gender + details.originNote
    const allowedRes = applyAssetCardActionsWithGuard(
      [coreLocked],
      [
        {
          op: 'update_card',
          cardId: 'char-hero',
          patch: {
            basics: { aliases: ['阿夜', '灰鸮先生'] },
            details: { injury: '右臂脱臼' },
            relationships: [{ targetId: 'char-su', relationType: '临时同盟', label: '互相试探' }],
          },
        },
      ],
      { actor: 'agent_tool', now: '2026-11-15T01:05:00.000Z' },
    );
    expect(allowedRes.hasBlocked).toBe(false);
    const updatedHero = allowedRes.cards[0];
    if (updatedHero.type === 'character') {
      expect(updatedHero.basics?.gender).toBe('男');
      expect(updatedHero.basics?.age).toBe('19');
      expect(updatedHero.basics?.aliases).toEqual(['阿夜', '灰鸮先生']);
    }
    expect(updatedHero.details).toEqual({
      originNote: '作者手写初始备注',
      injury: '右臂脱臼',
    });
    expect(updatedHero.relationships).toHaveLength(1);
    expect(updatedHero.aiSupplement).toMatchObject({
      pendingReview: true,
      kind: 'field_update',
      source: 'agent_tool',
      updatedAt: '2026-11-15T01:05:00.000Z',
    });
  });

  it('enforces core_identity for story_sync: strips protected fields while applying dynamic notes/relations', () => {
    const coreLocked = makeLockedHero('core_identity');

    const syncMixed = applyAssetCardActionsWithGuard(
      [coreLocked],
      [
        {
          op: 'update_card',
          cardId: 'char-hero',
          patch: {
            name: '林夜（被AI误改名）',
            basics: { gender: '未知', aliases: ['阿夜', '守夜人7号'] },
            personality: { coreTraits: ['鲁莽'] },
            details: { ch6Status: '灵力透支昏迷' },
            tags: ['主角', '负伤'],
          },
        },
      ],
      {
        actor: 'story_sync',
        sourceChapterRef: 'ch-06',
        sourceChapterDisplayNumber: '6.5',
        now: '2026-11-15T02:00:00.000Z',
      },
    );

    expect(syncMixed.hasBlocked).toBe(false);
    expect(syncMixed.stripped).toHaveLength(1);
    expect(syncMixed.stripped[0].strippedPaths).toEqual(
      expect.arrayContaining(['name', 'basics.gender', 'personality.coreTraits']),
    );
    expect(syncMixed.stripped[0].appliedPaths).toEqual(
      expect.arrayContaining(['basics.aliases', 'details.ch6Status', 'tags']),
    );

    const syncedHero = syncMixed.cards[0];
    expect(syncedHero.name).toBe('林夜');
    if (syncedHero.type === 'character') {
      expect(syncedHero.basics?.gender).toBe('男');
      expect(syncedHero.basics?.aliases).toEqual(['阿夜', '守夜人7号']);
      expect(syncedHero.personality?.coreTraits).toEqual(['冷静克制', '护短']);
    }
    expect(syncedHero.details).toEqual({
      originNote: '作者手写初始备注',
      ch6Status: '灵力透支昏迷',
    });
    expect(syncedHero.aiSupplement).toMatchObject({
      pendingReview: true,
      kind: 'field_update',
      source: 'story_sync',
      sourceChapterRef: 'ch-06',
      sourceChapterDisplayNumber: '6.5',
    });

    // Purely protected patch in story_sync -> skipped and recorded in blocked
    const syncPureProtected = applyAssetCardActionsWithGuard(
      [coreLocked],
      [
        {
          op: 'update_card',
          cardId: 'char-hero',
          patch: { name: '错误改名', desireAndBottomline: { coreDesire: '躺平' } },
        },
      ],
      { actor: 'story_sync' },
    );
    expect(syncPureProtected.hasBlocked).toBe(true);
    expect(syncPureProtected.cards[0].name).toBe('林夜');
  });

  it('supports AI supplement lifecycle: add_card stamping, multi-step snapshot preservation, set_card_lock, accept, and revert across serialization', () => {
    const baseHero = assetCardSchema.parse({
      id: 'char-su',
      type: 'character',
      name: '苏晚晴',
      summary: '雾港档案馆见习馆员',
      details: { weapon: '银柄拆信刀' },
    });

    // 1. story_sync adds a new NPC card and updates Su Wanqing twice before review
    const step1 = applyAssetCardActionsWithGuard(
      [baseHero],
      [
        assetCardActionSchema.parse({
          op: 'add_card',
          card: {
            id: 'char-npc-zhou',
            type: 'character',
            name: '周执事',
            summary: '第4章登场的黑市中间人',
          },
        }),
        {
          op: 'update_card',
          cardId: 'char-su',
          patch: {
            summary: '第4章暴露出古籍修复师身份',
            details: { clue: '持有半枚残缺铜印' },
          },
        },
      ],
      {
        actor: 'story_sync',
        sourceChapterRef: 'ch-04',
        sourceChapterDisplayNumber: '4',
        now: '2026-11-15T03:00:00.000Z',
      },
    );

    const step2 = applyAssetCardActionsWithGuard(
      step1.cards,
      [
        {
          op: 'update_card',
          cardId: 'char-su',
          patch: {
            summary: '第5章进一步接管地下书库',
          },
        },
      ],
      {
        actor: 'story_sync',
        sourceChapterRef: 'ch-05',
        sourceChapterDisplayNumber: '5',
        now: '2026-11-15T03:30:00.000Z',
      },
    );

    // Simulate project.yaml JSON/YAML persistence round-trip (undefined values stripped)
    const persistedCards: AssetCard[] = assetCardsSchema.parse(
      JSON.parse(JSON.stringify(step2.cards)),
    );
    const suPending = persistedCards.find((c) => c.id === 'char-su')!;
    const zhouPending = persistedCards.find((c) => c.id === 'char-npc-zhou')!;
    expect(zhouPending.aiSupplement).toMatchObject({
      pendingReview: true,
      kind: 'new_card',
      source: 'story_sync',
      sourceChapterDisplayNumber: '4',
    });
    expect(suPending.aiSupplement?.previousSnapshot).toEqual({
      summary: '雾港档案馆见习馆员',
    });
    expect(suPending.aiSupplement?.updatedPaths).toEqual(['summary', 'details.clue']);

    // 2. Revert field_update on Su Wanqing -> restores original summary, deletes newly added details.clue, preserves details.weapon
    const afterRevertSu = applyAssetCardActionsWithGuard(
      persistedCards,
      [{ op: 'revert_ai_supplement', cardId: 'char-su' }],
      { actor: 'author_ui' },
    );
    const suReverted = afterRevertSu.cards.find((c) => c.id === 'char-su')!;
    expect(suReverted.summary).toBe('雾港档案馆见习馆员');
    expect(suReverted.details).toEqual({ weapon: '银柄拆信刀' });
    expect(suReverted.aiSupplement).toBeUndefined();

    // 3. Lock Zhou via agent_tool set_card_lock, verify story_sync cannot unlock, and accept_ai_supplement clears pendingReview
    const afterLockZhou = applyAssetCardActionsWithGuard(
      afterRevertSu.cards,
      [{ op: 'set_card_lock', cardId: 'char-npc-zhou', locked: true, lockScope: 'core_identity' }],
      { actor: 'agent_tool' },
    );
    const zhouLocked = afterLockZhou.cards.find((c) => c.id === 'char-npc-zhou')!;
    expect(zhouLocked.locked).toBe(true);
    expect(zhouLocked.lockScope).toBe('core_identity');

    const blockedSyncUnlock = applyAssetCardActionsWithGuard(
      afterLockZhou.cards,
      [{ op: 'set_card_lock', cardId: 'char-npc-zhou', locked: false }],
      { actor: 'story_sync' },
    );
    expect(blockedSyncUnlock.hasBlocked).toBe(true);
    expect(blockedSyncUnlock.cards.find((c) => c.id === 'char-npc-zhou')?.locked).toBe(true);

    // Non-author cannot revert_ai_supplement on a locked new_card (would delete locked card)
    const blockedAgentRevertNew = applyAssetCardActionsWithGuard(
      afterLockZhou.cards,
      [{ op: 'revert_ai_supplement', cardId: 'char-npc-zhou' }],
      { actor: 'agent_tool' },
    );
    expect(blockedAgentRevertNew.hasBlocked).toBe(true);

    // Accept AI supplement turns pendingReview false while keeping provenance history
    const afterAcceptZhou = applyAssetCardActionsWithGuard(
      afterLockZhou.cards,
      [{ op: 'accept_ai_supplement', cardId: 'char-npc-zhou' }],
      { actor: 'author_ui' },
    );
    const zhouAccepted = afterAcceptZhou.cards.find((c) => c.id === 'char-npc-zhou')!;
    expect(zhouAccepted.aiSupplement?.pendingReview).toBe(false);
    expect(zhouAccepted.aiSupplement?.kind).toBe('new_card');

    // Revert new_card by author_ui removes the card cleanly
    const afterAuthorRevertNew = applyAssetCardActionsWithGuard(
      step1.cards,
      [{ op: 'revert_ai_supplement', cardId: 'char-npc-zhou' }],
      { actor: 'author_ui' },
    );
    expect(afterAuthorRevertNew.cards.find((c) => c.id === 'char-npc-zhou')).toBeUndefined();
  });
});

describe('Wave 1A world-guardrail-presets dynamic visibility & preset packs', () => {
  it('exposes complete catalog metadata for 3 universal + 3 specialized guardrail modules', () => {
    expect(CORE_GUARDRAIL_MODULE_KEYS).toHaveLength(3);
    expect(SPECIALIZED_GUARDRAIL_MODULE_KEYS).toHaveLength(3);
    expect(ALL_GUARDRAIL_MODULE_KEYS).toHaveLength(6);
    expect(GUARDRAIL_MODULE_CATALOG.map((m) => m.key)).toEqual([...ALL_GUARDRAIL_MODULE_KEYS]);
  });

  it('resolves visible guardrail modules and preset packs accurately across genres & content modes', () => {
    // 1. Blank/general project -> only 3 universal pillars
    expect(resolveVisibleGuardrailModules({})).toEqual([...CORE_GUARDRAIL_MODULE_KEYS]);
    const universal = buildRecommendedWorldGuardrails({});
    expect(universal.presetPackId).toBe('universal-core');
    expect(universal.rationalAntagonistAndAntiSycophancy?.enabled).toBe(true);
    expect(universal.powerAndMapGuard?.enabled).toBe(false);
    expect(universal.romanceAndPersonaGuard?.enabled).toBe(false);
    expect(universal.canonAndRuleGuard?.enabled).toBe(false);

    // 2. Male progression cultivation -> universal + powerAndMapGuard
    const maleCultivation = buildRecommendedWorldGuardrails({
      audience: '男频',
      genreTags: ['仙侠', '家族修仙'],
      powerSystemType: '修炼',
    });
    expect(maleCultivation.presetPackId).toBe('male-progression');
    expect(maleCultivation.powerAndMapGuard?.enabled).toBe(true);
    expect(maleCultivation.powerAndMapGuard?.crossTierRule).toBeTruthy();
    expect(maleCultivation.romanceAndPersonaGuard?.enabled).toBe(false);

    // 3. Female romance -> universal + romanceAndPersonaGuard; Female 无CP -> hides romanceAndPersonaGuard
    const femaleRomance = buildRecommendedWorldGuardrails({
      audience: '女频',
      genreTags: ['古代言情', '追妻火葬场'],
    });
    expect(femaleRomance.presetPackId).toBe('female-romance');
    expect(femaleRomance.romanceAndPersonaGuard?.enabled).toBe(true);
    expect(femaleRomance.romanceAndPersonaGuard?.intimacyPersonaAnchor).toBeUndefined();

    const femaleNoCp = resolveVisibleGuardrailModules({
      audience: '女频',
      genreTags: ['大女主事业', '无CP'],
    });
    expect(femaleNoCp).not.toContain('romanceAndPersonaGuard');

    // 4. Native R18 -> r18-persona-tension with intimacyPersonaAnchor populated
    const nativeR18 = buildRecommendedWorldGuardrails({
      genreTags: ['都市', '禁忌背德'],
      contentMode: 'adult_native_r18',
    });
    expect(nativeR18.presetPackId).toBe('r18-persona-tension');
    expect(nativeR18.romanceAndPersonaGuard?.enabled).toBe(true);
    expect(nativeR18.romanceAndPersonaGuard?.intimacyPersonaAnchor).toContain('主导权');

    // 5. Fanfic vs Rule Horror -> canonAndRuleGuard differentiated rules
    const fanfic = buildRecommendedWorldGuardrails({
      genreTags: ['二次元同人', '综漫', '意难平救赎'],
    });
    expect(fanfic.presetPackId).toBe('fanfic-canon');
    expect(fanfic.canonAndRuleGuard?.enabled).toBe(true);
    expect(fanfic.canonAndRuleGuard?.butterflyConservationRule).toContain('世界线惯性');

    const ruleHorror = buildRecommendedWorldGuardrails({
      genreTags: ['规则怪谈', '死亡轮回'],
    });
    expect(ruleHorror.presetPackId).toBe('rule-horror');
    expect(ruleHorror.canonAndRuleGuard?.enabled).toBe(true);
    expect(ruleHorror.canonAndRuleGuard?.immutableCoreRules.length).toBeGreaterThan(0);

    // 6. Explicitly enabled module in existingGuardrails stays visible even without matching tags
    const stickyVisible = resolveVisibleGuardrailModules({
      existingGuardrails: worldGuardrailsSchema.parse({
        canonAndRuleGuard: { enabled: true },
      }),
    });
    expect(stickyVisible).toContain('canonAndRuleGuard');
  });
});

describe('Wave 1A compileSettingPrefix integration', () => {
  it('compiles narrative_perspective, enabled world_guardrails, npcAutonomy, and suppressionArcs compactly', () => {
    const guardrails = buildRecommendedWorldGuardrails({
      audience: '男频',
      genreTags: ['玄幻', '规则怪谈'],
      powerSystemType: '修炼',
    });
    // Explicitly disable antiDeusExMachinaAndSanderson to verify disabled pillars are omitted
    guardrails.antiDeusExMachinaAndSanderson = {
      enabled: false,
      forbidUnplantedSaviorOrPower: true,
      enforceThreeLegalEntrances: true,
      preferDepthOverNewSystems: true,
    };

    const bullets = summarizeWorldGuardrails(guardrails);
    expect(bullets.some((b) => b.includes('[反讨好与有限理性]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[立场反转三条件]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[防机械降神]'))).toBe(false);
    expect(bullets.some((b) => b.includes('[战力与地图护栏]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[同人与规则护栏]'))).toBe(true);
    expect(bullets.some((b) => b.includes('[情感与人设护栏]'))).toBe(false);

    const prefixItems = compileSettingPrefix({
      creative_brief: creativeBriefSchema.parse({
        rawRequirement: '怪谈修仙',
        genre: '诡异仙侠',
        narrative_perspective: {
          person: 'third_person',
          pov_mode: 'single_limited',
          protagonist_focus: 'male_lead',
          viewpoint_notes: '紧贴林夜主观推理，严禁提前泄露古铃器灵真实谋划',
        },
      }),
      world_setting: worldSettingSchema.parse({
        premise: '不可直视仙神真容',
        world_guardrails: guardrails,
      }),
      asset_cards: assetCardsSchema.parse([
        {
          id: 'char-villain',
          type: 'character',
          name: '沈司命',
          tier: 'core',
          npcAutonomy: {
            independentAgenda: '借主角之手斩断天道锁链以复活旧朝女帝',
            resourceCeiling: '仅能动用司天监暗桩，调不动皇城供奉',
          },
        },
        {
          id: 'gf-bell',
          type: 'golden_finger',
          name: '残响铜铃',
          tier: 'core',
          suppressionArcs: [
            {
              arcId: 'seal-now',
              title: '血月反噬断奶期',
              currentlyActive: true,
              suppressionMode: 'full_seal',
              forbiddenCapabilities: ['时间回溯'],
              protagonistFallbackMeans: '靠布局引诱两派互噬破局',
              postEvolutionNote: '解封后解锁因果剪裁',
            },
            {
              arcId: 'seal-future',
              title: '上界法则压制期',
              currentlyActive: false,
              volumeIndex: 5,
              fromEpisodeId: 'ep-80',
              toEpisodeId: 'ep-88',
              suppressionMode: 'backlash_inverted',
            },
          ],
        },
      ]),
    });

    const briefItem = prefixItems.find((i) => i.label === '创作 Brief 核心设定')!;
    expect(briefItem.content).toContain(
      '叙事视角：人称=third_person · 视角模式=single_limited · 主角聚焦=male_lead',
    );
    expect(briefItem.content).toContain('严禁提前泄露古铃器灵真实谋划');

    const worldItem = prefixItems.find((i) => i.label === '世界设定')!;
    expect(worldItem.content).toContain('本书防写崩铁律：');
    expect(worldItem.content).toContain('[战力与地图护栏]');
    expect(worldItem.content).not.toContain('[防机械降神]');

    const charItem = prefixItems.find((i) => i.label.startsWith('沈司命'))!;
    expect(charItem.content).toContain(
      '配角自主性与防降智：独立目标：借主角之手斩断天道锁链以复活旧朝女帝；资源上限：仅能动用司天监暗桩，调不动皇城供奉',
    );

    const gfItem = prefixItems.find((i) => i.label.startsWith('残响铜铃'))!;
    expect(gfItem.content).toContain('外挂封禁与低谷破局：血月反噬断奶期[当前生效·完全休眠封禁]');
    expect(gfItem.content).toContain('上界法则压制期[规划区间(第5卷/ep-80~ep-88)·强调反噬]');
  });
});
