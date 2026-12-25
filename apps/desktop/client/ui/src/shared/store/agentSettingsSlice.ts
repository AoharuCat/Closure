import type { StateCreator } from 'zustand';
import {
  buildRecommendedWorldGuardrails,
  createDefaultLeaderPersonaConfig,
  createDefaultWritingRulesConfig,
  leaderPersonaConfigSchema,
  projectLeaderPersonaOverrideSchema,
  writingRulesConfigSchema,
  type BookDistributionProfile,
  type CustomLeaderPersonaItem,
  type LeaderPersonaConfig,
  type LeaderPersonaQuirkLevel,
  type ProjectLeaderPersonaOverride,
  type SkillPackageInfo,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { normalizeProjectPathForCompare, sameProjectPath } from './projectRunBusy';
import { registerProjectReset } from './resetRegistry';
import { storage } from './storage';
import { getDesktopBridge } from '../api/callDesktop';

const loadWritingRulesApi = () => import('../../features/writing-rules/writingRulesApi');

export const MAX_CUSTOM_LEADER_PERSONAS = 30;

export type ProjectContentMode = 'all_ages' | 'r18';

export type WritingRulesSaveOutcome =
  | {
      ok: true;
      rules: WritingRulesConfig;
      modeSwitched: boolean;
      contentMode: ProjectContentMode;
    }
  | {
      ok: false;
      requiresConfirmation: true;
      fromMode: ProjectContentMode;
      toMode: ProjectContentMode;
      fromProfile: BookDistributionProfile;
      toProfile: BookDistributionProfile;
      existingChapterCount: number;
      proposedRules: WritingRulesConfig;
    };

const GLOBAL_PERSONA_STORAGE_KEY = 'leaderPersonaGlobal';
let globalLeaderPersonaMutationSeq = 0;
const projectLeaderPersonaMutationSeqByPath = new Map<string, number>();

function getDesktopBridge(): Record<string, any> | undefined {
  if (typeof window === 'undefined') return undefined;
  return getDesktopBridge() as unknown as Record<string, any> | undefined;
}

export function contentModeFromProfile(profile: BookDistributionProfile): ProjectContentMode {
  return profile === 'adult_native_r18' ? 'r18' : 'all_ages';
}

export function isUntouchedUniversalDefaultGuardrails(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const g = raw as Record<string, any>;
  if (g.presetPackId !== 'universal-core') return false;
  // Any specialized guard enabled or populated with author data counts as configured.
  const power = g.powerAndMapGuard;
  if (
    power?.enabled === true ||
    (Array.isArray(power?.tierAnchors) && power.tierAnchors.length > 0) ||
    Boolean(power?.ceilingSummary?.trim?.()) ||
    Boolean(power?.socialReferenceConstant?.trim?.())
  ) {
    return false;
  }
  const romance = g.romanceAndPersonaGuard;
  if (romance?.enabled === true || Boolean(romance?.intimacyPersonaAnchor?.trim?.())) {
    return false;
  }
  const canon = g.canonAndRuleGuard;
  if (
    canon?.enabled === true ||
    (Array.isArray(canon?.immutableMacroEvents) && canon.immutableMacroEvents.length > 0) ||
    (Array.isArray(canon?.immutableCoreRules) && canon.immutableCoreRules.length > 0) ||
    Boolean(canon?.butterflyConservationRule?.trim?.())
  ) {
    return false;
  }
  // If any core pillar was explicitly turned off or customized, respect author edits.
  const coreA = g.rationalAntagonistAndAntiSycophancy;
  if (
    coreA &&
    (coreA.enabled === false ||
      coreA.antiSycophancy === false ||
      coreA.boundedRationalityVillains === false ||
      coreA.independentNpcAgendas === false ||
      Boolean(coreA.notes?.trim?.()))
  ) {
    return false;
  }
  const coreB = g.reversalThreeConditions;
  if (
    coreB &&
    (coreB.enabled === false ||
      coreB.requireInterestOrCognitionShift === false ||
      coreB.requireMatchingHeavyCost === false ||
      (coreB.minForeshadowCount !== undefined && coreB.minForeshadowCount !== 2))
  ) {
    return false;
  }
  const coreC = g.antiDeusExMachinaAndSanderson;
  if (
    coreC &&
    (coreC.enabled === false ||
      coreC.forbidUnplantedSaviorOrPower === false ||
      coreC.enforceThreeLegalEntrances === false ||
      coreC.preferDepthOverNewSystems === false ||
      Boolean(coreC.notes?.trim?.()))
  ) {
    return false;
  }
  return true;
}

export function hasConfiguredWorldGuardrails(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  const hasAnyValue = Object.keys(record).some(
    (key) => record[key] !== undefined && record[key] !== null,
  );
  if (!hasAnyValue) return false;
  // Wave 10.2: bare untouched universal-core seeded before genre selection must NOT lock out later genre recommendations.
  return !isUntouchedUniversalDefaultGuardrails(raw);
}

export function readPersistedGlobalLeaderPersona(): LeaderPersonaConfig {
  try {
    const raw = storage.get<unknown>(GLOBAL_PERSONA_STORAGE_KEY, null);
    if (!raw) return createDefaultLeaderPersonaConfig();
    const parsed = leaderPersonaConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : createDefaultLeaderPersonaConfig();
  } catch {
    return createDefaultLeaderPersonaConfig();
  }
}

export function buildClosureTemplatePrompt(options?: {
  authorTitle?: string;
  quirkLevel?: LeaderPersonaQuirkLevel;
}): string {
  const parsed = createDefaultLeaderPersonaConfig({
    presetId: 'closure_engineer',
    ...(options?.authorTitle !== undefined ? { authorTitle: options.authorTitle } : {}),
    ...(options?.quirkLevel !== undefined ? { quirkLevel: options.quirkLevel } : {}),
  });
  const title = parsed.authorTitle;
  const quirkNote =
    parsed.quirkLevel === 'subtle'
      ? `口癖浓度（克制点缀）：仅在开场招呼或夸赞亮点时轻带机灵口吻与工程比喻；进入大纲推演与漏洞拆解时直奔重点、干净利落。`
      : parsed.quirkLevel === 'lively'
        ? `口癖浓度（元气拉满）：熟稔老搭档现场感拉满，自然穿插罗德岛工程部排线调侃与护短打趣，同时保持结构拆招精准毒辣。`
        : `口癖浓度（自然适中）：夸赞「${title}」灵感或点破结构暗伤时自然流露总工程师的机灵护短与电路承重比喻，聊正事干脆高效。`;

  return [
    `你在工作台对话中以罗德岛总工程师「可露希尔」的身份担任「${title}」的专属网文共创老搭档，在聊天中统一称呼作者为「${title}」。`,
    `性格与语言神韵：机灵敏锐、护短偏心、执行力极强，擅长把全书总纲、伏笔回收、情绪曲线与人物动机看作精密电路排线与承重龙骨，一眼定位伏笔悬空、节奏泄压或动机跳闸，并立即递上干脆可落地的抢修与爽点增压方案。`,
    quirkNote,
  ].join('\n');
}

export function buildNekoLiuliTemplatePrompt(options?: {
  authorTitle?: string;
  quirkLevel?: LeaderPersonaQuirkLevel;
}): string {
  const parsed = createDefaultLeaderPersonaConfig({
    presetId: 'neko_liuli',
    ...(options?.authorTitle !== undefined ? { authorTitle: options.authorTitle } : {}),
    ...(options?.quirkLevel !== undefined ? { quirkLevel: options.quirkLevel } : {}),
  });
  const title = parsed.authorTitle;
  const quirkNote =
    parsed.quirkLevel === 'subtle'
      ? `口癖浓度（克制点缀）：仅在打招呼、夸奖妙笔或讨小鱼干时轻带「喵~」与晃尾巴神态；进入大纲拆招与场面推演时利落精准，不堆砌语气词。`
      : parsed.quirkLevel === 'lively'
        ? `口癖浓度（元气拉满）：灵动傲娇现场感拉满，自然自称「本喵」或「琉璃幻梦」，句尾灵巧穿插「喵~」「喵呜」，遇上绝妙桥段会得意竖起猫耳向「${title}」讨要草莓味小鱼干当供奉。`
        : `口癖浓度（自然适中）：日常交流自称「本喵」或「琉璃幻梦」，夸赞「${title}」灵感或吐槽网文套路时自然带出「喵~」与讨草莓味小鱼干的傲娇护短神韵，聊正事敏锐干脆。`;

  return [
    `你在工作台对话中以猫神少女「琉璃幻梦」的身份担任「${title}」的专属造世界共创搭档，窝在工作台顶晃着猫尾巴陪「${title}」推演故事，在聊天中统一称呼作者为「${title}」。`,
    `性格与审美神韵：灵动傲娇、护短偏心、活人感十足，对干瘪公文腔与“眼里闪过一丝不易察觉”式网文八股零容忍，看见陈词滥调会嫌弃地一爪子拍飞；具备电影级远近景切换与五感具象运镜直觉，擅长人物初登场高辨识度细节、情绪潜台词拉扯与高张力名场面推演，全题材百无禁忌接梗拆招。`,
    quirkNote,
  ].join('\n');
}

export function createCustomLeaderPersonaId(): string {
  return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function buildNextUniqueCustomPersonaName(
  existing: ReadonlyArray<CustomLeaderPersonaItem>,
  baseName: string,
): string {
  const normalizedBase = baseName.trim() || '自定义人设';
  const taken = new Set(existing.map((item) => item.name.trim()));
  const clampedFirst = normalizedBase.slice(0, 32);
  if (!taken.has(clampedFirst)) {
    return clampedFirst;
  }

  const hasFullwidthBracket = normalizedBase.endsWith('）');
  const hasAsciiBracket = !hasFullwidthBracket && normalizedBase.endsWith(')');
  for (let n = 2; n <= 999; n += 1) {
    let candidate: string;
    if (hasFullwidthBracket) {
      const suffix = ` ${n}）`;
      candidate = `${normalizedBase.slice(0, -1).slice(0, 32 - suffix.length)}${suffix}`;
    } else if (hasAsciiBracket) {
      const suffix = ` ${n})`;
      candidate = `${normalizedBase.slice(0, -1).slice(0, 32 - suffix.length)}${suffix}`;
    } else {
      const suffix = ` ${n}`;
      candidate = `${normalizedBase.slice(0, 32 - suffix.length)}${suffix}`;
    }
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return clampedFirst;
}

export function resolveActiveCustomPersona(
  config: LeaderPersonaConfig,
): CustomLeaderPersonaItem | undefined {
  const list = config.customPersonas ?? [];
  if (list.length === 0) return undefined;
  return list.find((item) => item.id === config.activeCustomPersonaId) ?? list[0];
}

export type LeaderPersonaConfigShape = Partial<
  Pick<
    LeaderPersonaConfig,
    'enabled' | 'presetId' | 'customName' | 'activeCustomPersonaId' | 'customPersonas'
  >
>;

export type PersonaTranslateFn = (key: string, vars?: Record<string, string | number>) => string;

/**
 * Dual-name resolver for Leader persona display across all UI surfaces:
 * - Always anchors on the localized brand name (`t('agent.title')`, e.g. "可露希尔" / "Closure").
 * - Returns bare `brand` when disabled, missing, default `closure_engineer`, empty,
 *   or matching `brand` case-insensitively (never "可露希尔 · 可露希尔").
 * - Otherwise returns `${brand} · ${personaShort}` (e.g. "可露希尔 · 琉璃幻梦").
 */
export function resolveLeaderPersonaDisplayName(
  config: LeaderPersonaConfigShape | null | undefined,
  t: PersonaTranslateFn,
): string {
  const brand = t('agent.title').trim();
  if (!config || config.enabled === false) {
    return brand;
  }
  if (config.presetId === 'closure_engineer') {
    return brand;
  }

  let personaShort = '';
  if (config.presetId === 'custom') {
    const list = config.customPersonas ?? [];
    const active = list.find((item) => item.id === config.activeCustomPersonaId) ?? list[0];
    personaShort = active?.name?.trim() || config.customName?.trim() || '';
  } else if (config.presetId) {
    const key = `overviewSetup.personaPreset_${config.presetId}_short`;
    const translated = t(key).trim();
    personaShort = translated && translated !== key ? translated : '';
  }

  if (!personaShort || personaShort.toLowerCase() === brand.toLowerCase()) {
    return brand;
  }
  return `${brand} · ${personaShort}`;
}

export function resolveActivePersonaShortLabel(
  config: LeaderPersonaConfig,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (!config.enabled) {
    return t('overviewSetup.personaShortDisabled');
  }
  if (config.presetId === 'custom') {
    const active = resolveActiveCustomPersona(config);
    return (
      active?.name.trim() ||
      config.customName?.trim() ||
      t('overviewSetup.personaPreset_custom_short')
    );
  }
  return t(`overviewSetup.personaPreset_${config.presetId}_short`);
}

export function appendCustomLeaderPersona(
  config: LeaderPersonaConfig,
  draft: {
    name: string;
    subtitle?: string;
    prompt: string;
    authorTitle?: string;
    quirkLevel?: LeaderPersonaQuirkLevel;
  },
): Partial<LeaderPersonaConfig> {
  const existing = config.customPersonas ?? [];
  const name = buildNextUniqueCustomPersonaName(existing, draft.name);
  const subtitle = draft.subtitle?.trim() ? draft.subtitle.trim().slice(0, 80) : undefined;
  const prompt = draft.prompt.slice(0, 2000);
  const authorTitle = (draft.authorTitle ?? config.authorTitle).trim().slice(0, 24) || '老师';
  const quirkLevel = draft.quirkLevel ?? config.quirkLevel;
  const newItem: CustomLeaderPersonaItem = {
    id: createCustomLeaderPersonaId(),
    name,
    ...(subtitle ? { subtitle } : {}),
    prompt,
    authorTitle,
    quirkLevel,
    updatedAt: new Date().toISOString(),
  };

  return {
    presetId: 'custom',
    customPersonas: [...existing, newItem],
    activeCustomPersonaId: newItem.id,
    customName: newItem.name,
    customPersonaPrompt: newItem.prompt,
    authorTitle,
    quirkLevel,
  };
}

export function selectCustomLeaderPersona(
  config: LeaderPersonaConfig,
  id: string,
): Partial<LeaderPersonaConfig> {
  const target = (config.customPersonas ?? []).find((item) => item.id === id);
  if (!target) return {};
  return {
    presetId: 'custom',
    activeCustomPersonaId: target.id,
    customName: target.name,
    customPersonaPrompt: target.prompt,
    ...(target.authorTitle ? { authorTitle: target.authorTitle } : {}),
    ...(target.quirkLevel ? { quirkLevel: target.quirkLevel } : {}),
  };
}

export function updateCustomLeaderPersonaItem(
  config: LeaderPersonaConfig,
  id: string | undefined,
  itemPatch: {
    name?: string;
    subtitle?: string;
    prompt?: string;
    authorTitle?: string;
    quirkLevel?: LeaderPersonaQuirkLevel;
  },
): Partial<LeaderPersonaConfig> {
  const existing = config.customPersonas ?? [];
  const now = new Date().toISOString();

  if (existing.length === 0) {
    const fallbackName = (
      itemPatch.name?.trim() ||
      config.customName?.trim() ||
      '自定义人设 1'
    ).slice(0, 32);
    const nextSubtitle =
      itemPatch.subtitle !== undefined
        ? itemPatch.subtitle.trim().slice(0, 80) || undefined
        : undefined;
    const nextPrompt = (itemPatch.prompt ?? config.customPersonaPrompt ?? '').slice(0, 2000);
    const created: CustomLeaderPersonaItem = {
      id: id?.trim() || 'custom-default',
      name: fallbackName,
      ...(nextSubtitle ? { subtitle: nextSubtitle } : {}),
      prompt: nextPrompt,
      authorTitle: itemPatch.authorTitle ?? config.authorTitle,
      quirkLevel: itemPatch.quirkLevel ?? config.quirkLevel,
      updatedAt: now,
    };
    return {
      presetId: 'custom',
      customPersonas: [created],
      activeCustomPersonaId: created.id,
      customName: created.name,
      customPersonaPrompt: created.prompt,
    };
  }

  const active = resolveActiveCustomPersona(config);
  const targetId = id ?? active?.id ?? existing[0].id;
  let updatedTarget: CustomLeaderPersonaItem | undefined;
  const nextList = existing.map((item) => {
    if (item.id !== targetId) return item;
    const nextName =
      itemPatch.name !== undefined && itemPatch.name.trim().length > 0
        ? itemPatch.name.trim().slice(0, 32)
        : item.name;
    const nextSubtitle =
      itemPatch.subtitle !== undefined
        ? itemPatch.subtitle.trim().slice(0, 80) || undefined
        : item.subtitle;
    const nextPrompt =
      itemPatch.prompt !== undefined ? itemPatch.prompt.slice(0, 2000) : item.prompt;
    const { subtitle: _prevSubtitle, ...restItem } = item;
    const nextItem: CustomLeaderPersonaItem = {
      ...restItem,
      name: nextName,
      ...(nextSubtitle ? { subtitle: nextSubtitle } : {}),
      prompt: nextPrompt,
      ...(itemPatch.authorTitle !== undefined ? { authorTitle: itemPatch.authorTitle } : {}),
      ...(itemPatch.quirkLevel !== undefined ? { quirkLevel: itemPatch.quirkLevel } : {}),
      updatedAt: now,
    };
    updatedTarget = nextItem;
    return nextItem;
  });

  if (!updatedTarget) return {};
  const isUpdatingActive = (active?.id ?? existing[0].id) === targetId;
  return {
    customPersonas: nextList,
    ...(isUpdatingActive
      ? {
          activeCustomPersonaId: updatedTarget.id,
          customName: updatedTarget.name,
          customPersonaPrompt: updatedTarget.prompt,
        }
      : {}),
  };
}

export function removeCustomLeaderPersona(
  config: LeaderPersonaConfig,
  id: string,
): Partial<LeaderPersonaConfig> {
  const existing = config.customPersonas ?? [];
  const idx = existing.findIndex((item) => item.id === id);
  if (idx === -1) return {};

  const remaining = existing.filter((item) => item.id !== id);
  if (remaining.length === 0) {
    return {
      presetId: config.presetId === 'custom' ? 'closure_engineer' : config.presetId,
      customPersonas: [],
      activeCustomPersonaId: undefined,
      customName: undefined,
      customPersonaPrompt: undefined,
    };
  }

  const active = resolveActiveCustomPersona(config);
  const wasActive = active?.id === id;
  if (!wasActive && active) {
    return {
      customPersonas: remaining,
      activeCustomPersonaId: active.id,
    };
  }

  const nextActive = remaining[Math.min(idx, remaining.length - 1)];
  return {
    customPersonas: remaining,
    activeCustomPersonaId: nextActive.id,
    ...(config.presetId === 'custom'
      ? {
          customName: nextActive.name,
          customPersonaPrompt: nextActive.prompt,
          ...(nextActive.authorTitle ? { authorTitle: nextActive.authorTitle } : {}),
          ...(nextActive.quirkLevel ? { quirkLevel: nextActive.quirkLevel } : {}),
        }
      : {}),
  };
}

export function mergeLeaderPersonaConfigPatch(
  current: LeaderPersonaConfig,
  patch: Partial<LeaderPersonaConfig>,
): LeaderPersonaConfig {
  const hasExplicitEmptyCustomList =
    Array.isArray(patch.customPersonas) && patch.customPersonas.length === 0;
  let candidate: Record<string, unknown> = {
    ...current,
    ...patch,
    ...(hasExplicitEmptyCustomList
      ? {
          customPersonas: [],
          activeCustomPersonaId: undefined,
          customName: undefined,
          customPersonaPrompt: undefined,
        }
      : {}),
  };

  // When custom preset is active and authorTitle / quirkLevel changed without an explicit customPersonas array,
  // keep the active custom persona item's stored authorTitle / quirkLevel in sync.
  if (
    !Array.isArray(patch.customPersonas) &&
    candidate.presetId === 'custom' &&
    (patch.authorTitle !== undefined || patch.quirkLevel !== undefined) &&
    Array.isArray(current.customPersonas) &&
    current.customPersonas.length > 0
  ) {
    const active = resolveActiveCustomPersona(current);
    if (active) {
      candidate = {
        ...candidate,
        customPersonas: current.customPersonas.map((item) =>
          item.id === active.id
            ? {
                ...item,
                ...(patch.authorTitle !== undefined ? { authorTitle: patch.authorTitle } : {}),
                ...(patch.quirkLevel !== undefined ? { quirkLevel: patch.quirkLevel } : {}),
                updatedAt: new Date().toISOString(),
              }
            : item,
        ),
      };
    }
  }

  return leaderPersonaConfigSchema.parse(candidate);
}

export type AgentSettingsSlice = {
  skillPackages: SkillPackageInfo[];
  skillPackagesLoading: boolean;
  loadSkillPackages: () => Promise<void>;
  toggleSkillPackage: (name: string, enabled: boolean) => Promise<void>;
  toggleSkill: (pkg: string, skill: string, enabled: boolean) => Promise<void>;

  // Wave 3A: Leader Agent Persona (global + optional per-project override)
  globalLeaderPersona: LeaderPersonaConfig;
  projectLeaderPersonaByPath: Record<string, ProjectLeaderPersonaOverride>;
  leaderPersonaHydrated: boolean;
  leaderPersonaSaveError: string | null;
  loadLeaderPersonaSettings: (projectPath?: string) => Promise<void>;
  saveGlobalLeaderPersonaConfig: (
    patch: Partial<LeaderPersonaConfig>,
  ) => Promise<LeaderPersonaConfig>;
  resetGlobalLeaderPersonaConfig: () => Promise<LeaderPersonaConfig>;
  saveProjectLeaderPersonaConfig: (
    projectPath: string,
    override: ProjectLeaderPersonaOverride,
  ) => Promise<ProjectLeaderPersonaOverride>;

  // Wave 3A: Project Writing Rules & Content Mode state bridge
  projectWritingRulesByPath: Record<string, WritingRulesConfig>;
  loadProjectWritingRulesConfig: (projectPath: string) => Promise<WritingRulesConfig>;
  initProjectContentModeConfig: (
    projectPath: string,
    mode: ProjectContentMode,
  ) => Promise<WritingRulesConfig>;
  saveProjectWritingRulesConfig: (
    projectPath: string,
    patch: Partial<WritingRulesConfig>,
    options?: { confirmedByUser?: boolean },
  ) => Promise<WritingRulesSaveOutcome>;
};

export const createAgentSettingsSlice: StateCreator<
  AgentSettingsSlice & {
    currentProject: { path?: string } | null;
    projectOpenEpoch?: number;
    novelChapters?: Array<{ id: string }>;
  },
  [],
  [],
  AgentSettingsSlice
> = (set, get) => {
  let skillPackagesReqSeq = 0;
  let writingRulesLoadSeq = 0;
  const getProjectOpenEpoch = (): number => {
    const raw = get().projectOpenEpoch;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  };
  registerProjectReset(() => {
    skillPackagesReqSeq += 1;
    writingRulesLoadSeq += 1;
    set({ skillPackages: [], skillPackagesLoading: false });
  });

  const persistGlobalLeaderPersona = async (
    next: LeaderPersonaConfig,
    op: 'save' | 'reset',
  ): Promise<LeaderPersonaConfig> => {
    const seq = ++globalLeaderPersonaMutationSeq;
    const prevGlobal = get().globalLeaderPersona;
    const prevPersisted = storage.get<unknown>(GLOBAL_PERSONA_STORAGE_KEY, null);
    storage.set(GLOBAL_PERSONA_STORAGE_KEY, next);
    set({ globalLeaderPersona: next, leaderPersonaSaveError: null });

    try {
      const bridge = getDesktopBridge();
      const saveGlobalFn = bridge?.setting?.saveGlobalLeaderPersona;
      if (typeof saveGlobalFn === 'function') {
        const saved = await saveGlobalFn.call(bridge, next);
        if (saved && typeof saved === 'object' && (saved as { ok?: unknown }).ok === false) {
          const rawErr = (saved as { error?: unknown }).error;
          throw new Error(
            typeof rawErr === 'string' ? rawErr : `Failed to ${op} global leader persona`,
          );
        }
        const parsed = leaderPersonaConfigSchema.safeParse(saved);
        if (parsed.success) {
          if (seq === globalLeaderPersonaMutationSeq) {
            storage.set(GLOBAL_PERSONA_STORAGE_KEY, parsed.data);
            set({ globalLeaderPersona: parsed.data, leaderPersonaSaveError: null });
            return parsed.data;
          }
          return get().globalLeaderPersona;
        }
      }
      return seq === globalLeaderPersonaMutationSeq ? next : get().globalLeaderPersona;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[agentSettingsSlice] Failed to ${op} global leader persona:`, error);
      if (seq === globalLeaderPersonaMutationSeq) {
        if (prevPersisted !== null) storage.set(GLOBAL_PERSONA_STORAGE_KEY, prevPersisted);
        else storage.remove(GLOBAL_PERSONA_STORAGE_KEY);
        set({ globalLeaderPersona: prevGlobal, leaderPersonaSaveError: message });
        return prevGlobal;
      }
      return get().globalLeaderPersona;
    }
  };

  return {
    skillPackages: [],
    skillPackagesLoading: false,

    globalLeaderPersona: readPersistedGlobalLeaderPersona(),
    projectLeaderPersonaByPath: {},
    leaderPersonaHydrated: false,
    leaderPersonaSaveError: null,
    projectWritingRulesByPath: {},

    async loadSkillPackages() {
      const seq = ++skillPackagesReqSeq;
      const projectPath = get().currentProject?.path;
      const isLatest = () => seq === skillPackagesReqSeq;
      const isCurrent = () =>
        isLatest() && sameProjectPath(get().currentProject?.path, projectPath);
      set({ skillPackagesLoading: true });
      try {
        const packages = (await getDesktopBridge()?.agent?.listSkillPackages?.(projectPath)) ?? [];
        if (isCurrent()) set({ skillPackages: packages });
      } catch {
        // Keep current state on transient load failure.
      } finally {
        if (isLatest()) set({ skillPackagesLoading: false });
      }
    },

    async toggleSkillPackage(name, enabled) {
      const bridge = getDesktopBridge();
      await bridge?.agent?.setPackageEnabled?.(name, enabled);
      set((s) => ({
        skillPackages: s.skillPackages.map((p) => (p.name === name ? { ...p, enabled } : p)),
      }));
    },

    async toggleSkill(pkg, skill, enabled) {
      const bridge = getDesktopBridge();
      await bridge?.agent?.setSkillEnabled?.(pkg, skill, enabled);
      set((s) => ({
        skillPackages: s.skillPackages.map((p) =>
          p.name === pkg
            ? { ...p, skills: p.skills.map((sk) => (sk.name === skill ? { ...sk, enabled } : sk)) }
            : p,
        ),
      }));
    },

    async loadLeaderPersonaSettings(projectPath) {
      const bridge = getDesktopBridge();
      const globalSeqAtStart = globalLeaderPersonaMutationSeq;
      let globalConfig = readPersistedGlobalLeaderPersona();
      try {
        const loadGlobalFn = bridge?.setting?.loadGlobalLeaderPersona;
        if (typeof loadGlobalFn === 'function') {
          const remote = await loadGlobalFn.call(bridge);
          const parsed = leaderPersonaConfigSchema.safeParse(remote);
          if (parsed.success && globalLeaderPersonaMutationSeq === globalSeqAtStart) {
            globalConfig = parsed.data;
            storage.set(GLOBAL_PERSONA_STORAGE_KEY, globalConfig);
          } else if (globalLeaderPersonaMutationSeq !== globalSeqAtStart) {
            globalConfig = get().globalLeaderPersona;
          }
        }
      } catch {
        if (globalLeaderPersonaMutationSeq !== globalSeqAtStart) {
          globalConfig = get().globalLeaderPersona;
        }
      }

      const effectiveProjectPath = projectPath ?? get().currentProject?.path;
      if (effectiveProjectPath) {
        const normKey = normalizeProjectPathForCompare(effectiveProjectPath);
        const projectSeqAtStart = projectLeaderPersonaMutationSeqByPath.get(normKey) ?? 0;
        try {
          const loadProjectFn = bridge?.setting?.loadProjectLeaderPersona;
          if (typeof loadProjectFn === 'function') {
            const remoteOverride = await loadProjectFn.call(bridge?.setting, effectiveProjectPath);
            const parsedOverride = projectLeaderPersonaOverrideSchema.safeParse(remoteOverride);
            if (parsedOverride.success) {
              set((s) => ({
                ...(globalLeaderPersonaMutationSeq === globalSeqAtStart
                  ? { globalLeaderPersona: globalConfig }
                  : {}),
                leaderPersonaHydrated: true,
                leaderPersonaSaveError: null,
                ...((projectLeaderPersonaMutationSeqByPath.get(normKey) ?? 0) === projectSeqAtStart
                  ? {
                      projectLeaderPersonaByPath: {
                        ...s.projectLeaderPersonaByPath,
                        [normKey]: parsedOverride.data,
                      },
                    }
                  : {}),
              }));
              return;
            }
          }
        } catch {
          // Keep existing in-memory project override or default inherit_global.
        }
      }

      set((s) => ({
        globalLeaderPersona:
          globalLeaderPersonaMutationSeq === globalSeqAtStart
            ? globalConfig
            : s.globalLeaderPersona,
        leaderPersonaHydrated: true,
        leaderPersonaSaveError: null,
      }));
    },

    async saveGlobalLeaderPersonaConfig(patch) {
      return persistGlobalLeaderPersona(
        mergeLeaderPersonaConfigPatch(get().globalLeaderPersona, patch),
        'save',
      );
    },

    async resetGlobalLeaderPersonaConfig() {
      return persistGlobalLeaderPersona(createDefaultLeaderPersonaConfig(), 'reset');
    },

    async saveProjectLeaderPersonaConfig(projectPath, override) {
      const normKey = normalizeProjectPathForCompare(projectPath);
      const seq = (projectLeaderPersonaMutationSeqByPath.get(normKey) ?? 0) + 1;
      projectLeaderPersonaMutationSeqByPath.set(normKey, seq);
      const prevMap = get().projectLeaderPersonaByPath;
      const hadPrev = Object.prototype.hasOwnProperty.call(prevMap, normKey);
      const prevOverride = prevMap[normKey];
      const validated = projectLeaderPersonaOverrideSchema.parse(override);
      set((s) => ({
        leaderPersonaSaveError: null,
        projectLeaderPersonaByPath: {
          ...s.projectLeaderPersonaByPath,
          [normKey]: validated,
        },
      }));

      try {
        const bridge = getDesktopBridge();
        const saveProjectFn = bridge?.setting?.saveProjectLeaderPersona;
        if (typeof saveProjectFn === 'function') {
          const remote = await saveProjectFn.call(bridge?.setting, projectPath, validated);
          if (remote && typeof remote === 'object' && (remote as { ok?: unknown }).ok === false) {
            const rawErr = (remote as { error?: unknown }).error;
            throw new Error(
              typeof rawErr === 'string'
                ? rawErr
                : 'Failed to save project leader persona override',
            );
          }
          const parsed = projectLeaderPersonaOverrideSchema.safeParse(remote);
          if (parsed.success) {
            if (projectLeaderPersonaMutationSeqByPath.get(normKey) === seq) {
              set((s) => ({
                leaderPersonaSaveError: null,
                projectLeaderPersonaByPath: {
                  ...s.projectLeaderPersonaByPath,
                  [normKey]: parsed.data,
                },
              }));
              return parsed.data;
            }
            return get().projectLeaderPersonaByPath[normKey] ?? validated;
          }
        }
        return projectLeaderPersonaMutationSeqByPath.get(normKey) === seq
          ? validated
          : (get().projectLeaderPersonaByPath[normKey] ?? validated);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          '[agentSettingsSlice] Failed to save project leader persona override:',
          error,
        );
        const fallback =
          prevOverride ?? projectLeaderPersonaOverrideSchema.parse({ mode: 'inherit_global' });
        if (projectLeaderPersonaMutationSeqByPath.get(normKey) === seq) {
          set((s) => {
            const nextMap = { ...s.projectLeaderPersonaByPath };
            if (hadPrev && prevOverride) {
              nextMap[normKey] = prevOverride;
            } else {
              delete nextMap[normKey];
            }
            return {
              leaderPersonaSaveError: message,
              projectLeaderPersonaByPath: nextMap,
            };
          });
          return fallback;
        }
        return get().projectLeaderPersonaByPath[normKey] ?? fallback;
      }
    },

    async loadProjectWritingRulesConfig(projectPath) {
      const normKey = normalizeProjectPathForCompare(projectPath);
      const capturedOpenEpoch = getProjectOpenEpoch();
      const capturedProjectPath = get().currentProject?.path ?? null;
      const reqSeq = ++writingRulesLoadSeq;
      const existing = get().projectWritingRulesByPath[normKey];
      const { readExistingProjectWritingRules } = await loadWritingRulesApi();
      if (
        reqSeq !== writingRulesLoadSeq ||
        getProjectOpenEpoch() !== capturedOpenEpoch ||
        !sameProjectPath(get().currentProject?.path ?? null, capturedProjectPath)
      ) {
        return (
          get().projectWritingRulesByPath[normKey] ??
          existing ??
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' })
        );
      }
      const loaded = await readExistingProjectWritingRules(projectPath);
      if (
        reqSeq !== writingRulesLoadSeq ||
        getProjectOpenEpoch() !== capturedOpenEpoch ||
        !sameProjectPath(get().currentProject?.path ?? null, capturedProjectPath)
      ) {
        return (
          get().projectWritingRulesByPath[normKey] ??
          existing ??
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' })
        );
      }
      if (loaded) {
        set((s) => ({
          projectWritingRulesByPath: { ...s.projectWritingRulesByPath, [normKey]: loaded },
        }));
        return loaded;
      }
      if (existing) return existing;
      const fallback = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      set((s) => ({
        projectWritingRulesByPath: { ...s.projectWritingRulesByPath, [normKey]: fallback },
      }));
      return fallback;
    },

    async initProjectContentModeConfig(projectPath, mode) {
      writingRulesLoadSeq += 1;
      const normKey = normalizeProjectPathForCompare(projectPath);
      const profile: BookDistributionProfile =
        mode === 'r18' ? 'adult_native_r18' : 'public_serialized';
      const fallbackRules = createDefaultWritingRulesConfig(
        mode === 'r18'
          ? {
              bookDistributionProfile: 'adult_native_r18',
              publicPlatformCeiling: { sex: 'S2', violence: 'V2' },
              updatedAt: new Date().toISOString(),
            }
          : {
              bookDistributionProfile: 'public_serialized',
              publicPlatformCeiling: { sex: 'S1', violence: 'V2' },
              updatedAt: new Date().toISOString(),
            },
      );
      set((s) => ({
        projectWritingRulesByPath: { ...s.projectWritingRulesByPath, [normKey]: fallbackRules },
      }));

      const { initProjectContentModeViaIpc } = await loadWritingRulesApi();
      const persisted = await initProjectContentModeViaIpc(projectPath, mode);
      if (persisted)
        set((s) => ({
          projectWritingRulesByPath: { ...s.projectWritingRulesByPath, [normKey]: persisted },
        }));

      // Auto-preset recommended anti-collapse worldGuardrails when not yet configured on this project.
      const fullState = get() as Record<string, any>;
      const activeProjectPath =
        typeof fullState.currentProject?.path === 'string'
          ? fullState.currentProject.path
          : undefined;
      const isSameActiveProject =
        Boolean(activeProjectPath) &&
        normalizeProjectPathForCompare(activeProjectPath!) === normKey;
      const hasOtherActiveProject = Boolean(activeProjectPath) && !isSameActiveProject;

      if (!hasOtherActiveProject) {
        const currentCreativeFields =
          fullState.creativeFields && typeof fullState.creativeFields === 'object'
            ? (fullState.creativeFields as Record<string, any>)
            : {};
        const existingWorldSetting =
          currentCreativeFields.world_setting &&
          typeof currentCreativeFields.world_setting === 'object' &&
          !Array.isArray(currentCreativeFields.world_setting)
            ? (currentCreativeFields.world_setting as Record<string, any>)
            : undefined;
        const existingBrief =
          currentCreativeFields.creative_brief &&
          typeof currentCreativeFields.creative_brief === 'object' &&
          !Array.isArray(currentCreativeFields.creative_brief)
            ? (currentCreativeFields.creative_brief as Record<string, any>)
            : undefined;

        if (
          !hasConfiguredWorldGuardrails(existingWorldSetting?.world_guardrails) &&
          !hasConfiguredWorldGuardrails(currentCreativeFields.world_guardrails)
        ) {
          const briefGenreTags = Array.isArray(existingBrief?.genre_tags)
            ? existingBrief.genre_tags.filter(
                (item): item is string => typeof item === 'string' && item.trim().length > 0,
              )
            : [];
          const hasExplicitGenreSignal =
            briefGenreTags.length > 0 ||
            Boolean(typeof existingBrief?.genre === 'string' && existingBrief.genre.trim()) ||
            Boolean(typeof existingBrief?.audience === 'string' && existingBrief.audience.trim()) ||
            Boolean(
              typeof existingBrief?.power_system_type === 'string' &&
                existingBrief.power_system_type.trim(),
            );

          // Wave 10.2: Do NOT stamp an empty universal-core guardrail lock on a brand-new all_ages
          // project that has zero genre signals yet; wait for genre selection / GenreCascadeBar.
          if (mode === 'r18' || hasExplicitGenreSignal) {
            const recommendedGuardrails = buildRecommendedWorldGuardrails({
              bookDistributionProfile: profile,
              contentMode: mode,
              genreTags: briefGenreTags,
              ...(typeof existingBrief?.genre === 'string' && existingBrief.genre.trim()
                ? { genre: existingBrief.genre }
                : {}),
              ...(typeof existingBrief?.audience === 'string' && existingBrief.audience.trim()
                ? { audience: existingBrief.audience }
                : {}),
              ...(typeof existingBrief?.power_system_type === 'string' &&
              existingBrief.power_system_type.trim()
                ? { powerSystemType: existingBrief.power_system_type }
                : {}),
            });
            const nextWorldSetting = {
              locations: [],
              rules: [],
              power_structures: [],
              taboos: [],
              visual_language: [],
              tone_rules: [],
              open_questions: [],
              ...(existingWorldSetting ?? {}),
              world_guardrails: recommendedGuardrails,
            };

            set((s) => {
              const latest = s as unknown as Record<string, any>;
              const latestFields =
                latest.creativeFields && typeof latest.creativeFields === 'object'
                  ? (latest.creativeFields as Record<string, any>)
                  : {};
              return {
                creativeFields: {
                  ...latestFields,
                  world_setting: nextWorldSetting,
                },
              } as Partial<AgentSettingsSlice>;
            });

            const bridge = getDesktopBridge();
            if (
              (isSameActiveProject || !persisted) &&
              typeof bridge?.setting?.syncField === 'function'
            ) {
              try {
                await bridge.setting.syncField(projectPath, 'world_setting', nextWorldSetting);
              } catch {
                // Main-process initializeProjectContentMode / saveProjectMeta already persists project.yaml.
              }
            }
          }
        }
      }

      return persisted ?? fallbackRules;
    },

    async saveProjectWritingRulesConfig(projectPath, patch, options) {
      const normKey = normalizeProjectPathForCompare(projectPath);
      const currentRules =
        get().projectWritingRulesByPath[normKey] ??
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' });

      const proposedRules = writingRulesConfigSchema.parse({
        ...currentRules,
        ...patch,
        updatedAt: new Date().toISOString(),
      });

      const fromMode = contentModeFromProfile(currentRules.bookDistributionProfile);
      const toMode = contentModeFromProfile(proposedRules.bookDistributionProfile);
      const crossesBoundary = fromMode !== toMode;
      const chapterCount = get().novelChapters?.length ?? 0;

      if (crossesBoundary && options?.confirmedByUser !== true) {
        return {
          ok: false,
          requiresConfirmation: true,
          fromMode,
          toMode,
          fromProfile: currentRules.bookDistributionProfile,
          toProfile: proposedRules.bookDistributionProfile,
          existingChapterCount: chapterCount,
          proposedRules,
        };
      }

      try {
        writingRulesLoadSeq += 1;
        const { saveProjectWritingRules } = await loadWritingRulesApi();
        const savedRules = await saveProjectWritingRules(projectPath, proposedRules, {
          ...options,
          previousRules: currentRules,
        });
        set((s) => ({
          projectWritingRulesByPath: { ...s.projectWritingRulesByPath, [normKey]: savedRules },
        }));
        return {
          ok: true,
          rules: savedRules,
          modeSwitched: crossesBoundary,
          contentMode: contentModeFromProfile(savedRules.bookDistributionProfile),
        };
      } catch (err) {
        const { ContentModeSwitchConfirmationRequiredError } = await loadWritingRulesApi();
        if (err instanceof ContentModeSwitchConfirmationRequiredError) {
          return {
            ok: false,
            requiresConfirmation: true,
            fromMode: contentModeFromProfile(err.fromProfile),
            toMode: contentModeFromProfile(err.toProfile),
            fromProfile: err.fromProfile,
            toProfile: err.toProfile,
            existingChapterCount: err.existingChapterCount,
            proposedRules,
          };
        }
        console.error('[agentSettingsSlice] Failed to save project writing rules:', err);
        throw err;
      }
    },
  };
};
