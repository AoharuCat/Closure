import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  antiClicheWordbankOverrideSchema,
  mergeAntiClicheWordbanks,
  resolveEffectiveRatingTrack,
  type AntiClicheWordbankOverrideInput,
  type EffectiveAntiClicheWordbank,
} from '@closure/shared-contracts';
import { isMasked } from './vendor/llmlint/src/markdown-mask';
import { DEFAULT_NAMESPACE_ALIASES } from './vendor/llmlint/src/namespaces';
import { overlapsRanges, scopeAllowsFinding } from './vendor/llmlint/src/scan-context';
import { buildLineStarts, ensureGlobalFlags, locatePosition } from './vendor/llmlint/src/scanner';
import type {
  ActiveDeclarativeRuleRecord,
  ActiveRuleRecord,
  DensityDetector,
  DensityRuleRecord,
  Fixability,
  Issue,
  RegexRuleRecord,
  RegistryDiagnostic,
  ResolvedScanScope,
  Review,
  RuleLevel,
  ScanContext,
  SemanticRuleRecord,
} from './vendor/llmlint/src/types';

// ── Closure 小说专属四包动态加载器与共现扫描器（Slice P1 §6.2.3 & §9）──
//
// 规则资产目录：
// - 源码树（vitest / tsx）：apps/desktop/agent/src/lint/rulesets/closure-fiction/
// - 构建产物（electron-vite main bundle）：apps/desktop/client/shell/dist/rulesets/closure-fiction/
//
// 按全书尺度底座（bookDistributionProfile）与单章发布模式（distributionMode）动态挂载：
// 1. 大众合规连载 / 双轨主线公开章（public_serialized，或 dual_track_hybrid + public_platform）：
//    挂载 ai-cliche-vocabulary + webnovel-12-slop-families + platform-audit-redline；
//    关闭 adult-anti-greasy-slop 与上游无门控 vocabulary.r18。
// 2. 纯 R18 整书 / 双轨 12.5 内部解限章（adult_native_r18，或 distributionMode === 'internal_unlocked'）：
//    关闭 platform-audit-redline 与上游无门控 vocabulary.r18；
//    挂载 ai-cliche-vocabulary + webnovel-12-slop-families + adult-anti-greasy-slop，
//    精准拦截油腻套话与廉价羞耻雅称，对正常直白/文学成人感官与器官描写 100% 零误拦。

export type BookDistributionProfile =
  | 'public_serialized'
  | 'dual_track_hybrid'
  | 'adult_native_r18';

export type ChapterDistributionMode = 'public_platform' | 'internal_unlocked';

export const CLOSURE_FICTION_PACK_IDS = [
  'ai-cliche-vocabulary',
  'webnovel-12-slop-families',
  'platform-audit-redline',
  'adult-anti-greasy-slop',
] as const;

export type ClosureFictionPackId = (typeof CLOSURE_FICTION_PACK_IDS)[number];

export interface FictionRuleRoutingOptions {
  bookDistributionProfile?: BookDistributionProfile;
  distributionMode?: ChapterDistributionMode;
  /** 公开连载章是否启用平台机审敏感词预检（显式传 `false` 时关闭 `platform-audit-redline`，缺省开启） */
  autoAuditRedlinePrecheck?: boolean;
  /** Wave 10.1B：来自统一反套话词库覆盖的显式禁用词包 ID 列表 */
  disabledLintPackIds?: readonly string[];
}

/** 滑动窗口共现规则（用于 platform-audit-redline 等 [部位词 × 动作词] 近距共现探测）。 */
export interface CooccurrenceRuleRecord {
  id: string;
  namespace: string;
  ruleset: string;
  title: string;
  level: RuleLevel;
  review: Review;
  fixability: Fixability;
  scope: ResolvedScanScope;
  partTerms: string[];
  actionTerms: string[];
  windowChars: number;
  action: { type: 'replace'; replacements: string[] } | { type: 'suggest'; message: string };
  note?: string;
}

export interface LoadedClosureFictionPack {
  packId: ClosureFictionPackId;
  fromDisk: boolean;
  filePath: string | null;
  rules: ActiveRuleRecord[];
  regexRules: RegexRuleRecord[];
  densityRules: DensityRuleRecord[];
  semanticRules: SemanticRuleRecord[];
  cooccurrenceRules: CooccurrenceRuleRecord[];
}

export interface ClosureFictionCatalog {
  rootDir: string | null;
  packs: Record<ClosureFictionPackId, LoadedClosureFictionPack>;
  diagnostics: RegistryDiagnostic[];
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const MAX_TITLE_CODE_POINTS = 20;

const DEFAULT_PACK_NAMESPACES: Record<ClosureFictionPackId, string> = {
  'ai-cliche-vocabulary': 'cliche.ai-vocabulary',
  'webnovel-12-slop-families': 'cliche.webnovel-slop',
  'platform-audit-redline': 'compliance.platform-audit-redline',
  'adult-anti-greasy-slop': 'adult.anti-greasy-slop',
};

/**
 * 判断当前扫描是否处于成人解限尺度（纯 R18 整书或 12.5 内部解限番外）。
 */
export function isAdultUnlockedMode(opts?: FictionRuleRoutingOptions): boolean {
  return resolveEffectiveRatingTrack({
    bookDistributionProfile: opts?.bookDistributionProfile,
    chapterDistributionMode: opts?.distributionMode,
  }).allowAdult;
}

const DISABLED_PACK_ID_ALIASES: Readonly<Record<string, ClosureFictionPackId>> = {
  'ai-slop-zh': 'ai-cliche-vocabulary',
  'sensory-and-cliche-zh': 'webnovel-12-slop-families',
  'ai-cliche-vocabulary': 'ai-cliche-vocabulary',
  'webnovel-12-slop-families': 'webnovel-12-slop-families',
  'platform-audit-redline': 'platform-audit-redline',
  'adult-anti-greasy-slop': 'adult-anti-greasy-slop',
};

/**
 * 按书籍尺度底座与单章发布模式解析本次应激活的 `closure-fiction` 词包列表，并尊重 `disabledLintPackIds`。
 */
export function resolveActiveFictionRulePacks(
  opts?: FictionRuleRoutingOptions,
): ClosureFictionPackId[] {
  const base: ClosureFictionPackId[] = isAdultUnlockedMode(opts)
    ? ['ai-cliche-vocabulary', 'webnovel-12-slop-families', 'adult-anti-greasy-slop']
    : [
        'ai-cliche-vocabulary',
        'webnovel-12-slop-families',
        ...(opts?.autoAuditRedlinePrecheck === false ? [] : (['platform-audit-redline'] as const)),
      ];

  const disabledRaw = opts?.disabledLintPackIds;
  if (!disabledRaw || disabledRaw.length === 0) {
    return base;
  }
  const disabledSet = new Set<ClosureFictionPackId>();
  for (const rawId of disabledRaw) {
    const mapped = DISABLED_PACK_ID_ALIASES[rawId.trim()];
    if (mapped) disabledSet.add(mapped);
  }
  if (disabledSet.size === 0) return base;
  return base.filter((packId) => !disabledSet.has(packId));
}

function mapSlopRuleIdToFamilyKey(ruleId: string): string | null {
  if (ruleId.includes('.f01.') || ruleId.includes('pie-chart')) return 'pie_chart_expression';
  if (ruleId.includes('.f02.') || ruleId.includes('industrial-')) return 'industrial_cologne';
  if (
    ruleId.includes('.f03.') ||
    ruleId.includes('.f05.') ||
    ruleId.includes('pupil-earthquake') ||
    ruleId.includes('adams-apple') ||
    ruleId.includes('butterfly-lashes') ||
    ruleId.includes('somatic') ||
    ruleId.includes('feather-heart')
  ) {
    return 'somatic_cliche';
  }
  if (
    ruleId.includes('.f04.') ||
    ruleId.includes('sandpaper-cello') ||
    ruleId.includes('ancient-well') ||
    ruleId.includes('voice-eyes')
  ) {
    return 'cheap_voice_eyes';
  }
  if (ruleId.includes('.f06.') || ruleId.includes('predator-')) return 'predator_territory';
  if (
    ruleId.includes('.f07.') ||
    ruleId.includes('.f08.') ||
    ruleId.includes('hormone-sanity') ||
    ruleId.includes('emotional-finance')
  ) {
    return 'pseudo_medical_finance';
  }
  return null;
}

/**
 * 按写作规则配置中的 `enabledSlopFamilies` 过滤 `webnovel-12-slop-families` 规则。
 * 未传 `enabledSlopFamilies` 时默认全量开启。
 */
export function isSlopRuleEnabledByFamilies(
  ruleId: string,
  enabledSlopFamilies?: readonly string[],
): boolean {
  if (enabledSlopFamilies === undefined) return true;
  if (enabledSlopFamilies.includes(ruleId)) return true;
  const familyKey = mapSlopRuleIdToFamilyKey(ruleId);
  if (familyKey !== null) {
    return enabledSlopFamilies.includes(familyKey);
  }
  return enabledSlopFamilies.length > 0;
}

export interface UnifiedAntiClicheLintResolution {
  /** `@closure/shared-contracts` 统一合并后的有效反套话词库 */
  readonly effective: EffectiveAntiClicheWordbank;
  /** 用户在写作规则/预设包中显式追加且未被豁免的禁用词（进入动态正则规则扫描） */
  readonly addedPostWriteTerms: readonly string[];
  /** 用户在写作规则/预设包中显式豁免的词条（注入 lint ignoreTerms，覆盖全部规则包与 vendored 规则） */
  readonly exemptedTerms: readonly string[];
  /** 用户显式关闭的词包 ID */
  readonly disabledLintPackIds: readonly string[];
}

/**
 * Wave 10.1B 写后去味 lint 统一反套话词库解析入口：
 * 经 `@closure/shared-contracts` 的 `mergeAntiClicheWordbanks` 合并用户增删覆盖与项目自定义词库，
 * 同时产出动态禁用词列表、豁免 ignoreTerms 与禁用词包 ID，确保写前提示与写后 lint 同步生效。
 */
export function resolveUnifiedAntiClicheWordbank(
  antiClicheWordbankOverride?: AntiClicheWordbankOverrideInput | null,
  projectCustomLexicon?: readonly string[],
): UnifiedAntiClicheLintResolution {
  const parsedOverride = antiClicheWordbankOverride
    ? antiClicheWordbankOverrideSchema.parse(antiClicheWordbankOverride)
    : undefined;
  const effective = mergeAntiClicheWordbanks(parsedOverride, projectCustomLexicon);

  const exemptedSet = new Set<string>();
  const exemptedTerms: string[] = [];
  for (const raw of [
    ...(parsedOverride?.removeCliches ?? []),
    ...(parsedOverride?.removeCrutchWords ?? []),
    ...(parsedOverride?.removeFilterWords ?? []),
  ]) {
    const trimmed = raw.trim();
    if (!trimmed || exemptedSet.has(trimmed)) continue;
    exemptedSet.add(trimmed);
    exemptedTerms.push(trimmed);
  }

  const effectivePostWriteSet = new Set(effective.allPostWriteLintTerms);
  const addedSeen = new Set<string>();
  const addedPostWriteTerms: string[] = [];
  for (const raw of [
    ...(parsedOverride?.addCliches ?? []),
    ...(parsedOverride?.addCrutchWords ?? []),
    ...(parsedOverride?.addFilterWords ?? []),
    ...(projectCustomLexicon ?? []),
  ]) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || exemptedSet.has(trimmed) || addedSeen.has(trimmed)) continue;
    if (!effectivePostWriteSet.has(trimmed)) continue;
    addedSeen.add(trimmed);
    addedPostWriteTerms.push(trimmed);
  }

  return {
    effective,
    addedPostWriteTerms,
    exemptedTerms,
    disabledLintPackIds: effective.disabledLintPackIds,
  };
}

/**
 * 将项目自定义禁用词列表（`projectCustomLexicon`）与统一反套话词库覆写（`antiClicheWordbankOverride`）
 * 经 `mergeAntiClicheWordbanks` 编译为动态 `RegexRuleRecord`。
 */
export function buildCustomLexiconRule(
  projectCustomLexicon?: readonly string[],
  antiClicheWordbankOverride?: AntiClicheWordbankOverrideInput | null,
): RegexRuleRecord | null {
  const resolved = resolveUnifiedAntiClicheWordbank(
    antiClicheWordbankOverride,
    projectCustomLexicon,
  );
  if (resolved.addedPostWriteTerms.length === 0) {
    return null;
  }
  const escaped = resolved.addedPostWriteTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return {
    id: 'closure.custom.project-lexicon',
    namespace: 'custom.project-lexicon',
    ruleset: 'project-writing-rules',
    title: '项目自定义禁用词',
    level: 'medium',
    review: 'agent',
    fixability: 'manual',
    scope: { layer: 'all' },
    detector: {
      type: 'regex',
      targets: escaped,
    },
    action: {
      type: 'suggest',
      message: '命中本项目作者设定的自定义禁用词，请替换为贴合人物与场景的自然表达。',
    },
  };
}

/**
 * 解析 `rulesets/closure-fiction` 目录路径（同时兼容源码树 vitest/tsx 与 electron-vite 打包产物）。
 */
export function resolveClosureFictionRulesetsDir(customDir?: string): string | null {
  const candidates = [
    ...(customDir ? [resolve(customDir)] : []),
    resolve(MODULE_DIR, 'rulesets/closure-fiction'),
    resolve(MODULE_DIR, '../rulesets/closure-fiction'),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir;
    }
  }
  return null;
}

// ── 当磁盘词表尚未落盘或单测隔离时的内置高精兜底种子词包 ──

const FALLBACK_PACK_RECORDS: Record<ClosureFictionPackId, Array<Record<string, unknown>>> = {
  'ai-cliche-vocabulary': [
    {
      id: 'closure.ai-vocab.shrouded-intertwined',
      namespace: 'cliche.ai-vocabulary',
      title: '高频AI抽象动词壳',
      level: 'medium',
      review: 'agent',
      targets: ['裹挟着', '交织在一起', '浸润着', '折射出一种', '勾勒出一抹'],
      suggestions: ['夹杂着', '混在一处', '透着', '映出', '带出一点'],
    },
    {
      id: 'closure.ai-vocab.in-a-sense-named',
      namespace: 'cliche.ai-vocabulary',
      title: 'AI伪深刻修饰套壳',
      level: 'high',
      review: 'agent',
      targets: [
        '从某种意义上(?:来说|讲)?',
        '带着一种名为[^，。！？\\n]{1,6}的情绪',
        '一种莫名的情愫',
      ],
      suggestions: ['说到底', '眼底压着掩不住的冷意', '说不清的滋味'],
    },
  ],
  'webnovel-12-slop-families': [
    {
      id: 'closure.slop-family.pie-chart-expression',
      namespace: 'cliche.webnovel-slop',
      title: '扇形图微表情套话',
      level: 'high',
      review: 'agent',
      targets: [
        '三分(?:薄凉|讥诮|漫不经心|凉薄)[^。！？\\n]{0,12}[三四七]分(?:讥诮|薄凉|漫不经心|冷漠)',
        '扇形统计图般的表情',
      ],
      suggestions: [
        '似笑非笑地睨他一眼',
        '唇角微抿，眼底没什么笑意',
        '神色淡漠地收回目光',
        '眉梢微挑，不置可否',
      ],
    },
    {
      id: 'closure.slop-family.industrial-perfume',
      namespace: 'cliche.webnovel-slop',
      title: '工业男主香精套话',
      level: 'medium',
      review: 'agent',
      targets: ['凛冽的雪松味', '清冷的冷杉气息', '苦橙与雪松的气息', '淡淡的白茶清香'],
      suggestions: [
        '衣袖间带着夜风的潮气',
        '混着旧书页与皂角的味道',
        '刚从雨里走出来的寒气',
        '浅淡的烟草与墨水味',
      ],
    },
    {
      id: 'closure.slop-family.stress-reaction-cliche',
      namespace: 'cliche.webnovel-slop',
      title: '生理应激烂俗套话',
      level: 'medium',
      review: 'agent',
      targets: ['瞳孔地震', '睫毛如蝶翼般轻颤', '后槽牙几乎咬碎', '耳根红得快要滴血'],
      suggestions: ['呼吸猛地一滞', '眼睫急促闪了两下', '腮边肌肉微微绷紧', '耳廓腾起一层薄热'],
    },
    {
      id: 'closure.slop-family.voice-eyes-metaphor',
      namespace: 'cliche.webnovel-slop',
      title: '廉价嗓音眼神陈喻',
      level: 'medium',
      review: 'agent',
      targets: [
        '寒潭般的眼眸',
        '古井无波的眸子',
        '深渊般的黑眸',
        '大提琴般低沉的嗓音',
        '砂纸磨过般的嗓音',
      ],
      suggestions: [
        '沉静不见底的目光',
        '没什么起伏的眼神',
        '漆黑沉冷的视线',
        '微哑低缓的声音',
        '干涩发紧的嗓音',
      ],
    },
    {
      id: 'closure.slop-family.pseudo-medical-finance',
      namespace: 'cliche.webnovel-slop',
      title: '伪医学财报说明书',
      level: 'medium',
      review: 'agent',
      targets: ['多巴胺疯狂分泌', '肾上腺素疯狂飙升', '情绪溢价', '沉没成本太高'],
      suggestions: ['心跳快得撞击胸腔', '太阳穴突突直跳', '凭白高看了一眼', '前头砸进去的心血太多'],
    },
    {
      id: 'closure.slop-family.tier2-adverb-density',
      namespace: 'cliche.webnovel-slop',
      title: '高频惯性副词超标',
      level: 'low',
      review: 'human',
      detector: {
        type: 'density',
        patterns: [
          { target: '缓缓|微微|轻轻|淡淡|隐隐|死死', bucket: 'manner' },
          { target: '不由自主|下意识|情不自禁|鬼使神差', bucket: 'reflex', core: true },
        ],
        minHits: 5,
        perKilo: 2.5,
      },
      action: {
        type: 'suggest',
        message: '惯性副词/本能反应词密度偏高，建议替换为具体肢体动作或直接删减修饰壳。',
      },
    },
  ],
  'platform-audit-redline': [
    {
      id: 'closure.audit-redline.explicit-keywords',
      namespace: 'compliance.platform-audit-redline',
      title: '平台机审高频敏感词提示',
      level: 'high',
      review: 'agent',
      scope: { layer: 'all' },
      targets: [
        '一丝不挂',
        '赤身裸体',
        '春光乍泄',
        '挺身刺入',
        '律动抽送',
        '双腿交叠缠上',
        '淫靡水声',
      ],
      suggestions: [
        '衣衫散乱垂落肩头',
        '烛影摇晃间呼吸交错',
        '帐幔轻颤，指节攥紧锦被',
        '滚烫的气息压在颈侧',
      ],
    },
    {
      id: 'closure.audit-redline.body-action-cooccurrence',
      namespace: 'compliance.platform-audit-redline',
      title: '部位动作机审共现簇',
      level: 'high',
      review: 'agent',
      scope: { layer: 'all' },
      detector: {
        type: 'cooccurrence',
        partTerms: [
          '胸口软肉',
          '浑圆双乳',
          '大腿内侧',
          '小腹下方',
          '私密处',
          '臀瓣',
          '阴茎',
          '蜜穴',
        ],
        actionTerms: ['揉捏', '摩挲', '顶弄', '抽插', '挺入', '娇喘', '呻吟', '湿濡'],
        windowChars: 35,
      },
      suggestions: [
        '指节抵住她微凉的腕骨，呼吸在咫尺间骤然绷紧',
        '窗外雨声急促，他掌心隔着薄薄衣料停在肩胛',
      ],
    },
  ],
  'adult-anti-greasy-slop': [
    {
      id: 'closure.adult-greasy.cringe-euphemisms',
      namespace: 'adult.anti-greasy-slop',
      title: '廉价羞耻器官雅称',
      level: 'high',
      review: 'agent',
      targets: [
        '炙热的?巨龙',
        '昂首的?巨龙',
        '硕大的?凶器',
        '桃源秘境',
        '神秘幽谷',
        '隐秘花园',
        '蜜洞',
        '花穴',
        '小可爱(?=抬头|苏醒|抵住)',
      ],
      suggestions: [
        '滚烫紧绷的性器',
        '湿热紧致的深处',
        '急促起伏的胸口与贴合的肌肤',
        '发烫的体温隔着呼吸贴上来',
      ],
    },
    {
      id: 'closure.adult-greasy.oily-domineering-cliches',
      namespace: 'adult.anti-greasy-slop',
      title: '油腻烂俗亲密套话',
      level: 'high',
      review: 'agent',
      targets: [
        '女人[，,]?你在玩火',
        '身体却很诚实',
        '化作一滩春水',
        '像一滩春水',
        '理智(?:之|的)弦(?:彻底)?(?:崩断|断裂)',
        '原始本能(?:疯狂)?叫嚣',
        '化身(?:嗜血)?野兽低吼',
      ],
      suggestions: [
        '偏头避开他的视线，指尖却把衣角攥出了深褶',
        '腰背贴上微凉墙面时轻轻颤了一下，连呼吸都乱了半拍',
        '克制已久的呼吸骤然沉下来，掌心收紧扣住她的后颈',
        '喉间溢出一声压不住的低哑闷哼',
      ],
    },
  ],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compactTitle(raw: string): string {
  const cleaned = raw.trim();
  if (cleaned.length === 0) return '文风规则命中';
  const chars = Array.from(cleaned);
  return chars.length <= MAX_TITLE_CODE_POINTS
    ? cleaned
    : chars.slice(0, MAX_TITLE_CODE_POINTS).join('');
}

function normalizeLevel(raw: unknown, fallback: RuleLevel): RuleLevel {
  if (raw === 'high' || raw === 'medium' || raw === 'low') return raw;
  if (raw === 'error' || raw === 'critical' || raw === 'block') return 'high';
  if (raw === 'warn' || raw === 'warning') return 'medium';
  if (raw === 'info' || raw === 'hint') return 'low';
  return fallback;
}

function normalizeReview(raw: unknown, fallback: Review = 'agent'): Review {
  if (raw === 'agent' || raw === 'human' || raw === 'none') return raw;
  return fallback;
}

function extractStringArray(raw: unknown, allowEmptyString = false): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const val = allowEmptyString ? entry : entry.trim();
    if (allowEmptyString || val.length > 0) {
      items.push(val);
    }
  }
  return items.length > 0 ? items : undefined;
}

function extractRuleSuggestions(record: Record<string, unknown>): string[] | undefined {
  const direct =
    extractStringArray(record.suggestions, true) ??
    extractStringArray(record.replacements, true) ??
    extractStringArray(record.candidates, true);
  if (direct) return direct;

  if (isObject(record.action)) {
    return (
      extractStringArray(record.action.replacements, true) ??
      extractStringArray(record.action.suggestions, true)
    );
  }
  return undefined;
}

function buildRuleAction(
  record: Record<string, unknown>,
  title: string,
): ActiveDeclarativeRuleRecord['action'] {
  const suggestions = extractRuleSuggestions(record);
  if (suggestions && suggestions.length > 0) {
    return { type: 'replace', replacements: suggestions };
  }
  const message =
    (isObject(record.action) && typeof record.action.message === 'string'
      ? record.action.message
      : undefined) ??
    (typeof record.message === 'string' ? record.message : undefined) ??
    (typeof record.note === 'string' ? record.note : undefined) ??
    (typeof record.description === 'string' ? record.description : undefined) ??
    title;
  return { type: 'suggest', message };
}

function resolveDefaultLayerForPack(
  packId: ClosureFictionPackId,
  declaredScope: unknown,
): ResolvedScanScope {
  let declaredLayer: ResolvedScanScope['layer'] | undefined;
  let position: ResolvedScanScope['position'] | undefined;

  if (isObject(declaredScope)) {
    if (
      declaredScope.layer === 'narrative' ||
      declaredScope.layer === 'quoted' ||
      declaredScope.layer === 'all'
    ) {
      declaredLayer = declaredScope.layer;
    }
    if (
      isObject(declaredScope.position) &&
      (declaredScope.position.kind === 'opening' || declaredScope.position.kind === 'ending') &&
      typeof declaredScope.position.chars === 'number' &&
      declaredScope.position.chars > 0
    ) {
      position = {
        kind: declaredScope.position.kind,
        chars: Math.floor(declaredScope.position.chars),
      };
    }
  }

  // 规则显式声明了 scope.layer 则尊重规则声明（如 adult-anti-greasy 中针对油腻台词的 `all` 规则）；
  // 未显式声明时：平台机审红线默认 `all`（机审扫全文含引号），其余去八股/去油腻规则默认 `narrative`（保护台词与心声零误报）
  const effectiveLayer: ResolvedScanScope['layer'] =
    declaredLayer ?? (packId === 'platform-audit-redline' ? 'all' : 'narrative');

  return position ? { layer: effectiveLayer, position } : { layer: effectiveLayer };
}

function parsePackRuleRecords(
  packId: ClosureFictionPackId,
  rawList: readonly unknown[],
  diagnostics: RegistryDiagnostic[],
): {
  rules: ActiveRuleRecord[];
  regexRules: RegexRuleRecord[];
  densityRules: DensityRuleRecord[];
  semanticRules: SemanticRuleRecord[];
  cooccurrenceRules: CooccurrenceRuleRecord[];
} {
  const rules: ActiveRuleRecord[] = [];
  const regexRules: RegexRuleRecord[] = [];
  const densityRules: DensityRuleRecord[] = [];
  const semanticRules: SemanticRuleRecord[] = [];
  const cooccurrenceRules: CooccurrenceRuleRecord[] = [];

  const defaultLevel: RuleLevel = packId === 'platform-audit-redline' ? 'high' : 'medium';

  rawList.forEach((entry, index) => {
    if (!isObject(entry)) return;
    if (entry.enabled === false) return;

    const id =
      typeof entry.id === 'string' && entry.id.trim().length > 0
        ? entry.id.trim()
        : typeof entry.ruleId === 'string' && entry.ruleId.trim().length > 0
          ? entry.ruleId.trim()
          : `closure.${packId}.${index + 1}`;
    const rawNs =
      typeof entry.namespace === 'string' && entry.namespace.trim().length > 0
        ? entry.namespace.trim()
        : typeof entry.category === 'string' && entry.category.trim().length > 0
          ? entry.category.trim()
          : DEFAULT_PACK_NAMESPACES[packId];
    const namespace = DEFAULT_NAMESPACE_ALIASES[rawNs] ?? rawNs;
    const rawTitle =
      (typeof entry.title === 'string' ? entry.title : undefined) ??
      (typeof entry.label === 'string' ? entry.label : undefined) ??
      (typeof entry.name === 'string' ? entry.name : undefined) ??
      id;
    const title = compactTitle(rawTitle);
    const level = normalizeLevel(entry.level ?? entry.severity, defaultLevel);
    const review = normalizeReview(entry.review, 'agent');
    const scope = resolveDefaultLayerForPack(packId, entry.scope);
    const action = buildRuleAction(entry, title);
    const note = typeof entry.note === 'string' ? entry.note : undefined;

    const detectorObj = isObject(entry.detector) ? entry.detector : undefined;
    const detectorType =
      (typeof detectorObj?.type === 'string' ? detectorObj.type : undefined) ??
      (typeof entry.type === 'string' ? entry.type : undefined);

    // 1. 滑动窗口共现探测器（[部位词 × 动作词]）
    const partTerms =
      extractStringArray(detectorObj?.partTerms) ??
      extractStringArray(detectorObj?.bodyTerms) ??
      extractStringArray(detectorObj?.leftTerms) ??
      extractStringArray(entry.partTerms) ??
      extractStringArray(entry.bodyTerms) ??
      extractStringArray(entry.leftTerms);
    const actionTerms =
      extractStringArray(detectorObj?.actionTerms) ??
      extractStringArray(detectorObj?.rightTerms) ??
      extractStringArray(entry.actionTerms) ??
      extractStringArray(entry.rightTerms);

    if (detectorType === 'cooccurrence' || (partTerms && actionTerms)) {
      if (partTerms && actionTerms) {
        const rawWindow = detectorObj?.windowChars ?? entry.windowChars;
        const windowChars =
          typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
            ? Math.floor(rawWindow)
            : 35;
        cooccurrenceRules.push({
          id,
          namespace,
          ruleset: `closure-fiction/${packId}`,
          title,
          level,
          review,
          fixability: 'manual',
          scope,
          partTerms,
          actionTerms,
          windowChars,
          action,
          ...(note ? { note } : {}),
        });
      }
      return;
    }

    // 2. 语义探测器（静态扫描跳过）
    if (detectorType === 'semantic') {
      const prompt =
        (typeof detectorObj?.prompt === 'string' ? detectorObj.prompt : undefined) ??
        (typeof entry.prompt === 'string' ? entry.prompt : undefined) ??
        title;
      const semanticRule: SemanticRuleRecord = {
        id,
        namespace,
        ruleset: `closure-fiction/${packId}`,
        title,
        level,
        review,
        fixability: 'manual',
        scope,
        detector: { type: 'semantic', prompt },
        action,
        ...(note ? { note } : {}),
      };
      rules.push(semanticRule);
      semanticRules.push(semanticRule);
      return;
    }

    // 3. 密度配额探测器（Tier-2 千字配额）
    if (
      detectorType === 'density' ||
      entry.tier === 2 ||
      entry.tier === 'tier-2' ||
      typeof entry.perKilo === 'number' ||
      typeof entry.maxPerKilo === 'number'
    ) {
      let patterns: DensityDetector['patterns'] = [];
      if (Array.isArray(detectorObj?.patterns)) {
        patterns = detectorObj.patterns.flatMap((p) => {
          if (typeof p === 'string' && p.trim().length > 0) {
            return [{ target: p.trim() }];
          }
          if (isObject(p) && typeof p.target === 'string' && p.target.trim().length > 0) {
            return [
              {
                target: p.target.trim(),
                ...(typeof p.flags === 'string' ? { flags: p.flags } : {}),
                ...(typeof p.bucket === 'string' ? { bucket: p.bucket } : {}),
                ...(typeof p.core === 'boolean' ? { core: p.core } : {}),
              },
            ];
          }
          return [];
        });
      } else {
        const rawTargets =
          extractStringArray(entry.targets) ??
          extractStringArray(entry.patterns) ??
          extractStringArray(entry.terms)?.map(escapeRegexLiteral) ??
          extractStringArray(entry.words)?.map(escapeRegexLiteral) ??
          [];
        patterns = rawTargets.map((target) => ({ target }));
      }

      const validPatterns = patterns.filter((p) => {
        try {
          new RegExp(p.target, ensureGlobalFlags(p.flags));
          return true;
        } catch (err) {
          diagnostics.push({
            level: 'warning',
            code: 'invalid-density-regex',
            message: `规则 ${id} 密度正则无效已跳过: ${err instanceof Error ? err.message : String(err)}`,
            ruleset: `closure-fiction/${packId}`,
            ruleId: id,
            namespace,
          });
          return false;
        }
      });

      if (validPatterns.length === 0) return;

      const rawMinHits = detectorObj?.minHits ?? entry.minHits;
      const minHits =
        typeof rawMinHits === 'number' && Number.isInteger(rawMinHits) && rawMinHits >= 1
          ? rawMinHits
          : 3;
      const rawPerKilo = detectorObj?.perKilo ?? entry.perKilo ?? entry.maxPerKilo;
      const perKilo =
        typeof rawPerKilo === 'number' && Number.isFinite(rawPerKilo) && rawPerKilo > 0
          ? rawPerKilo
          : 2;
      const rawMinChars = detectorObj?.minChars ?? entry.minChars;
      const minChars =
        typeof rawMinChars === 'number' && Number.isInteger(rawMinChars) && rawMinChars >= 1
          ? rawMinChars
          : undefined;
      const granularity =
        detectorObj?.granularity === 'paragraph' || entry.granularity === 'paragraph'
          ? 'paragraph'
          : 'doc';

      const densityRule: DensityRuleRecord = {
        id,
        namespace,
        ruleset: `closure-fiction/${packId}`,
        title,
        level,
        review,
        fixability: 'manual',
        scope,
        detector: {
          type: 'density',
          patterns: validPatterns,
          minHits,
          perKilo,
          ...(minChars ? { minChars } : {}),
          granularity,
        },
        action:
          action.type === 'suggest'
            ? action
            : {
                type: 'suggest',
                message: note ?? `${title}（建议替换候选：${action.replacements.join(' / ')}）`,
              },
        ...(note ? { note } : {}),
      };
      rules.push(densityRule);
      densityRules.push(densityRule);
      return;
    }

    // 4. 标准正则 / 字面词组探测器（Tier-1 露头即标）
    const regexTargetsRaw =
      extractStringArray(detectorObj?.targets) ??
      extractStringArray(entry.targets) ??
      extractStringArray(entry.patterns) ??
      (typeof entry.pattern === 'string' && entry.pattern.trim().length > 0
        ? [entry.pattern.trim()]
        : undefined) ??
      extractStringArray(entry.terms)?.map(escapeRegexLiteral) ??
      extractStringArray(entry.words)?.map(escapeRegexLiteral) ??
      (typeof entry.term === 'string' && entry.term.trim().length > 0
        ? [escapeRegexLiteral(entry.term.trim())]
        : undefined);

    if (!regexTargetsRaw || regexTargetsRaw.length === 0) {
      return;
    }

    const flags =
      typeof detectorObj?.flags === 'string'
        ? detectorObj.flags
        : typeof entry.flags === 'string'
          ? entry.flags
          : undefined;

    const validTargets = regexTargetsRaw.filter((target) => {
      try {
        new RegExp(target, ensureGlobalFlags(flags));
        return true;
      } catch (err) {
        diagnostics.push({
          level: 'warning',
          code: 'invalid-rule-regex',
          message: `规则 ${id} 正则无效已跳过: ${err instanceof Error ? err.message : String(err)}`,
          ruleset: `closure-fiction/${packId}`,
          ruleId: id,
          namespace,
        });
        return false;
      }
    });

    if (validTargets.length === 0) return;

    const declaredFixability: Fixability =
      entry.fixability === 'auto' || entry.fixability === 'candidate' ? entry.fixability : 'manual';
    const fixability: Fixability =
      scope.layer !== 'all' || scope.position !== undefined || action.type !== 'replace'
        ? 'manual'
        : declaredFixability;

    const regexRule: RegexRuleRecord = {
      id,
      namespace,
      ruleset: `closure-fiction/${packId}`,
      title,
      level,
      review,
      fixability,
      scope,
      detector: {
        type: 'regex',
        targets: validTargets,
        ...(flags ? { flags } : {}),
      },
      action,
      ...(note ? { note } : {}),
    };
    rules.push(regexRule);
    regexRules.push(regexRule);
  });

  return { rules, regexRules, densityRules, semanticRules, cooccurrenceRules };
}

async function findPackJsonFile(
  rootDir: string | null,
  packId: ClosureFictionPackId,
): Promise<string | null> {
  if (!rootDir) return null;
  const directCandidates = [
    resolve(rootDir, `${packId}.json`),
    resolve(rootDir, 'rules', `${packId}.json`),
  ];
  for (const candidate of directCandidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  const rulesSubdir = resolve(rootDir, 'rules');
  if (existsSync(rulesSubdir)) {
    try {
      const entries = await readdir(rulesSubdir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const nested = resolve(rulesSubdir, entry.name, `${packId}.json`);
          if (existsSync(nested)) return nested;
        }
      }
    } catch {
      // 忽略子目录枚举失败
    }
  }
  return null;
}

function extractRawArrayFromParsedJson(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (isObject(parsed)) {
    const combined: unknown[] = [];
    if (Array.isArray(parsed.rules)) combined.push(...parsed.rules);
    if (Array.isArray(parsed.items)) combined.push(...parsed.items);
    if (Array.isArray(parsed.entries)) combined.push(...parsed.entries);
    if (Array.isArray(parsed.cooccurrenceRules)) {
      combined.push(
        ...parsed.cooccurrenceRules.map((r) => (isObject(r) ? { ...r, type: 'cooccurrence' } : r)),
      );
    }
    if (Array.isArray(parsed.windowRules)) {
      combined.push(
        ...parsed.windowRules.map((r) => (isObject(r) ? { ...r, type: 'cooccurrence' } : r)),
      );
    }
    if (Array.isArray(parsed.tier1)) combined.push(...parsed.tier1);
    if (Array.isArray(parsed.tier2)) {
      combined.push(...parsed.tier2.map((r) => (isObject(r) ? { ...r, tier: 2 } : r)));
    }
    return combined;
  }
  return [];
}

/**
 * 加载全部 4 个 `closure-fiction` 规则包（磁盘存在则以磁盘 JSON 为准；缺失则平滑回退内置种子词包）。
 */
export async function loadClosureFictionCatalog(
  customRulesetsDir?: string,
): Promise<ClosureFictionCatalog> {
  const rootDir = resolveClosureFictionRulesetsDir(customRulesetsDir);
  const diagnostics: RegistryDiagnostic[] = [];
  const packs = {} as Record<ClosureFictionPackId, LoadedClosureFictionPack>;

  for (const packId of CLOSURE_FICTION_PACK_IDS) {
    const filePath = await findPackJsonFile(rootDir, packId);
    let rawRecords: unknown[] = FALLBACK_PACK_RECORDS[packId];
    let fromDisk = false;

    if (filePath) {
      try {
        const content = await readFile(filePath, 'utf-8');
        const parsed = JSON.parse(content) as unknown;
        const extracted = extractRawArrayFromParsedJson(parsed);
        if (extracted.length > 0) {
          rawRecords = extracted;
          fromDisk = true;
        }
      } catch (err) {
        diagnostics.push({
          level: 'warning',
          code: 'closure-fiction-pack-load-failed',
          message: `加载规则包 ${packId} 失败，已降级使用内置兜底规则: ${err instanceof Error ? err.message : String(err)}`,
          ruleset: `closure-fiction/${packId}`,
        });
      }
    }

    const parsedPack = parsePackRuleRecords(packId, rawRecords, diagnostics);
    packs[packId] = {
      packId,
      fromDisk,
      filePath: fromDisk ? filePath : null,
      ...parsedPack,
    };
  }

  return { rootDir, packs, diagnostics };
}

/**
 * 执行滑动窗口 `[部位词 × 动作词]` 共现扫描，返回与 vendored `Issue` 同构的命中列表。
 * 保持 1-based Unicode 码点行列零偏移，自动遵守 `maskedRanges`、`ignoreRanges` 与 `scope`。
 */
export function scanCooccurrenceRules(
  ctx: ScanContext,
  rules: readonly CooccurrenceRuleRecord[],
): Array<{ issue: Issue; meta: CooccurrenceRuleRecord }> {
  if (rules.length === 0) return [];

  const content = ctx.content;
  const lineStarts = buildLineStarts(content);
  const findings: Array<{ issue: Issue; meta: CooccurrenceRuleRecord }> = [];

  for (const rule of rules) {
    const view = ctx.layers[rule.scope.layer];
    const partPattern = rule.partTerms.map(escapeRegexLiteral).join('|');
    const actionPattern = rule.actionTerms.map(escapeRegexLiteral).join('|');
    if (!partPattern || !actionPattern) continue;

    const partHits: Array<{ start: number; end: number }> = [];
    const actionHits: Array<{ start: number; end: number }> = [];

    const partRe = new RegExp(partPattern, 'g');
    let m: RegExpExecArray | null;
    while ((m = partRe.exec(view)) !== null) {
      if (m[0].length === 0) {
        partRe.lastIndex++;
        continue;
      }
      partHits.push({ start: m.index, end: m.index + m[0].length });
    }
    if (partHits.length === 0) continue;

    const actionRe = new RegExp(actionPattern, 'g');
    while ((m = actionRe.exec(view)) !== null) {
      if (m[0].length === 0) {
        actionRe.lastIndex++;
        continue;
      }
      actionHits.push({ start: m.index, end: m.index + m[0].length });
    }
    if (actionHits.length === 0) continue;

    let lastEmittedEnd = -1;
    for (const part of partHits) {
      for (const act of actionHits) {
        const spanStart = Math.min(part.start, act.start);
        const spanEnd = Math.max(part.end, act.end);
        const distanceChars = Array.from(view.slice(spanStart, spanEnd)).length;
        if (distanceChars > rule.windowChars) {
          continue;
        }
        // 不跨越换行符断段拼凑假共现
        const sliceView = view.slice(spanStart, spanEnd);
        if (sliceView.includes('\n')) {
          continue;
        }
        if (spanStart < lastEmittedEnd) {
          continue;
        }
        if (ctx.maskedRanges.length > 0 && isMasked(spanStart, ctx.maskedRanges)) {
          continue;
        }
        if (ctx.ignoreRanges.length > 0 && overlapsRanges(spanStart, spanEnd, ctx.ignoreRanges)) {
          continue;
        }
        if (!scopeAllowsFinding(ctx, rule.scope, null, spanStart, spanEnd)) {
          continue;
        }

        lastEmittedEnd = spanEnd;
        const matchLength = spanEnd - spanStart;
        const matchText = content.slice(spanStart, spanEnd);
        const startPos = locatePosition(content, lineStarts, spanStart);
        const endLineIdx = locatePosition(content, lineStarts, Math.max(spanStart, spanEnd - 1));
        const lineStart = content.lastIndexOf('\n', Math.max(0, spanStart - 1)) + 1;
        const nextNl = content.indexOf('\n', spanEnd);
        let lineEnd = nextNl === -1 ? content.length : nextNl;
        if (lineEnd > lineStart && content[lineEnd - 1] === '\r') {
          lineEnd--;
        }

        const syntheticRegexRule: RegexRuleRecord = {
          id: rule.id,
          namespace: rule.namespace,
          ruleset: rule.ruleset,
          title: rule.title,
          level: rule.level,
          review: rule.review,
          fixability: rule.fixability,
          scope: rule.scope,
          detector: { type: 'regex', targets: [partPattern] },
          action: rule.action,
          ...(rule.note ? { note: rule.note } : {}),
        };

        findings.push({
          meta: rule,
          issue: {
            rule: syntheticRegexRule,
            line: startPos.line,
            column: startPos.column,
            endLine: endLineIdx.line,
            endColumn: Array.from(content.slice(lineStart, spanEnd)).length,
            match: matchText,
            target: 'cooccurrence',
            context: {
              before: content
                .slice(lineStart, spanStart)
                .replace(/\r/g, '\\r')
                .replace(/\n/g, '\\n'),
              current: matchText.replace(/\r/g, '\\r').replace(/\n/g, '\\n'),
              after: content
                .slice(Math.min(spanEnd, lineEnd), lineEnd)
                .replace(/\r/g, '\\r')
                .replace(/\n/g, '\\n'),
            },
          },
        });
        break;
      }
    }
  }

  return findings;
}
