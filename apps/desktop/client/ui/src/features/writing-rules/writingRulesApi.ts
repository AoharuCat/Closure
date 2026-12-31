import { getDesktopBridge as getRawDesktopBridge } from '../../shared/api/callDesktop';
import {
  BUILT_IN_STYLE_SUITES,
  createDefaultWritingRulesConfig,
  resolveCanonicalStyleSuiteId,
  writingPresetSchema,
  writingRulesConfigSchema,
  type BookDistributionProfile,
  type FiveStageStyleConfig,
  type WritingPreset,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { contentModeFromProfile } from '../../shared/store/agentSettingsSlice';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import { removeTypedStorage, STORAGE_KEYS } from '../../shared/store/storage';

export class ContentModeSwitchConfirmationRequiredError extends Error {
  readonly fromProfile: BookDistributionProfile;
  readonly toProfile: BookDistributionProfile;
  readonly existingChapterCount: number;

  constructor(params: {
    fromProfile: BookDistributionProfile;
    toProfile: BookDistributionProfile;
    existingChapterCount: number;
  }) {
    super('CONTENT_MODE_SWITCH_CONFIRM_REQUIRED');
    this.name = 'ContentModeSwitchConfirmationRequiredError';
    this.fromProfile = params.fromProfile;
    this.toProfile = params.toProfile;
    this.existingChapterCount = params.existingChapterCount;
  }
}

function syncStoreWritingRulesCache(projectPath: string, rules: WritingRulesConfig): void {
  const normKey = normalizeProjectPathForCompare(projectPath);
  if (!normKey) return;
  try {
    useAppStore.setState((s) => ({
      projectWritingRulesByPath: {
        ...s.projectWritingRulesByPath,
        [normKey]: rules,
      },
    }));
  } catch {
    // Ignore store sync in isolated non-store unit contexts
  }
}

const LOCAL_PRESETS_STORAGE_KEY = STORAGE_KEYS.legacyWritingPresets;

const projectRulesCache = new Map<string, WritingRulesConfig>();
const inFlightSaveByProject = new Map<string, Promise<WritingRulesConfig>>();
const mutationSeqByProject = new Map<string, number>();
const readSeqByProject = new Map<string, number>();
const cacheListeners = new Set<() => void>();
let cacheResetEpoch = 0;

function readCurrentProjectScope(): { openEpoch: number; projectPath: string | null } {
  try {
    const state = useAppStore.getState();
    const rawEpoch = state?.projectOpenEpoch;
    return {
      openEpoch: typeof rawEpoch === 'number' && Number.isFinite(rawEpoch) ? rawEpoch : 0,
      projectPath: state?.currentProject?.path ?? null,
    };
  } catch {
    return { openEpoch: 0, projectPath: null };
  }
}

function normalizeKey(projectPath: string): string {
  return normalizeProjectPathForCompare(projectPath);
}

function bumpMutationSeq(cacheKey: string): number {
  const next = (mutationSeqByProject.get(cacheKey) ?? 0) + 1;
  mutationSeqByProject.set(cacheKey, next);
  return next;
}

function joinPosix(base: string, rel: string): string {
  const cleanBase = base.replace(/\\/g, '/').replace(/\/+$/, '');
  const cleanRel = rel.replace(/^\/+/, '');
  return `${cleanBase}/${cleanRel}`;
}

function notifyCacheListeners(): void {
  for (const listener of cacheListeners) {
    listener();
  }
}

export function subscribeWritingRulesCache(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

export function getCachedWritingRules(projectPath?: string | null): WritingRulesConfig | null {
  if (!projectPath) return null;
  return projectRulesCache.get(normalizeKey(projectPath)) ?? null;
}

export function setCachedWritingRules(projectPath: string, config: WritingRulesConfig): void {
  const cacheKey = normalizeKey(projectPath);
  bumpMutationSeq(cacheKey);
  projectRulesCache.set(cacheKey, config);
  notifyCacheListeners();
}

export function clearCachedWritingRules(projectPath?: string | null): void {
  if (typeof projectPath === 'string' && projectPath.trim()) {
    const cacheKey = normalizeKey(projectPath);
    bumpMutationSeq(cacheKey);
    readSeqByProject.set(cacheKey, (readSeqByProject.get(cacheKey) ?? 0) + 1);
    projectRulesCache.delete(cacheKey);
    inFlightSaveByProject.delete(cacheKey);
  } else {
    cacheResetEpoch += 1;
    projectRulesCache.clear();
    inFlightSaveByProject.clear();
    mutationSeqByProject.clear();
    readSeqByProject.clear();
  }
  notifyCacheListeners();
}

registerProjectReset(() => {
  clearCachedWritingRules();
});

type OptionalWritingRulesIpc = {
  setting?: {
    loadWritingRules?: (projectPath: string) => Promise<unknown>;
    saveWritingRules?: (
      projectPath: string,
      rules: WritingRulesConfig,
      options?: { confirmedByUser?: boolean },
    ) => Promise<unknown>;
    initProjectContentMode?: (projectPath: string, mode: 'all_ages' | 'r18') => Promise<unknown>;
    listWritingPresets?: (options?: string | WritingPresetIpcOptions) => Promise<unknown>;
    saveWritingPreset?: (
      preset: WritingPreset,
      options?: string | WritingPresetIpcOptions,
    ) => Promise<unknown>;
    deleteWritingPreset?: (
      presetId: string,
      options?: string | WritingPresetIpcOptions,
    ) => Promise<unknown>;
  };
  fs?: {
    readFile?: (fullPath: string) => Promise<string | null>;
    writeFile?: (
      fullPath: string,
      content: string,
      expectedSavedContent?: string | null,
    ) => Promise<boolean>;
    createEntry?: (fullPath: string, isDir: boolean) => Promise<boolean>;
    pathExists?: (fullPath: string) => Promise<boolean>;
  };
};

function getDesktopBridge(): OptionalWritingRulesIpc | undefined {
  return getRawDesktopBridge() as unknown as OptionalWritingRulesIpc | undefined;
}

function parseRulesConfigOrNull(raw: unknown): WritingRulesConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const candidate =
    'rules' in rec && rec.rules && typeof rec.rules === 'object'
      ? rec.rules
      : 'config' in rec && rec.config && typeof rec.config === 'object'
        ? rec.config
        : 'data' in rec && rec.data && typeof rec.data === 'object'
          ? rec.data
          : rec;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const candRec = candidate as Record<string, unknown>;
  const hasRulesSignature =
    'schemaVersion' in candRec ||
    'bookDistributionProfile' in candRec ||
    'fiveStageStyle' in candRec ||
    'chapterTitlePolicy' in candRec ||
    'cameraDiscipline' in candRec ||
    'adultIntimacy' in candRec ||
    'platformCompliantWelfare' in candRec;
  if (!hasRulesSignature) return null;
  const parsed = writingRulesConfigSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export async function readExistingProjectWritingRules(
  projectPath: string,
  options?: { allowFileFallback?: boolean },
): Promise<WritingRulesConfig | null> {
  const cacheKey = normalizeKey(projectPath);
  const capturedResetEpoch = cacheResetEpoch;
  const capturedScope = readCurrentProjectScope();
  const isScopeStillValid = (): boolean => {
    if (cacheResetEpoch !== capturedResetEpoch) return false;
    const latest = readCurrentProjectScope();
    return (
      latest.openEpoch === capturedScope.openEpoch &&
      sameProjectPath(latest.projectPath, capturedScope.projectPath)
    );
  };

  const pendingSave = inFlightSaveByProject.get(cacheKey);
  if (pendingSave) {
    try {
      await pendingSave;
    } catch {
      // Proceed to read latest persisted state even if prior save rejected
    }
  }
  if (!isScopeStillValid()) return null;

  const seqBeforeRead = mutationSeqByProject.get(cacheKey) ?? 0;
  const readSeq = (readSeqByProject.get(cacheKey) ?? 0) + 1;
  readSeqByProject.set(cacheKey, readSeq);
  const commitReadRules = (parsed: WritingRulesConfig): WritingRulesConfig | null => {
    if (!isScopeStillValid()) return null;
    if (
      (mutationSeqByProject.get(cacheKey) ?? 0) === seqBeforeRead &&
      readSeqByProject.get(cacheKey) === readSeq
    ) {
      projectRulesCache.set(cacheKey, parsed);
      notifyCacheListeners();
      syncStoreWritingRulesCache(projectPath, parsed);
      return parsed;
    }
    return getCachedWritingRules(projectPath);
  };

  const api = getDesktopBridge();
  const loadFn = api?.setting?.loadWritingRules;
  if (typeof loadFn === 'function') {
    try {
      const parsed = parseRulesConfigOrNull(await loadFn.call(api?.setting, projectPath));
      if (!isScopeStillValid()) return null;
      if (parsed) {
        return commitReadRules(parsed);
      }
    } catch {
      if (!isScopeStillValid()) return null;
      // Fall through to optional project-local file fallback
    }
  }

  if (options?.allowFileFallback !== false && api?.fs?.readFile) {
    try {
      const filePath = joinPosix(projectPath, 'settings/writing-rules.json');
      const rawText = await api.fs.readFile(filePath);
      if (!isScopeStillValid()) return null;
      if (rawText && rawText.trim()) {
        const parsed = parseRulesConfigOrNull(JSON.parse(rawText) as unknown);
        if (parsed) {
          return commitReadRules(parsed);
        }
      }
    } catch {
      // Invalid or missing file
    }
  }

  return null;
}

export async function initProjectContentModeViaIpc(
  projectPath: string,
  mode: 'all_ages' | 'r18',
): Promise<WritingRulesConfig | null> {
  const api = getDesktopBridge();
  const initFn = api?.setting?.initProjectContentMode;
  if (typeof initFn !== 'function') return null;
  const capturedResetEpoch = cacheResetEpoch;
  try {
    const parsed = parseRulesConfigOrNull(await initFn.call(api?.setting, projectPath, mode));
    if (parsed) {
      if (cacheResetEpoch === capturedResetEpoch) {
        setCachedWritingRules(projectPath, parsed);
        syncStoreWritingRulesCache(projectPath, parsed);
      }
      return parsed;
    }
  } catch {
    // Keep caller fallback when IPC channel is unavailable
  }
  return null;
}

export async function loadProjectWritingRules(
  projectPath: string,
  fallbackProfile: BookDistributionProfile = 'public_serialized',
): Promise<WritingRulesConfig> {
  const loaded = await readExistingProjectWritingRules(projectPath);
  if (loaded) return loaded;

  const cached = getCachedWritingRules(projectPath);
  if (cached) return cached;

  const fresh = createDefaultWritingRulesConfig({ bookDistributionProfile: fallbackProfile });
  setCachedWritingRules(projectPath, fresh);
  return fresh;
}

/**
 * Non-invasive reader for ExportDialog / PublishBundleWorkspace: ALWAYS prefers
 * fresh main-process IPC state (refreshing cache/store under epoch guards) and
 * only falls back to in-memory cache when IPC is unavailable. NEVER invokes
 * `window.closureDesktop.fs.readFile` or `readDirectory` so manuscript export
 * snapshot boundary invariants remain untouched.
 */
export async function resolveExportWritingRules(
  projectPath?: string | null,
): Promise<WritingRulesConfig | null> {
  if (!projectPath) return null;
  const cacheKey = normalizeKey(projectPath);
  const capturedResetEpoch = cacheResetEpoch;
  const capturedMutationSeq = mutationSeqByProject.get(cacheKey) ?? 0;
  const capturedScope = readCurrentProjectScope();
  const fresh = await readExistingProjectWritingRules(projectPath, { allowFileFallback: false });
  const latestScope = readCurrentProjectScope();
  if (
    cacheResetEpoch !== capturedResetEpoch ||
    (mutationSeqByProject.get(cacheKey) ?? 0) !== capturedMutationSeq ||
    latestScope.openEpoch !== capturedScope.openEpoch ||
    !sameProjectPath(latestScope.projectPath, capturedScope.projectPath)
  ) {
    return null;
  }
  return fresh ?? getCachedWritingRules(projectPath);
}

export async function saveProjectWritingRules(
  projectPath: string,
  config: WritingRulesConfig,
  options?: { confirmedByUser?: boolean; previousRules?: WritingRulesConfig },
): Promise<WritingRulesConfig> {
  const stamped: WritingRulesConfig = {
    ...config,
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
  };
  const validated = writingRulesConfigSchema.parse(stamped);

  const normKey = normalizeProjectPathForCompare(projectPath);
  const storeRules = normKey
    ? useAppStore.getState().projectWritingRulesByPath?.[normKey]
    : undefined;
  const previousRules = options?.previousRules ?? storeRules ?? getCachedWritingRules(projectPath);
  const existingChapterCount = useAppStore.getState().novelChapters?.length ?? 0;

  if (
    previousRules &&
    contentModeFromProfile(previousRules.bookDistributionProfile) !==
      contentModeFromProfile(validated.bookDistributionProfile) &&
    options?.confirmedByUser !== true
  ) {
    throw new ContentModeSwitchConfirmationRequiredError({
      fromProfile: previousRules.bookDistributionProfile,
      toProfile: validated.bookDistributionProfile,
      existingChapterCount,
    });
  }

  const cacheKey = normalizeKey(projectPath);
  const capturedResetEpoch = cacheResetEpoch;
  const saveSeq = bumpMutationSeq(cacheKey);

  const commitVerifiedRules = (finalConfig: WritingRulesConfig): WritingRulesConfig => {
    if (
      cacheResetEpoch === capturedResetEpoch &&
      (mutationSeqByProject.get(cacheKey) ?? 0) === saveSeq
    ) {
      projectRulesCache.set(cacheKey, finalConfig);
      notifyCacheListeners();
      syncStoreWritingRulesCache(projectPath, finalConfig);
    }
    return getCachedWritingRules(projectPath) ?? finalConfig;
  };

  const runPersist = async (): Promise<WritingRulesConfig> => {
    const api = getDesktopBridge();
    const saveFn = api?.setting?.saveWritingRules;
    if (typeof saveFn === 'function') {
      const ipcOptions = options?.confirmedByUser === true ? { confirmedByUser: true } : undefined;
      const res = await saveFn.call(api?.setting, projectPath, validated, ipcOptions);
      if (res && typeof res === 'object') {
        const rec = res as Record<string, unknown>;
        if (rec.ok === false && rec.requiresConfirmation === true) {
          throw new ContentModeSwitchConfirmationRequiredError({
            fromProfile:
              (rec.fromProfile as BookDistributionProfile | undefined) ??
              previousRules?.bookDistributionProfile ??
              'public_serialized',
            toProfile:
              (rec.toProfile as BookDistributionProfile | undefined) ??
              validated.bookDistributionProfile,
            existingChapterCount:
              typeof rec.existingChapterCount === 'number'
                ? rec.existingChapterCount
                : existingChapterCount,
          });
        }
        if (rec.ok === false) {
          const errMsg =
            typeof rec.error === 'string'
              ? rec.error
              : rec.error &&
                  typeof rec.error === 'object' &&
                  typeof (rec.error as { message?: unknown }).message === 'string'
                ? (rec.error as { message: string }).message
                : 'Failed to save writing rules';
          throw new Error(errMsg);
        }
      }
      const parsed = parseRulesConfigOrNull(res);
      return commitVerifiedRules(parsed ?? validated);
    }
    if (api?.fs?.writeFile) {
      const settingsDir = joinPosix(projectPath, 'settings');
      if (api.fs.createEntry) {
        try {
          await api.fs.createEntry(settingsDir, true);
        } catch {
          // Directory may already exist
        }
      }
      const filePath = joinPosix(projectPath, 'settings/writing-rules.json');
      await api.fs.writeFile(filePath, `${JSON.stringify(validated, null, 2)}\n`);
    }
    return commitVerifiedRules(validated);
  };

  const savePromise = runPersist();
  inFlightSaveByProject.set(cacheKey, savePromise);
  try {
    return await savePromise;
  } finally {
    if (inFlightSaveByProject.get(cacheKey) === savePromise) {
      inFlightSaveByProject.delete(cacheKey);
    }
  }
}

export interface StyleMdComplementStatus {
  exists: boolean;
  sectionCount: number;
  fullPath: string;
  content: string;
}

export async function checkStyleMdStatus(projectPath: string): Promise<StyleMdComplementStatus> {
  const fullPath = joinPosix(projectPath, 'settings/style.md');
  const api = getDesktopBridge();
  if (api?.fs?.readFile) {
    try {
      const content = await api.fs.readFile(fullPath);
      if (content && content.trim().length > 0) {
        const headings = content.match(/^##\s+/gm);
        return {
          exists: true,
          sectionCount: headings ? headings.length : 1,
          fullPath,
          content,
        };
      }
    } catch {
      // Ignore missing style.md
    }
  } else if (api?.fs?.pathExists) {
    try {
      const exists = await api.fs.pathExists(fullPath);
      return { exists, sectionCount: exists ? 14 : 0, fullPath, content: '' };
    } catch {
      // Ignore
    }
  }
  return { exists: false, sectionCount: 0, fullPath, content: '' };
}

const MAX_PRESET_ID_LENGTH = 64;
const SAFE_PRESET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ADULT_STYLE_SUITE_IDS = new Set(
  BUILT_IN_STYLE_SUITES.filter((suite) => suite.isAdultR18Only).map((suite) => suite.suiteId),
);

export interface WritingPresetIpcOptions {
  projectDir?: string;
  projectPath?: string;
  allowAdult?: boolean;
}

function normalizePresetIpcOptions(
  options?: string | WritingPresetIpcOptions,
): WritingPresetIpcOptions | undefined {
  if (typeof options === 'string') {
    const trimmed = options.trim();
    return trimmed ? { projectDir: trimmed } : undefined;
  }
  if (!options) return undefined;
  const next: WritingPresetIpcOptions = {};
  if (typeof options.projectDir === 'string' && options.projectDir.trim()) {
    next.projectDir = options.projectDir.trim();
  }
  if (typeof options.projectPath === 'string' && options.projectPath.trim()) {
    next.projectPath = options.projectPath.trim();
  }
  if (typeof options.allowAdult === 'boolean') {
    next.allowAdult = options.allowAdult;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function generateSafePersonalPresetId(name: string): string {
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

function hasAdultRestrictedStyleCard(fiveStageStyle: FiveStageStyleConfig | undefined): boolean {
  if (!fiveStageStyle) return false;
  for (const card of Object.values(fiveStageStyle)) {
    if (!card) continue;
    if (card.isAdultR18Only === true) return true;
    if (
      typeof card.sourceSuiteId === 'string' &&
      card.sourceSuiteId.trim() &&
      ADULT_STYLE_SUITE_IDS.has(resolveCanonicalStyleSuiteId(card.sourceSuiteId))
    ) {
      return true;
    }
  }
  return false;
}

export function isAdultRestrictedWritingPreset(preset: WritingPreset): boolean {
  if (preset.isAdultR18Only) return true;
  if (preset.adultIntimacy !== undefined) return true;
  return hasAdultRestrictedStyleCard(preset.fiveStageStyle);
}

export function applyPersonalWritingPresetToConfig(
  base: WritingRulesConfig,
  preset: WritingPreset,
  r18Unlocked: boolean,
): { applied: true; config: WritingRulesConfig } | { applied: false; reason: 'r18-locked' } {
  if (isAdultRestrictedWritingPreset(preset) && !r18Unlocked) {
    return { applied: false, reason: 'r18-locked' };
  }
  return {
    applied: true,
    config: {
      ...base,
      styleConfirmed: true,
      fiveStageStyle: preset.fiveStageStyle ?? base.fiveStageStyle,
      cameraDiscipline: preset.cameraDiscipline ?? base.cameraDiscipline,
      chapterTitlePolicy: preset.chapterTitlePolicy ?? base.chapterTitlePolicy,
      platformCompliantWelfare: preset.platformCompliantWelfare ?? base.platformCompliantWelfare,
      adultIntimacy: r18Unlocked
        ? (preset.adultIntimacy ?? base.adultIntimacy)
        : base.adultIntimacy,
    },
  };
}

function clearLegacyLocalPresets(): void {
  removeTypedStorage(LOCAL_PRESETS_STORAGE_KEY);
}

export async function listPersonalWritingPresets(
  options?: string | WritingPresetIpcOptions,
): Promise<WritingPreset[]> {
  const api = getDesktopBridge();
  if (typeof api?.setting?.listWritingPresets === 'function') {
    try {
      const ipcOptions = normalizePresetIpcOptions(options);
      const raw = ipcOptions
        ? await api.setting.listWritingPresets(ipcOptions)
        : await api.setting.listWritingPresets();
      if (Array.isArray(raw)) {
        const valid: WritingPreset[] = [];
        for (const item of raw) {
          const parsed = writingPresetSchema.safeParse(item);
          if (parsed.success) valid.push(parsed.data);
        }
        // Wave 10.2: disk IPC is the single source of truth — never resurrect deleted presets from localStorage.
        clearLegacyLocalPresets();
        return valid;
      }
    } catch {
      return [];
    }
  }
  return [];
}

export async function savePersonalWritingPreset(
  name: string,
  config: WritingRulesConfig,
  options?: string | WritingPresetIpcOptions,
): Promise<WritingPreset> {
  const trimmed = name.trim();
  const presetId = generateSafePersonalPresetId(trimmed);
  const now = new Date().toISOString();
  const isAdultR18Only =
    config.bookDistributionProfile === 'adult_native_r18' ||
    hasAdultRestrictedStyleCard(config.fiveStageStyle);
  const preset: WritingPreset = writingPresetSchema.parse({
    presetId,
    name: trimmed,
    isAdultR18Only,
    fiveStageStyle: config.fiveStageStyle,
    cameraDiscipline: config.cameraDiscipline,
    chapterTitlePolicy: config.chapterTitlePolicy,
    platformCompliantWelfare: config.platformCompliantWelfare,
    ...(isAdultR18Only ? { adultIntimacy: config.adultIntimacy } : {}),
    createdAt: now,
    updatedAt: now,
  });

  const api = getDesktopBridge();
  if (typeof api?.setting?.saveWritingPreset === 'function') {
    const ipcOptions = normalizePresetIpcOptions(options);
    if (ipcOptions) {
      await api.setting.saveWritingPreset(preset, ipcOptions);
    } else {
      await api.setting.saveWritingPreset(preset);
    }
    clearLegacyLocalPresets();
  }

  return preset;
}

export async function deletePersonalWritingPreset(
  presetId: string,
  options?: string | WritingPresetIpcOptions,
): Promise<void> {
  const api = getDesktopBridge();
  if (typeof api?.setting?.deleteWritingPreset === 'function') {
    const ipcOptions = normalizePresetIpcOptions(options);
    if (ipcOptions) {
      await api.setting.deleteWritingPreset(presetId, ipcOptions);
    } else {
      await api.setting.deleteWritingPreset(presetId);
    }
  }
  clearLegacyLocalPresets();
}

export function formatWritingRulesErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

export function extractOutlinePhasesFromSource(
  rawOutline: unknown,
): Array<{ id: string; title: string }> {
  if (!rawOutline || typeof rawOutline !== 'object') return [];
  const phases = (rawOutline as { phases?: unknown }).phases;
  if (!Array.isArray(phases)) return [];
  const out: Array<{ id: string; title: string }> = [];
  for (const item of phases) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';
    if (!id) continue;
    const title =
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim()
          : id;
    out.push({ id, title });
  }
  return out;
}

export function extractGenreTags(
  project: unknown,
  creativeFields: Record<string, unknown>,
): string[] {
  const tags = new Set<string>();
  const addFrom = (src: unknown) => {
    if (Array.isArray(src)) {
      for (const t of src) {
        if (typeof t === 'string' && t.trim()) tags.add(t.trim());
      }
    } else if (typeof src === 'string' && src.trim()) {
      for (const part of src.split(/[,，/、\s]+/)) {
        if (part.trim()) tags.add(part.trim());
      }
    }
  };
  const brief = creativeFields?.creative_brief;
  if (brief && typeof brief === 'object') {
    const b = brief as Record<string, unknown>;
    addFrom(b.genre_tags);
    addFrom(b.genreTags);
    addFrom(b.genre);
  }
  if (project && typeof project === 'object') {
    const p = project as Record<string, unknown>;
    addFrom(p.genre_tags);
    addFrom(p.genreTags);
    addFrom(p.genre);
  }
  const overview = creativeFields?.overview;
  if (overview && typeof overview === 'object') {
    const ov = overview as Record<string, unknown>;
    addFrom(ov.genre_tags);
    addFrom(ov.genreTags);
    addFrom(ov.genre);
  }
  addFrom(creativeFields?.genre_tags);
  return [...tags];
}

export function wakeWorkbenchForStyleSetup(promptText: string): void {
  const state = useAppStore.getState();
  state.presetDraft?.(promptText);
  state.setAgentPanelOpen(true);
  state.setAgentExpanded(false);
}
