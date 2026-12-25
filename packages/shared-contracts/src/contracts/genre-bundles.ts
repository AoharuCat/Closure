import type { GenreAxis } from './genre-taxonomy';
import { findGenreValueOfTag, resolveActivePlaybookRefs } from './genre-taxonomy';
import type { GuardrailPresetPackId } from './world-guardrail-presets';
import type { GenrePlotRulerPresetKey, StructurePattern } from './creativeFields/fieldMetadata';
import type { InquiryGenrePreset } from './deepInquiry';
import { BUILTIN_CARD_PRESET_PACKS } from './card-schema';
import { BUILT_IN_STYLE_SUITES, BUILTIN_TITLE_PRESETS } from './writing-rules-presets';

// ── Wave 10.1A：单一事实源题材总线（`GENRE_BUNDLE_REGISTRY`）──
//
// 以 `GENRE_TAXONOMY`（5 轴分类表）规范 `value` 为唯一主键，声明式绑定全系统 12 项预设：
// Playbook / 护栏包 / 节奏标尺 / 情节结构 Pattern / 设定卡 Schema 包 / 自定义系统表蓝图 /
// 五段白盒文风套件 / 章名预设 / DeepInquiry 推演编队 / Atlas 世界图册预设 / WorldSim V2 时钟包 /
// Wave 9B Visual Studio SQLite `webnovel_genre` 视觉流派配方。

export const VISUAL_WEBNOVEL_GENRE_RECIPE_KEYS = [
  'genre_xianxia_cultivation',
  'genre_urban_supernatural_ln',
  'genre_western_fantasy_epic',
  'genre_scifi_cyberpunk',
  'genre_ancient_mystery',
  'genre_urban_noir_clueboard',
] as const;

export type VisualWebnovelGenreRecipeKey = (typeof VISUAL_WEBNOVEL_GENRE_RECIPE_KEYS)[number];

export type RecommendedStructurePatternId = Exclude<StructurePattern, 'blank'>;
export type DeepInquiryFormationId = Exclude<InquiryGenrePreset, 'auto'>;

export interface GenrePresetBundle {
  readonly bundleId: string;
  /** 严格对齐 `GENRE_TAXONOMY` 中某条词条的规范 `value` */
  readonly taxonomyValue: string;
  readonly taxonomyAxis: GenreAxis['key'];
  readonly label: string;
  readonly adultOnly: boolean;
  readonly playbookIds: readonly string[];
  readonly guardrailPackId: GuardrailPresetPackId;
  readonly plotRulerKey: GenrePlotRulerPresetKey;
  readonly recommendedPatternIds: readonly RecommendedStructurePatternId[];
  readonly cardPresetPackId: string;
  readonly customTablePresetIds: readonly string[];
  readonly styleSuiteId: string;
  readonly titlePresetId: string;
  readonly deepInquiryFormation: DeepInquiryFormationId;
  readonly atlasPresetId: string;
  readonly worldSimPresetPackId: string;
  readonly visualGenreRecipeKey: VisualWebnovelGenreRecipeKey;
}

export type GenreBundleContentMode =
  | 'general'
  | 'public_serialized'
  | 'dual_track_hybrid'
  | 'adult_native_r18'
  | 'adult_only'
  | 'r18'
  | boolean
  | { allowAdult?: boolean; contentMode?: string; bookDistributionProfile?: string }
  | null
  | undefined;

export interface ResolvedGenrePresetBundle {
  /** 是否处于允许成人向预设的轨道 */
  readonly allowAdult: boolean;
  /** 最终主选中包（全年龄模式下保证 `adultOnly === false`） */
  readonly primary: GenrePresetBundle;
  /** 命中的所有规范 `GENRE_TAXONOMY` 词条值（已按双轨过滤） */
  readonly matchedTaxonomyValues: readonly string[];
  /** 是否因未命中有效标签而回落到通用兜底包 */
  readonly isFallback: boolean;
  // 扁平快捷投影（合并多标签下的去重集合，供总览流派联动条与 Agent 写前编译直取）
  readonly playbookIds: readonly string[];
  readonly guardrailPackId: GuardrailPresetPackId;
  readonly plotRulerKey: GenrePlotRulerPresetKey;
  readonly recommendedPatternIds: readonly RecommendedStructurePatternId[];
  readonly cardPresetPackId: string;
  readonly customTablePresetIds: readonly string[];
  readonly styleSuiteId: string;
  readonly titlePresetId: string;
  readonly deepInquiryFormation: DeepInquiryFormationId;
  readonly atlasPresetId: string;
  readonly worldSimPresetPackId: string;
  readonly visualGenreRecipeKey: VisualWebnovelGenreRecipeKey;
}

function defineBundle(input: GenrePresetBundle): GenrePresetBundle {
  return Object.freeze({
    ...input,
    playbookIds: Object.freeze([...input.playbookIds]),
    recommendedPatternIds: Object.freeze([...input.recommendedPatternIds]),
    customTablePresetIds: Object.freeze([...input.customTablePresetIds]),
  });
}

/**
 * 全系统题材绑定单一事实源注册表：
 * 覆盖 `GENRE_TAXONOMY` 全部 14 个 `domain` 题材域 + 全部 18 个 `trope` 流派（含 2 个 `adultOnly: true` R18 专属流派）。
 */
export const GENRE_BUNDLE_REGISTRY: Readonly<Record<string, GenrePresetBundle>> = Object.freeze({
  // ── Domain 轴（14 大主域）──
  玄幻: defineBundle({
    bundleId: 'bundle-domain-xuanhuan',
    taxonomyValue: '玄幻',
    taxonomyAxis: 'domain',
    label: '玄幻升级全链路包',
    adultOnly: false,
    playbookIds: ['playbook-xianxia'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'xianxia',
    recommendedPatternIds: [
      'webnovel-prerequisite-ladder',
      'progressive-jigsaw',
      'webnovel-ensemble-faction-weave',
    ],
    cardPresetPackId: 'pack-01-mortal-cultivation',
    customTablePresetIds: ['cultivation-sect-resource-ledger'],
    styleSuiteId: 'suite-03-classical-xianxia-dao',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-xianxia-realms',
    worldSimPresetPackId: 'worldsim-xianxia-cultivation',
    visualGenreRecipeKey: 'genre_xianxia_cultivation',
  }),
  仙侠: defineBundle({
    bundleId: 'bundle-domain-xianxia',
    taxonomyValue: '仙侠',
    taxonomyAxis: 'domain',
    label: '仙侠修真全链路包',
    adultOnly: false,
    playbookIds: ['playbook-xianxia'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'xianxia',
    recommendedPatternIds: [
      'webnovel-prerequisite-ladder',
      'webnovel-ensemble-faction-weave',
      'progressive-jigsaw',
    ],
    cardPresetPackId: 'pack-01-mortal-cultivation',
    customTablePresetIds: ['cultivation-sect-resource-ledger'],
    styleSuiteId: 'suite-03-classical-xianxia-dao',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-xianxia-realms',
    worldSimPresetPackId: 'worldsim-xianxia-cultivation',
    visualGenreRecipeKey: 'genre_xianxia_cultivation',
  }),
  奇幻: defineBundle({
    bundleId: 'bundle-domain-fantasy',
    taxonomyValue: '奇幻',
    taxonomyAxis: 'domain',
    label: '西幻奇幻史诗包',
    adultOnly: false,
    playbookIds: ['playbook-xianxia'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'fantasy',
    recommendedPatternIds: [
      'webnovel-ensemble-faction-weave',
      'triple-interactive',
      'progressive-jigsaw',
    ],
    cardPresetPackId: 'pack-08-western-fantasy-wizard-lord',
    customTablePresetIds: ['court-bureaucracy-faction-board', 'universal-litrpg-system-panel'],
    styleSuiteId: 'suite-09-cyber-wasteland-epic',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-western-fantasy',
    worldSimPresetPackId: 'worldsim-western-fantasy',
    visualGenreRecipeKey: 'genre_western_fantasy_epic',
  }),
  武侠: defineBundle({
    bundleId: 'bundle-domain-wuxia',
    taxonomyValue: '武侠',
    taxonomyAxis: 'domain',
    label: '武侠江湖恩怨包',
    adultOnly: false,
    playbookIds: ['playbook-xianxia'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'wuxia',
    recommendedPatternIds: ['main-sub-dual', 'webnovel-dual-interleave', 'lotus-converging'],
    cardPresetPackId: 'pack-01-mortal-cultivation',
    customTablePresetIds: ['cultivation-sect-resource-ledger'],
    styleSuiteId: 'suite-03-classical-xianxia-dao',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-historical-empire',
    worldSimPresetPackId: 'worldsim-xianxia-cultivation',
    visualGenreRecipeKey: 'genre_ancient_mystery',
  }),
  都市: defineBundle({
    bundleId: 'bundle-domain-urban',
    taxonomyValue: '都市',
    taxonomyAxis: 'domain',
    label: '都市职场爽文包',
    adultOnly: false,
    playbookIds: ['playbook-urban'],
    guardrailPackId: 'universal-core',
    plotRulerKey: 'urban',
    recommendedPatternIds: ['webnovel-dual-interleave', 'main-sub-dual', 'anchor-single'],
    cardPresetPackId: 'pack-10-urban-career-entertainment',
    customTablePresetIds: ['urban-corporate-finance-equity'],
    styleSuiteId: 'suite-01-urban-power-slap',
    titlePresetId: 'reversal_slap',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-urban-metro',
    worldSimPresetPackId: 'worldsim-urban-business',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  历史: defineBundle({
    bundleId: 'bundle-domain-history',
    taxonomyValue: '历史',
    taxonomyAxis: 'domain',
    label: '历史权谋争霸包',
    adultOnly: false,
    playbookIds: ['playbook-history'],
    guardrailPackId: 'universal-core',
    plotRulerKey: 'history',
    recommendedPatternIds: [
      'webnovel-ensemble-faction-weave',
      'triple-interactive',
      'webnovel-dual-interleave',
    ],
    cardPresetPackId: 'pack-09-historical-intrigue-era-wealth',
    customTablePresetIds: ['court-bureaucracy-faction-board'],
    styleSuiteId: 'suite-10-historical-statecraft',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-historical-empire',
    worldSimPresetPackId: 'worldsim-historical-court',
    visualGenreRecipeKey: 'genre_ancient_mystery',
  }),
  悬疑: defineBundle({
    bundleId: 'bundle-domain-mystery',
    taxonomyValue: '悬疑',
    taxonomyAxis: 'domain',
    label: '悬疑刑侦推理包',
    adultOnly: false,
    playbookIds: ['playbook-mystery'],
    guardrailPackId: 'universal-core',
    plotRulerKey: 'mystery',
    recommendedPatternIds: [
      'webnovel-mystery-foreshadow-web',
      'lotus-converging',
      'triple-interactive',
    ],
    cardPresetPackId: 'pack-05-eldritch-sequence-rule-horror',
    customTablePresetIds: ['apocalypse-base-survival-ledger'],
    styleSuiteId: 'suite-04-hardboiled-noir-suspense',
    titlePresetId: 'suspense_paradox',
    deepInquiryFormation: 'mystery-asymmetry',
    atlasPresetId: 'atlas-urban-metro',
    worldSimPresetPackId: 'worldsim-mystery-rule-horror',
    visualGenreRecipeKey: 'genre_urban_noir_clueboard',
  }),
  科幻: defineBundle({
    bundleId: 'bundle-domain-scifi',
    taxonomyValue: '科幻',
    taxonomyAxis: 'domain',
    label: '硬核科幻废土包',
    adultOnly: false,
    playbookIds: ['playbook-scifi'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'scifi',
    recommendedPatternIds: [
      'progressive-jigsaw',
      'webnovel-prerequisite-ladder',
      'triple-interactive',
    ],
    cardPresetPackId: 'pack-07-apocalypse-hoarding-cyberpunk',
    customTablePresetIds: ['apocalypse-base-survival-ledger'],
    styleSuiteId: 'suite-09-cyber-wasteland-epic',
    titlePresetId: 'suspense_paradox',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-apocalypse-wasteland',
    worldSimPresetPackId: 'worldsim-apocalypse-survival',
    visualGenreRecipeKey: 'genre_scifi_cyberpunk',
  }),
  言情: defineBundle({
    bundleId: 'bundle-domain-romance',
    taxonomyValue: '言情',
    taxonomyAxis: 'domain',
    label: '现代与古言情感包',
    adultOnly: false,
    playbookIds: ['playbook-romance'],
    guardrailPackId: 'female-romance',
    plotRulerKey: 'romance',
    recommendedPatternIds: ['webnovel-dual-interleave', 'main-sub-dual', 'anchor-single'],
    cardPresetPackId: 'pack-11-ancient-romance-intrigue-abo',
    customTablePresetIds: ['universal-affinity-quest-ledger'],
    styleSuiteId: 'suite-06-delicate-romance-tension',
    titlePresetId: 'bittersweet_halfline',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-modern-romance-campus',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  游戏: defineBundle({
    bundleId: 'bundle-domain-game',
    taxonomyValue: '游戏',
    taxonomyAxis: 'domain',
    label: '游戏异界/电竞面板包',
    adultOnly: false,
    playbookIds: ['system-panel-life-sim'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'game',
    recommendedPatternIds: ['webnovel-prerequisite-ladder', 'progressive-jigsaw', 'main-sub-dual'],
    cardPresetPackId: 'pack-03-system-panel-plunder',
    customTablePresetIds: ['universal-litrpg-system-panel'],
    styleSuiteId: 'suite-08-infinite-tactical-game',
    titlePresetId: 'reversal_slap',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-infinite-instances',
    worldSimPresetPackId: 'worldsim-infinite-game',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  现实: defineBundle({
    bundleId: 'bundle-domain-realistic',
    taxonomyValue: '现实',
    taxonomyAxis: 'domain',
    label: '现实年代烟火包',
    adultOnly: false,
    playbookIds: ['playbook-urban'],
    guardrailPackId: 'universal-core',
    plotRulerKey: 'urban',
    recommendedPatternIds: ['main-sub-dual', 'parallel-weak', 'anchor-single'],
    cardPresetPackId: 'pack-09-historical-intrigue-era-wealth',
    customTablePresetIds: ['urban-corporate-finance-equity'],
    styleSuiteId: 'suite-07-mundane-slice-of-life-fireworks',
    titlePresetId: 'bittersweet_halfline',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-urban-metro',
    worldSimPresetPackId: 'worldsim-urban-business',
    visualGenreRecipeKey: 'genre_urban_noir_clueboard',
  }),
  体育: defineBundle({
    bundleId: 'bundle-domain-sports',
    taxonomyValue: '体育',
    taxonomyAxis: 'domain',
    label: '体育竞技热血包',
    adultOnly: false,
    playbookIds: ['playbook-urban'],
    guardrailPackId: 'universal-core',
    plotRulerKey: 'sports',
    recommendedPatternIds: ['webnovel-prerequisite-ladder', 'anchor-single', 'main-sub-dual'],
    cardPresetPackId: 'pack-10-urban-career-entertainment',
    customTablePresetIds: ['universal-litrpg-system-panel'],
    styleSuiteId: 'suite-08-infinite-tactical-game',
    titlePresetId: 'reversal_slap',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-modern-romance-campus',
    worldSimPresetPackId: 'worldsim-infinite-game',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  军事: defineBundle({
    bundleId: 'bundle-domain-military',
    taxonomyValue: '军事',
    taxonomyAxis: 'domain',
    label: '军事战争推演包',
    adultOnly: false,
    playbookIds: ['playbook-history'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'military',
    recommendedPatternIds: [
      'webnovel-ensemble-faction-weave',
      'triple-interactive',
      'lotus-converging',
    ],
    cardPresetPackId: 'pack-09-historical-intrigue-era-wealth',
    customTablePresetIds: ['court-bureaucracy-faction-board'],
    styleSuiteId: 'suite-10-historical-statecraft',
    titlePresetId: 'suspense_paradox',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-historical-empire',
    worldSimPresetPackId: 'worldsim-historical-court',
    visualGenreRecipeKey: 'genre_ancient_mystery',
  }),
  轻小说: defineBundle({
    bundleId: 'bundle-domain-light-novel',
    taxonomyValue: '轻小说',
    taxonomyAxis: 'domain',
    label: '轻小说二次元群像包',
    adultOnly: false,
    playbookIds: ['light-novel-shuraba-misunderstanding-comedy'],
    guardrailPackId: 'universal-core',
    plotRulerKey: 'light-novel-shuraba-misunderstanding-comedy',
    recommendedPatternIds: ['webnovel-dual-interleave', 'parallel-weak', 'main-sub-dual'],
    cardPresetPackId: 'pack-08-western-fantasy-wizard-lord',
    customTablePresetIds: ['universal-affinity-quest-ledger'],
    styleSuiteId: 'suite-05-light-novel-ensemble',
    titlePresetId: 'light_novel_quip',
    deepInquiryFormation: 'niche-lore-archivist',
    atlasPresetId: 'atlas-modern-romance-campus',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),

  // ── Trope 轴（18 流派：16 全龄 + 2 R18 专属）──
  规则怪谈: defineBundle({
    bundleId: 'bundle-trope-rule-horror',
    taxonomyValue: '规则怪谈',
    taxonomyAxis: 'trope',
    label: '规则怪谈与循环推演包',
    adultOnly: false,
    playbookIds: ['rule-horror-time-loop', 'playbook-mystery'],
    guardrailPackId: 'rule-horror',
    plotRulerKey: 'rule-horror-time-loop',
    recommendedPatternIds: ['webnovel-mystery-foreshadow-web', 'lotus-converging'],
    cardPresetPackId: 'pack-05-eldritch-sequence-rule-horror',
    customTablePresetIds: ['apocalypse-base-survival-ledger'],
    styleSuiteId: 'suite-02-weird-rules-taboo',
    titlePresetId: 'rule_taboo',
    deepInquiryFormation: 'mystery-asymmetry',
    atlasPresetId: 'atlas-infinite-instances',
    worldSimPresetPackId: 'worldsim-mystery-rule-horror',
    visualGenreRecipeKey: 'genre_urban_noir_clueboard',
  }),
  无限流: defineBundle({
    bundleId: 'bundle-trope-infinite-stream',
    taxonomyValue: '无限流',
    taxonomyAxis: 'trope',
    label: '无限流副本智斗包',
    adultOnly: false,
    playbookIds: ['infinite-stream-god-squad'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'infinite-stream-god-squad',
    recommendedPatternIds: [
      'progressive-jigsaw',
      'webnovel-prerequisite-ladder',
      'triple-interactive',
    ],
    cardPresetPackId: 'pack-04-infinite-stream-god-space',
    customTablePresetIds: ['universal-litrpg-system-panel'],
    styleSuiteId: 'suite-08-infinite-tactical-game',
    titlePresetId: 'suspense_paradox',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-infinite-instances',
    worldSimPresetPackId: 'worldsim-infinite-game',
    visualGenreRecipeKey: 'genre_scifi_cyberpunk',
  }),
  系统流: defineBundle({
    bundleId: 'bundle-trope-system-panel',
    taxonomyValue: '系统流',
    taxonomyAxis: 'trope',
    label: '系统面板与人生模拟包',
    adultOnly: false,
    playbookIds: ['system-panel-life-sim'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'system-panel-life-sim',
    recommendedPatternIds: ['webnovel-prerequisite-ladder', 'main-sub-dual'],
    cardPresetPackId: 'pack-03-system-panel-plunder',
    customTablePresetIds: ['universal-litrpg-system-panel'],
    styleSuiteId: 'suite-01-urban-power-slap',
    titlePresetId: 'reversal_slap',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-urban-metro',
    worldSimPresetPackId: 'worldsim-infinite-game',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  种田: defineBundle({
    bundleId: 'bundle-trope-clan-kingdom',
    taxonomyValue: '种田',
    taxonomyAxis: 'trope',
    label: '种田基建与家族修仙包',
    adultOnly: false,
    playbookIds: ['clan-cultivation-kingdom-building'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'clan-cultivation-kingdom-building',
    recommendedPatternIds: ['webnovel-ensemble-faction-weave', 'webnovel-prerequisite-ladder'],
    cardPresetPackId: 'pack-02-clan-sect-building',
    customTablePresetIds: ['cultivation-sect-resource-ledger', 'court-bureaucracy-faction-board'],
    styleSuiteId: 'suite-07-mundane-slice-of-life-fireworks',
    titlePresetId: 'bittersweet_halfline',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-xianxia-realms',
    worldSimPresetPackId: 'worldsim-xianxia-cultivation',
    visualGenreRecipeKey: 'genre_xianxia_cultivation',
  }),
  幕后马甲: defineBundle({
    bundleId: 'bundle-trope-mastermind',
    taxonomyValue: '幕后马甲',
    taxonomyAxis: 'trope',
    label: '幕后黑手/序列马甲与第四天灾包',
    adultOnly: false,
    playbookIds: ['behind-scenes-masquerade-fourth-crisis'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'behind-scenes-masquerade-fourth-crisis',
    recommendedPatternIds: [
      'webnovel-mystery-foreshadow-web',
      'webnovel-ensemble-faction-weave',
      'triple-interactive',
    ],
    cardPresetPackId: 'pack-06-mastermind-fourth-calamity',
    customTablePresetIds: ['universal-litrpg-system-panel', 'court-bureaucracy-faction-board'],
    styleSuiteId: 'suite-09-cyber-wasteland-epic',
    titlePresetId: 'folklore_eerie',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-western-fantasy',
    worldSimPresetPackId: 'worldsim-western-fantasy',
    visualGenreRecipeKey: 'genre_western_fantasy_epic',
  }),
  末世囤货: defineBundle({
    bundleId: 'bundle-trope-apocalypse-hoarding',
    taxonomyValue: '末世囤货',
    taxonomyAxis: 'trope',
    label: '末世囤货与赛博废土进化包',
    adultOnly: false,
    playbookIds: ['apocalypse-hoarding-cyber-evo', 'playbook-scifi'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'apocalypse-hoarding-cyber-evo',
    recommendedPatternIds: ['webnovel-prerequisite-ladder', 'progressive-jigsaw'],
    cardPresetPackId: 'pack-07-apocalypse-hoarding-cyberpunk',
    customTablePresetIds: ['apocalypse-base-survival-ledger'],
    styleSuiteId: 'suite-09-cyber-wasteland-epic',
    titlePresetId: 'suspense_paradox',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-apocalypse-wasteland',
    worldSimPresetPackId: 'worldsim-apocalypse-survival',
    visualGenreRecipeKey: 'genre_scifi_cyberpunk',
  }),
  追妻火葬场: defineBundle({
    bundleId: 'bundle-trope-crematorium',
    taxonomyValue: '追妻火葬场',
    taxonomyAxis: 'trope',
    label: '追妻火葬场/破镜重圆情感包',
    adultOnly: false,
    playbookIds: ['crematorium-broken-mirror', 'playbook-romance'],
    guardrailPackId: 'female-romance',
    plotRulerKey: 'crematorium-broken-mirror',
    recommendedPatternIds: ['webnovel-dual-interleave', 'main-sub-dual'],
    cardPresetPackId: 'pack-11-ancient-romance-intrigue-abo',
    customTablePresetIds: ['universal-affinity-quest-ledger'],
    styleSuiteId: 'suite-06-delicate-romance-tension',
    titlePresetId: 'bittersweet_halfline',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-modern-romance-campus',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  穿书吃瓜: defineBundle({
    bundleId: 'bundle-trope-transmigration-melon',
    taxonomyValue: '穿书吃瓜',
    taxonomyAxis: 'trope',
    label: '穿书吃瓜/读心马甲逆袭包',
    adultOnly: false,
    playbookIds: ['transmigration-mind-reading-melon', 'playbook-romance'],
    guardrailPackId: 'female-romance',
    plotRulerKey: 'transmigration-mind-reading-melon',
    recommendedPatternIds: ['webnovel-dual-interleave', 'main-sub-dual'],
    cardPresetPackId: 'pack-10-urban-career-entertainment',
    customTablePresetIds: ['universal-affinity-quest-ledger', 'urban-corporate-finance-equity'],
    styleSuiteId: 'suite-01-urban-power-slap',
    titlePresetId: 'reversal_slap',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-urban-metro',
    worldSimPresetPackId: 'worldsim-urban-business',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  宅斗权谋: defineBundle({
    bundleId: 'bundle-trope-household-intrigue',
    taxonomyValue: '宅斗权谋',
    taxonomyAxis: 'trope',
    label: '古言宅斗与大女主经商权谋包',
    adultOnly: false,
    playbookIds: ['ancient-household-intrigue-marriage', 'playbook-history'],
    guardrailPackId: 'female-romance',
    plotRulerKey: 'ancient-household-intrigue-marriage',
    recommendedPatternIds: ['webnovel-dual-interleave', 'webnovel-ensemble-faction-weave'],
    cardPresetPackId: 'pack-11-ancient-romance-intrigue-abo',
    customTablePresetIds: ['court-bureaucracy-faction-board', 'universal-affinity-quest-ledger'],
    styleSuiteId: 'suite-06-delicate-romance-tension',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-historical-empire',
    worldSimPresetPackId: 'worldsim-historical-court',
    visualGenreRecipeKey: 'genre_ancient_mystery',
  }),
  快穿: defineBundle({
    bundleId: 'bundle-trope-quick-transmigration',
    taxonomyValue: '快穿',
    taxonomyAxis: 'trope',
    label: '快穿攻略与救赎反派包',
    adultOnly: false,
    playbookIds: ['quick-transmigration-villain-redemption', 'playbook-romance'],
    guardrailPackId: 'female-romance',
    plotRulerKey: 'quick-transmigration-villain-redemption',
    recommendedPatternIds: ['progressive-jigsaw', 'webnovel-dual-interleave'],
    cardPresetPackId: 'pack-03-system-panel-plunder',
    customTablePresetIds: ['universal-affinity-quest-ledger', 'universal-litrpg-system-panel'],
    styleSuiteId: 'suite-06-delicate-romance-tension',
    titlePresetId: 'bittersweet_halfline',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-infinite-instances',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  综漫救赎: defineBundle({
    bundleId: 'bundle-trope-acg-redemption',
    taxonomyValue: '综漫救赎',
    taxonomyAxis: 'trope',
    label: '综漫同人/二游意难平救赎包',
    adultOnly: false,
    playbookIds: ['acg-fanfic-canon-redemption'],
    guardrailPackId: 'fanfic-canon',
    plotRulerKey: 'acg-fanfic-canon-redemption',
    recommendedPatternIds: ['webnovel-dual-interleave', 'triple-interactive'],
    cardPresetPackId: 'pack-08-western-fantasy-wizard-lord',
    customTablePresetIds: ['universal-affinity-quest-ledger'],
    styleSuiteId: 'suite-05-light-novel-ensemble',
    titlePresetId: 'light_novel_quip',
    deepInquiryFormation: 'niche-lore-archivist',
    atlasPresetId: 'atlas-modern-romance-campus',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  恋爱修罗场: defineBundle({
    bundleId: 'bundle-trope-shuraba-comedy',
    taxonomyValue: '恋爱修罗场',
    taxonomyAxis: 'trope',
    label: '恋爱修罗场与迪化轻喜剧包',
    adultOnly: false,
    playbookIds: ['light-novel-shuraba-misunderstanding-comedy'],
    guardrailPackId: 'female-romance',
    plotRulerKey: 'light-novel-shuraba-misunderstanding-comedy',
    recommendedPatternIds: ['webnovel-dual-interleave', 'parallel-weak'],
    cardPresetPackId: 'pack-10-urban-career-entertainment',
    customTablePresetIds: ['universal-affinity-quest-ledger'],
    styleSuiteId: 'suite-05-light-novel-ensemble',
    titlePresetId: 'light_novel_quip',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-modern-romance-campus',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  克苏鲁: defineBundle({
    bundleId: 'bundle-trope-cthulhu',
    taxonomyValue: '克苏鲁',
    taxonomyAxis: 'trope',
    label: '克苏鲁诡秘与理智推演包',
    adultOnly: false,
    playbookIds: ['rule-horror-time-loop', 'playbook-mystery'],
    guardrailPackId: 'rule-horror',
    plotRulerKey: 'rule-horror-time-loop',
    recommendedPatternIds: ['webnovel-mystery-foreshadow-web', 'lotus-converging'],
    cardPresetPackId: 'pack-05-eldritch-sequence-rule-horror',
    customTablePresetIds: ['apocalypse-base-survival-ledger'],
    styleSuiteId: 'suite-02-weird-rules-taboo',
    titlePresetId: 'folklore_eerie',
    deepInquiryFormation: 'mystery-asymmetry',
    atlasPresetId: 'atlas-western-fantasy',
    worldSimPresetPackId: 'worldsim-mystery-rule-horror',
    visualGenreRecipeKey: 'genre_urban_noir_clueboard',
  }),
  重生: defineBundle({
    bundleId: 'bundle-trope-rebirth',
    taxonomyValue: '重生',
    taxonomyAxis: 'trope',
    label: '重生先知布局包',
    adultOnly: false,
    playbookIds: ['playbook-urban'],
    guardrailPackId: 'universal-core',
    plotRulerKey: 'urban',
    recommendedPatternIds: ['webnovel-dual-interleave', 'webnovel-prerequisite-ladder'],
    cardPresetPackId: 'pack-09-historical-intrigue-era-wealth',
    customTablePresetIds: ['urban-corporate-finance-equity'],
    styleSuiteId: 'suite-01-urban-power-slap',
    titlePresetId: 'reversal_slap',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-urban-metro',
    worldSimPresetPackId: 'worldsim-urban-business',
    visualGenreRecipeKey: 'genre_urban_supernatural_ln',
  }),
  穿越: defineBundle({
    bundleId: 'bundle-trope-transmigration',
    taxonomyValue: '穿越',
    taxonomyAxis: 'trope',
    label: '异界穿越破局包',
    adultOnly: false,
    playbookIds: ['playbook-history'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'history',
    recommendedPatternIds: ['webnovel-prerequisite-ladder', 'main-sub-dual'],
    cardPresetPackId: 'pack-09-historical-intrigue-era-wealth',
    customTablePresetIds: ['court-bureaucracy-faction-board'],
    styleSuiteId: 'suite-10-historical-statecraft',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-historical-empire',
    worldSimPresetPackId: 'worldsim-historical-court',
    visualGenreRecipeKey: 'genre_ancient_mystery',
  }),
  无敌流: defineBundle({
    bundleId: 'bundle-trope-invincible',
    taxonomyValue: '无敌流',
    taxonomyAxis: 'trope',
    label: '无敌流降维反差包',
    adultOnly: false,
    playbookIds: ['playbook-xianxia', 'behind-scenes-masquerade-fourth-crisis'],
    guardrailPackId: 'male-progression',
    plotRulerKey: 'xianxia',
    recommendedPatternIds: ['parallel-weak', 'webnovel-dual-interleave'],
    cardPresetPackId: 'pack-01-mortal-cultivation',
    customTablePresetIds: ['cultivation-sect-resource-ledger'],
    styleSuiteId: 'suite-03-classical-xianxia-dao',
    titlePresetId: 'ancient_fate',
    deepInquiryFormation: 'worldbuilding-progressive',
    atlasPresetId: 'atlas-xianxia-realms',
    worldSimPresetPackId: 'worldsim-xianxia-cultivation',
    visualGenreRecipeKey: 'genre_xianxia_cultivation',
  }),

  // ── R18 专属成人向流派（adultOnly: true，全年龄模式严禁返回）──
  禁忌背德: defineBundle({
    bundleId: 'bundle-trope-r18-taboo-romance',
    taxonomyValue: '禁忌背德',
    taxonomyAxis: 'trope',
    label: 'R18 高张力禁忌与支配臣服包',
    adultOnly: true,
    playbookIds: ['r18-high-tension-taboo-romance'],
    guardrailPackId: 'r18-persona-tension',
    plotRulerKey: 'r18-high-tension-taboo-romance',
    recommendedPatternIds: ['webnovel-dual-interleave', 'main-sub-dual'],
    cardPresetPackId: 'pack-12-r18-niche-xp-expansion',
    customTablePresetIds: ['universal-affinity-quest-ledger'],
    styleSuiteId: 'suite-11-r18-taboo-power-tension',
    titlePresetId: 'r18_undercurrent',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-modern-romance-campus',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_urban_noir_clueboard',
  }),
  ABO信息素: defineBundle({
    bundleId: 'bundle-trope-r18-abo-succubus',
    taxonomyValue: 'ABO信息素',
    taxonomyAxis: 'trope',
    label: 'R18 ABO/魅魔与特殊设定感官直驱包',
    adultOnly: true,
    playbookIds: ['r18-special-setting-abo-succubus'],
    guardrailPackId: 'r18-persona-tension',
    plotRulerKey: 'r18-special-setting-abo-succubus',
    recommendedPatternIds: ['main-sub-dual', 'webnovel-dual-interleave'],
    cardPresetPackId: 'pack-12-r18-niche-xp-expansion',
    customTablePresetIds: ['universal-affinity-quest-ledger', 'universal-litrpg-system-panel'],
    styleSuiteId: 'suite-12-r18-sensory-world-immersion',
    titlePresetId: 'r18_undercurrent',
    deepInquiryFormation: 'romance-psychological',
    atlasPresetId: 'atlas-western-fantasy',
    worldSimPresetPackId: 'worldsim-romance-courtship',
    visualGenreRecipeKey: 'genre_western_fantasy_epic',
  }),
});

const ADULT_CARD_PACK_IDS: ReadonlySet<string> = new Set(
  BUILTIN_CARD_PRESET_PACKS.filter((p) => p.adultOnly).map((p) => p.id),
);
const ADULT_STYLE_SUITE_IDS: ReadonlySet<string> = new Set(
  BUILT_IN_STYLE_SUITES.filter((s) => s.isAdultR18Only).map((s) => s.suiteId),
);
const ADULT_TITLE_PRESET_IDS: ReadonlySet<string> = new Set(
  BUILTIN_TITLE_PRESETS.filter((t) => t.isAdultR18Only).map((t) => t.presetId),
);

/**
 * 归一化 contentMode / bookDistributionProfile → `allowAdult: boolean`（Fail-Closed：默认 `false`）。
 */
export function resolveAllowAdultFromContentMode(contentMode?: GenreBundleContentMode): boolean {
  if (contentMode === true) return true;
  if (!contentMode) return false;
  if (typeof contentMode === 'object') {
    if (contentMode.allowAdult === true) return true;
    if (contentMode.allowAdult === false) return false;
    const raw = contentMode.bookDistributionProfile ?? contentMode.contentMode;
    return resolveAllowAdultFromContentMode(raw as GenreBundleContentMode);
  }
  const normalized = contentMode.trim().toLowerCase();
  return (
    normalized === 'adult_native_r18' ||
    normalized === 'dual_track_hybrid' ||
    normalized === 'adult_only' ||
    normalized === 'r18'
  );
}

export function listGenreBundles(options?: { allowAdult?: boolean }): GenrePresetBundle[] {
  const allowAdult = options?.allowAdult ?? false;
  return Object.values(GENRE_BUNDLE_REGISTRY).filter((bundle) => allowAdult || !bundle.adultOnly);
}

export function getGenreBundleByTaxonomyValue(
  taxonomyValueOrAlias: string,
  options?: { allowAdult?: boolean },
): GenrePresetBundle | undefined {
  const allowAdult = options?.allowAdult ?? false;
  const lookup = findGenreValueOfTag(taxonomyValueOrAlias);
  const canonicalKey = lookup?.value ?? taxonomyValueOrAlias.trim();
  const bundle = GENRE_BUNDLE_REGISTRY[canonicalKey];
  if (!bundle) return undefined;
  if (bundle.adultOnly && !allowAdult) return undefined;
  return bundle;
}

function dedupeStrings<T extends string>(items: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

const DEFAULT_FALLBACK_BUNDLE: GenrePresetBundle = GENRE_BUNDLE_REGISTRY['都市']!;

/**
 * 按项目 `genreTags`（支持 `GENRE_TAXONOMY` 五轴值及异称 `aliases`）与 `contentMode` 一次性解析全系统联动预设包：
 * - 细分流派（`trope`）优先于基础题材域（`domain`）作为主包，同时去重合并多标签的 Playbook、结构 Pattern 与系统表推荐；
 * - **全年龄硬隔离保证**：当 `contentMode` 未解锁成人轨道（`allowAdult === false`）时，绝不返回任何 `adultOnly` 包、
 *   R18 Playbook、R18 标尺、第 12 套 R18 设定卡包、R18 文风套卡或 R18 章名预设。
 */
export function resolveGenrePresetBundle(
  genreTags: readonly string[] | null | undefined,
  contentMode?: GenreBundleContentMode,
): ResolvedGenrePresetBundle {
  const allowAdult = resolveAllowAdultFromContentMode(contentMode);
  const rawTags = Array.isArray(genreTags)
    ? genreTags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];

  const matchedTropeBundles: GenrePresetBundle[] = [];
  const matchedDomainBundles: GenrePresetBundle[] = [];
  const seenBundleIds = new Set<string>();

  for (const tag of rawTags) {
    const lookup = findGenreValueOfTag(tag);
    if (!lookup) continue;
    if (!allowAdult && lookup.adultOnly === true) continue;

    const bundle = GENRE_BUNDLE_REGISTRY[lookup.value];
    if (!bundle) continue;
    if (!allowAdult && bundle.adultOnly) continue;
    if (seenBundleIds.has(bundle.bundleId)) continue;
    seenBundleIds.add(bundle.bundleId);

    if (bundle.taxonomyAxis === 'trope') {
      matchedTropeBundles.push(bundle);
    } else {
      matchedDomainBundles.push(bundle);
    }
  }

  const orderedMatches = [...matchedTropeBundles, ...matchedDomainBundles];
  const isFallback = orderedMatches.length === 0;
  const primary = orderedMatches[0] ?? DEFAULT_FALLBACK_BUNDLE;

  const activePlaybooksFromTaxonomy = resolveActivePlaybookRefs(rawTags, { allowAdult });
  const mergedPlaybooks = dedupeStrings([
    ...orderedMatches.flatMap((b) => b.playbookIds),
    ...activePlaybooksFromTaxonomy,
    ...(isFallback ? primary.playbookIds : []),
  ]);

  const mergedPatterns = dedupeStrings(
    (isFallback ? [primary] : orderedMatches).flatMap((b) => b.recommendedPatternIds),
  );
  const mergedCustomTables = dedupeStrings(
    (isFallback ? [primary] : orderedMatches).flatMap((b) => b.customTablePresetIds),
  );

  // Defense-in-depth: guarantee zero adult-only artifacts leak when allowAdult === false
  const safeCardPackId =
    !allowAdult && ADULT_CARD_PACK_IDS.has(primary.cardPresetPackId)
      ? DEFAULT_FALLBACK_BUNDLE.cardPresetPackId
      : primary.cardPresetPackId;
  const safeStyleSuiteId =
    !allowAdult && ADULT_STYLE_SUITE_IDS.has(primary.styleSuiteId)
      ? DEFAULT_FALLBACK_BUNDLE.styleSuiteId
      : primary.styleSuiteId;
  const safeTitlePresetId =
    !allowAdult && ADULT_TITLE_PRESET_IDS.has(primary.titlePresetId)
      ? DEFAULT_FALLBACK_BUNDLE.titlePresetId
      : primary.titlePresetId;

  return Object.freeze({
    allowAdult,
    primary,
    matchedTaxonomyValues: Object.freeze(orderedMatches.map((b) => b.taxonomyValue)),
    isFallback,
    playbookIds: Object.freeze(mergedPlaybooks),
    guardrailPackId: primary.guardrailPackId,
    plotRulerKey: primary.plotRulerKey,
    recommendedPatternIds: Object.freeze(mergedPatterns),
    cardPresetPackId: safeCardPackId,
    customTablePresetIds: Object.freeze(mergedCustomTables),
    styleSuiteId: safeStyleSuiteId,
    titlePresetId: safeTitlePresetId,
    deepInquiryFormation: primary.deepInquiryFormation,
    atlasPresetId: primary.atlasPresetId,
    worldSimPresetPackId: primary.worldSimPresetPackId,
    visualGenreRecipeKey: primary.visualGenreRecipeKey,
  });
}
