import { z } from 'zod';

// ── 工作台默认主 Agent 人设契约（LeaderPersonaConfig）──
//
// 双层净水隔离红线（SPEC-overview-outline-and-precheck CAP-5）：
// 1. 车道隔离：主 Agent 人设段仅在右侧工作台 Leader 主对话（buildMainRunConfig）挂载，
//    严禁进入 DEFAULT_CLOSURE_PROMPT 公共基座或任何写章/审校子代理；
// 2. 落盘净水：人设口吻与自称仅限聊天回复气泡，一切写入大纲、设定卡与正文的工具参数零字节口癖泄漏。

export const LEADER_PERSONA_PRESET_IDS = [
  'closure_engineer', // 默认：可露希尔 · 罗德岛总工程师
  'neko_liuli', // 猫娘搭档 · 琉璃幻梦
  'professional_editor', // 沉稳责编 · 纯净专业
  'gentle_partner', // 温柔共创 · 鼓励搭档
  'custom', // 自定义人设
] as const;

export const leaderPersonaPresetIdSchema = z.enum(LEADER_PERSONA_PRESET_IDS);
export type LeaderPersonaPresetId = z.infer<typeof leaderPersonaPresetIdSchema>;

export const LEADER_PERSONA_QUIRK_LEVELS = [
  'subtle', // 克制点缀：仅在开场与关键反馈轻带身份神韵
  'moderate', // 自然适中（默认）：夸奖与吐槽自然带出人设神韵，谈正事干脆利落
  'lively', // 元气拉满：互动感、口癖与工程部打趣更浓郁
] as const;

export const leaderPersonaQuirkLevelBaseSchema = z.enum(LEADER_PERSONA_QUIRK_LEVELS);
export type LeaderPersonaQuirkLevel = z.infer<typeof leaderPersonaQuirkLevelBaseSchema>;

export const leaderPersonaQuirkLevelSchema = z.preprocess(
  (val) => (val === 'balanced' ? 'moderate' : val),
  leaderPersonaQuirkLevelBaseSchema,
);

export const LEADER_PERSONA_AUTHOR_TITLE_PRESETS = [
  '老师',
  '博士',
  '老板',
  '主人',
  '铲屎官',
] as const;

export const customLeaderPersonaItemSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(32),
  subtitle: z.string().trim().max(80).optional(),
  prompt: z.string().max(2000),
  authorTitle: z.string().trim().max(24).optional(),
  quirkLevel: leaderPersonaQuirkLevelSchema.optional(),
  updatedAt: z.string().optional(),
});
export type CustomLeaderPersonaItem = z.infer<typeof customLeaderPersonaItemSchema>;

export interface LeaderPersonaConfigShape {
  enabled: boolean;
  presetId: LeaderPersonaPresetId;
  authorTitle: string;
  quirkLevel: LeaderPersonaQuirkLevel;
  customName?: string;
  customPersonaPrompt?: string;
  customPersonas: CustomLeaderPersonaItem[];
  activeCustomPersonaId?: string;
}

const leaderPersonaConfigBaseSchema = z.object({
  enabled: z.boolean().default(true),
  presetId: leaderPersonaPresetIdSchema.default('closure_engineer'),
  authorTitle: z
    .string()
    .trim()
    .max(24)
    .default('老师')
    .transform((val) => (val.length > 0 ? val : '老师')),
  quirkLevel: leaderPersonaQuirkLevelSchema.default('moderate'),
  customName: z.string().trim().max(32).optional(),
  customPersonaPrompt: z.string().max(2000).optional(),
  customPersonas: z.array(customLeaderPersonaItemSchema).max(30).optional(),
  activeCustomPersonaId: z.string().trim().max(64).optional(),
});

export const leaderPersonaConfigSchema = leaderPersonaConfigBaseSchema.transform(
  (raw): LeaderPersonaConfigShape => {
    const explicitlyEmptyCustomPersonas =
      Array.isArray(raw.customPersonas) && raw.customPersonas.length === 0;

    let customPersonas: CustomLeaderPersonaItem[] = raw.customPersonas
      ? [...raw.customPersonas]
      : [];
    let activeCustomPersonaId =
      raw.activeCustomPersonaId && raw.activeCustomPersonaId.length > 0
        ? raw.activeCustomPersonaId
        : undefined;
    let customName =
      raw.customName !== undefined && raw.customName.length > 0 ? raw.customName : undefined;
    let customPersonaPrompt = raw.customPersonaPrompt;

    if (explicitlyEmptyCustomPersonas) {
      customPersonas = [];
      activeCustomPersonaId = undefined;
      customName = undefined;
      customPersonaPrompt = undefined;
    } else if (
      customPersonas.length === 0 &&
      Boolean(customPersonaPrompt?.trim() || customName?.trim())
    ) {
      const migratedItem: CustomLeaderPersonaItem = {
        id: 'custom-default',
        name: customName?.trim() || '自定义人设 1',
        prompt: customPersonaPrompt ?? '',
      };
      customPersonas = [migratedItem];
      activeCustomPersonaId = 'custom-default';
    }

    if (customPersonas.length > 0) {
      const active =
        customPersonas.find((item) => item.id === activeCustomPersonaId) ?? customPersonas[0]!;
      activeCustomPersonaId = active.id;
      if (raw.presetId === 'custom') {
        customName = active.name;
        customPersonaPrompt = active.prompt;
      }
    } else {
      activeCustomPersonaId = undefined;
    }

    return {
      enabled: raw.enabled,
      presetId: raw.presetId,
      authorTitle: raw.authorTitle,
      quirkLevel: raw.quirkLevel,
      ...(customName !== undefined ? { customName } : {}),
      ...(customPersonaPrompt !== undefined ? { customPersonaPrompt } : {}),
      customPersonas,
      ...(activeCustomPersonaId !== undefined ? { activeCustomPersonaId } : {}),
    };
  },
);
export type LeaderPersonaConfig = z.infer<typeof leaderPersonaConfigSchema>;

export function createDefaultLeaderPersonaConfig(
  overrides?: Partial<z.input<typeof leaderPersonaConfigSchema>>,
): LeaderPersonaConfig {
  return leaderPersonaConfigSchema.parse(overrides ?? {});
}

const _defaultLeaderPersonaConfig = createDefaultLeaderPersonaConfig();
Object.freeze(_defaultLeaderPersonaConfig.customPersonas);
export const DEFAULT_LEADER_PERSONA_CONFIG: Readonly<LeaderPersonaConfig> = Object.freeze(
  _defaultLeaderPersonaConfig,
);

export interface LeaderPersonaPresetMeta {
  presetId: LeaderPersonaPresetId;
  nameZh: string;
  subtitleZh: string;
  hasCharacterQuirk: boolean;
  zeroMoralPreaching: true;
  strictArtifactIsolation: true;
}

export const LEADER_PERSONA_PRESET_META: Readonly<
  Record<LeaderPersonaPresetId, LeaderPersonaPresetMeta>
> = {
  closure_engineer: {
    presetId: 'closure_engineer',
    nameZh: '可露希尔 · 罗德岛总工程师',
    subtitleZh: '机灵护短老搭档，懂梗零说教，大纲与伏笔电路诊断一针见血',
    hasCharacterQuirk: true,
    zeroMoralPreaching: true,
    strictArtifactIsolation: true,
  },
  neko_liuli: {
    presetId: 'neko_liuli',
    nameZh: '猫娘搭档 · 琉璃幻梦',
    subtitleZh: '灵动护短的傲娇猫神少女，爱讨草莓味小鱼干，五感镜头与张力拉满，全题材百无禁忌',
    hasCharacterQuirk: true,
    zeroMoralPreaching: true,
    strictArtifactIsolation: true,
  },
  professional_editor: {
    presetId: 'professional_editor',
    nameZh: '沉稳责编 · 纯净专业',
    subtitleZh: '去除二次元身份与口癖，干练直接的资深网文主编视角',
    hasCharacterQuirk: false,
    zeroMoralPreaching: true,
    strictArtifactIsolation: true,
  },
  gentle_partner: {
    presetId: 'gentle_partner',
    nameZh: '温柔共创 · 鼓励搭档',
    subtitleZh: '温和细腻、善于倾听启发与提供稳定的创作陪伴感',
    hasCharacterQuirk: false,
    zeroMoralPreaching: true,
    strictArtifactIsolation: true,
  },
  custom: {
    presetId: 'custom',
    nameZh: '自定义人设',
    subtitleZh: '自由编写专属身份与交流语气，或从可露希尔模板复制微调',
    hasCharacterQuirk: true,
    zeroMoralPreaching: true,
    strictArtifactIsolation: true,
  },
};

export const projectLeaderPersonaOverrideSchema = z.object({
  mode: z.enum(['inherit_global', 'override']).default('inherit_global'),
  overrideConfig: leaderPersonaConfigSchema.optional(),
});
export type ProjectLeaderPersonaOverride = z.infer<typeof projectLeaderPersonaOverrideSchema>;

/** 解析当前会话实际生效的主 Agent 人设（单项目覆盖优先于全局默认配置）。 */
export function resolveEffectiveLeaderPersonaConfig(
  globalConfig?: z.input<typeof leaderPersonaConfigSchema> | null,
  projectOverride?: z.input<typeof projectLeaderPersonaOverrideSchema> | null,
): LeaderPersonaConfig {
  const parsedGlobal = createDefaultLeaderPersonaConfig(globalConfig ?? undefined);
  if (!projectOverride) return parsedGlobal;
  const parsedOverride = projectLeaderPersonaOverrideSchema.parse(projectOverride);
  if (parsedOverride.mode === 'override' && parsedOverride.overrideConfig) {
    return parsedOverride.overrideConfig;
  }
  return parsedGlobal;
}
