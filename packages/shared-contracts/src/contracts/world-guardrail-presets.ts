import {
  worldGuardrailsSchema,
  type WorldGuardrails,
} from './creativeFields/creativeBriefAndWorld';

export const CORE_GUARDRAIL_MODULE_KEYS = [
  'rationalAntagonistAndAntiSycophancy',
  'reversalThreeConditions',
  'antiDeusExMachinaAndSanderson',
] as const;

export const SPECIALIZED_GUARDRAIL_MODULE_KEYS = [
  'powerAndMapGuard',
  'romanceAndPersonaGuard',
  'canonAndRuleGuard',
] as const;

export const ALL_GUARDRAIL_MODULE_KEYS = [
  ...CORE_GUARDRAIL_MODULE_KEYS,
  ...SPECIALIZED_GUARDRAIL_MODULE_KEYS,
] as const;

export type CoreGuardrailModuleKey = (typeof CORE_GUARDRAIL_MODULE_KEYS)[number];
export type SpecializedGuardrailModuleKey = (typeof SPECIALIZED_GUARDRAIL_MODULE_KEYS)[number];
export type GuardrailModuleKey = (typeof ALL_GUARDRAIL_MODULE_KEYS)[number];

export type GuardrailPresetPackId =
  | 'universal-core'
  | 'male-progression'
  | 'female-romance'
  | 'r18-persona-tension'
  | 'fanfic-canon'
  | 'rule-horror'
  | 'hybrid-multi-guard';

export interface GuardrailModuleDescriptor {
  key: GuardrailModuleKey;
  category: 'core' | 'specialized';
  title: string;
  summary: string;
}

export const GUARDRAIL_MODULE_CATALOG: readonly GuardrailModuleDescriptor[] = [
  {
    key: 'rationalAntagonistAndAntiSycophancy',
    category: 'core',
    title: '反派有限理性 · 配角独立线 · 反讨好主角症',
    summary:
      '反派在自身情报盲区内做最优决策，禁止无脑送人头与无关路人无故纳头便拜，明确配角职级资源上限。',
  },
  {
    key: 'reversalThreeConditions',
    category: 'core',
    title: '配角立场反转刚性三条件',
    summary:
      '背叛、洗白或阵营倒戈须同时满足利益/认知质变、前文至少 2 次可追溯伏笔及相匹配的惨重代价。',
  },
  {
    key: 'antiDeusExMachinaAndSanderson',
    category: 'core',
    title: '防机械降神与桑德森定律三入口',
    summary:
      '死局禁天降未铺垫新大佬或临时编规则；新强敌与破局关键物必走既有势力升级、旧伏笔揭面或旧规则组合外推。',
  },
  {
    key: 'powerAndMapGuard',
    category: 'specialized',
    title: '男频 / 升级 / 无限专项：战力锚定与换地图衔接',
    summary: '建立具象物理战力标尺与恒定社会基准参照系，锁定越级战损硬账与换地图保留旧因果锚点。',
  },
  {
    key: 'romanceAndPersonaGuard',
    category: 'specialized',
    title: '女频 / 情感 / 纯 R18 专项：防恋爱脑 OOC 与防强行误会',
    summary: '进入感情线与亲密戏严守角色底色与主导权博弈，禁止“长嘴不解释”人工狗血误会。',
  },
  {
    key: 'canonAndRuleGuard',
    category: 'specialized',
    title: '二次元同人 / 规则怪谈专项：蝴蝶效应守恒与真规则锁',
    summary: '同人改命触发世界线反弹并防原著角色降智捧哏；规则怪谈锁定底层真规则全书自洽不可篡改。',
  },
] as const;

export interface GuardrailPresetContext {
  genreTags?: readonly string[];
  genre_tags?: readonly string[];
  genre?: string;
  audience?: string;
  powerSystemType?: string;
  power_system_type?: string;
  contentMode?: string;
  content_mode?: string;
  bookDistributionProfile?: string;
  existingGuardrails?: WorldGuardrails | null;
}

const POWER_AND_MAP_KEYWORDS = [
  '玄幻',
  '仙侠',
  '修仙',
  '修真',
  '奇幻',
  '武侠',
  '高武',
  '无限',
  '诸天',
  '副本',
  '游戏',
  '系统',
  '面板',
  '模拟器',
  '签到',
  '种田',
  '家族',
  '基建',
  '末世',
  '天灾',
  '废土',
  '赛博',
  '义体',
  '科幻',
  '进化',
  '幕后',
  '马甲',
  '序列',
  '第四天灾',
  '无敌流',
  '升级',
  '神明代行',
  '斩神',
  '军事',
] as const;

const EXPLICIT_ROMANCE_OR_INTIMACY_KEYWORDS = [
  '言情',
  'bg',
  '纯爱',
  '耽美',
  'bl',
  '百合',
  'gl',
  '追妻火葬场',
  '火葬场',
  '破镜重圆',
  '替身',
  '白月光',
  '先婚后爱',
  '攻略',
  '病娇',
  '修罗场',
  '党争',
  '恋爱',
  '甜宠',
  '后宫',
  '剧情肉',
  '禁忌背德',
  '强取豪夺',
  '斯文败类',
  'abo',
  '信息素',
  '魅魔',
  '双修',
  'gb',
  '女攻',
  '调教',
  '臣服',
  '支配',
  '主奴',
  'sm',
  'd/s',
  '纯肉',
  'pwp',
  'r18',
] as const;

const FEMALE_DEFAULT_ROMANCE_TROPES = [
  '真假千金',
  '宅斗',
  '宫斗',
  '豪门总裁',
  '霸总',
  '带球跑',
] as const;

const FANFIC_CANON_KEYWORDS = ['同人', '衍生', '综漫', '二游', '意难平', '原著'] as const;

const RULE_HORROR_KEYWORDS = ['规则怪谈', '怪谈', '死亡轮回', '克苏鲁', '诡异', '灵异'] as const;

function collectNormalizedSignals(ctx: GuardrailPresetContext): {
  tokens: string[];
  hasNoCpTag: boolean;
  isNativeAdult: boolean;
  isDualTrackAdult: boolean;
  isMaleAudience: boolean;
  isFemaleAudience: boolean;
  hasActivePowerSystem: boolean;
} {
  const rawTags = [
    ...(ctx.genreTags ?? []),
    ...(ctx.genre_tags ?? []),
    ...(ctx.genre ? [ctx.genre] : []),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const audienceLower = (ctx.audience ?? '').trim().toLowerCase();
  const powerSys = (ctx.powerSystemType ?? ctx.power_system_type ?? '').trim();
  const modeLower = (ctx.contentMode ?? ctx.content_mode ?? ctx.bookDistributionProfile ?? '')
    .trim()
    .toLowerCase();

  const hasNoCpTag = rawTags.some((t) => t === '无cp' || t === '无女主');
  const isNativeAdult =
    modeLower === 'adult_native_r18' || modeLower === 'r18' || modeLower === 'adult_only';
  const isDualTrackAdult = modeLower === 'dual_track_hybrid';
  const isMaleAudience = audienceLower.includes('男频');
  const isFemaleAudience = audienceLower.includes('女频');
  const hasActivePowerSystem = powerSys.length > 0 && powerSys !== '无';

  return {
    tokens: rawTags,
    hasNoCpTag,
    isNativeAdult,
    isDualTrackAdult,
    isMaleAudience,
    isFemaleAudience,
    hasActivePowerSystem,
  };
}

function matchesAnyKeyword(tokens: readonly string[], keywords: readonly string[]): boolean {
  return tokens.some((token) => keywords.some((kw) => token.includes(kw)));
}

/**
 * 按项目频道、五维题材标签、力量体系与尺度模式，解析当前应展示的防写崩护栏模块列表：
 * - 三大通用支柱始终展示；
 * - 三大分频道专项仅在匹配对应题材/模式（或用户已显式开启 `enabled: true`）时挂载显示，无关模块自动收起。
 */
export function resolveVisibleGuardrailModules(
  context: GuardrailPresetContext = {},
): GuardrailModuleKey[] {
  const signals = collectNormalizedSignals(context);
  const existing = context.existingGuardrails;

  const showPowerAndMap =
    Boolean(existing?.powerAndMapGuard?.enabled) ||
    signals.isMaleAudience ||
    signals.hasActivePowerSystem ||
    matchesAnyKeyword(signals.tokens, POWER_AND_MAP_KEYWORDS);

  const hasExplicitRomanceKeyword = matchesAnyKeyword(
    signals.tokens,
    EXPLICIT_ROMANCE_OR_INTIMACY_KEYWORDS,
  );
  const hasFemaleDefaultRomanceTrope = matchesAnyKeyword(
    signals.tokens,
    FEMALE_DEFAULT_ROMANCE_TROPES,
  );
  const showRomanceAndPersona =
    Boolean(existing?.romanceAndPersonaGuard?.enabled) ||
    signals.isNativeAdult ||
    signals.isDualTrackAdult ||
    hasExplicitRomanceKeyword ||
    (!signals.hasNoCpTag && (signals.isFemaleAudience || hasFemaleDefaultRomanceTrope));

  const showCanonAndRule =
    Boolean(existing?.canonAndRuleGuard?.enabled) ||
    matchesAnyKeyword(signals.tokens, FANFIC_CANON_KEYWORDS) ||
    matchesAnyKeyword(signals.tokens, RULE_HORROR_KEYWORDS);

  const visible: GuardrailModuleKey[] = [...CORE_GUARDRAIL_MODULE_KEYS];
  if (showPowerAndMap) visible.push('powerAndMapGuard');
  if (showRomanceAndPersona) visible.push('romanceAndPersonaGuard');
  if (showCanonAndRule) visible.push('canonAndRuleGuard');
  return visible;
}

function resolvePresetPackId(
  visible: readonly GuardrailModuleKey[],
  signals: ReturnType<typeof collectNormalizedSignals>,
): GuardrailPresetPackId {
  const specialized = visible.filter(
    (k): k is SpecializedGuardrailModuleKey =>
      k === 'powerAndMapGuard' || k === 'romanceAndPersonaGuard' || k === 'canonAndRuleGuard',
  );
  if (specialized.length === 0) return 'universal-core';
  if (specialized.length > 1) {
    if (signals.isNativeAdult) return 'r18-persona-tension';
    return 'hybrid-multi-guard';
  }
  const sole = specialized[0];
  if (sole === 'powerAndMapGuard') return 'male-progression';
  if (sole === 'romanceAndPersonaGuard') {
    return signals.isNativeAdult ? 'r18-persona-tension' : 'female-romance';
  }
  return matchesAnyKeyword(signals.tokens, RULE_HORROR_KEYWORDS) ? 'rule-horror' : 'fanfic-canon';
}

/**
 * 按项目题材与尺度一键构建推荐的六大防写崩护栏配置（通过 `worldGuardrailsSchema` 校验返回）。
 */
export function buildRecommendedWorldGuardrails(
  context: GuardrailPresetContext = {},
): WorldGuardrails {
  const signals = collectNormalizedSignals(context);
  const visible = resolveVisibleGuardrailModules(context);
  const presetPackId = resolvePresetPackId(visible, signals);

  const enablePower = visible.includes('powerAndMapGuard');
  const enableRomance = visible.includes('romanceAndPersonaGuard');
  const enableCanonRule = visible.includes('canonAndRuleGuard');

  const isFanfic = matchesAnyKeyword(signals.tokens, FANFIC_CANON_KEYWORDS);
  const isRuleHorror = matchesAnyKeyword(signals.tokens, RULE_HORROR_KEYWORDS);

  return worldGuardrailsSchema.parse({
    presetPackId,
    rationalAntagonistAndAntiSycophancy: {
      enabled: true,
      antiSycophancy: true,
      boundedRationalityVillains: true,
      independentNpcAgendas: true,
      defaultResourceHierarchyRule:
        '配角与反派仅能调动与其当前职级和利益匹配的资源，严禁底层头目越权私调阵营终极底牌，严禁无关路人无故对主角纳头便拜。',
    },
    reversalThreeConditions: {
      enabled: true,
      requireInterestOrCognitionShift: true,
      minForeshadowCount: 2,
      requireMatchingHeavyCost: true,
      customBottomLine:
        '重要角色发生背叛、倒戈或洗白时，必须同时具备核心利益/认知质变、前文至少2次可追溯伏笔与相匹配的惨重代价，严禁零铺垫反水或一句嘴炮无代价洗白深仇。',
    },
    antiDeusExMachinaAndSanderson: {
      enabled: true,
      forbidUnplantedSaviorOrPower: true,
      enforceThreeLegalEntrances: true,
      preferDepthOverNewSystems: true,
    },
    powerAndMapGuard: {
      enabled: enablePower,
      tierAnchors: [],
      ...(enablePower
        ? {
            crossTierRule:
              '跨阶获胜必须依赖机制克制、信息差或一次性底牌，战后必须如实结算伤势与资源消耗，严禁下章满血吃书。',
            mapTransitionRule:
              '切换新地图或新副本时必须延续至少 1~2 条旧人脉、未完因果或上界势力投影，严禁一刀切清零重演低级打脸套路。',
          }
        : {}),
    },
    romanceAndPersonaGuard: {
      enabled: enableRomance,
      antiLoveBrainOoc: true,
      forbidArtificialMisunderstanding: true,
      ...(enableRomance && (signals.isNativeAdult || signals.isDualTrackAdult)
        ? {
            intimacyPersonaAnchor:
              '进入高张力暧昧或深度亲密戏时，角色必须贴合自身既有性格底色、权力张力与主导权设定（兼容拉扯、支配与臣服等关系形态），严禁脱离人设套用千篇一律的廉价模板台词或油腻套话。',
          }
        : {}),
    },
    canonAndRuleGuard: {
      enabled: enableCanonRule,
      immutableMacroEvents: [],
      immutableCoreRules: isRuleHorror
        ? [
            '表层伪规则可设认知陷阱与污染误导，但副本底层真规则必须全书自洽，严禁前后吃书或后期退化为纯数值互殴。',
          ]
        : [],
      ...(enableCanonRule
        ? {
            butterflyConservationRule: isFanfic
              ? '主角改写关键人物宿命必触发世界线惯性反弹或催生等价新危机；严禁既魔改前因又照抄原著台词，严禁原著高人气角色降智沦为捧哏工具人。'
              : '规则博弈与历史锚点必须遵守因果守恒，任何利用规则漏洞破局均须承受对应认知或规则代价。',
          }
        : {}),
    },
  });
}
