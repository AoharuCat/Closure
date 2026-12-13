/** Global Craft KB (`craft.*`) & Preset Hub (`settings.*`) single-source API wrapper. */
import {
  BUILT_IN_STYLE_SUITES,
  resolveCanonicalStyleSuiteId,
  writingPresetSchema,
  type CraftKbListDocsInput,
  type CraftKbListDocsResult,
  type CraftKbListSkillsInput,
  type CraftKbListSkillsResult,
  type CraftKbReadDocInput,
  type CraftKbReadDocResult,
  type CraftKbReadSkillInput,
  type CraftKbReadSkillResult,
  type CraftKbResetOverlayInput,
  type CraftKbResetOverlayResult,
  type CraftKbSaveOverlayInput,
  type CraftKbSaveOverlayResult,
  type FiveStageStyleConfig,
  type PresetHubDeletePackInput,
  type PresetHubDeletePackResult,
  type PresetHubListPacksInput,
  type PresetHubListPacksResult,
  type PresetHubPackKind,
  type PresetHubPackRecord,
  type PresetHubReadGlobalMaterialPreviewInput,
  type PresetHubReadGlobalMaterialPreviewResult,
  type PresetHubSavePackInput,
  type PresetHubSavePackResult,
  type WritingPreset,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { getDesktopNamespace, hasDesktopMethod, toDesktopErrorMessage } from './callDesktop';

export type PresetHubPackKindInput = PresetHubPackKind | 'style' | 'guardrail' | 'decon_bundle';
export type PresetHubListPacksApiInput = Omit<PresetHubListPacksInput, 'kind'> & {
  kind?: PresetHubPackKindInput;
  projectPath?: string;
  projectDir?: string;
};
export type PresetHubSavePackApiInput = Omit<PresetHubSavePackInput, 'kind'> & {
  kind: PresetHubPackKindInput;
  projectPath?: string;
  projectDir?: string;
};
export type PresetHubDeletePackApiInput = PresetHubDeletePackInput & {
  projectPath?: string;
  projectDir?: string;
};

const MAX_PRESET_ID_LENGTH = 64;
const SAFE_PRESET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ADULT_STYLE_SUITE_IDS = new Set(
  BUILT_IN_STYLE_SUITES.filter((suite) => suite.isAdultR18Only).map((suite) => suite.suiteId),
);

export const isCraftKbAvailable = (): boolean => hasDesktopMethod('craft', 'listDocs');
export const isPresetHubAvailable = (): boolean =>
  hasDesktopMethod('settings', 'listPacks') ||
  hasDesktopMethod('settings', 'savePack') ||
  hasDesktopMethod('settings', 'readGlobalMaterialPreview');
export const isGlobalMaterialPreviewAvailable = (): boolean =>
  hasDesktopMethod('settings', 'readGlobalMaterialPreview');

async function safeCall<T>(
  ns: 'craft' | 'settings',
  method: string,
  arg: unknown,
  onFail: (error: string) => T,
): Promise<T> {
  const fn = (getDesktopNamespace(ns) as Record<string, unknown> | undefined)?.[method];
  if (typeof fn !== 'function') return onFail('bridge-unavailable');
  try {
    const res = await (fn as (input: unknown) => Promise<T | undefined>)(arg);
    return res ?? onFail('empty-response');
  } catch (err) {
    return onFail(toDesktopErrorMessage(err));
  }
}

export async function listCraftKbDocs(
  input?: CraftKbListDocsInput,
): Promise<CraftKbListDocsResult> {
  const res = await safeCall<CraftKbListDocsResult | null>('craft', 'listDocs', input, () => null);
  const docs = Array.isArray(res?.docs) ? res.docs : [];
  return {
    docs,
    totalCount: typeof res?.totalCount === 'number' ? res.totalCount : docs.length,
    overlayCount: typeof res?.overlayCount === 'number' ? res.overlayCount : 0,
  };
}

export const readCraftKbDoc = (input: CraftKbReadDocInput): Promise<CraftKbReadDocResult> =>
  safeCall('craft', 'readDoc', input, (error) => ({ found: false, error }));

export const saveCraftKbOverlay = (
  input: CraftKbSaveOverlayInput,
): Promise<CraftKbSaveOverlayResult> =>
  safeCall('craft', 'saveOverlay', input, (error) => ({ ok: false, error }));

export const resetCraftKbOverlay = (
  input: CraftKbResetOverlayInput,
): Promise<CraftKbResetOverlayResult> =>
  safeCall('craft', 'resetOverlay', input, (error) => ({
    ok: false,
    removedOverlay: false,
    error,
  }));

export async function listCraftKbSkills(
  input?: CraftKbListSkillsInput,
): Promise<CraftKbListSkillsResult> {
  const res = await safeCall<CraftKbListSkillsResult | null>(
    'craft',
    'listSkills',
    input,
    () => null,
  );
  return { skills: Array.isArray(res?.skills) ? res.skills : [] };
}

export const readCraftKbSkill = (input: CraftKbReadSkillInput): Promise<CraftKbReadSkillResult> =>
  safeCall('craft', 'readSkill', input, (error) => ({ found: false, error }));

export async function listPresetHubPacks(
  input?: PresetHubListPacksApiInput,
): Promise<PresetHubListPacksResult> {
  const res = await safeCall<PresetHubListPacksResult | null>(
    'settings',
    'listPacks',
    input,
    () => null,
  );
  return { packs: Array.isArray(res?.packs) ? res.packs : [] };
}

export const savePresetHubPack = (
  input: PresetHubSavePackApiInput,
): Promise<PresetHubSavePackResult> =>
  safeCall('settings', 'savePack', input, (error) => ({ ok: false, error }));

export const deletePresetHubPack = (
  input: PresetHubDeletePackApiInput,
): Promise<PresetHubDeletePackResult> =>
  safeCall('settings', 'deletePack', input, (error) => ({
    ok: false,
    deleted: false,
    packId: input.packId,
    error,
  }));

export const readGlobalMaterialPreview = (
  input: PresetHubReadGlobalMaterialPreviewInput,
): Promise<PresetHubReadGlobalMaterialPreviewResult> =>
  safeCall('settings', 'readGlobalMaterialPreview', input, (error) => ({
    found: false,
    materialId: input.materialId,
    truncated: false,
    error,
  }));

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function hasAdultStyleCard(fiveStageStyle: FiveStageStyleConfig | unknown): boolean {
  if (!isObj(fiveStageStyle)) return false;
  for (const card of Object.values(fiveStageStyle)) {
    if (!isObj(card)) continue;
    if (card.isAdultR18Only === true) return true;
    const id = typeof card.sourceSuiteId === 'string' ? card.sourceSuiteId.trim() : '';
    if (id && ADULT_STYLE_SUITE_IDS.has(resolveCanonicalStyleSuiteId(id))) return true;
  }
  return false;
}

export function isAdultRestrictedWritingPreset(preset: WritingPreset): boolean {
  return (
    preset.isAdultR18Only === true ||
    preset.adultIntimacy !== undefined ||
    hasAdultStyleCard(preset.fiveStageStyle)
  );
}

function generateSafePresetPackId(name: string): string {
  const prefix = 'preset-';
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 1_679_616)
    .toString(36)
    .padStart(4, '0')
    .slice(0, 4);
  const suffix = `-${ts}-${rand}`;
  const maxSlugLen = Math.max(1, MAX_PRESET_ID_LENGTH - prefix.length - suffix.length);
  const asciiSlug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, maxSlugLen)
    .replace(/[-_]+$/g, '');
  const candidate = `${prefix}${asciiSlug || 'custom'}${suffix}`;
  return SAFE_PRESET_ID_RE.test(candidate)
    ? candidate
    : `${prefix}custom${suffix}`.slice(0, MAX_PRESET_ID_LENGTH);
}

export function presetHubPackToWritingPreset(pack: PresetHubPackRecord): WritingPreset | null {
  if (pack.kind !== 'writing_rules') return null;
  const payload = isObj(pack.payload) ? pack.payload : {};
  const wp = isObj(payload.writingPreset) ? payload.writingPreset : null;
  const wr = isObj(payload.writingRules) ? payload.writingRules : null;
  const src = wp ?? wr ?? payload;
  const isAdult =
    pack.ratingScope === 'adult_only' ||
    src.isAdultR18Only === true ||
    src.bookDistributionProfile === 'adult_native_r18' ||
    hasAdultStyleCard(src.fiveStageStyle);
  const hasAdultIntimacy =
    isObj(src.adultIntimacy) &&
    Object.keys(src.adultIntimacy).length > 0 &&
    (isAdult || wp !== null || wr === null);
  const parsed = writingPresetSchema.safeParse({
    presetId: pack.packId,
    name: pack.name.trim().slice(0, 80) || pack.packId,
    ...(pack.description ? { description: pack.description.slice(0, 400) } : {}),
    builtIn: Boolean(wp?.builtIn),
    isAdultR18Only: isAdult,
    tags: Array.isArray(wp?.tags) ? wp.tags : pack.genreTags,
    ...(src.fiveStageStyle !== undefined ? { fiveStageStyle: src.fiveStageStyle } : {}),
    ...(src.chapterTitlePolicy !== undefined ? { chapterTitlePolicy: src.chapterTitlePolicy } : {}),
    ...(src.cameraDiscipline !== undefined ? { cameraDiscipline: src.cameraDiscipline } : {}),
    ...(src.platformCompliantWelfare !== undefined
      ? { platformCompliantWelfare: src.platformCompliantWelfare }
      : {}),
    ...(hasAdultIntimacy ? { adultIntimacy: src.adultIntimacy } : {}),
    createdAt: pack.createdAt,
    updatedAt: pack.updatedAt,
  });
  return parsed.success ? parsed.data : null;
}

export async function listWritingRulePresets(options?: {
  projectPath?: string;
  allowAdult?: boolean;
}): Promise<WritingPreset[]> {
  if (hasDesktopMethod('settings', 'listPacks')) {
    const res = await listPresetHubPacks({
      kind: 'writing_rules',
      ...(options?.projectPath ? { projectPath: options.projectPath } : {}),
      ...(options?.allowAdult !== undefined ? { allowAdult: options.allowAdult } : {}),
    });
    const out: WritingPreset[] = [];
    for (const pack of res.packs) {
      const converted = presetHubPackToWritingPreset(pack);
      if (converted) out.push(converted);
    }
    return out;
  }
  const settingNs = getDesktopNamespace('setting') as
    | { listWritingPresets?: (opts?: { projectDir?: string }) => Promise<unknown> }
    | undefined;
  if (typeof settingNs?.listWritingPresets === 'function') {
    try {
      const raw = options?.projectPath
        ? await settingNs.listWritingPresets({ projectDir: options.projectPath })
        : await settingNs.listWritingPresets();
      if (!Array.isArray(raw)) return [];
      const out: WritingPreset[] = [];
      for (const item of raw) {
        const parsed = writingPresetSchema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
      }
      return out;
    } catch {
      return [];
    }
  }
  return [];
}

export async function saveWritingRulePreset(input: {
  name: string;
  config: WritingRulesConfig;
  description?: string;
  genreTags?: readonly string[];
  sourceProjectName?: string;
  projectPath?: string;
}): Promise<WritingPreset> {
  const trimmed = input.name.trim();
  const presetId = generateSafePresetPackId(trimmed);
  const now = new Date().toISOString();
  const isAdultR18Only =
    input.config.bookDistributionProfile === 'adult_native_r18' ||
    hasAdultStyleCard(input.config.fiveStageStyle);
  const preset = writingPresetSchema.parse({
    presetId,
    name: trimmed,
    ...(input.description ? { description: input.description.slice(0, 400) } : {}),
    isAdultR18Only,
    tags: [...(input.genreTags ?? [])],
    fiveStageStyle: input.config.fiveStageStyle,
    cameraDiscipline: input.config.cameraDiscipline,
    chapterTitlePolicy: input.config.chapterTitlePolicy,
    platformCompliantWelfare: input.config.platformCompliantWelfare,
    ...(isAdultR18Only ? { adultIntimacy: input.config.adultIntimacy } : {}),
    createdAt: now,
    updatedAt: now,
  });

  if (hasDesktopMethod('settings', 'listPacks') && hasDesktopMethod('settings', 'savePack')) {
    const res = await savePresetHubPack({
      packId: presetId,
      kind: 'writing_rules',
      name: trimmed,
      ...(input.description ? { description: input.description } : {}),
      genreTags: [...(input.genreTags ?? [])],
      ratingScope: isAdultR18Only ? 'adult_only' : 'general',
      ...(input.sourceProjectName ? { sourceProjectName: input.sourceProjectName } : {}),
      payload: {
        writingPreset: preset,
        writingRules: input.config,
        isAdultR18Only,
      },
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    });
    if (!res.ok) throw new Error(res.error || 'Failed to save writing rules preset');
    return (res.pack && presetHubPackToWritingPreset(res.pack)) || preset;
  }

  const settingNs = getDesktopNamespace('setting') as
    | { saveWritingPreset?: (p: WritingPreset, opts?: { projectDir?: string }) => Promise<unknown> }
    | undefined;
  if (typeof settingNs?.saveWritingPreset === 'function') {
    if (input.projectPath) {
      await settingNs.saveWritingPreset(preset, { projectDir: input.projectPath });
    } else {
      await settingNs.saveWritingPreset(preset);
    }
    return preset;
  }

  if (hasDesktopMethod('settings', 'savePack')) {
    const res = await savePresetHubPack({
      packId: presetId,
      kind: 'writing_rules',
      name: trimmed,
      genreTags: [...(input.genreTags ?? [])],
      ratingScope: isAdultR18Only ? 'adult_only' : 'general',
      payload: { writingPreset: preset, writingRules: input.config, isAdultR18Only },
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    });
    if (!res.ok) throw new Error(res.error || 'Failed to save writing rules preset');
    return (res.pack && presetHubPackToWritingPreset(res.pack)) || preset;
  }
  return preset;
}

export async function deleteWritingRulePreset(
  presetId: string,
  options?: { projectPath?: string },
): Promise<void> {
  if (hasDesktopMethod('settings', 'deletePack')) {
    const res = await deletePresetHubPack({
      packId: presetId,
      ...(options?.projectPath ? { projectPath: options.projectPath } : {}),
    });
    if (!res.ok) throw new Error(res.error || 'Failed to delete writing rules preset');
    return;
  }
  const settingNs = getDesktopNamespace('setting') as
    | { deleteWritingPreset?: (id: string, opts?: { projectDir?: string }) => Promise<unknown> }
    | undefined;
  if (typeof settingNs?.deleteWritingPreset === 'function') {
    if (options?.projectPath) {
      await settingNs.deleteWritingPreset(presetId, { projectDir: options.projectPath });
    } else {
      await settingNs.deleteWritingPreset(presetId);
    }
  }
}

export const presetHubApi = {
  isCraftKbAvailable,
  isPresetHubAvailable,
  isGlobalMaterialPreviewAvailable,
  listDocs: listCraftKbDocs,
  readDoc: readCraftKbDoc,
  saveOverlay: saveCraftKbOverlay,
  resetOverlay: resetCraftKbOverlay,
  listSkills: listCraftKbSkills,
  readSkill: readCraftKbSkill,
  listPacks: listPresetHubPacks,
  savePack: savePresetHubPack,
  deletePack: deletePresetHubPack,
  readGlobalMaterialPreview,
  presetHubPackToWritingPreset,
  isAdultRestrictedWritingPreset,
  listWritingRulePresets,
  saveWritingRulePreset,
  deleteWritingRulePreset,
};
