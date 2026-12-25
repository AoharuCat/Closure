import { z } from 'zod';
import { projectDocumentSchema } from './project';
import {
  assetCardSchema,
  type GoldenFingerSuppressionArc,
} from './creativeFields/assetCardUnionSchema';
import {
  assetCardTypeSchema,
  type CharacterNpcAutonomy,
} from './creativeFields/assetCardDomainFields';
import { isAssetCardLocked, resolveAssetCardLockScope } from './creativeFields/assetCardLockGuard';
import type { RelationshipGraph } from './creativeFields/relationshipGraph';
import type { WorldGuardrails } from './creativeFields/creativeBriefAndWorld';
import {
  formatCustomFieldValue,
  normalizeCardCategoryId,
  resolveApplicableCustomFields,
  resolveCustomCategoryDef,
  type CardSchemaSpec,
} from './card-schema';
import { resolveCardAtChapter } from './card-stage-resolver';
import { hasExplicitR18Tag } from './contentRating';
import type { NarrativePov } from './read-context';
import { evaluateCardActivationGates, type CustomTableEvalSnapshotMap } from './setting-gate-rules';

// Story 2.3 设定稳定前缀编译器（纯函数，无 fs/db/LLM）：读取 creative_brief / world_setting /
// asset_cards / relationship_graph -> PinnedPrefixItem[]（priority 降序）。
// tier 标注归 LLM；本编译器仅做结构提取、POV/时间/双轨隔离与可查指针汇编。

type ProjectDocument = z.infer<typeof projectDocumentSchema>;
type AssetCard = z.infer<typeof assetCardSchema>;
type AssetCardType = z.infer<typeof assetCardTypeSchema>;

/** 结构层 prefix 项（`type` 固定 `'custom'`，`priority` 0-100 降序排列）。 */
export type PinnedPrefixItem = {
  label: string;
  content: string;
  priority: number;
  type: 'custom';
};

/** `compileSettingPrefix` 输入：ProjectDocument 的核心设定字段子集。 */
export type SettingPrefixInput = Pick<
  ProjectDocument,
  'creative_brief' | 'world_setting' | 'asset_cards'
> & {
  relationship_graph?: ProjectDocument['relationship_graph'];
};

// CORE_FIELD_SPEC：core 卡各 type 的静态核心字段 + 省略可查字段声明式清单（design §2.3）。
type FieldRender = 'text' | 'list';

type FieldSpec = {
  /** prefix 内显示名。 */
  label: string;
  /** 卡上 nested 路径（如 ['desireAndBottomline','coreDesire']）。 */
  path: readonly string[];
  /** text=字符串原样；list=string[] -> 顿号连接。 */
  render: FieldRender;
};

type QueryableField = { label: string };

type TypeFieldSpec = {
  coreFields: readonly FieldSpec[];
  queryableFields: readonly QueryableField[];
};

export const CORE_FIELD_SPEC: Record<AssetCardType, TypeFieldSpec> = {
  character: {
    // 核心=核心欲望起点+核心恐惧+OOC锚点+核心性格（弧演变 -> growth_curve，不进 prefix）。
    coreFields: [
      { label: '核心欲望', path: ['desireAndBottomline', 'coreDesire'], render: 'text' },
      { label: '核心恐惧', path: ['desireAndBottomline', 'coreFear'], render: 'text' },
      { label: 'OOC 锚点', path: ['desireAndBottomline', 'oocAnchors'], render: 'list' },
      { label: '核心性格', path: ['personality', 'coreTraits'], render: 'list' },
    ],
    queryableFields: [
      { label: '表层 vs 内在真相（personality）' },
      { label: '能力与代价（abilities）' },
      { label: '背景事件（background）' },
      { label: '声线行为（voice）' },
    ],
  },
  golden_finger: {
    // 核心=类型+核心能力+能力边界+硬性限制+使用代价（反玛丽苏核心；成长 -> growthSystem 可查）。
    coreFields: [
      { label: '类型', path: ['basics', 'type'], render: 'text' },
      { label: '核心能力', path: ['abilitySystem', 'coreAbility'], render: 'text' },
      { label: '能力边界', path: ['abilitySystem', 'boundaries'], render: 'text' },
      { label: '硬性限制', path: ['limitations', 'hardLimits'], render: 'text' },
      { label: '使用代价', path: ['limitations', 'usageCost'], render: 'text' },
    ],
    queryableFields: [
      { label: '起源（origin）' },
      { label: '成长系统（growthSystem）' },
      { label: '持有者关系（holderRelation）' },
      { label: '平衡设计（balance）' },
    ],
  },
  rule: {
    // 核心=定义+适用边界+漏洞（爽点矿）；机制/代价/认知分布可查（信息差 -> 检索）。
    coreFields: [
      { label: '规则定义', path: ['definition', 'description'], render: 'text' },
      { label: '适用边界', path: ['boundaries', 'applicableBoundary'], render: 'text' },
      { label: '漏洞·灰色地带', path: ['boundaries', 'loopholes'], render: 'list' },
    ],
    queryableFields: [
      { label: '运作机制（mechanism）' },
      { label: '代价后果（costs）' },
      { label: '认知分布（cognition）' },
    ],
  },
  location: {
    // 核心=类型/规模 + 氛围关键词（写作核心）+ 地标（关键身份）；环境详述/生态/历史可查。
    coreFields: [
      { label: '类型', path: ['basics', 'type'], render: 'text' },
      { label: '规模', path: ['basics', 'scale'], render: 'text' },
      { label: '氛围关键词', path: ['environment', 'moodKeywords'], render: 'list' },
      { label: '地标', path: ['landmarks'], render: 'list' },
    ],
    queryableFields: [
      { label: '环境详述（environment）' },
      { label: '生态（ecology）' },
      { label: '历史（history）' },
    ],
  },
  organization: {
    // 核心=类型+核心信条+公众形象+隐藏面目（信息差）+绝对底线（组织级 OOC）；结构/资源/历史/文化可查。
    coreFields: [
      { label: '类型', path: ['basics', 'type'], render: 'text' },
      { label: '核心信条', path: ['ideology', 'coreBelief'], render: 'text' },
      { label: '公众形象', path: ['ideology', 'publicImage'], render: 'text' },
      { label: '隐藏面目', path: ['ideology', 'hiddenFace'], render: 'text' },
      { label: '绝对底线', path: ['ideology', 'bottomLine'], render: 'list' },
    ],
    queryableFields: [
      { label: '结构（structure）' },
      { label: '资源（resources）' },
      { label: '历史（history）' },
      { label: '文化（culture）' },
    ],
  },
  prop: {
    coreFields: [
      { label: '类型', path: ['basics', 'type'], render: 'text' },
      { label: '归属者', path: ['basics', 'ownerId'], render: 'text' },
      { label: '当前持有人', path: ['basics', 'holderId'], render: 'text' },
      { label: '核心功能', path: ['mechanics', 'coreFunction'], render: 'text' },
      { label: '限制与代价', path: ['mechanics', 'limitations'], render: 'text' },
    ],
    queryableFields: [
      { label: '外观（appearance）' },
      { label: '运作条件（mechanics）' },
      { label: '价值（value）' },
      { label: '起源（origin）' },
      { label: '社会文化（socioCulture）' },
    ],
  },
  visual_motif: {
    coreFields: [
      { label: '类型', path: ['basics', 'type'], render: 'text' },
      { label: '核心意象', path: ['definition', 'coreImagery'], render: 'text' },
      { label: '抽象含义', path: ['definition', 'abstractMeaning'], render: 'text' },
      { label: '叙事功能', path: ['narrativeFunction'], render: 'list' },
    ],
    queryableFields: [
      { label: '感官细节（sensoryDetails）' },
      { label: '变体系统（variants）' },
      { label: '主题映射（themeMapping）' },
      { label: '设计约束（designConstraints）' },
    ],
  },
  lore: {
    // 核心=类型+可信度+真相层级+核心元素；故事本体/版本系统/传播/未解之谜可查（信息差最富）。
    coreFields: [
      { label: '类型', path: ['basics', 'type'], render: 'text' },
      { label: '可信度', path: ['basics', 'credibility'], render: 'text' },
      { label: '真相层级', path: ['truth', 'levels'], render: 'text' },
      { label: '核心元素', path: ['storyBody', 'coreElements'], render: 'list' },
    ],
    queryableFields: [
      { label: '故事本体（storyBody）' },
      { label: '版本系统（versionSystem）' },
      { label: '传播生态（transmission）' },
      { label: '未解之谜（unsolvedMysteries）' },
    ],
  },
};

// tier 未标时的结构默认（design §2.4 / implement.md 2.4）：character/golden_finger/rule 默认 core
// （跨场景奠基性设定常见）；location/organization/prop/visual_motif/lore 默认 micro（常 scene-specific）。
// Agent 显式 tier 覆盖此默认。
const DEFAULT_CORE_TYPES: ReadonlySet<AssetCardType> = new Set<AssetCardType>([
  'character',
  'golden_finger',
  'rule',
]);

/** P1-6 + Wave 7 M4/M5：compileSettingPrefix 的可选上下文门控、阶段演化与自定义 Schema 参数。 */
export interface SettingPrefixOptions {
  /** 本场活跃/在场引用的设定卡 ID（命中时将 `location` 卡提升为 core 并输出环境/边界摘要）。 */
  activeCardIds?: readonly string[];
  /** 当前叙事视角；非 `'author'` 时剔除 `visibility !== 'known'` 卡与所有秘密/隐藏真相字段。 */
  pov?: NarrativePov;
  /** 有界 `'author'` 视角下当前目标章在有序集纲中的 0-based 序位；提供时严格过滤 `> targetOrdinal` 的未来专属揭示与剧透。 */
  targetOrdinal?: number;
  /** 有序集纲 ID 列表（按 index 升序）；供有界 `'author'` 解析卡片/封禁弧/阶段软锚点序位。 */
  orderedEpisodeIds?: readonly string[];
  /** 可选章节 ID → 0-based 序位映射；供比对 `revealChapterId` / `firstAppearance` / `effectiveFromChapterId`。 */
  chapterOrdinalById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  /** 目标章/集/分卷/场景上下文（提供时对 core 卡执行 `resolveCardAtChapter` 阶段演化解算）。 */
  targetChapterId?: string;
  targetEpisodeId?: string;
  targetPhaseId?: string;
  targetVolumeIndex?: number;
  episodePhaseById?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  activeTurningPointRefs?: readonly string[];
  activeSceneIds?: readonly string[];
  /** 项目级自定义卡片 Schema（`.closure/setting/card-schema.yaml`）。 */
  cardSchema?: CardSchemaSpec | null;
  /** 可选显式传入的人物与势力关系图（缺省尝试读取 `projectDocument.relationship_graph`）。 */
  relationshipGraph?: RelationshipGraph | null;
  /** 是否允许注入 `adultOnly: true` 自定义字段（默认 `true`，公开发布/全龄模式可传 `false`）。 */
  allowAdult?: boolean;
  /** 经因果时点与双轨预过滤后的只读自定义表快照（用于纯 AST 设定/阶段门控）。 */
  customTableSnapshots?: CustomTableEvalSnapshotMap;
}

/** P1-6：在场/活跃 `location` 卡额外呈现的有效环境与边界摘要字段（不改变默认 micro 静态规则）。 */
export const ACTIVE_LOCATION_ENVIRONMENT_FIELDS = [
  { label: '所属区域', path: ['basics', 'region'], render: 'text' },
  { label: '地形', path: ['environment', 'terrain'], render: 'text' },
  { label: '气候', path: ['environment', 'climate'], render: 'text' },
  { label: '光照', path: ['environment', 'lighting'], render: 'text' },
  { label: '声音', path: ['environment', 'sound'], render: 'text' },
  { label: '气味', path: ['environment', 'smell'], render: 'text' },
  { label: '色调', path: ['environment', 'palette'], render: 'text' },
  { label: '当前局势', path: ['history', 'currentSituation'], render: 'text' },
  { label: '局部规则与边界', path: ['worldAndCanon', 'localRules'], render: 'list' },
] as const;

const NON_AUTHOR_HIDDEN_QUERYABLE_LABEL = '表层 vs 内在真相（personality）';
const NON_AUTHOR_SAFE_PERSONALITY_LABEL = '表层性格（personality）';
const ADULT_EDGE_TEXT_RE =
  /(?:^|[\s,[\]()【】|/;、])(?:r-?18g?\+?|18\+|nsfw|nc-?17|adult[_\s-]?only|internal_unlocked)(?=$|[\s,[\]()【】|/;、])|成人向|限制级/i;
const ADULT_TAG_MARKERS = new Set(['adult_only', 'adult-only', 'internal_unlocked']);

function isAdultMarkedObject(rec: Record<string, unknown>): boolean {
  const scope =
    typeof rec.ratingScope === 'string'
      ? rec.ratingScope.trim().toLowerCase()
      : typeof rec.rating_scope === 'string'
        ? rec.rating_scope.trim().toLowerCase()
        : '';
  const distMode =
    typeof rec.distributionMode === 'string'
      ? rec.distributionMode.trim().toLowerCase()
      : typeof rec.distribution_mode === 'string'
        ? rec.distribution_mode.trim().toLowerCase()
        : '';
  return (
    rec.adultOnly === true ||
    rec.adult_only === true ||
    rec.explicitAdult === true ||
    rec.explicit_adult === true ||
    scope === 'adult_only' ||
    distMode === 'internal_unlocked'
  );
}

function hasAdultLegacyField(legacyFields: unknown): boolean {
  if (!Array.isArray(legacyFields)) return false;
  for (const entry of legacyFields) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { path: rawPath, value } = entry as { path?: unknown; value?: unknown };
    if (typeof rawPath !== 'string') continue;
    const leaf =
      rawPath
        .trim()
        .toLowerCase()
        .split(/[./[\]]+/)
        .filter(Boolean)
        .pop() ?? '';
    if (
      (leaf === 'adult_only' ||
        leaf === 'adultonly' ||
        leaf === 'explicitadult' ||
        leaf === 'explicit_adult' ||
        leaf === 'r18') &&
      value === true
    )
      return true;
    if (
      (leaf === 'ratingscope' || leaf === 'rating_scope') &&
      typeof value === 'string' &&
      value.trim().toLowerCase() === 'adult_only'
    )
      return true;
    if (
      (leaf === 'distributionmode' || leaf === 'distribution_mode') &&
      typeof value === 'string' &&
      value.trim().toLowerCase() === 'internal_unlocked'
    )
      return true;
    if (leaf === 'content_rating' || leaf === 'contentrating') {
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        (value as Record<string, unknown>).r18 === true
      )
        return true;
      if (typeof value === 'string' && hasExplicitR18Tag(undefined, value)) return true;
    }
  }
  return false;
}

/** 统一判定设定卡是否属于成人轨（对齐 assetCardRepresentation & narrativeReadQualification 口径）。 */
export function isAdultOnlyAssetCard(card: unknown, cardSchema?: CardSchemaSpec | null): boolean {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  const rec = card as Record<string, unknown>;
  if (isAdultMarkedObject(rec) || hasAdultLegacyField(rec.legacyFields)) return true;
  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((t): t is string => typeof t === 'string')
    : undefined;
  if (tags?.some((t) => ADULT_TAG_MARKERS.has(t.trim().toLowerCase()))) return true;
  const rawCr = rec.content_rating ?? rec.contentRating;
  if (
    rawCr &&
    typeof rawCr === 'object' &&
    !Array.isArray(rawCr) &&
    (rawCr as Record<string, unknown>).r18 === true
  )
    return true;
  if (hasExplicitR18Tag(tags, typeof rawCr === 'string' ? rawCr : undefined)) return true;
  if (cardSchema && Array.isArray(cardSchema.customCategories)) {
    const adultCatIds = new Set(
      cardSchema.customCategories
        .filter((c) => c.adultOnly === true)
        .map((c) => normalizeCardCategoryId(c.id).toLowerCase()),
    );
    if (adultCatIds.size > 0) {
      const cardType = typeof rec.type === 'string' ? rec.type.trim() : '';
      const customCat =
        typeof rec.customCategory === 'string'
          ? rec.customCategory.trim()
          : typeof rec.custom_category === 'string'
            ? rec.custom_category.trim()
            : '';
      const candidates = [customCat, cardType]
        .filter((v) => v.length > 0)
        .flatMap((v) => {
          const low = normalizeCardCategoryId(v).toLowerCase();
          return [low, low.replace(/^(?:custom:|category:)/, '')];
        });
      if (
        candidates.some(
          (c) =>
            adultCatIds.has(c) ||
            adultCatIds.has(`custom:${c}`) ||
            adultCatIds.has(`category:${c}`),
        )
      )
        return true;
    }
  }
  return false;
}

function stripAdultDetailFields<T extends Record<string, unknown>>(
  card: T,
  cardSchema?: CardSchemaSpec | null,
): T {
  const adultKeys = new Set(
    (cardSchema?.customFields ?? [])
      .filter((d) => d.adultOnly === true && typeof d.key === 'string' && d.key.trim())
      .map((d) => d.key.trim()),
  );
  const cleanRecord = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (adultKeys.has(k)) continue;
      if (
        v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        isAdultMarkedObject(v as Record<string, unknown>)
      )
        continue;
      out[k] = v;
    }
    return out;
  };
  let next: Record<string, unknown> | null =
    card.details && typeof card.details === 'object' && !Array.isArray(card.details)
      ? { ...card, details: cleanRecord(card.details as Record<string, unknown>) }
      : null;
  if (Array.isArray(card.evolutionStages)) {
    const stages = card.evolutionStages.map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
      const st = raw as Record<string, unknown>;
      return st.customDetailOverrides &&
        typeof st.customDetailOverrides === 'object' &&
        !Array.isArray(st.customDetailOverrides)
        ? {
            ...st,
            customDetailOverrides: cleanRecord(st.customDetailOverrides as Record<string, unknown>),
          }
        : raw;
    });
    next = { ...(next ?? card), evolutionStages: stages };
  }
  return (next ?? card) as T;
}

function isAdultRestrictedRelationshipEdge(
  edge: unknown,
  cardSchema?: CardSchemaSpec | null,
): boolean {
  if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return false;
  if (isAdultOnlyAssetCard(edge, cardSchema)) return true;
  const rec = edge as Record<string, unknown>;
  const vis = typeof rec.visibility === 'string' ? rec.visibility.trim().toLowerCase() : '';
  const relType = typeof rec.relationType === 'string' ? rec.relationType.trim().toLowerCase() : '';
  if (vis === 'adult_only' || relType === 'adult_only') return true;
  const texts = [rec.label, rec.originalRelationType, rec.relationType].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  return texts.some((txt) => hasExplicitR18Tag([txt], txt) || ADULT_EDGE_TEXT_RE.test(txt));
}

/** 判断单张设定卡（支持 `visibility` 与 `details.visibility` 兜底）是否为 `'known'`。 */
export function resolveCardVisibility(card: unknown): string {
  if (!card || typeof card !== 'object') return 'known';
  const rec = card as Record<string, unknown>;
  if (typeof rec.visibility === 'string' && rec.visibility.trim().length > 0) {
    return rec.visibility.trim();
  }
  const details = rec.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const dv = (details as Record<string, unknown>).visibility;
    if (typeof dv === 'string' && dv.trim().length > 0) {
      return dv.trim();
    }
  }
  return 'known';
}

export function isCardKnownVisibility(card: unknown): boolean {
  return resolveCardVisibility(card) === 'known';
}

/** 提取卡片上命中的秘密/隐藏真相字段路径（供索引标记与单测断言）。 */
export function collectCardSecretFieldPaths(
  card: unknown,
  cardSchema?: CardSchemaSpec | null,
): string[] {
  if (!card || typeof card !== 'object') return [];
  const rec = card as Record<string, unknown>;
  const found: string[] = [];
  if (rec.secrets !== undefined && rec.secrets !== null) found.push('secrets');
  if (rec.masqueradeIdentities !== undefined && rec.masqueradeIdentities !== null) {
    found.push('masqueradeIdentities');
  }
  const personality = rec.personality;
  if (personality && typeof personality === 'object' && !Array.isArray(personality)) {
    if ((personality as Record<string, unknown>).innerTruth !== undefined) {
      found.push('personality.innerTruth');
    }
  }
  const ideology = rec.ideology;
  if (ideology && typeof ideology === 'object' && !Array.isArray(ideology)) {
    if ((ideology as Record<string, unknown>).hiddenFace !== undefined) {
      found.push('ideology.hiddenFace');
    }
  }
  if (rec.type === 'lore' && rec.truth !== undefined && rec.truth !== null) {
    found.push('truth');
  }
  if (Array.isArray(rec.evolutionStages)) {
    rec.evolutionStages.forEach((stage, idx) => {
      if (
        stage &&
        typeof stage === 'object' &&
        (stage as Record<string, unknown>).visibility === 'author_only'
      ) {
        found.push(`evolutionStages.${idx}`);
      }
    });
  }
  const details = rec.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const d = details as Record<string, unknown>;
    for (const k of ['secrets', 'innerTruth', 'hiddenFace', 'truth'] as const) {
      if (d[k] !== undefined && d[k] !== null) found.push(`details.${k}`);
    }
    if (cardSchema && typeof rec.type === 'string') {
      const applicable = resolveApplicableCustomFields(cardSchema, {
        type: rec.type,
        customCategory: typeof rec.customCategory === 'string' ? rec.customCategory : undefined,
      });
      for (const def of applicable) {
        if (def.secretScope === 'author_only' && d[def.key] !== undefined && d[def.key] !== null) {
          const path = `details.${def.key}`;
          if (!found.includes(path)) found.push(path);
        }
      }
    }
  }
  return found;
}

/** 剥除卡片上的作者专属秘密字段（`secrets` / `masqueradeIdentities` / `innerTruth` / `hiddenFace` / `lore.truth` / `flipPrerequisites` / 未来封禁弧剧透 / `author_only` 演化阶段与自定义私密字段），不修改原对象。 */
export function stripCardSecretFields<T extends Record<string, unknown>>(
  card: T,
  cardSchema?: CardSchemaSpec | null,
): T {
  const next: Record<string, unknown> = { ...card };
  delete next.secrets;
  delete next.masqueradeIdentities;
  if (
    next.personality &&
    typeof next.personality === 'object' &&
    !Array.isArray(next.personality)
  ) {
    const { innerTruth: _omit, ...rest } = next.personality as Record<string, unknown>;
    next.personality = rest;
  }
  if (next.ideology && typeof next.ideology === 'object' && !Array.isArray(next.ideology)) {
    const { hiddenFace: _omit, ...rest } = next.ideology as Record<string, unknown>;
    next.ideology = rest;
  }
  if (
    next.npcAutonomy &&
    typeof next.npcAutonomy === 'object' &&
    !Array.isArray(next.npcAutonomy)
  ) {
    const { flipPrerequisites: _omit, ...restAutonomy } = next.npcAutonomy as Record<
      string,
      unknown
    >;
    next.npcAutonomy = restAutonomy;
  }
  if (Array.isArray(next.suppressionArcs)) {
    next.suppressionArcs = next.suppressionArcs.flatMap((rawArc) => {
      if (!rawArc || typeof rawArc !== 'object' || Array.isArray(rawArc)) return [];
      const arc = rawArc as Record<string, unknown>;
      if (!arc.currentlyActive && !arc.active) return [];
      const {
        volumeIndex: _v,
        phaseRef: _p,
        fromEpisodeId: _f,
        toEpisodeId: _t,
        triggerCondition: _tc,
        postEvolutionNote: _pe,
        ...safeArc
      } = arc;
      return [safeArc];
    });
  }
  const authorOnlyDetailKeys = new Set<string>();
  if (cardSchema && typeof next.type === 'string') {
    for (const def of resolveApplicableCustomFields(cardSchema, {
      type: next.type,
      customCategory: typeof next.customCategory === 'string' ? next.customCategory : undefined,
    })) {
      if (def.secretScope === 'author_only') authorOnlyDetailKeys.add(def.key);
    }
  }
  if (Array.isArray(next.evolutionStages)) {
    next.evolutionStages = next.evolutionStages.flatMap((rawStage) => {
      if (!rawStage || typeof rawStage !== 'object' || Array.isArray(rawStage)) return [];
      const st = rawStage as Record<string, unknown>;
      if (
        st.visibility === 'author_only' ||
        (st.status === 'planned' && !st.effectiveFromChapterId)
      )
        return [];
      const { phaseOrEpisodeAnchor: _anc, stageTaboos: _tab, ...safeStage } = st;
      if (
        safeStage.fieldOverrides &&
        typeof safeStage.fieldOverrides === 'object' &&
        !Array.isArray(safeStage.fieldOverrides)
      ) {
        const fo = { ...(safeStage.fieldOverrides as Record<string, unknown>) };
        for (const k of [
          'secrets',
          'masqueradeIdentities',
          'personality.innerTruth',
          'ideology.hiddenFace',
          'npcAutonomy.flipPrerequisites',
        ])
          delete fo[k];
        if (next.type === 'lore') delete fo.truth;
        safeStage.fieldOverrides = fo;
      }
      if (
        safeStage.customDetailOverrides &&
        typeof safeStage.customDetailOverrides === 'object' &&
        !Array.isArray(safeStage.customDetailOverrides)
      ) {
        const cdo = { ...(safeStage.customDetailOverrides as Record<string, unknown>) };
        for (const k of [
          'secrets',
          'innerTruth',
          'hiddenFace',
          'truth',
          'flipPrerequisites',
          ...authorOnlyDetailKeys,
        ])
          delete cdo[k];
        safeStage.customDetailOverrides = cdo;
      }
      return [safeStage];
    });
  }
  if (next.type === 'lore') delete next.truth;
  if (next.details && typeof next.details === 'object' && !Array.isArray(next.details)) {
    const {
      secrets: _s,
      innerTruth: _i,
      hiddenFace: _h,
      truth: _t,
      visibility: _v,
      flipPrerequisites: _fp,
      ...restDetails
    } = next.details as Record<string, unknown>;
    const filteredDetails: Record<string, unknown> = { ...restDetails };
    for (const k of authorOnlyDetailKeys) delete filteredDetails[k];
    next.details = filteredDetails;
  }
  return next as T;
}

function resolveBoundedOrdinal(
  marker: unknown,
  orderedEpisodeIds?: readonly string[],
  chapterOrdinalById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): number | undefined {
  if (typeof marker !== 'string') return undefined;
  const trimmed = marker.trim();
  if (!trimmed) return undefined;
  if (orderedEpisodeIds) {
    const epOrd = orderedEpisodeIds.indexOf(trimmed);
    if (epOrd >= 0) return epOrd;
  }
  if (chapterOrdinalById) {
    const chOrd =
      chapterOrdinalById instanceof Map
        ? chapterOrdinalById.get(trimmed)
        : Object.prototype.hasOwnProperty.call(chapterOrdinalById, trimmed)
          ? (chapterOrdinalById as Readonly<Record<string, number>>)[trimmed]
          : undefined;
    if (typeof chOrd === 'number' && Number.isFinite(chOrd)) return chOrd;
  }
  return undefined;
}

function isMarkerAfterOrdinal(
  marker: unknown,
  targetOrdinal: number,
  orderedEpisodeIds?: readonly string[],
  chapterOrdinalById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): boolean {
  const ord = resolveBoundedOrdinal(marker, orderedEpisodeIds, chapterOrdinalById);
  return ord !== undefined && ord > targetOrdinal;
}

/**
 * 判断设定卡在有界 `'author'`（`chapter-bounded`）视野下是否属于 `> targetOrdinal` 的未来专属揭示卡。
 */
export function isFutureExclusiveAssetCardForPrefix(
  card: unknown,
  targetOrdinal: number | undefined,
  orderedEpisodeIds?: readonly string[],
  chapterOrdinalById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): boolean {
  if (targetOrdinal === undefined) return false;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  const rec = card as Record<string, unknown>;
  const authorProfile = rec.authorProfile as { domain?: unknown } | undefined;
  if (authorProfile && typeof authorProfile === 'object' && authorProfile.domain === 'planned')
    return true;
  if (rec.visibility === 'future') return true;
  const details =
    rec.details && typeof rec.details === 'object' && !Array.isArray(rec.details)
      ? (rec.details as Record<string, unknown>)
      : undefined;
  if (details?.visibility === 'future') return true;
  const markers = [
    rec.firstAppearance,
    rec.revealEpisodeId,
    rec.revealChapterId,
    details?.firstAppearance,
    details?.revealEpisodeId,
    details?.revealChapterId,
  ];
  return markers.some((m) =>
    isMarkerAfterOrdinal(m, targetOrdinal, orderedEpisodeIds, chapterOrdinalById),
  );
}

function stripFutureBoundedReveals<T extends Record<string, unknown>>(
  card: T,
  targetOrdinal: number,
  orderedEpisodeIds?: readonly string[],
  chapterOrdinalById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): T {
  const hasFutureMarker = (
    obj: Record<string, unknown>,
    extraKeys: readonly string[] = [],
  ): boolean => {
    if (obj.visibility === 'future' || obj.unlocked === false || obj.locked === true) return true;
    const keys = [
      'fromEpisodeId',
      'firstAppearance',
      'revealEpisodeId',
      'revealChapterId',
      'episodeId',
      'plannedRevealEpisodeRef',
      ...extraKeys,
    ];
    return keys.some((key) =>
      isMarkerAfterOrdinal(obj[key], targetOrdinal, orderedEpisodeIds, chapterOrdinalById),
    );
  };

  const redactSuppressionArcs = (rawArcs: unknown): unknown => {
    if (!Array.isArray(rawArcs)) return rawArcs;
    return rawArcs.flatMap((rawArc) => {
      if (!rawArc || typeof rawArc !== 'object' || Array.isArray(rawArc)) return [];
      const arc = rawArc as Record<string, unknown>;
      if (hasFutureMarker(arc)) return [];
      const rawTo = typeof arc.toEpisodeId === 'string' ? arc.toEpisodeId.trim() : '';
      const toOrd = rawTo
        ? resolveBoundedOrdinal(rawTo, orderedEpisodeIds, chapterOrdinalById)
        : undefined;
      if (!rawTo || toOrd === undefined || toOrd >= targetOrdinal) {
        const { postEvolutionNote: _futureEvo, ...safeArc } = arc;
        return [safeArc];
      }
      return [arc];
    });
  };

  const redactTruth = (rawTruth: unknown): unknown => {
    if (!rawTruth || typeof rawTruth !== 'object' || Array.isArray(rawTruth)) return rawTruth;
    const truthObj = rawTruth as Record<string, unknown>;
    if (hasFutureMarker(truthObj)) return undefined;
    const nextTruth: Record<string, unknown> = { ...truthObj };
    if (
      hasFutureMarker(truthObj, ['levelsRevealEpisodeId', 'unlockEpisodeId']) ||
      truthObj.levelsUnlocked === false
    ) {
      delete nextTruth.levels;
    } else if (Array.isArray(nextTruth.levels)) {
      nextTruth.levels = nextTruth.levels.filter((level) => {
        if (!level || typeof level !== 'object' || Array.isArray(level)) return true;
        return !hasFutureMarker(level as Record<string, unknown>);
      });
    }
    return nextTruth;
  };

  const redactSecrets = (rawSecrets: unknown): unknown => {
    if (Array.isArray(rawSecrets)) {
      return rawSecrets.filter((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
        return !hasFutureMarker(item as Record<string, unknown>);
      });
    }
    if (rawSecrets && typeof rawSecrets === 'object') {
      return hasFutureMarker(rawSecrets as Record<string, unknown>) ? undefined : rawSecrets;
    }
    return rawSecrets;
  };

  const redactMasquerades = (rawMasks: unknown): unknown => {
    if (!Array.isArray(rawMasks)) return rawMasks;
    return rawMasks.flatMap((rawMask) => {
      if (!rawMask || typeof rawMask !== 'object' || Array.isArray(rawMask)) return [];
      const mask = rawMask as Record<string, unknown>;
      if (hasFutureMarker(mask, ['unmaskEpisodeId', 'unmaskChapterId'])) {
        if (
          mask.visibility === 'future' ||
          mask.unlocked === false ||
          mask.locked === true ||
          isMarkerAfterOrdinal(
            mask.fromEpisodeId,
            targetOrdinal,
            orderedEpisodeIds,
            chapterOrdinalById,
          ) ||
          isMarkerAfterOrdinal(
            mask.firstAppearance,
            targetOrdinal,
            orderedEpisodeIds,
            chapterOrdinalById,
          ) ||
          isMarkerAfterOrdinal(
            mask.revealEpisodeId,
            targetOrdinal,
            orderedEpisodeIds,
            chapterOrdinalById,
          ) ||
          isMarkerAfterOrdinal(
            mask.revealChapterId,
            targetOrdinal,
            orderedEpisodeIds,
            chapterOrdinalById,
          )
        ) {
          return [];
        }
        const {
          unmaskCondition: _uc,
          plannedRevealEpisodeRef: _pr,
          unmaskEpisodeId: _ue,
          unmaskChapterId: _uch,
          ...safeMask
        } = mask;
        return [safeMask];
      }
      return [mask];
    });
  };

  const redactContainer = (
    container: Record<string, unknown>,
    isDetails: boolean,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(container)) {
      if (k === 'suppressionArcs') {
        out[k] = redactSuppressionArcs(v);
        continue;
      }
      if (k === 'evolutionStages' && Array.isArray(v)) {
        out[k] = v.filter((rawStage) => {
          if (!rawStage || typeof rawStage !== 'object' || Array.isArray(rawStage)) return false;
          const st = rawStage as Record<string, unknown>;
          if (
            isMarkerAfterOrdinal(
              st.effectiveFromChapterId,
              targetOrdinal,
              orderedEpisodeIds,
              chapterOrdinalById,
            )
          ) {
            return false;
          }
          const anc = st.phaseOrEpisodeAnchor;
          if (anc && typeof anc === 'object' && !Array.isArray(anc)) {
            if (
              isMarkerAfterOrdinal(
                (anc as Record<string, unknown>).fromEpisodeId,
                targetOrdinal,
                orderedEpisodeIds,
                chapterOrdinalById,
              )
            ) {
              return false;
            }
          }
          return true;
        });
        continue;
      }
      if (k === 'truth') {
        const cleaned = redactTruth(v);
        if (cleaned !== undefined) out[k] = cleaned;
        continue;
      }
      if (k === 'secrets') {
        const cleaned = redactSecrets(v);
        if (cleaned !== undefined) out[k] = cleaned;
        continue;
      }
      if (k === 'masqueradeIdentities') {
        out[k] = redactMasquerades(v);
        continue;
      }
      if (k === 'personality' && v && typeof v === 'object' && !Array.isArray(v)) {
        const pers = { ...(v as Record<string, unknown>) };
        const it = pers.innerTruth;
        if (
          hasFutureMarker(pers, ['innerTruthRevealEpisodeId', 'innerTruthRevealChapterId']) ||
          pers.innerTruthUnlocked === false ||
          (it &&
            typeof it === 'object' &&
            !Array.isArray(it) &&
            hasFutureMarker(it as Record<string, unknown>))
        ) {
          delete pers.innerTruth;
        }
        out[k] = pers;
        continue;
      }
      if (k === 'ideology' && v && typeof v === 'object' && !Array.isArray(v)) {
        const ideo = { ...(v as Record<string, unknown>) };
        const hf = ideo.hiddenFace;
        if (
          hasFutureMarker(ideo, ['hiddenFaceRevealEpisodeId', 'hiddenFaceRevealChapterId']) ||
          ideo.hiddenFaceUnlocked === false ||
          (hf &&
            typeof hf === 'object' &&
            !Array.isArray(hf) &&
            hasFutureMarker(hf as Record<string, unknown>))
        ) {
          delete ideo.hiddenFace;
        }
        out[k] = ideo;
        continue;
      }
      if (
        (k === 'innerTruth' || k === 'hiddenFace') &&
        v &&
        typeof v === 'object' &&
        !Array.isArray(v)
      ) {
        if (hasFutureMarker(v as Record<string, unknown>)) continue;
      }
      if (k === 'details' && !isDetails && v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = redactContainer(v as Record<string, unknown>, true);
        continue;
      }
      if (isDetails && v && typeof v === 'object' && !Array.isArray(v)) {
        if (hasFutureMarker(v as Record<string, unknown>)) continue;
      }
      out[k] = v;
    }
    return out;
  };

  return redactContainer(card, false) as T;
}

/** 按叙事视角与双轨权限脱敏单张设定卡；`allowAdult === false` 时整卡剔除成人卡并剥离成人自定义字段。 */
export function sanitizeAssetCardForPov<T extends AssetCard>(
  card: T,
  pov?: NarrativePov,
  options?: Pick<
    SettingPrefixOptions,
    'targetOrdinal' | 'orderedEpisodeIds' | 'chapterOrdinalById' | 'cardSchema' | 'allowAdult'
  >,
): T | null {
  const stripAdult = options?.allowAdult === false;
  if (stripAdult && isAdultOnlyAssetCard(card, options?.cardSchema)) return null;
  const finalize = (c: T): T =>
    stripAdult
      ? (stripAdultDetailFields(c as unknown as Record<string, unknown>, options?.cardSchema) as T)
      : c;
  if (pov === undefined) return finalize(card);
  if (pov === 'author') {
    if (options?.targetOrdinal === undefined) return finalize(card);
    if (
      isFutureExclusiveAssetCardForPrefix(
        card,
        options.targetOrdinal,
        options.orderedEpisodeIds,
        options.chapterOrdinalById,
      )
    )
      return null;
    return finalize(
      stripFutureBoundedReveals(
        card as unknown as Record<string, unknown>,
        options.targetOrdinal,
        options.orderedEpisodeIds,
        options.chapterOrdinalById,
      ) as T,
    );
  }
  if (!isCardKnownVisibility(card)) return null;
  if (
    options?.targetOrdinal !== undefined &&
    isFutureExclusiveAssetCardForPrefix(
      card,
      options.targetOrdinal,
      options.orderedEpisodeIds,
      options.chapterOrdinalById,
    )
  )
    return null;
  const secretStripped = stripCardSecretFields(
    card as unknown as Record<string, unknown>,
    options?.cardSchema,
  );
  const result =
    options?.targetOrdinal !== undefined
      ? stripFutureBoundedReveals(
          secretStripped,
          options.targetOrdinal,
          options.orderedEpisodeIds,
          options.chapterOrdinalById,
        )
      : secretStripped;
  return finalize(result as T);
}

/**
 * 解析卡的生效 tier：
 * - 在场 `location` 卡可经 `activeCardIds` 提升为 `core`；
 * - 显式标注 `card.tier`（`core` / `micro`）优先；
 * - 显式 `characterTier: 'B' | 'C'`（未显式标 `tier: 'core'` 时）默认归 `micro`，防止点状功能人物与龙套撑爆 L0；
 * - 自定义分类 `customCategory` 若配置了 `defaultTier` 则遵循该分类默认；
 * - 其余回退至基础卡型默认（`character / golden_finger / rule` 为 `core`，其余 `micro`）。
 */
export function resolveTier(
  card: AssetCard,
  activeCardIds?: ReadonlySet<string> | readonly string[],
  cardSchema?: CardSchemaSpec | null,
): 'core' | 'micro' {
  if (card.type === 'location' && activeCardIds) {
    const active = Array.isArray(activeCardIds)
      ? activeCardIds.includes(card.id)
      : (activeCardIds as ReadonlySet<string>).has(card.id);
    if (active) return 'core';
  }
  if (card.tier === 'core' || card.tier === 'micro') return card.tier;
  if (card.type === 'character' && (card.characterTier === 'B' || card.characterTier === 'C')) {
    return 'micro';
  }
  const catDef = resolveCustomCategoryDef(cardSchema, card);
  if (catDef?.defaultTier) return catDef.defaultTier;
  return DEFAULT_CORE_TYPES.has(card.type) ? 'core' : 'micro';
}

// ── 优先级（renderPinnedContext 降序排列；高 = 前缀靠前）── design §2.4 priority 序。
const PRIORITY = {
  inventory: 100, // 设定目录（头，全景）
  worldSetting: 90, // world_constitution / premise / era / society_and_ecology
  creativeBrief: 85, // 题材标签 / 核心卖点 / 承诺 / 力量体系 / 情绪弧 / 爽点偏好
  goldenFinger: 80, // 金手指 core 卡（网文核心设定）
  character: 75, // 主角与核心 S/A 级角色 core 卡
  relationshipGraph: 72, // 核心人物与势力关系网摘要
  rule: 70, // 规则 core 卡
  otherCore: 65, // location/organization/prop/visual_motif/lore 显式标 core 时
} as const;

/** 沿 path 取 nested 值（卡是 discriminatedUnion，此处按 loose 对象走，跳 nullish）。 */
function getPath(obj: unknown, path: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** 渲染字段值：text=非空字符串原样；list=string[] 顿号连接。null/空 -> null（跳过）。 */
function renderFieldValue(raw: unknown, render: FieldRender): string | null {
  if (render === 'list') {
    if (Array.isArray(raw)) {
      const items = raw
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .map((x) => x.trim());
      return items.length > 0 ? items.join('、') : null;
    }
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    return null;
  }
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return null;
}

/** core 卡 type -> 前缀 priority（金手指/主角/规则高；其余 core 卡中）。 */
function priorityForCoreCard(type: AssetCardType): number {
  switch (type) {
    case 'golden_finger':
      return PRIORITY.goldenFinger;
    case 'character':
      return PRIORITY.character;
    case 'rule':
      return PRIORITY.rule;
    default:
      return PRIORITY.otherCore;
  }
}

/** 编译设定目录（inventory）：全卡一行 `name · type · tier`（design §2.3）。无卡 -> null。 */
function buildInventoryItem(
  cards: readonly AssetCard[],
  activeCardIds?: ReadonlySet<string>,
  cardSchema?: CardSchemaSpec | null,
): PinnedPrefixItem | null {
  if (cards.length === 0) return null;
  const lines = cards.map(
    (c) => `- ${c.name} · ${c.type} · ${resolveTier(c, activeCardIds, cardSchema)}`,
  );
  const content = [
    '设定资产清单（name · type · tier）：',
    ...lines,
    '（micro 卡仅在此列出，详细经 query_story 工具按需检索；core 卡见下方核心字段。）',
  ].join('\n');
  return { label: '设定目录', content, priority: PRIORITY.inventory, type: 'custom' };
}

/** 编译 creative_brief 顶层核心设定（结构默认进 prefix，跳 nullish/空）。 */
function buildCreativeBriefItem(
  brief: NonNullable<SettingPrefixInput['creative_brief']>,
): PinnedPrefixItem | null {
  const lines: string[] = [];
  const push = (label: string, value: string | undefined | null) => {
    if (typeof value === 'string' && value.trim()) lines.push(`- ${label}：${value.trim()}`);
  };
  const pushList = (label: string, arr: readonly unknown[] | undefined) => {
    if (!Array.isArray(arr)) return;
    const cleaned = arr.flatMap((x) => (typeof x === 'string' && x.trim() ? [x.trim()] : []));
    if (cleaned.length > 0) lines.push(`- ${label}：${cleaned.join('、')}`);
  };
  push('题材', brief.genre);
  push('主题', brief.theme);
  push('基调', brief.tone);
  push('受众', brief.audience);
  push('篇幅', brief.length);
  push('核心卖点', brief.core_selling_point);
  push('欲望替身锚点', brief.reader_desire_substitute);
  pushList('主情节模式', brief.primary_plot_modes);
  if (brief.structure_pattern) push('情节结构 pattern', brief.structure_pattern);
  pushList('题材标签', brief.genre_tags);
  const commits = Array.isArray(brief.commitments) ? brief.commitments : [];
  const cLines = commits.flatMap((c) => {
    if (!c || typeof c.type !== 'string' || typeof c.content !== 'string') return [];
    return [`${c.type}（${c.content}）`];
  });
  if (cLines.length > 0) lines.push(`- 承诺：${cLines.join('；')}`);
  pushList('创作禁忌（taboos）', brief.taboos);
  pushList('作者硬约束（userConstraints）', brief.userConstraints);
  push('力量体系类型', brief.power_system_type);
  push('情绪弧模板', brief.emotion_arc_template);
  pushList('爽点偏好', brief.shuangdian_preferences);
  if (brief.narrative_perspective) {
    const np = brief.narrative_perspective;
    const npParts: string[] = [];
    if (np.person) npParts.push(`人称=${np.person}`);
    if (np.pov_mode) npParts.push(`视角模式=${np.pov_mode}`);
    if (np.protagonist_focus) npParts.push(`主角聚焦=${np.protagonist_focus}`);
    const note = np.viewpoint_notes?.trim() || np.focal_character_note?.trim();
    if (note) npParts.push(`补充=${note}`);
    if (npParts.length > 0) lines.push(`- 叙事视角：${npParts.join(' · ')}`);
  }
  if (lines.length === 0) return null;
  return {
    label: '创作 Brief 核心设定',
    content: lines.join('\n'),
    priority: PRIORITY.creativeBrief,
    type: 'custom',
  };
}

/** 将已启用的 `world_guardrails` 压缩为紧凑高密度的文本条目列表（禁用模块不输出）。 */
export function summarizeWorldGuardrails(guardrails: WorldGuardrails | null | undefined): string[] {
  if (!guardrails) return [];
  const bullets: string[] = [];
  const gRational = guardrails.rationalAntagonistAndAntiSycophancy;
  if (gRational && gRational.enabled !== false) {
    const parts: string[] = [];
    if (gRational.antiSycophancy !== false) parts.push('禁无故跪舔主角');
    if (gRational.boundedRationalityVillains !== false)
      parts.push('反派在已知情报内做最优解禁无脑送人头');
    if (gRational.independentNpcAgendas !== false) parts.push('配角具独立利益线');
    if (gRational.defaultResourceHierarchyRule?.trim()) {
      parts.push(`资源边界：${gRational.defaultResourceHierarchyRule.trim()}`);
    }
    if (gRational.notes?.trim()) parts.push(gRational.notes.trim());
    if (parts.length > 0) bullets.push(`[反讨好与有限理性] ${parts.join('，')}`);
  }

  const gFlip = guardrails.reversalThreeConditions;
  if (gFlip && gFlip.enabled !== false) {
    const parts: string[] = [];
    if (gFlip.requireInterestOrCognitionShift !== false) parts.push('利益/认知质变');
    parts.push(`前文≥${gFlip.minForeshadowCount ?? 2}次伏笔`);
    if (gFlip.requireMatchingHeavyCost !== false) parts.push('匹配惨重代价');
    if (gFlip.customBottomLine?.trim()) parts.push(`底线：${gFlip.customBottomLine.trim()}`);
    bullets.push(`[立场反转三条件] ${parts.join(' + ')}`);
  }

  const gDeus = guardrails.antiDeusExMachinaAndSanderson;
  if (gDeus && gDeus.enabled !== false) {
    const parts: string[] = [];
    if (gDeus.forbidUnplantedSaviorOrPower !== false)
      parts.push('死局禁天降未铺垫大佬/新挂/临时规则');
    if (gDeus.enforceThreeLegalEntrances !== false) {
      parts.push('新强敌与破局必走既有势力升级/旧伏笔揭面/旧规则外推三入口');
    }
    if (gDeus.preferDepthOverNewSystems !== false) parts.push('优先深挖既有能力组合');
    if (gDeus.notes?.trim()) parts.push(gDeus.notes.trim());
    if (parts.length > 0) bullets.push(`[防机械降神] ${parts.join('，')}`);
  }

  const gPower = guardrails.powerAndMapGuard;
  if (gPower?.enabled) {
    const parts: string[] = [];
    if (gPower.ceilingSummary?.trim()) parts.push(`天花板：${gPower.ceilingSummary.trim()}`);
    if (gPower.socialReferenceConstant?.trim()) {
      parts.push(`社会基准：${gPower.socialReferenceConstant.trim()}`);
    }
    if (gPower.tierAnchors && gPower.tierAnchors.length > 0) {
      const anchors = gPower.tierAnchors
        .map(
          (a) =>
            `${a.tierName}=${a.concreteBenchmark}${a.scarcityNote ? `(${a.scarcityNote})` : ''}`,
        )
        .join(' / ');
      parts.push(`阶位标尺：${anchors}`);
    }
    if (gPower.crossTierRule?.trim()) parts.push(`越级代价：${gPower.crossTierRule.trim()}`);
    if (gPower.mapTransitionRule?.trim())
      parts.push(`换地图衔接：${gPower.mapTransitionRule.trim()}`);
    bullets.push(
      `[战力与地图护栏] ${parts.length > 0 ? parts.join('；') : '严格锚定具象战力标尺与换地图旧因果衔接'}`,
    );
  }

  const gRomance = guardrails.romanceAndPersonaGuard;
  if (gRomance?.enabled) {
    const parts: string[] = [];
    if (gRomance.antiLoveBrainOoc !== false)
      parts.push('感情/亲密戏严守核心人格与主导权博弈禁恋爱脑OOC');
    if (gRomance.forbidArtificialMisunderstanding !== false) {
      parts.push('禁长嘴不解释硬凑误会（误会必绑心理创伤/生死死结/伪造铁证）');
    }
    if (gRomance.intimacyPersonaAnchor?.trim()) {
      parts.push(`亲密底色：${gRomance.intimacyPersonaAnchor.trim()}`);
    }
    if (parts.length > 0) bullets.push(`[情感与人设护栏] ${parts.join('；')}`);
  }

  const gCanon = guardrails.canonAndRuleGuard;
  if (gCanon?.enabled) {
    const parts: string[] = [];
    if (gCanon.immutableMacroEvents && gCanon.immutableMacroEvents.length > 0) {
      parts.push(`不可动大势：${gCanon.immutableMacroEvents.join('、')}`);
    }
    if (gCanon.butterflyConservationRule?.trim()) {
      parts.push(`蝴蝶效应：${gCanon.butterflyConservationRule.trim()}`);
    }
    if (gCanon.immutableCoreRules && gCanon.immutableCoreRules.length > 0) {
      parts.push(`底层真规则：${gCanon.immutableCoreRules.join('、')}`);
    }
    bullets.push(
      `[同人与规则护栏] ${parts.length > 0 ? parts.join('；') : '遵守蝴蝶效应守恒与底层真规则自洽'}`,
    );
  }

  return bullets;
}

/** 编译 world_setting（world_constitution + premise + era + society_and_ecology + 已启用 world_guardrails）。 */
function buildWorldSettingItem(
  ws: NonNullable<SettingPrefixInput['world_setting']>,
): PinnedPrefixItem | null {
  const lines: string[] = [];
  if (ws.premise && ws.premise.trim()) lines.push(`- 世界前提：${ws.premise.trim()}`);
  if (ws.era && ws.era.trim()) lines.push(`- 时代：${ws.era.trim()}`);
  if (ws.society_and_ecology) {
    const se = ws.society_and_ecology;
    const seParts: string[] = [];
    if (se.power_regime?.trim()) seParts.push(`权力规则=${se.power_regime.trim()}`);
    if (Array.isArray(se.social_hierarchy) && se.social_hierarchy.length > 0) {
      seParts.push(`社会阶层=${se.social_hierarchy.join('、')}`);
    } else if (typeof se.social_hierarchy === 'string' && se.social_hierarchy.trim()) {
      seParts.push(`社会阶层=${se.social_hierarchy.trim()}`);
    }
    if (se.functional_professions && se.functional_professions.length > 0) {
      seParts.push(`功能职业=${se.functional_professions.join('、')}`);
    }
    if (se.resource_currencies && se.resource_currencies.length > 0) {
      seParts.push(`核心资源货币=${se.resource_currencies.join('、')}`);
    }
    if (seParts.length > 0) {
      lines.push(`- 社会生态与生存规则：${seParts.join('；')}`);
    }
  }
  if (ws.world_constitution && ws.world_constitution.length > 0) {
    lines.push(`- 世界承诺（impossible list）：${ws.world_constitution.join('；')}`);
  }
  const worldTaboos = (ws.taboos ?? []).map((t) => t.trim()).filter((t) => t.length > 0);
  if (worldTaboos.length > 0) {
    lines.push(`- 世界硬禁忌（taboos）：${worldTaboos.join('；')}`);
  }
  const guardrailBullets = summarizeWorldGuardrails(ws.world_guardrails);
  if (guardrailBullets.length > 0) {
    lines.push(`- 本书防写崩铁律：${guardrailBullets.join(' ｜ ')}`);
  }
  if (lines.length === 0) return null;
  return {
    label: '世界设定',
    content: lines.join('\n'),
    priority: PRIORITY.worldSetting,
    type: 'custom',
  };
}

const MAX_PREFIX_RELATIONSHIP_EDGES = 12;

/** 编译紧凑高密度的关系网核心边摘要（非 author 视角剥除秘密/未发生边；allowAdult=false 剔除成人卡关联边及成人标记边）。 */
function buildRelationshipGraphItem(
  graph: RelationshipGraph | null | undefined,
  visibleCards: readonly AssetCard[],
  cardNameById: ReadonlyMap<string, string>,
  pov?: NarrativePov,
  opts?: {
    allowAdult?: boolean;
    cardSchema?: CardSchemaSpec | null;
    filteredAdultCardIds?: ReadonlySet<string>;
    rawCardCount?: number;
  },
): PinnedPrefixItem | null {
  if (!graph || !Array.isArray(graph.edges) || graph.edges.length === 0) return null;
  const hideAuthorSecrets = pov !== undefined && pov !== 'author';
  const hideAdult = opts?.allowAdult === false;
  const filteredAdultIds = opts?.filteredAdultCardIds;
  const nodeById = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
  const visibleCardIds = new Set(visibleCards.map((c) => c.id));
  const enforceVisibleCards = (opts?.rawCardCount ?? visibleCards.length) > 0;

  const resolveEndpoint = (ref: string): { cardId: string; label: string } => {
    const node = nodeById.get(ref);
    if (node)
      return {
        cardId: node.assetCardId,
        label: cardNameById.get(node.assetCardId) ?? (node.label.trim() || node.assetCardId),
      };
    return { cardId: ref, label: cardNameById.get(ref) ?? ref };
  };

  const candidates = graph.edges.filter((edge) => {
    if (
      hideAuthorSecrets &&
      (edge.visibility === 'secret' ||
        edge.relationType === 'secret' ||
        edge.actuality === 'planned')
    )
      return false;
    const fromEp = resolveEndpoint(edge.from);
    const toEp = resolveEndpoint(edge.to);
    if (hideAdult) {
      const fromNode = nodeById.get(edge.from);
      const toNode = nodeById.get(edge.to);
      if (
        filteredAdultIds?.has(fromEp.cardId) ||
        filteredAdultIds?.has(toEp.cardId) ||
        filteredAdultIds?.has(edge.from) ||
        filteredAdultIds?.has(edge.to) ||
        (edge.perspectiveCardId && filteredAdultIds?.has(edge.perspectiveCardId)) ||
        (fromNode && isAdultOnlyAssetCard(fromNode, opts?.cardSchema)) ||
        (toNode && isAdultOnlyAssetCard(toNode, opts?.cardSchema)) ||
        isAdultRestrictedRelationshipEdge(edge, opts?.cardSchema)
      ) {
        return false;
      }
    }
    if (
      enforceVisibleCards &&
      (!visibleCardIds.has(fromEp.cardId) || !visibleCardIds.has(toEp.cardId))
    )
      return false;
    return true;
  });

  if (candidates.length === 0) return null;

  const sorted = candidates.slice().sort((a, b) => {
    if (Boolean(a.locked) !== Boolean(b.locked)) return a.locked ? -1 : 1;
    return (b.strength ?? 5) - (a.strength ?? 5);
  });
  const topEdges = sorted.slice(0, MAX_PREFIX_RELATIONSHIP_EDGES);
  const lines = topEdges.map((edge) => {
    const fromEp = resolveEndpoint(edge.from);
    const toEp = resolveEndpoint(edge.to);
    const arrow = edge.direction === 'symmetric' ? '↔' : '→';
    const relLabel = edge.label?.trim() || edge.relationType;
    const tags: string[] = [];
    if (edge.polarity) tags.push(edge.polarity);
    if (edge.strength !== undefined) tags.push(`强度${edge.strength}`);
    if (!hideAuthorSecrets && edge.visibility === 'secret') tags.push('暗线');
    if (edge.locked) tags.push('已锁');
    return `- ${fromEp.label} ${arrow} ${toEp.label}：${relLabel}${tags.length > 0 ? `（${tags.join('·')}）` : ''}`;
  });

  return {
    label: '核心人物与势力关系网',
    content: lines.join('\n'),
    priority: PRIORITY.relationshipGraph,
    type: 'custom',
  };
}

function formatNpcAutonomyLine(
  npcAutonomy: CharacterNpcAutonomy | null | undefined,
  hideAuthorSecrets = false,
): string | null {
  if (!npcAutonomy) return null;
  const parts: string[] = [];
  if (npcAutonomy.independentAgenda?.trim()) {
    parts.push(`独立目标：${npcAutonomy.independentAgenda.trim()}`);
  }
  if (npcAutonomy.localSuperiority?.trim()) {
    parts.push(`局部专长：${npcAutonomy.localSuperiority.trim()}`);
  }
  if (npcAutonomy.resourceCeiling?.trim()) {
    parts.push(`资源上限：${npcAutonomy.resourceCeiling.trim()}`);
  }
  if (!hideAuthorSecrets && npcAutonomy.flipPrerequisites?.trim()) {
    parts.push(`反转条件：${npcAutonomy.flipPrerequisites.trim()}`);
  }
  return parts.length > 0 ? `配角自主性与防降智：${parts.join('；')}` : null;
}

const SUPPRESSION_MODE_LABELS: Record<GoldenFingerSuppressionArc['suppressionMode'], string> = {
  full_seal: '完全休眠封禁',
  downgraded_subaccount: '大号封禁留低配',
  backlash_inverted: '强调反噬',
  stolen_contested: '被夺争夺中',
};

function formatSuppressionArcsLine(
  arcs: readonly GoldenFingerSuppressionArc[] | undefined,
  hideAuthorSecrets = false,
): string | null {
  if (!arcs || arcs.length === 0) return null;
  const visibleArcs = hideAuthorSecrets
    ? arcs.filter((arc) => Boolean(arc.currentlyActive || arc.active))
    : arcs;
  if (visibleArcs.length === 0) return null;
  const segments = visibleArcs.map((arc) => {
    const isNowActive = Boolean(arc.currentlyActive || arc.active);
    const scopeParts: string[] = [];
    if (!hideAuthorSecrets) {
      if (arc.volumeIndex !== undefined) scopeParts.push(`第${arc.volumeIndex}卷`);
      if (arc.phaseRef?.trim()) scopeParts.push(`卷=${arc.phaseRef.trim()}`);
      if (arc.fromEpisodeId || arc.toEpisodeId) {
        scopeParts.push(`${arc.fromEpisodeId ?? '?'}~${arc.toEpisodeId ?? '?'}`);
      }
    }
    const statusTag = isNowActive
      ? '当前生效'
      : scopeParts.length > 0
        ? `规划区间(${scopeParts.join('/')})`
        : '待触发';
    const details: string[] = [
      `${arc.title}[${statusTag}·${SUPPRESSION_MODE_LABELS[arc.suppressionMode]}]`,
    ];
    if (!hideAuthorSecrets && arc.triggerCondition?.trim()) {
      details.push(`诱因=${arc.triggerCondition.trim()}`);
    }
    if (arc.forbiddenCapabilities.length > 0) {
      details.push(`禁用=${arc.forbiddenCapabilities.join('、')}`);
    }
    if (arc.protagonistFallbackMeans?.trim()) {
      details.push(`无挂依靠=${arc.protagonistFallbackMeans.trim()}`);
    }
    if (!hideAuthorSecrets && arc.postEvolutionNote?.trim()) {
      details.push(`解封进化=${arc.postEvolutionNote.trim()}`);
    }
    return details.join('，');
  });
  return `外挂封禁与低谷破局：${segments.join(' ｜ ')}`;
}

function hasStageResolutionContext(options?: SettingPrefixOptions): boolean {
  if (!options) return false;
  return Boolean(
    options.targetOrdinal !== undefined ||
      options.targetChapterId ||
      options.targetEpisodeId ||
      options.targetPhaseId ||
      options.targetVolumeIndex !== undefined ||
      (options.activeTurningPointRefs && options.activeTurningPointRefs.length > 0) ||
      (options.activeSceneIds && options.activeSceneIds.length > 0),
  );
}

/**
 * 编译单张 core 卡的 lean 核心字段 + 可查指针（design §2.3 + Wave 7 M4/M5）。
 */
function buildCoreCardItem(
  rawCard: AssetCard,
  pov?: NarrativePov,
  options?: SettingPrefixOptions,
  cardNameById?: ReadonlyMap<string, string>,
): PinnedPrefixItem {
  const hideAuthorSecrets = pov !== undefined && pov !== 'author';
  const hasStages = Array.isArray(rawCard.evolutionStages) && rawCard.evolutionStages.length > 0;
  const shouldResolveStage = hasStages || hasStageResolutionContext(options);
  const resolvedStage = shouldResolveStage
    ? resolveCardAtChapter(rawCard, {
        pov,
        targetOrdinal: options?.targetOrdinal,
        targetChapterId: options?.targetChapterId,
        targetEpisodeId: options?.targetEpisodeId,
        targetPhaseId: options?.targetPhaseId,
        targetVolumeIndex: options?.targetVolumeIndex,
        orderedEpisodeIds: options?.orderedEpisodeIds,
        chapterOrdinalById: options?.chapterOrdinalById,
        episodePhaseById: options?.episodePhaseById,
        activeTurningPointRefs: options?.activeTurningPointRefs,
        activeSceneIds: options?.activeSceneIds,
        cardSchema: options?.cardSchema,
        customTableSnapshots: options?.customTableSnapshots,
      })
    : null;
  const card = resolvedStage ? resolvedStage.card : rawCard;
  const spec = CORE_FIELD_SPEC[card.type];
  const lines: string[] = [];

  if (card.authorProfile)
    lines.push(`作者档案域：${card.authorProfile.domain}；此档案不代表正文当前状态。`);
  if (isAssetCardLocked(card) || (card.locked !== false && Boolean(card.lockScope))) {
    const badge = resolveAssetCardLockScope(card) === 'full_card' ? '[全卡锁定]' : '[已锁:核心]';
    lines.push(`锁定保护：${badge}`);
  }
  if (card.customCategory?.trim()) {
    const catDef = resolveCustomCategoryDef(options?.cardSchema, card);
    lines.push(`自定义分类：${catDef?.label ?? card.customCategory.trim()}`);
  }
  if (card.summary && card.summary.trim()) lines.push(`概要：${card.summary.trim()}`);
  if (hasStages && resolvedStage?.evolutionSummaryLine) {
    lines.push(`阶段演化：${resolvedStage.evolutionSummaryLine}`);
  }
  // base 公共核心身份（narrative，所有卡共享）。
  if (card.narrative) {
    if (card.narrative.storyFunction && card.narrative.storyFunction.trim()) {
      lines.push(`故事功能：${card.narrative.storyFunction.trim()}`);
    }
    if (card.narrative.coreConflict && card.narrative.coreConflict.trim()) {
      lines.push(`核心冲突：${card.narrative.coreConflict.trim()}`);
    }
  }
  // per-type lean 核心字段（跳 nullish；非 author 视角跳过隐藏面目/真相层级）。
  const fieldsToRender =
    card.type === 'location'
      ? [...spec.coreFields, ...ACTIVE_LOCATION_ENVIRONMENT_FIELDS]
      : spec.coreFields;
  const coreLines: string[] = [];
  for (const f of fieldsToRender) {
    if (hideAuthorSecrets) {
      const pathKey = f.path.join('.');
      if (pathKey === 'ideology.hiddenFace' || pathKey === 'truth.levels') {
        continue;
      }
    }
    const raw = getPath(card, f.path);
    const value = renderFieldValue(raw, f.render);
    if (value) coreLines.push(`${f.label}：${value}`);
  }
  if (card.type === 'character') {
    if (card.characterTier) coreLines.push(`角色层级：${card.characterTier}级`);
    if (card.basics?.functionalRole?.trim())
      coreLines.push(`功能定位：${card.basics.functionalRole.trim()}`);
    if (card.personality?.personaApproach?.trim())
      coreLines.push(`人设抓手：${card.personality.personaApproach.trim()}`);
    if (card.voice?.speechStyle?.trim())
      coreLines.push(`说话风格：${card.voice.speechStyle.trim()}`);
    if (card.appearance?.visualSignature?.trim())
      coreLines.push(`标志外貌：${card.appearance.visualSignature.trim()}`);
  } else if (card.type === 'location' && card.progressionTier) {
    const pt = card.progressionTier;
    const ptParts = [
      pt.levelRange,
      pt.ceilingLimit ? `上限=${pt.ceilingLimit}` : '',
      pt.localPowerRegime,
    ].filter(Boolean);
    if (ptParts.length > 0) coreLines.push(`地图战力阶位：${ptParts.join(' · ')}`);
  } else if (card.type === 'organization') {
    if (card.narrativeRole?.trim()) coreLines.push(`叙事定位：${card.narrativeRole.trim()}`);
    if (card.externalizedEdge?.trim()) coreLines.push(`外显利爪：${card.externalizedEdge.trim()}`);
  }
  const applicableCustom = resolveApplicableCustomFields(options?.cardSchema, card, {
    allowAdult: options?.allowAdult ?? true,
  });
  const detailsRec =
    card.details && typeof card.details === 'object' && !Array.isArray(card.details)
      ? (card.details as Record<string, unknown>)
      : undefined;
  if (detailsRec && applicableCustom.length > 0) {
    for (const def of applicableCustom) {
      if (def.promptTier !== 'core') continue;
      if (hideAuthorSecrets && def.secretScope === 'author_only') continue;
      const formatted = formatCustomFieldValue(def, detailsRec[def.key], cardNameById);
      if (formatted) coreLines.push(`${def.label}：${formatted}`);
    }
  }
  if (coreLines.length > 0) {
    lines.push('核心字段：', ...coreLines.map((l) => `  - ${l}`));
  }
  // Wave 1A：配角自主性与金手指封禁弧紧凑摘要注入稳定前缀（缺省零输出，不破坏旧单测；非 author 视角脱敏）。
  if (card.type === 'character') {
    const autonomyLine = formatNpcAutonomyLine(card.npcAutonomy, hideAuthorSecrets);
    if (autonomyLine) lines.push(autonomyLine);
  } else if (card.type === 'golden_finger') {
    const suppressionLine = formatSuppressionArcsLine(card.suppressionArcs, hideAuthorSecrets);
    if (suppressionLine) lines.push(suppressionLine);
  }
  if (pov === 'author') {
    if (card.secrets && typeof card.secrets === 'object' && !Array.isArray(card.secrets)) {
      const secretParts: string[] = [];
      if (typeof card.secrets.surface === 'string' && card.secrets.surface.trim())
        secretParts.push(`表面=${card.secrets.surface.trim()}`);
      if (typeof card.secrets.truth === 'string' && card.secrets.truth.trim())
        secretParts.push(`真相=${card.secrets.truth.trim()}`);
      if (secretParts.length > 0) lines.push(`隐藏设定：${secretParts.join('｜')}`);
    }
    if (card.type === 'character' && card.personality?.innerTruth?.trim())
      lines.push(`内在真相：${card.personality.innerTruth.trim()}`);
    if (
      card.type === 'character' &&
      Array.isArray(card.masqueradeIdentities) &&
      card.masqueradeIdentities.length > 0
    ) {
      const masks = card.masqueradeIdentities
        .map((m) => {
          if (!m || typeof m !== 'object') return '';
          const codename = typeof m.codename === 'string' ? m.codename.trim() : '';
          const mask = typeof m.publicMask === 'string' ? m.publicMask.trim() : '';
          return codename || mask ? (mask ? `${codename || '马甲'}（${mask}）` : codename) : '';
        })
        .filter(Boolean);
      if (masks.length > 0) lines.push(`马甲身份：${masks.join('、')}`);
    }
  }
  // 可查指针（只指不抄；非 author 视角不暗示「内在真相」指针；追加 tool_only 自定义字段标签）。
  const toolOnlyCustomLabels = applicableCustom
    .filter(
      (def) =>
        def.promptTier === 'tool_only' && !(hideAuthorSecrets && def.secretScope === 'author_only'),
    )
    .map((def) => `${def.label}（details.${def.key}）`);
  if (spec.queryableFields.length > 0 || toolOnlyCustomLabels.length > 0) {
    const builtInNames = spec.queryableFields.map((q) =>
      hideAuthorSecrets && q.label === NON_AUTHOR_HIDDEN_QUERYABLE_LABEL
        ? NON_AUTHOR_SAFE_PERSONALITY_LABEL
        : q.label,
    );
    const names = [...builtInNames, ...toolOnlyCustomLabels].join('、');
    lines.push(
      `可查详情（按需经 query_story 工具检索，entry_type=${card.type}）：${names}；长 form 设定散文（settings/*.md）亦可经 query_story 检索。`,
    );
  }
  const content =
    lines.length > 0 ? lines.join('\n') : '（无核心字段；详述经 query_story 工具检索。）';
  return {
    label: `${card.name}（${card.type} 核心设定）`,
    content,
    priority: priorityForCoreCard(card.type),
    type: 'custom',
  };
}

/**
 * 编译设定稳定前缀（design §3.2 + Wave 7 M4/M5/M10）。纯函数：读 projectDocument 的 creative_brief /
 * world_setting / asset_cards / relationship_graph -> PinnedPrefixItem[]（priority 降序）。
 */
export function compileSettingPrefix(
  projectDocument: SettingPrefixInput,
  options?: SettingPrefixOptions,
): PinnedPrefixItem[] {
  const items: PinnedPrefixItem[] = [];
  const rawCards = projectDocument.asset_cards ?? [];
  const pov = options?.pov;
  const cardSchema = options?.cardSchema;
  const activeCardSet =
    options?.activeCardIds && options.activeCardIds.length > 0
      ? new Set(options.activeCardIds)
      : undefined;
  const filteredAdultCardIds = new Set<string>();
  const cards: AssetCard[] = [];
  for (const card of rawCards) {
    if (options?.allowAdult === false && isAdultOnlyAssetCard(card, cardSchema)) {
      if (card && typeof card === 'object' && typeof card.id === 'string' && card.id)
        filteredAdultCardIds.add(card.id);
      continue;
    }
    const sanitized = sanitizeAssetCardForPov(card, pov, options);
    if (sanitized && evaluateCardActivationGates(sanitized, options?.customTableSnapshots).active) {
      cards.push(sanitized);
    }
  }
  const cardNameById = new Map(cards.map((c) => [c.id, c.name]));

  // 4) core 卡与 5) 关系网摘要 -> priority 降序。
  const inventory = buildInventoryItem(cards, activeCardSet, cardSchema);
  if (inventory) items.push(inventory);
  const wsItem = projectDocument.world_setting
    ? buildWorldSettingItem(projectDocument.world_setting)
    : null;
  if (wsItem) items.push(wsItem);
  const briefItem = projectDocument.creative_brief
    ? buildCreativeBriefItem(projectDocument.creative_brief)
    : null;
  if (briefItem) items.push(briefItem);
  for (const card of cards) {
    if (resolveTier(card, activeCardSet, cardSchema) === 'core')
      items.push(buildCoreCardItem(card, pov, options, cardNameById));
  }
  const effectiveGraph =
    options?.relationshipGraph !== undefined
      ? options.relationshipGraph
      : projectDocument.relationship_graph;
  const relItem = effectiveGraph
    ? buildRelationshipGraphItem(effectiveGraph, cards, cardNameById, pov, {
        allowAdult: options?.allowAdult,
        cardSchema,
        filteredAdultCardIds,
        rawCardCount: rawCards.length,
      })
    : null;
  if (relItem) items.push(relItem);
  items.sort((a, b) => b.priority - a.priority);
  return items;
}
