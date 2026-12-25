import { z } from 'zod';
import { assetCardTypeSchema } from './creativeFields/assetCardDomainFields';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';

// ── Wave 7 M4：一等公民设定卡自定义系统契约（.closure/setting/card-schema.yaml）──

export const CARD_SCHEMA_RELATIVE_PATH = '.closure/setting/card-schema.yaml' as const;

export const CUSTOM_FIELD_CONTROLS = [
  'text',
  'multiline',
  'number',
  'select',
  'chips',
  'boolean',
  'gauge',
  'card_ref',
] as const;

export const customFieldControlSchema = z.enum(CUSTOM_FIELD_CONTROLS);
export type CustomFieldControl = z.infer<typeof customFieldControlSchema>;

export const CUSTOM_FIELD_PROMPT_TIERS = ['core', 'scene_brief', 'tool_only'] as const;
export const customFieldPromptTierSchema = z.enum(CUSTOM_FIELD_PROMPT_TIERS);
export type CustomFieldPromptTier = z.infer<typeof customFieldPromptTierSchema>;

export const CUSTOM_FIELD_LOCK_POLICIES = [
  'unlocked',
  'none',
  'core_identity',
  'full_card',
] as const;
export const customFieldLockPolicySchema = z.enum(CUSTOM_FIELD_LOCK_POLICIES);
export type CustomFieldLockPolicy = z.infer<typeof customFieldLockPolicySchema>;

export const CUSTOM_FIELD_SECRET_SCOPES = ['public', 'author_only'] as const;
export const customFieldSecretScopeSchema = z.enum(CUSTOM_FIELD_SECRET_SCOPES);
export type CustomFieldSecretScope = z.infer<typeof customFieldSecretScopeSchema>;

export const LEGACY_CARD_CATEGORY_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'state_policy_ decree': 'state_policy_decree',
});

/**
 * 规整历史自定义设定卡类目 ID（向后兼容旧项目误存的 `'state_policy_ decree'` 非法空格键）。
 */
export function normalizeCardCategoryId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) return '';
  if (trimmed in LEGACY_CARD_CATEGORY_ID_ALIASES) {
    return LEGACY_CARD_CATEGORY_ID_ALIASES[trimmed]!;
  }
  if (trimmed.startsWith('category:')) {
    const inner = trimmed.slice('category:'.length).trim();
    const mapped = LEGACY_CARD_CATEGORY_ID_ALIASES[inner];
    if (mapped) return `category:${mapped}`;
  }
  if (trimmed.startsWith('custom:')) {
    const inner = trimmed.slice('custom:'.length).trim();
    const mapped = LEGACY_CARD_CATEGORY_ID_ALIASES[inner];
    if (mapped) return `custom:${mapped}`;
  }
  return trimmed;
}

export const customCategoryDefSchema = z.object({
  id: z.string().min(1).transform(normalizeCardCategoryId),
  label: z.string().min(1),
  icon: z.string().min(1).optional(),
  baseType: assetCardTypeSchema,
  defaultTier: z.enum(['core', 'micro']).optional(),
  hideBuiltInGroups: z.array(z.string().min(1)).optional(),
  description: z.string().optional(),
  adultOnly: z.boolean().optional(),
});
export type CustomCategoryDef = z.infer<typeof customCategoryDefSchema>;

export const customFieldDefSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z0-9_.\-\u4e00-\u9fa5]+$/),
    label: z.string().min(1),
    groupLabel: z.string().min(1).optional(),
    description: z.string().optional(),
    appliesTo: z.array(z.string().min(1).transform(normalizeCardCategoryId)).min(1),
    control: customFieldControlSchema,
    options: z.array(z.string().min(1)).optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    unit: z.string().optional(),
    targetCardTypes: z.array(z.string().min(1).transform(normalizeCardCategoryId)).optional(),
    multiRef: z.boolean().optional(),
    promptTier: customFieldPromptTierSchema.default('scene_brief'),
    lockPolicy: customFieldLockPolicySchema.default('unlocked'),
    secretScope: customFieldSecretScopeSchema.default('public'),
    adultOnly: z.boolean().optional(),
  })
  .superRefine((def, ctx) => {
    if (def.min !== undefined && def.max !== undefined && def.min > def.max) {
      ctx.addIssue({
        code: 'custom',
        path: ['max'],
        message: 'max must be greater than or equal to min',
      });
    }
    if (def.control === 'select' && (!def.options || def.options.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'select control requires non-empty options',
      });
    }
  });
export type CustomFieldDef = z.infer<typeof customFieldDefSchema>;
export type CustomFieldDefInput = z.input<typeof customFieldDefSchema>;

export const cardSchemaSpecSchema = z.object({
  schemaVersion: z.number().int().positive().default(1),
  appliedPresetIds: z.array(z.string().min(1)).default([]),
  customCategories: z.array(customCategoryDefSchema).default([]),
  customFields: z.array(customFieldDefSchema).default([]),
  updatedAt: z.string().optional(),
});
export type CardSchemaSpec = z.infer<typeof cardSchemaSpecSchema>;

export interface BuiltinCardPresetPack {
  readonly id: string;
  readonly index: number;
  readonly name: string;
  readonly summary: string;
  readonly genreTags: readonly string[];
  readonly adultOnly: boolean;
  readonly customCategories: readonly CustomCategoryDef[];
  readonly customFields: readonly CustomFieldDef[];
}

export function createEmptyCardSchemaSpec(): CardSchemaSpec {
  return cardSchemaSpecSchema.parse({});
}

export function doesCustomFieldApplyToCard(
  field: Pick<CustomFieldDef, 'appliesTo'>,
  card: { type: string; customCategory?: string | null },
): boolean {
  const customCat =
    typeof card.customCategory === 'string' ? normalizeCardCategoryId(card.customCategory) : '';
  for (const rawTarget of field.appliesTo) {
    const target = normalizeCardCategoryId(rawTarget);
    if (!target) continue;
    if (target === 'all' || target === '*') return true;
    if (target === card.type) return true;
    if (customCat) {
      if (
        target === customCat ||
        target === `category:${customCat}` ||
        target === `custom:${customCat}`
      ) {
        return true;
      }
    }
  }
  return false;
}

export function resolveCustomCategoryDef(
  schema: CardSchemaSpec | null | undefined,
  card: { type?: string; customCategory?: string | null },
): CustomCategoryDef | undefined {
  if (!schema || !card.customCategory) return undefined;
  const normalized = normalizeCardCategoryId(card.customCategory);
  if (!normalized) return undefined;
  return schema.customCategories.find(
    (cat) =>
      normalizeCardCategoryId(cat.id) === normalized && (!card.type || cat.baseType === card.type),
  );
}

export interface ResolveApplicableCustomFieldsOptions {
  promptTier?: CustomFieldPromptTier;
  includeAuthorSecrets?: boolean;
  allowAdult?: boolean;
}

export function resolveApplicableCustomFields(
  schema: CardSchemaSpec | null | undefined,
  card: { type: string; customCategory?: string | null },
  options?: ResolveApplicableCustomFieldsOptions,
): CustomFieldDef[] {
  if (!schema || !Array.isArray(schema.customFields)) return [];
  const includeSecrets = options?.includeAuthorSecrets !== false;
  const allowAdult = options?.allowAdult ?? true;
  return schema.customFields.filter((def) => {
    if (!allowAdult && def.adultOnly) return false;
    if (!includeSecrets && def.secretScope === 'author_only') return false;
    if (options?.promptTier && def.promptTier !== options.promptTier) return false;
    return doesCustomFieldApplyToCard(def, card);
  });
}

export function formatCustomFieldValue(
  def: Pick<CustomFieldDef, 'control' | 'unit' | 'max'>,
  rawValue: unknown,
  cardNameById?: ReadonlyMap<string, string>,
): string | null {
  if (rawValue === undefined || rawValue === null) return null;
  const unitSuffix = def.unit?.trim() ? ` ${def.unit.trim()}` : '';

  switch (def.control) {
    case 'boolean': {
      if (typeof rawValue === 'boolean') return rawValue ? '是' : '否';
      if (typeof rawValue === 'string' && rawValue.trim()) return rawValue.trim();
      return null;
    }
    case 'number': {
      if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
        return `${rawValue}${unitSuffix}`;
      }
      if (typeof rawValue === 'string' && rawValue.trim()) return `${rawValue.trim()}${unitSuffix}`;
      return null;
    }
    case 'gauge': {
      if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
        const maxPart = def.max !== undefined ? `/${def.max}` : '';
        return `${rawValue}${maxPart}${unitSuffix}`;
      }
      if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
        const obj = rawValue as { current?: unknown; max?: unknown };
        if (typeof obj.current === 'number' && Number.isFinite(obj.current)) {
          const maxVal =
            typeof obj.max === 'number' && Number.isFinite(obj.max) ? obj.max : def.max;
          return `${obj.current}${maxVal !== undefined ? `/${maxVal}` : ''}${unitSuffix}`;
        }
      }
      if (typeof rawValue === 'string' && rawValue.trim()) return rawValue.trim();
      return null;
    }
    case 'chips': {
      if (Array.isArray(rawValue)) {
        const items = rawValue
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim());
        return items.length > 0 ? items.join('、') : null;
      }
      if (typeof rawValue === 'string' && rawValue.trim()) return rawValue.trim();
      return null;
    }
    case 'card_ref': {
      const resolveRef = (ref: string): string => {
        const trimmed = ref.trim();
        if (!trimmed) return '';
        const name = cardNameById?.get(trimmed);
        return name ? `${name}(${trimmed})` : trimmed;
      };
      if (Array.isArray(rawValue)) {
        const refs = rawValue
          .filter((x): x is string => typeof x === 'string')
          .map(resolveRef)
          .filter((x) => x.length > 0);
        return refs.length > 0 ? refs.join('、') : null;
      }
      if (typeof rawValue === 'string') {
        const rendered = resolveRef(rawValue);
        return rendered.length > 0 ? rendered : null;
      }
      return null;
    }
    default: {
      if (typeof rawValue === 'string' && rawValue.trim()) return rawValue.trim();
      if (typeof rawValue === 'number' && Number.isFinite(rawValue)) return String(rawValue);
      if (Array.isArray(rawValue)) {
        const joined = rawValue
          .filter((x) => typeof x === 'string' || typeof x === 'number')
          .map((x) => String(x).trim())
          .filter((x) => x.length > 0);
        return joined.length > 0 ? joined.join('、') : null;
      }
      return null;
    }
  }
}

export interface CardDetailValidationIssue {
  key: string;
  code:
    | 'INVALID_TYPE'
    | 'OUT_OF_RANGE'
    | 'INVALID_OPTION'
    | 'DANGLING_CARD_REF'
    | 'CARD_REF_TYPE_MISMATCH';
  message: string;
}

export interface CardDetailsValidationResult {
  valid: boolean;
  issues: CardDetailValidationIssue[];
}

export function validateDetailsAgainstCardSchema(
  schema: CardSchemaSpec | null | undefined,
  card: Pick<AssetCard, 'id' | 'type'> & {
    customCategory?: string | null;
    details?: Record<string, unknown> | null;
  },
  existingCards?: readonly (Pick<AssetCard, 'id' | 'type'> & { customCategory?: string | null })[],
): CardDetailsValidationResult {
  if (!schema || !card.details) return { valid: true, issues: [] };
  const applicableByKey = new Map<string, CustomFieldDef>();
  for (const def of resolveApplicableCustomFields(schema, card)) {
    applicableByKey.set(def.key, def);
  }
  const cardIndex = existingCards ? new Map(existingCards.map((c) => [c.id, c])) : undefined;

  const issues: CardDetailValidationIssue[] = [];
  for (const [key, value] of Object.entries(card.details)) {
    if (value === undefined || value === null) continue;
    const def = applicableByKey.get(key);
    if (!def) continue;

    switch (def.control) {
      case 'text':
      case 'multiline': {
        if (typeof value !== 'string') {
          issues.push({ key, code: 'INVALID_TYPE', message: `字段「${def.label}」须为字符串` });
        }
        break;
      }
      case 'boolean': {
        if (typeof value !== 'boolean') {
          issues.push({ key, code: 'INVALID_TYPE', message: `字段「${def.label}」须为布尔值` });
        }
        break;
      }
      case 'number':
      case 'gauge': {
        const numVal =
          typeof value === 'number'
            ? value
            : def.control === 'gauge' && typeof value === 'object' && !Array.isArray(value)
              ? (value as { current?: unknown }).current
              : undefined;
        if (typeof numVal !== 'number' || !Number.isFinite(numVal)) {
          issues.push({ key, code: 'INVALID_TYPE', message: `字段「${def.label}」须为有限数值` });
          break;
        }
        if (def.min !== undefined && numVal < def.min) {
          issues.push({
            key,
            code: 'OUT_OF_RANGE',
            message: `字段「${def.label}」值 ${numVal} 低于下限 ${def.min}`,
          });
        }
        if (def.max !== undefined && numVal > def.max) {
          issues.push({
            key,
            code: 'OUT_OF_RANGE',
            message: `字段「${def.label}」值 ${numVal} 超出上限 ${def.max}`,
          });
        }
        break;
      }
      case 'select': {
        if (typeof value !== 'string') {
          issues.push({ key, code: 'INVALID_TYPE', message: `字段「${def.label}」须为选项字符串` });
        } else if (def.options && def.options.length > 0 && !def.options.includes(value)) {
          issues.push({
            key,
            code: 'INVALID_OPTION',
            message: `字段「${def.label}」值「${value}」不在允许选项（${def.options.join('/')}）内`,
          });
        }
        break;
      }
      case 'chips': {
        if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
          issues.push({
            key,
            code: 'INVALID_TYPE',
            message: `字段「${def.label}」须为字符串标签数组`,
          });
        }
        break;
      }
      case 'card_ref': {
        const refs: string[] = [];
        if (def.multiRef) {
          if (typeof value === 'string' && value.trim()) {
            refs.push(value.trim());
          } else if (Array.isArray(value) && value.every((x) => typeof x === 'string')) {
            for (const x of value) {
              if (x.trim()) refs.push(x.trim());
            }
          } else {
            issues.push({
              key,
              code: 'INVALID_TYPE',
              message: `字段「${def.label}」须为卡片 ID 数组`,
            });
            break;
          }
        } else if (typeof value === 'string') {
          if (value.trim()) refs.push(value.trim());
        } else {
          issues.push({
            key,
            code: 'INVALID_TYPE',
            message: `字段「${def.label}」须为单个卡片 ID 字符串`,
          });
          break;
        }
        if (cardIndex) {
          for (const refId of refs) {
            const target = cardIndex.get(refId);
            if (!target) {
              issues.push({
                key,
                code: 'DANGLING_CARD_REF',
                message: `字段「${def.label}」引用的卡片「${refId}」不存在`,
              });
              continue;
            }
            if (def.targetCardTypes && def.targetCardTypes.length > 0) {
              const typeMatched = def.targetCardTypes.some(
                (allowed) => allowed === target.type || allowed === target.customCategory,
              );
              if (!typeMatched) {
                issues.push({
                  key,
                  code: 'CARD_REF_TYPE_MISMATCH',
                  message: `字段「${def.label}」引用卡片「${refId}」类型（${target.type}）不匹配要求（${def.targetCardTypes.join('/')}）`,
                });
              }
            }
          }
        }
        break;
      }
    }
  }

  return { valid: issues.length === 0, issues };
}

// ── 内置 12 套主流与特色题材卡片开箱预设包（第 12 套 adultOnly: true 严格受分级门控）──

function definePack(input: {
  id: string;
  index: number;
  name: string;
  summary: string;
  genreTags: readonly string[];
  adultOnly?: boolean;
  customCategories: readonly z.input<typeof customCategoryDefSchema>[];
  customFields: readonly z.input<typeof customFieldDefSchema>[];
}): BuiltinCardPresetPack {
  const adultOnly = Boolean(input.adultOnly);
  return Object.freeze({
    id: input.id,
    index: input.index,
    name: input.name,
    summary: input.summary,
    genreTags: Object.freeze([...input.genreTags]),
    adultOnly,
    customCategories: Object.freeze(
      input.customCategories.map((c) =>
        customCategoryDefSchema.parse(adultOnly ? { ...c, adultOnly: true } : c),
      ),
    ),
    customFields: Object.freeze(
      input.customFields.map((f) =>
        customFieldDefSchema.parse(adultOnly ? { ...f, adultOnly: true } : f),
      ),
    ),
  });
}

export const BUILTIN_CARD_PRESET_PACKS: readonly BuiltinCardPresetPack[] = Object.freeze([
  definePack({
    id: 'pack-01-mortal-cultivation',
    index: 1,
    name: '个人修真 / 凡人苟道',
    summary:
      '适配凡人流、古典仙侠与稳健苟道：涵盖灵根境界、寿元红线、因果暴露槽、功法丹方与暗藏底牌。',
    genreTags: ['仙侠', '修真', '凡人流', '苟道', '长生'],
    customCategories: [
      {
        id: 'cultivation_technique',
        label: '功法神通',
        icon: 'scroll',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'spirit_herb_pill',
        label: '灵药丹方',
        icon: 'flask',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'secret_realm',
        label: '洞天秘境',
        icon: 'mountain',
        baseType: 'location',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'cultivationRealm',
        label: '当前大境界',
        groupLabel: '修真根骨',
        appliesTo: ['character'],
        control: 'select',
        options: [
          '凡俗武夫',
          '炼气期',
          '筑基期',
          '结丹期',
          '元婴期',
          '化神期',
          '炼虚期',
          '合体期',
          '大乘渡劫',
        ],
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'spiritRoot',
        label: '灵根与体质',
        groupLabel: '修真根骨',
        appliesTo: ['character'],
        control: 'chips',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'lifespanRemaining',
        label: '剩余寿元',
        groupLabel: '道途状态',
        appliesTo: ['character'],
        control: 'number',
        min: 0,
        unit: '年',
        promptTier: 'scene_brief',
      },
      {
        key: 'karmaExposureGauge',
        label: '因果业力/暴露风险',
        groupLabel: '道途状态',
        appliesTo: ['character'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'natalArtifactRef',
        label: '本命法宝',
        groupLabel: '道途状态',
        appliesTo: ['character'],
        control: 'card_ref',
        targetCardTypes: ['prop', 'cultivation_technique'],
        promptTier: 'core',
      },
      {
        key: 'isHiddenTrumpCard',
        label: '是否为未曝光底牌',
        groupLabel: '苟道纪律',
        appliesTo: ['prop', 'cultivation_technique'],
        control: 'boolean',
        promptTier: 'scene_brief',
      },
      {
        key: 'escapeContingencyPlan',
        label: '绝境遁逃预案（作者暗线）',
        groupLabel: '苟道纪律',
        appliesTo: ['character'],
        control: 'multiline',
        promptTier: 'scene_brief',
        secretScope: 'author_only',
      },
    ],
  }),
  definePack({
    id: 'pack-02-clan-sect-building',
    index: 2,
    name: '家族修仙 / 宗门基建',
    summary: '适配家族群像延续、宗门养成与灵脉经营：涵盖字辈谱系、灵脉品阶、年产灵石与镇族底蕴。',
    genreTags: ['家族修仙', '宗门', '种田', '基建', '群像'],
    customCategories: [
      {
        id: 'clan_elder',
        label: '族谱辈分人物',
        icon: 'users',
        baseType: 'character',
        defaultTier: 'micro',
      },
      {
        id: 'spirit_vein_industry',
        label: '灵脉产业',
        icon: 'gem',
        baseType: 'location',
        defaultTier: 'micro',
      },
      {
        id: 'sect_heritage',
        label: '镇族底蕴',
        icon: 'shield',
        baseType: 'prop',
        defaultTier: 'core',
      },
    ],
    customFields: [
      {
        key: 'generationRank',
        label: '族谱字辈/宗门职司',
        groupLabel: '宗族谱系',
        appliesTo: ['character', 'clan_elder'],
        control: 'text',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'spiritVeinGrade',
        label: '灵脉品阶',
        groupLabel: '基建产粮',
        appliesTo: ['location', 'spirit_vein_industry'],
        control: 'select',
        options: [
          '一阶下品',
          '一阶上品',
          '二阶筑基脉',
          '三阶紫府脉',
          '四阶金丹祖脉',
          '五阶化神仙脉',
        ],
        promptTier: 'core',
      },
      {
        key: 'annualSpiritStoneYield',
        label: '年净产灵石',
        groupLabel: '基建产粮',
        appliesTo: ['organization', 'spirit_vein_industry'],
        control: 'number',
        min: 0,
        unit: '灵石/年',
        promptTier: 'scene_brief',
      },
      {
        key: 'grandArrayIntegrityGauge',
        label: '护族大阵/气运稳固度',
        groupLabel: '基建产粮',
        appliesTo: ['organization', 'location'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'stewardCharacterRef',
        label: '驻守执事/家主',
        groupLabel: '宗族谱系',
        appliesTo: ['spirit_vein_industry', 'organization'],
        control: 'card_ref',
        targetCardTypes: ['character', 'clan_elder'],
        promptTier: 'tool_only',
      },
    ],
  }),
  definePack({
    id: 'pack-03-system-panel-plunder',
    index: 3,
    name: '系统面板 / 词条掠夺',
    summary:
      '适配加点面板、词条合成、人生模拟与熟练度流：涵盖词条稀有度、装备栏位、充能槽与联动公式。',
    genreTags: ['系统', '面板', '词条', '模拟器', '熟练度'],
    customCategories: [
      {
        id: 'plunderable_trait',
        label: '词条天赋',
        icon: 'sparkles',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'system_module',
        label: '系统子模块',
        icon: 'cpu',
        baseType: 'golden_finger',
        defaultTier: 'core',
      },
      {
        id: 'loot_target_npc',
        label: '气运词条宿主',
        icon: 'crosshair',
        baseType: 'character',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'traitRarity',
        label: '词条品阶',
        groupLabel: '词条面板',
        appliesTo: ['plunderable_trait', 'prop'],
        control: 'select',
        options: ['白色凡品', '绿色精良', '蓝色稀有', '紫色史诗', '金色传说', '红色唯一神话'],
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'equippedTraits',
        label: '当前装载词条',
        groupLabel: '词条面板',
        appliesTo: ['character'],
        control: 'chips',
        promptTier: 'core',
      },
      {
        key: 'systemEnergyGauge',
        label: '系统源点/充能进度',
        groupLabel: '面板数值',
        appliesTo: ['golden_finger', 'system_module'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'plunderCooldownChapters',
        label: '能力冷却间隔',
        groupLabel: '面板数值',
        appliesTo: ['golden_finger', 'system_module'],
        control: 'number',
        min: 0,
        unit: '章',
        promptTier: 'scene_brief',
      },
      {
        key: 'synergyFormula',
        label: '词条合成与克制机制',
        groupLabel: '词条面板',
        appliesTo: ['plunderable_trait', 'system_module'],
        control: 'multiline',
        promptTier: 'tool_only',
      },
    ],
  }),
  definePack({
    id: 'pack-04-infinite-stream-god-space',
    index: 4,
    name: '无限流 / 主神闯关',
    summary:
      '适配诸天轮回、惊悚游戏与生存闯关：涵盖副本难度、主线存活条件、隐藏刷分点与基因锁阶位。',
    genreTags: ['无限流', '诸天', '副本', '主神空间', '闯关'],
    customCategories: [
      {
        id: 'dungeon_instance',
        label: '轮回副本世界',
        icon: 'globe',
        baseType: 'location',
        defaultTier: 'micro',
      },
      {
        id: 'reincarnator_squad',
        label: '轮回小队',
        icon: 'swords',
        baseType: 'organization',
        defaultTier: 'micro',
      },
      {
        id: 'god_exchange_item',
        label: '主神兑换血统/强化',
        icon: 'zap',
        baseType: 'prop',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'dungeonDifficulty',
        label: '副本难度评级',
        groupLabel: '副本参数',
        appliesTo: ['dungeon_instance', 'location'],
        control: 'select',
        options: ['F级新人引导', 'D级险恶对抗', 'B级小队绞肉机', 'A级灭世团战', 'S级神魔终局'],
        promptTier: 'core',
      },
      {
        key: 'clearanceCondition',
        label: '主线通关/回归条件',
        groupLabel: '副本参数',
        appliesTo: ['dungeon_instance', 'location'],
        control: 'multiline',
        promptTier: 'core',
      },
      {
        key: 'hiddenBonusQuest',
        label: '隐藏支线与刷分漏洞',
        groupLabel: '副本参数',
        appliesTo: ['dungeon_instance', 'rule'],
        control: 'multiline',
        promptTier: 'scene_brief',
        secretScope: 'author_only',
      },
      {
        key: 'geneLockStage',
        label: '基因锁/轮回阶位',
        groupLabel: '轮回强化',
        appliesTo: ['character'],
        control: 'text',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'rewardPointsValuation',
        label: '支线剧情与奖励点估值',
        groupLabel: '轮回强化',
        appliesTo: ['god_exchange_item', 'prop'],
        control: 'number',
        min: 0,
        unit: '奖励点',
        promptTier: 'tool_only',
      },
    ],
  }),
  definePack({
    id: 'pack-05-eldritch-sequence-rule-horror',
    index: 5,
    name: '克苏鲁 / 序列魔药 / 规则怪谈',
    summary:
      '适配诡秘序列、不可名状调查与规则怪谈：涵盖序列扮演守则、SAN值污染槽、表层伪规则与底层真规则锁。',
    genreTags: ['克苏鲁', '序列', '诡异', '规则怪谈', '悬疑'],
    customCategories: [
      {
        id: 'beyonder_pathway',
        label: '序列途径/魔药',
        icon: 'eye',
        baseType: 'rule',
        defaultTier: 'core',
      },
      {
        id: 'sealed_artifact',
        label: '封印物/异常收容物',
        icon: 'lock',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'rule_notice_carrier',
        label: '怪谈守则载体',
        icon: 'file-warning',
        baseType: 'rule',
        defaultTier: 'core',
      },
    ],
    customFields: [
      {
        key: 'sequenceTier',
        label: '当前序列阶位',
        groupLabel: '非凡途径',
        appliesTo: ['character'],
        control: 'select',
        options: [
          '凡人无途径',
          '序列9',
          '序列8',
          '序列7',
          '序列6',
          '序列5',
          '序列4·半神',
          '序列3·圣者',
          '序列2·天使',
          '序列1·天使之王',
          '序列0·真神',
        ],
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'actingPrinciple',
        label: '魔药扮演守则',
        groupLabel: '非凡途径',
        appliesTo: ['character', 'beyonder_pathway'],
        control: 'multiline',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'sanityGauge',
        label: '理智值（SAN）/ 失控临界',
        groupLabel: '污染监控',
        appliesTo: ['character'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: 'SAN',
        promptTier: 'scene_brief',
      },
      {
        key: 'surfaceFakeRules',
        label: '表层伪规则与认知污染陷阱',
        groupLabel: '怪谈双层结构',
        appliesTo: ['rule', 'rule_notice_carrier'],
        control: 'multiline',
        promptTier: 'scene_brief',
      },
      {
        key: 'underlyingTrueRule',
        label: '不可篡改底层真规则',
        groupLabel: '怪谈双层结构',
        appliesTo: ['rule', 'rule_notice_carrier'],
        control: 'multiline',
        promptTier: 'core',
        lockPolicy: 'core_identity',
        secretScope: 'author_only',
      },
      {
        key: 'sealedNegativeCost',
        label: '封印物活体负面代价',
        groupLabel: '污染监控',
        appliesTo: ['sealed_artifact', 'prop'],
        control: 'text',
        promptTier: 'core',
      },
    ],
  }),
  definePack({
    id: 'pack-06-mastermind-fourth-calamity',
    index: 6,
    name: '幕后黑手 / 第四天灾',
    summary:
      '适配马甲造神、灵气复苏幕后编剧与召唤沙雕玩家：涵盖神话惊叹槽、掉马隔离红线与玩家割韭菜循环。',
    genreTags: ['幕后黑手', '马甲流', '第四天灾', '灵气复苏', '迪化'],
    customCategories: [
      {
        id: 'vest_avatar',
        label: '幕后马甲化身',
        icon: 'Drama',
        baseType: 'character',
        defaultTier: 'core',
      },
      {
        id: 'player_legion_hub',
        label: '第四天灾玩家据点',
        icon: 'gamepad',
        baseType: 'organization',
        defaultTier: 'micro',
      },
      {
        id: 'fabricated_epoch_myth',
        label: '编造旧日剧目',
        icon: 'book-open',
        baseType: 'lore',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'publicMythicRank',
        label: '世人脑补位格/神明尊号',
        groupLabel: '马甲剧场',
        appliesTo: ['vest_avatar', 'character'],
        control: 'text',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'trueMastermindRef',
        label: '幕后操控本体',
        groupLabel: '马甲剧场',
        appliesTo: ['vest_avatar', 'fabricated_epoch_myth'],
        control: 'card_ref',
        targetCardTypes: ['character'],
        promptTier: 'core',
        secretScope: 'author_only',
      },
      {
        key: 'worldAweHarvestGauge',
        label: '世界惊叹值/传说信奉度',
        groupLabel: '收割引擎',
        appliesTo: ['golden_finger', 'fabricated_epoch_myth'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'unmaskIsolationRedlines',
        label: '防掉马行为隔离红线',
        groupLabel: '马甲剧场',
        appliesTo: ['vest_avatar', 'character'],
        control: 'chips',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'playerQuestLoop',
        label: '玩家任务投放与收益回收机制',
        groupLabel: '收割引擎',
        appliesTo: ['player_legion_hub', 'organization'],
        control: 'multiline',
        promptTier: 'scene_brief',
      },
    ],
  }),
  definePack({
    id: 'pack-07-apocalypse-hoarding-cyberpunk',
    index: 7,
    name: '末日天灾囤货 / 赛博朋克',
    summary:
      '适配极寒洪涝囤货安全屋、丧尸废土与赛博义体霓虹：涵盖庇护所耐久电力、义体排异阈值与巨企权限。',
    genreTags: ['末世', '天灾', '囤货', '赛博朋克', '废土', '义体'],
    customCategories: [
      {
        id: 'shelter_bunker',
        label: '安全屋/末日堡垒',
        icon: 'home',
        baseType: 'location',
        defaultTier: 'core',
      },
      {
        id: 'cyberware_implant',
        label: '义体与军用武装',
        icon: 'cpu',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'calamity_wave',
        label: '天灾演化阶段',
        icon: 'cloud-lightning',
        baseType: 'rule',
        defaultTier: 'core',
      },
    ],
    customFields: [
      {
        key: 'shelterDefensePowerGauge',
        label: '安全屋装甲/能源储备度',
        groupLabel: '生存硬指标',
        appliesTo: ['shelter_bunker', 'location'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'cyberpsychosisLoadGauge',
        label: '义体神经负荷/辐射感染值',
        groupLabel: '生存硬指标',
        appliesTo: ['character'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'extremeEnvironmentParam',
        label: '极端气温/污染环境参数',
        groupLabel: '天灾参数',
        appliesTo: ['calamity_wave', 'location'],
        control: 'text',
        promptTier: 'core',
      },
      {
        key: 'corpClearanceTier',
        label: '巨企/避难所安保权限',
        groupLabel: '阶层壁垒',
        appliesTo: ['character', 'organization'],
        control: 'select',
        options: ['城外荒野流民', '下城区黑户', '外包佣兵级', '正式公民/高管级', '董事会最高机密'],
        promptTier: 'core',
      },
      {
        key: 'keyStockpileInventory',
        label: '核心囤货战略物资清单',
        groupLabel: '生存硬指标',
        appliesTo: ['shelter_bunker', 'golden_finger'],
        control: 'chips',
        promptTier: 'tool_only',
      },
    ],
  }),
  definePack({
    id: 'pack-08-western-fantasy-wizard-lord',
    index: 8,
    name: '西幻巫师 / 领主种田争霸',
    summary:
      '适配芯片巫师流、DND奇幻与中世纪领主攀科技种田：涵盖巫师环级、精神力刻度、领地人口与封君体系。',
    genreTags: ['西幻', '奇幻', '巫师', '领主', '种田', '争霸'],
    customCategories: [
      {
        id: 'spell_model',
        label: '法术模型/冥想法',
        icon: 'wand',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'fief_territory',
        label: '领地城邦',
        icon: 'castle',
        baseType: 'location',
        defaultTier: 'core',
      },
      {
        id: 'vassal_legion',
        label: '超凡兵种/魔兽军团',
        icon: 'flag',
        baseType: 'organization',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'wizardKnightRank',
        label: '巫师环级/骑士阶位',
        groupLabel: '超凡阶位',
        appliesTo: ['character'],
        control: 'select',
        options: [
          '凡人侍从',
          '一等学徒',
          '二等学徒',
          '三等学徒',
          '一环正式巫师/大地骑士',
          '二环巫师',
          '三环液化',
          '四环晨曦',
          '五环辉月',
          '六环曜石',
          '传奇真灵',
        ],
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'mentalPowerScale',
        label: '精神力/魔力刻度',
        groupLabel: '超凡阶位',
        appliesTo: ['character'],
        control: 'number',
        min: 0,
        unit: '点',
        promptTier: 'scene_brief',
      },
      {
        key: 'territoryPopulation',
        label: '领地管辖人口',
        groupLabel: '领地内政',
        appliesTo: ['fief_territory', 'location'],
        control: 'number',
        min: 0,
        unit: '人',
        promptTier: 'tool_only',
      },
      {
        key: 'techTreeMilestones',
        label: '已解锁工坊/攀科技节点',
        groupLabel: '领地内政',
        appliesTo: ['fief_territory', 'organization'],
        control: 'chips',
        promptTier: 'scene_brief',
      },
      {
        key: 'liegeLordRef',
        label: '效忠封君/教会宗主',
        groupLabel: '封建契约',
        appliesTo: ['character', 'fief_territory'],
        control: 'card_ref',
        targetCardTypes: ['character', 'organization'],
        promptTier: 'tool_only',
      },
    ],
  }),
  definePack({
    id: 'pack-09-historical-intrigue-era-wealth',
    index: 9,
    name: '历史权谋 / 年代致富',
    summary:
      '适配架空/考据朝堂权谋、寒门科举与年代实业发家：涵盖品级爵位、圣眷安全槽、党争派系与时代风口。',
    genreTags: ['历史', '权谋', '科举', '年代', '商战', '种田'],
    customCategories: [
      {
        id: 'court_yamen',
        label: '官署衙门/勋贵门阀',
        icon: 'landmark',
        baseType: 'organization',
        defaultTier: 'micro',
      },
      {
        id: 'state_policy_decree',
        label: '国策变法/时代政策',
        icon: 'scale',
        baseType: 'rule',
        defaultTier: 'core',
      },
      {
        id: 'era_enterprise',
        label: '实业商号/军工专利',
        icon: 'briefcase',
        baseType: 'prop',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'officialRankTitle',
        label: '官阶品级/编制身份',
        groupLabel: '仕途商海',
        appliesTo: ['character'],
        control: 'text',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'imperialFavorSafetyGauge',
        label: '帝心圣眷/政治安全度',
        groupLabel: '仕途商海',
        appliesTo: ['character', 'organization'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'politicalFactionRef',
        label: '所属党争派系/靠山',
        groupLabel: '仕途商海',
        appliesTo: ['character'],
        control: 'card_ref',
        targetCardTypes: ['organization', 'court_yamen'],
        promptTier: 'core',
      },
      {
        key: 'historicalButterflyNote',
        label: '历史蝴蝶效应偏移暗账',
        groupLabel: '时代推演',
        appliesTo: ['rule', 'era_enterprise'],
        control: 'multiline',
        promptTier: 'scene_brief',
        secretScope: 'author_only',
      },
      {
        key: 'silverCapitalScale',
        label: '钱粮银两/现金流体量',
        groupLabel: '时代推演',
        appliesTo: ['organization', 'era_enterprise'],
        control: 'text',
        promptTier: 'tool_only',
      },
    ],
  }),
  definePack({
    id: 'pack-10-urban-career-entertainment',
    index: 10,
    name: '都市职业 / 文娱顶流',
    summary:
      '适配神医刑警律师、文抄公巨星导演与学霸科技：涵盖行业咖位、路人缘热度槽、代表作矩阵与公关雷区。',
    genreTags: ['都市', '文娱', '明星', '职业', '学霸', '神豪'],
    customCategories: [
      {
        id: 'masterpiece_project',
        label: '代表作品/核心专案',
        icon: 'clapperboard',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'capital_agency',
        label: '资本厂牌/行业机构',
        icon: 'building',
        baseType: 'organization',
        defaultTier: 'micro',
      },
      {
        id: 'public_persona_motif',
        label: '公众舆论标签',
        icon: 'megaphone',
        baseType: 'visual_motif',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'industryCoffeeTier',
        label: '行业职级/娱乐圈咖位',
        groupLabel: '职业名片',
        appliesTo: ['character'],
        control: 'select',
        options: [
          '素人实习期',
          '业内新锐',
          '金牌骨干/二线主力',
          '行业权威/一线大咖',
          '现象级顶流/国手泰斗',
        ],
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'publicReputationGauge',
        label: '国民路人缘/声望热度槽',
        groupLabel: '舆论场',
        appliesTo: ['character', 'masterpiece_project'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '热度',
        promptTier: 'scene_brief',
      },
      {
        key: 'signatureSpecialties',
        label: '硬核专业绝活',
        groupLabel: '职业名片',
        appliesTo: ['character'],
        control: 'chips',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'boxOfficeOrValuation',
        label: '票房销量/商业估值',
        groupLabel: '舆论场',
        appliesTo: ['masterpiece_project', 'capital_agency'],
        control: 'text',
        promptTier: 'tool_only',
      },
      {
        key: 'prLandmineSecret',
        label: '未爆黑料/公关杀手锏',
        groupLabel: '舆论场',
        appliesTo: ['character', 'capital_agency'],
        control: 'multiline',
        promptTier: 'scene_brief',
        secretScope: 'author_only',
      },
    ],
  }),
  definePack({
    id: 'pack-11-ancient-romance-intrigue-abo',
    index: 11,
    name: '古言宫宅斗 / 穿书救赎 / ABO',
    summary:
      '适配女频宅斗宫斗、穿书反派救赎、追妻火葬场与全年龄/轻张力ABO：涵盖第二性别信息素、心动执念槽与原书先知偏差。',
    genreTags: ['古言', '宅斗', '宫斗', '穿书', '救赎', '追妻火葬场', 'ABO'],
    customCategories: [
      {
        id: 'inner_courtyard',
        label: '内宅院落/宫闱殿阁',
        icon: 'flower',
        baseType: 'location',
        defaultTier: 'micro',
      },
      {
        id: 'canon_fate_node',
        label: '原书宿命死劫节点',
        icon: 'bookmark',
        baseType: 'rule',
        defaultTier: 'core',
      },
      {
        id: 'fated_keepsake',
        label: '定情/因果信物',
        icon: 'heart',
        baseType: 'prop',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'aboSecondaryGender',
        label: '第二性别/分化属性',
        groupLabel: '人设与感官锚点',
        appliesTo: ['character'],
        control: 'select',
        options: [
          '无（常规男女）',
          '顶级Alpha',
          '普通Alpha',
          'Enigma',
          'Beta',
          'Omega',
          '伪装Beta隐藏属性',
        ],
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'pheromoneOrAuraNote',
        label: '信息素气味/标志清冷香调',
        groupLabel: '人设与感官锚点',
        appliesTo: ['character'],
        control: 'text',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'emotionalTensionGauge',
        label: '心动沦陷/火葬场悔恨刻度',
        groupLabel: '情感博弈',
        appliesTo: ['character'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'emotionalKnotBottomline',
        label: '情感创伤死结与绝不妥协底线',
        groupLabel: '情感博弈',
        appliesTo: ['character'],
        control: 'multiline',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'transmigrationPlotSpoiler',
        label: '穿书原著结局与蝴蝶偏差（作者暗线）',
        groupLabel: '宿命改写',
        appliesTo: ['character', 'canon_fate_node'],
        control: 'multiline',
        promptTier: 'scene_brief',
        secretScope: 'author_only',
      },
      {
        key: 'fatedBondPartnerRef',
        label: '核心宿命拉扯对象',
        groupLabel: '情感博弈',
        appliesTo: ['character'],
        control: 'card_ref',
        targetCardTypes: ['character'],
        promptTier: 'core',
      },
    ],
  }),
  definePack({
    id: 'pack-12-r18-niche-xp-expansion',
    index: 12,
    name: 'R18 与小众 XP 拓展包',
    summary:
      '严格分级隔离（仅限双轨解限或原生 R18 项目可见）：涵盖主导权张力定位、特殊体质/异种形态、心理退让刻度与契约条款。',
    genreTags: ['R18', '禁忌背德', '魅魔', '双修', 'BDSM', '支配臣服', '催眠', '人外'],
    adultOnly: true,
    customCategories: [
      {
        id: 'contract_restraint_prop',
        label: '契约媒介/特殊器物',
        icon: 'link',
        baseType: 'prop',
        defaultTier: 'micro',
      },
      {
        id: 'eros_special_constitution',
        label: '特殊体质/异种法则',
        icon: 'flame',
        baseType: 'rule',
        defaultTier: 'core',
      },
      {
        id: 'private_enchanted_chamber',
        label: '隔绝结界/私密场域',
        icon: 'moon',
        baseType: 'location',
        defaultTier: 'micro',
      },
    ],
    customFields: [
      {
        key: 'powerDynamicPosition',
        label: '亲密主导权与张力定位',
        groupLabel: '高张力人设锚点',
        appliesTo: ['character'],
        control: 'select',
        options: [
          '绝对掌控主导(Dom)',
          '外冷禁欲·失控反扑',
          '势均力敌拉扯(Switch)',
          '高傲嘴硬·逐级退让',
          '深度依恋臣服(Sub)',
          'GB女攻主导',
        ],
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'specialConstitutionXpTags',
        label: '特殊体质与XP机制标签',
        groupLabel: '高张力人设锚点',
        appliesTo: ['character', 'eros_special_constitution'],
        control: 'chips',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'composureYieldingGauge',
        label: '心理防线退让/敏感开发刻度',
        groupLabel: '感官与博弈状态',
        appliesTo: ['character'],
        control: 'gauge',
        min: 0,
        max: 100,
        unit: '%',
        promptTier: 'scene_brief',
      },
      {
        key: 'sensoryTriggerAndBoundary',
        label: '差异化感官触发点与人设禁词护栏',
        groupLabel: '感官与博弈状态',
        appliesTo: ['character'],
        control: 'multiline',
        promptTier: 'scene_brief',
      },
      {
        key: 'contractOrCognitiveClause',
        label: '契约束缚/常识改写生效规则',
        groupLabel: '特殊法则',
        appliesTo: ['eros_special_constitution', 'contract_restraint_prop', 'rule'],
        control: 'multiline',
        promptTier: 'scene_brief',
      },
      {
        key: 'isConsentBoundaryLocked',
        label: '严守底线安全词/防崩人设锁',
        groupLabel: '高张力人设锚点',
        appliesTo: ['character'],
        control: 'boolean',
        promptTier: 'core',
        lockPolicy: 'core_identity',
      },
      {
        key: 'boundIntimatePartnerRefs',
        label: '契约/双修羁绊关联对象',
        groupLabel: '感官与博弈状态',
        appliesTo: ['character'],
        control: 'card_ref',
        targetCardTypes: ['character'],
        multiRef: true,
        promptTier: 'core',
      },
    ],
  }),
]);

export interface CardPresetFilterOptions {
  /** 是否已解锁成人轨道（`adult_native_r18` 或 `dual_track_hybrid`）；默认 `false` 严格隐藏第 12 套 R18 包。 */
  allowAdult?: boolean;
}

export function listBuiltinCardPresetPacks(
  options?: CardPresetFilterOptions,
): readonly BuiltinCardPresetPack[] {
  const allowAdult = Boolean(options?.allowAdult);
  if (allowAdult) return BUILTIN_CARD_PRESET_PACKS;
  return BUILTIN_CARD_PRESET_PACKS.filter((pack) => !pack.adultOnly);
}

export function getBuiltinCardPresetPack(
  presetId: string,
  options?: CardPresetFilterOptions,
): BuiltinCardPresetPack | undefined {
  const allowAdult = Boolean(options?.allowAdult);
  const found = BUILTIN_CARD_PRESET_PACKS.find((pack) => pack.id === presetId);
  if (!found) return undefined;
  if (found.adultOnly && !allowAdult) return undefined;
  return found;
}

// ── Bounded Actions & Pure Projector (`card_schema_update`) ──

const customFieldPatchSchema = z.object({
  label: z.string().min(1).optional(),
  groupLabel: z.string().min(1).nullish(),
  description: z.string().nullish(),
  appliesTo: z.array(z.string().min(1)).min(1).optional(),
  control: customFieldControlSchema.optional(),
  options: z.array(z.string().min(1)).optional(),
  min: z.number().finite().nullish(),
  max: z.number().finite().nullish(),
  unit: z.string().nullish(),
  targetCardTypes: z.array(z.string().min(1)).optional(),
  multiRef: z.boolean().optional(),
  promptTier: customFieldPromptTierSchema.optional(),
  lockPolicy: customFieldLockPolicySchema.optional(),
  secretScope: customFieldSecretScopeSchema.optional(),
  adultOnly: z.boolean().optional(),
});

const customCategoryPatchSchema = z.object({
  label: z.string().min(1).optional(),
  icon: z.string().min(1).nullish(),
  baseType: assetCardTypeSchema.optional(),
  defaultTier: z.enum(['core', 'micro']).nullish(),
  hideBuiltInGroups: z.array(z.string().min(1)).optional(),
  description: z.string().nullish(),
  adultOnly: z.boolean().optional(),
});

export const cardSchemaActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('apply_preset'), presetId: z.string().min(1) }),
  z.object({ op: z.literal('upsert_category'), category: customCategoryDefSchema }),
  z.object({ op: z.literal('add_category'), category: customCategoryDefSchema }),
  z.object({
    op: z.literal('update_category'),
    categoryId: z.string().min(1),
    patch: customCategoryPatchSchema,
  }),
  z.object({ op: z.literal('remove_category'), categoryId: z.string().min(1) }),
  z.object({ op: z.literal('upsert_field'), field: customFieldDefSchema }),
  z.object({ op: z.literal('add_field'), field: customFieldDefSchema }),
  z.object({
    op: z.literal('update_field'),
    key: z.string().min(1),
    patch: customFieldPatchSchema,
  }),
  z.object({ op: z.literal('remove_field'), key: z.string().min(1) }),
]);
export type CardSchemaAction = z.infer<typeof cardSchemaActionSchema>;
export type CardSchemaActionInput = z.input<typeof cardSchemaActionSchema>;

export interface ApplyCardSchemaActionsOptions {
  /** 是否允许挂载 `adultOnly: true` 预设与字段；默认 `false` 硬拒绝第 12 套 R18 拓展包。 */
  allowAdult?: boolean;
  now?: string;
}

export function applyCardSchemaActions(
  current: CardSchemaSpec | null | undefined,
  actions: readonly CardSchemaActionInput[],
  options?: ApplyCardSchemaActionsOptions,
): CardSchemaSpec {
  const allowAdult = Boolean(options?.allowAdult);
  const base = cardSchemaSpecSchema.parse(current ?? {});
  const appliedPresetIds = [...base.appliedPresetIds];
  let customCategories = [...base.customCategories];
  let customFields = [...base.customFields];

  const upsertCategory = (cat: CustomCategoryDef) => {
    if (cat.adultOnly && !allowAdult) {
      throw new Error(`CARD_SCHEMA_ADULT_LOCKED: category "${cat.id}" requires adult track unlock`);
    }
    const idx = customCategories.findIndex((c) => c.id === cat.id);
    if (idx >= 0) customCategories[idx] = cat;
    else customCategories.push(cat);
  };

  const upsertField = (field: CustomFieldDef) => {
    if (field.adultOnly && !allowAdult) {
      throw new Error(`CARD_SCHEMA_ADULT_LOCKED: field "${field.key}" requires adult track unlock`);
    }
    const idx = customFields.findIndex((f) => f.key === field.key);
    if (idx >= 0) customFields[idx] = field;
    else customFields.push(field);
  };

  for (const rawAction of actions) {
    const action = cardSchemaActionSchema.parse(rawAction);
    switch (action.op) {
      case 'apply_preset': {
        const rawPack = BUILTIN_CARD_PRESET_PACKS.find((p) => p.id === action.presetId);
        if (!rawPack) {
          throw new Error(`CARD_PRESET_NOT_FOUND: unknown preset "${action.presetId}"`);
        }
        if (rawPack.adultOnly && !allowAdult) {
          throw new Error(
            `CARD_PRESET_ADULT_LOCKED: preset "${action.presetId}" requires adult_native_r18 or dual_track_hybrid`,
          );
        }
        if (!appliedPresetIds.includes(rawPack.id)) {
          appliedPresetIds.push(rawPack.id);
        }
        for (const cat of rawPack.customCategories) upsertCategory(cat);
        for (const fld of rawPack.customFields) upsertField(fld);
        break;
      }
      case 'upsert_category': {
        upsertCategory(action.category);
        break;
      }
      case 'add_category': {
        if (action.category.adultOnly && !allowAdult) {
          throw new Error(
            `CARD_SCHEMA_ADULT_LOCKED: category "${action.category.id}" requires adult track unlock`,
          );
        }
        if (!customCategories.some((c) => c.id === action.category.id)) {
          customCategories.push(action.category);
        }
        break;
      }
      case 'update_category': {
        const targetId = normalizeCardCategoryId(action.categoryId);
        const idx = customCategories.findIndex((c) => normalizeCardCategoryId(c.id) === targetId);
        if (idx >= 0) {
          const merged: Record<string, unknown> = { ...customCategories[idx] };
          for (const [k, v] of Object.entries(action.patch)) {
            if (v === null) delete merged[k];
            else if (v !== undefined) merged[k] = v;
          }
          const parsed = customCategoryDefSchema.parse(merged);
          if (parsed.adultOnly && !allowAdult) {
            throw new Error(
              `CARD_SCHEMA_ADULT_LOCKED: category "${parsed.id}" requires adult track unlock`,
            );
          }
          customCategories[idx] = parsed;
        }
        break;
      }
      case 'remove_category': {
        const targetId = normalizeCardCategoryId(action.categoryId);
        customCategories = customCategories.filter(
          (c) => normalizeCardCategoryId(c.id) !== targetId,
        );
        break;
      }
      case 'upsert_field': {
        upsertField(action.field);
        break;
      }
      case 'add_field': {
        if (action.field.adultOnly && !allowAdult) {
          throw new Error(
            `CARD_SCHEMA_ADULT_LOCKED: field "${action.field.key}" requires adult track unlock`,
          );
        }
        if (!customFields.some((f) => f.key === action.field.key)) {
          customFields.push(action.field);
        }
        break;
      }
      case 'update_field': {
        const idx = customFields.findIndex((f) => f.key === action.key);
        if (idx >= 0) {
          const merged: Record<string, unknown> = { ...customFields[idx] };
          for (const [k, v] of Object.entries(action.patch)) {
            if (v === null) delete merged[k];
            else if (v !== undefined) merged[k] = v;
          }
          const parsed = customFieldDefSchema.parse(merged);
          if (parsed.adultOnly && !allowAdult) {
            throw new Error(
              `CARD_SCHEMA_ADULT_LOCKED: field "${parsed.key}" requires adult track unlock`,
            );
          }
          customFields[idx] = parsed;
        }
        break;
      }
      case 'remove_field': {
        customFields = customFields.filter((f) => f.key !== action.key);
        break;
      }
    }
  }

  return cardSchemaSpecSchema.parse({
    schemaVersion: base.schemaVersion,
    appliedPresetIds,
    customCategories,
    customFields,
    ...(options?.now !== undefined
      ? { updatedAt: options.now }
      : base.updatedAt !== undefined
        ? { updatedAt: base.updatedAt }
        : {}),
  });
}
