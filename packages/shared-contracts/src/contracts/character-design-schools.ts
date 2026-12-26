import { z } from 'zod';

/**
 * Single-source character design schools, five-layer onion reveal taxonomy,
 * character arc types, and `soulCraft` schema (zero Node/FS dependencies).
 * Schools act as soft genre priors and creative lenses — never hard locks.
 */

export const CHARACTER_DESIGN_SCHOOL_IDS = [
  'daily_bond_charm',
  'mythic_curse_bond',
  'structural_wound_dossier',
  'catharsis_contrast_stage',
  'toxic_defense_surgery',
  'classic_dramatic_web',
] as const;

export const characterDesignSchoolIdSchema = z.enum(CHARACTER_DESIGN_SCHOOL_IDS);
export type CharacterDesignSchoolId = z.infer<typeof characterDesignSchoolIdSchema>;

const CHARACTER_DESIGN_SCHOOL_ID_SET: ReadonlySet<string> = new Set(CHARACTER_DESIGN_SCHOOL_IDS);

export function isCharacterDesignSchoolId(value: unknown): value is CharacterDesignSchoolId {
  return typeof value === 'string' && CHARACTER_DESIGN_SCHOOL_ID_SET.has(value);
}

export interface CharacterDesignSchoolDefinition {
  readonly id: CharacterDesignSchoolId;
  readonly nameZh: string;
  readonly referenceArchetypeZh: string;
  readonly priorGenreKeywords: readonly string[];
  readonly buildQuestionsZh: readonly string[];
  readonly preWriteLawsZh: readonly string[];
  readonly reviewProtectZh: readonly string[];
  readonly reviewAntiPatternsZh: readonly string[];
  readonly priorityFields: readonly string[];
}

export const CHARACTER_DESIGN_SCHOOLS: Readonly<
  Record<CharacterDesignSchoolId, CharacterDesignSchoolDefinition>
> = {
  daily_bond_charm: {
    id: 'daily_bond_charm',
    nameZh: '日常微光·喜剧蓄水派',
    referenceArchetypeZh: '《蔚蓝档案》',
    priorGenreKeywords:
      '日常|轻喜剧|喜剧|校园|甜宠|恋爱|治愈|轻小说|修罗场|误解系|slice of life|romcom|comedy'.split(
        '|',
      ),
    buildQuestionsZh: [
      'TA 陷入日常窘境时的固定喜剧循环与可爱毛边是什么？',
      '让读者一眼认出 TA 的极简视觉/行为符号是什么？',
      '主角与 TA 之间需要由谁来兜底责任，才能把轻快日常蓄成真羁绊？',
    ],
    preWriteLawsZh: [
      '先用具体日常怪癖与私密小事件攒够情感水位，再推进高烈度转折。',
      '以极简记忆符号和反复喜剧循环立辨识度，禁生硬堆砌长篇苦大仇深独白。',
      '关系升温靠共同扛事与细微兜底兑现，严禁零铺垫工业糖精贴脸。',
    ],
    reviewProtectZh: [
      '保护轻快逗趣、低冲突日常互动与细微治愈感，不得误判为「节奏水」或「缺宏大冲突」。',
      '保护角色世俗小毛病与无伤大雅的傲娇/偏执，不得强求全员苦情深沉。',
    ],
    reviewAntiPatternsZh: [
      '未经 L2 日常蓄水便强行发刀或突兀告白贴脸（情感水位不足）。',
      '强行塞入脱离基调的苦大仇深背景冲淡轻快张力。',
    ],
    priorityFields: [
      'soulCraft.readerHook',
      'soulCraft.humanNoise',
      'appearance.visualSignature',
      'appearance.idleActions',
      'voice.speechStyle',
    ],
  },
  mythic_curse_bond: {
    id: 'mythic_curse_bond',
    nameZh: '命运愿望·史诗诅咒派',
    referenceArchetypeZh: '型月 / FGO',
    priorGenreKeywords:
      '西幻|史诗|奇幻|神话|历史|宿命|圣杯|英雄|正剧|悲剧|epic fantasy|mythic|historical'.split('|'),
    buildQuestionsZh: [
      'TA 的核心驱动是抽象概念化身，还是具体的生前未竟之愿？',
      'TA 毕生追求的英雄愿望与反噬自身的永久诅咒/誓约如何一体两面？',
      '哪一道微小凡人裂缝能把神性/尊严拉回人间，终局告别如何落下羁绊句号？',
    ],
    preWriteLawsZh: [
      '把英雄愿望与永久诅咒绑在同一把刀上：越践行信念，代价越深重。',
      '守住庄严宿命感与非恋爱向理想殉道，同时保留一处将神拉回凡人的脆弱裂缝。',
      '重场退场与决断须呼应初衷，留出余韵悠长的终局羁绊句号。',
    ],
    reviewProtectZh: [
      '保护庄严崇高语调、理念交锋与非恋爱向深层羁绊，不得误罚为「端着」或「不接地气」。',
      '保护角色为信念拒绝妥协的决绝选择，不得要求强行圆滑讨好主角。',
    ],
    reviewAntiPatternsZh: [
      '把神性/英雄尊严矮化为廉价恋爱贴贴或工具化迷弟迷妹。',
      '只有空洞神格宣言而缺少将其拉回凡人的具体裂缝与代价。',
    ],
    priorityFields: [
      'soulCraft.permanentHandicap',
      'soulCraft.signatureMomentAndFinale',
      'soulCraft.readerHook',
      'desireAndBottomline.coreDesire',
      'abilities.cost',
    ],
  },
  structural_wound_dossier: {
    id: 'structural_wound_dossier',
    nameZh: '社会伤疤·克制侧写派',
    referenceArchetypeZh: '《明日方舟》',
    priorGenreKeywords:
      '群像|群像正剧|末世|废土|赛博|政斗|权谋|军事|科幻|战争|反乌托邦|political|cyberpunk|dystopian'.split(
        '|',
      ),
    buildQuestionsZh: [
      'TA 身上承载了哪道具体的时代/制度/阶级结构性伤疤？',
      'TA 的战斗机制、职业手段或异能代价如何与这道伤疤同构？',
      '若由第三方冷峻侧写 TA，哪些关键事实必须留白而非全知旁白说透？',
    ],
    preWriteLawsZh: [
      '让角色言行扎根具体社会位置与制度阻力，能力代价与时代伤疤同构。',
      '优先借他人目光、物件痕迹与克制行为做侧写留白，禁全知旁白嚼碎喂嘴。',
      '配角须保有独立生存议程与阵营立场，不围绕主角真空打转。',
    ],
    reviewProtectZh: [
      '保护冷峻克制笔法、多视角碎片侧写与有意信息留白，不得误判为「抒情不足」或「交代不清」。',
      '保护群体立场碰撞造成的灰暗无解感，不得强迫廉价大团圆。',
    ],
    reviewAntiPatternsZh: [
      '全知旁白直白解释角色心理创伤与主题意义，破坏克制留白。',
      '脱离社会结构矛盾、悬浮在真空里的套路化萌点或空心智将标签。',
    ],
    priorityFields: [
      'soulCraft.permanentHandicap',
      'soulCraft.beliefLieAndCage',
      'abilities.cost',
      'npcAutonomy.independentAgenda',
      'personality.socialMask',
    ],
  },
  catharsis_contrast_stage: {
    id: 'catharsis_contrast_stage',
    nameZh: '反差落差·个人高光派',
    referenceArchetypeZh: '米哈游 / 烧鸡',
    priorGenreKeywords:
      '二次元|玄幻|星际|太空歌剧|个人回|反转|高燃|催泪|同人|魔法少女|超能|anime|space opera|xianxia'.split(
        '|',
      ),
    buildQuestionsZh: [
      'TA 表层印象与底层真相之间最具爆发力的反差落差是什么？',
      '从 L1 初见钩子到 L4 绝境豪赌，每一层信息如何滴灌才不提前透底？',
      'TA 个人高光回的致命缺陷与招牌抉择如何死锁，换来真实和解或代价？',
    ],
    preWriteLawsZh: [
      '严格按 L1→L5 信息滴灌释放表里反差，蓄足日常与铺垫后再引爆个人高光。',
      '高光抉择必须用具体行动与代价兑现宣称标签，禁只靠旁白吹捧战力/智谋。',
      '重场反转须具备前置线索、真实代价与人物主体性，严禁罪罚错位洗白。',
    ],
    reviewProtectZh: [
      '保护高烈度情感落差、舞台仪式感与定格名场面抒情浓度，不得误判为「煽情过度」。',
      '保护长线埋伏后的阶段性悬念保留，不得要求开篇一次交底。',
    ],
    reviewAntiPatternsZh: [
      '宣发设定厚重而正文戏份单薄，缺少落地行动支撑高光。',
      '口头标榜智将/强者却在正文做出降智操作（空心标签）。',
      '重罪轻罚或绕过受害者直奔悲情回忆强行洗白（罪罚错位）。',
    ],
    priorityFields: [
      'soulCraft.readerHook',
      'soulCraft.signatureMomentAndFinale',
      'personality.surface',
      'personality.innerTruth',
      'writingCheatSheet.recurringImagery',
    ],
  },
  toxic_defense_surgery: {
    id: 'toxic_defense_surgery',
    nameZh: '心理防御·暗黑手术派',
    referenceArchetypeZh: 'Limbus Company',
    priorGenreKeywords:
      '悬疑|诡秘|规则怪谈|黑深残|心理|心理剧|惊悚|克苏鲁|暗黑|推理|轮回|psychological|horror|mystery|dark'.split(
        '|',
      ),
    buildQuestionsZh: [
      'TA 最丑陋、最伤人却赖以活命的心理防御机制（「优点即牢笼」）是什么？',
      'TA 在高压下逃避什么真相，又如何把扭曲认知合理化？',
      '直面病灶的那场「心理手术」会逼 TA 割舍什么旧护甲？',
    ],
    preWriteLawsZh: [
      '如实呈现扭曲、尖锐、自私的防御机制——优点与牢笼必须同源。',
      '允许角色前期不讨喜、拒人千里或反复退行，让读者先看见病灶再看见痛楚。',
      '突破防御靠极端情境撕开自欺，严禁廉价嘴遁洗白或突然圣母化。',
    ],
    reviewProtectZh: [
      '强保护角色初登场及前期不讨喜、刻薄、自私或逃避防御行为，绝不得误判为 OOC 或「人设崩坏」。',
      '保护弧光中的退行与反复挣扎，不得要求线性单调变好。',
    ],
    reviewAntiPatternsZh: [
      '靠他人三言两语廉价嘴遁瞬间治愈深层执念或绕过丑陋直接圣母化。',
      '为了讨好读者擅自磨平角色尖刺，把有毒防御洗成无害小傲娇。',
    ],
    priorityFields: [
      'soulCraft.beliefLieAndCage',
      'soulCraft.humanNoise',
      'soulCraft.arcType',
      'personality.socialMask',
      'desireAndBottomline.coreFear',
    ],
  },
  classic_dramatic_web: {
    id: 'classic_dramatic_web',
    nameZh: '经典编剧·王道群像派',
    referenceArchetypeZh: 'Sanderson / Truby / Weiland / 日漫',
    priorGenreKeywords:
      '王道|冒险|仙侠|武侠|都市|系统流|无限流|种田|热血|升级流|传统网文|商战|shonen|adventure|progression|urban'.split(
        '|',
      ),
    buildQuestionsZh: [
      'TA 在讨喜度、主动性、能力三滑块中靠哪两项代偿短板？',
      'TA 的可改变缺陷（Flaw）与不可消除限制（Handicap）分别是什么？',
      'TA 与主角及至少一名其他核心配角构成怎样的主题对照网与弧光类型？',
    ],
    preWriteLawsZh: [
      '用主动性与具体本事驱动剧情，缺陷与永久限制分开写、每次抉择必付真实代价。',
      '稳态主角（Flat Arc）须借坚定信念撞击并重塑周围配角弧，禁写成被动木头人。',
      '核心配角之间必须存在独立于主角之外的关系张力与利益摩擦，杜绝全员围着主角转。',
    ],
    reviewProtectZh: [
      '保护稳态主角（Flat Arc）信念不变但持续冲击群像的写法，不得误判为「主角没成长」。',
      '保护反英雄低讨喜度配合高主动性/高能力的代偿结构，不得要求强行变老好人。',
    ],
    reviewAntiPatternsZh: [
      '把稳态主角写成无波动工具人，或把缺陷写成无代价的面试式伪缺点。',
      '核心配角之间零独立互动与立场摩擦（全员围着主角转）。',
    ],
    priorityFields: [
      'soulCraft.arcType',
      'soulCraft.beliefLieAndCage',
      'soulCraft.permanentHandicap',
      'soulCraft.readerHook',
      'dramaticBone.dramaticFlaw',
    ],
  },
};

export interface RecommendCharacterSchoolsInput {
  readonly genre?: string;
  readonly genreTags?: readonly string[];
}

/**
 * Soft genre prior recommender (never locks author selection).
 * Returns 1-2 best-matching school IDs, defaulting to `['classic_dramatic_web']`.
 */
export function recommendCharacterDesignSchools(
  input: RecommendCharacterSchoolsInput,
): CharacterDesignSchoolId[] {
  const tokens: string[] = [];
  if (typeof input.genre === 'string' && input.genre.trim().length > 0) {
    tokens.push(input.genre.trim().toLowerCase());
  }
  for (const tag of input.genreTags ?? []) {
    if (typeof tag === 'string' && tag.trim().length > 0) tokens.push(tag.trim().toLowerCase());
  }
  if (tokens.length === 0) return ['classic_dramatic_web'];

  const scored: Array<{ id: CharacterDesignSchoolId; score: number; order: number }> = [];
  for (let order = 0; order < CHARACTER_DESIGN_SCHOOL_IDS.length; order++) {
    const id = CHARACTER_DESIGN_SCHOOL_IDS[order];
    let score = 0;
    for (const kw of CHARACTER_DESIGN_SCHOOLS[id].priorGenreKeywords) {
      const normKw = kw.toLowerCase();
      let matched = false;
      let exact = false;
      for (const token of tokens) {
        if (token === normKw) {
          matched = true;
          exact = true;
          break;
        }
        if (token.includes(normKw) || normKw.includes(token)) matched = true;
      }
      if (matched) score += exact ? 3 : 2;
    }
    if (score > 0) scored.push({ id, score, order });
  }
  if (scored.length === 0) return ['classic_dramatic_web'];
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, 2).map((s) => s.id);
}

export interface ResolveEffectiveCharacterSchoolsInput {
  readonly bookSchools?: readonly CharacterDesignSchoolId[];
  readonly characterOverride?: CharacterDesignSchoolId | null;
}

/** Multi-scale precedence resolver: `characterOverride > bookSchools (max 2) > none ([])`. */
export function resolveEffectiveCharacterSchools(
  input: ResolveEffectiveCharacterSchoolsInput,
): CharacterDesignSchoolId[] {
  if (isCharacterDesignSchoolId(input.characterOverride)) return [input.characterOverride];
  if (!Array.isArray(input.bookSchools) || input.bookSchools.length === 0) return [];
  const out: CharacterDesignSchoolId[] = [];
  const seen = new Set<CharacterDesignSchoolId>();
  for (const raw of input.bookSchools) {
    if (isCharacterDesignSchoolId(raw) && !seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
      if (out.length >= 2) break;
    }
  }
  return out;
}

export const ONION_REVEAL_LAYERS = [
  'L1_hook',
  'L2_daily',
  'L3_vulnerability',
  'L4_pressure_choice',
  'L5_resonance',
] as const;

export const onionRevealLayerSchema = z.enum(ONION_REVEAL_LAYERS);
export type OnionRevealLayer = z.infer<typeof onionRevealLayerSchema>;

export const ONION_REVEAL_LAYER_LABELS: Readonly<Record<OnionRevealLayer, string>> = {
  L1_hook: 'L1 表层识别钩',
  L2_daily: 'L2 日常毛边蓄水',
  L3_vulnerability: 'L3 脆弱裂缝显影',
  L4_pressure_choice: 'L4 高压代价抉择',
  L5_resonance: 'L5 羁绊余韵句号',
};

const ONION_REVEAL_LAYER_RANK: Readonly<Record<OnionRevealLayer, number>> = {
  L1_hook: 1,
  L2_daily: 2,
  L3_vulnerability: 3,
  L4_pressure_choice: 4,
  L5_resonance: 5,
};

export function compareOnionRevealLayer(a: OnionRevealLayer, b: OnionRevealLayer): number {
  return ONION_REVEAL_LAYER_RANK[a] - ONION_REVEAL_LAYER_RANK[b];
}

export function getNextOnionRevealLayer(
  current: OnionRevealLayer | null | undefined,
): OnionRevealLayer | null {
  if (!current) return 'L1_hook';
  const idx = ONION_REVEAL_LAYERS.indexOf(current);
  return idx < 0 || idx >= ONION_REVEAL_LAYERS.length - 1 ? null : ONION_REVEAL_LAYERS[idx + 1];
}

export const CHARACTER_ARC_TYPES = [
  'positive',
  'flat_impact',
  'disillusionment',
  'fall',
  'corruption',
] as const;

export const characterArcTypeSchema = z.enum(CHARACTER_ARC_TYPES);
export type CharacterArcType = z.infer<typeof characterArcTypeSchema>;

export const CHARACTER_ARC_TYPE_LABELS: Readonly<Record<CharacterArcType, string>> = {
  positive: '正向成长弧（破妄立真）',
  flat_impact: '稳态冲击弧（Flat Arc·以定撼众）',
  disillusionment: '幻灭清醒弧（识破虚妄而承受痛感）',
  fall: '悲剧坠落弧（执迷误信致自我毁灭）',
  corruption: '堕落异化弧（主动拥抱黑暗谎言）',
};

export const characterSoulCraftSchema = z.object({
  readerHook: z.string().max(600).optional(),
  humanNoise: z.string().max(500).optional(),
  beliefLieAndCage: z.string().max(600).optional(),
  permanentHandicap: z.string().max(500).optional(),
  arcType: characterArcTypeSchema.optional(),
  signatureMomentAndFinale: z.string().max(600).optional(),
});
export type CharacterSoulCraft = z.infer<typeof characterSoulCraftSchema>;
