import { existsSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import {
  tavernDisclaimerReceiptSchema,
  tavernDomainAllowlistEntrySchema,
  tavernPresetAssetSchema,
  tavernRegexSetAssetSchema,
  tavernRoleRoutingMatrixSchema,
  tavernScriptAssetSchema,
  type TavernAssetSummary,
  type TavernDisclaimerReceipt,
  type TavernDomainAllowlistEntry,
  type TavernPresetAsset,
  type TavernRegexSetAsset,
  type TavernRoleRoutingMatrix,
  type TavernScriptAsset,
} from '@closure/shared-contracts';
import {
  assertSafeTavernId,
  assertStrictlyContained,
  deriveSafeTavernProjectId,
  listJsonFiles,
  listValidatedSummaries,
  readJsonFileOrNull,
  readValidatedJsonArray,
  readValidatedJsonFile,
  sanitizeStringRecord,
  toPresetSummary,
  toRegexSetSummary,
  toScriptSummary,
  writeJsonAtomic,
} from './storageGuards';

export { assertSafeTavernId, deriveSafeTavernProjectId };
export const TAVERN_COMPAT_SUBDIR = 'tavern-compat';

export interface TavernAssetStoreOptions {
  /** Override `<userData>/tavern-compat` root (used in tests and isolated profiles). */
  readonly baseDir?: string;
}

export interface TavernAssetStore {
  getBaseDir(): string;

  // Disclaimers (disclaimer-receipts.json)
  listDisclaimers(): TavernDisclaimerReceipt[];
  isModuleUnlocked(): boolean;
  hasScriptDisclaimer(target: { readonly scriptId?: string; readonly sha256: string }): boolean;
  recordDisclaimer(receipt: TavernDisclaimerReceipt): TavernDisclaimerReceipt;

  // Presets (presets/<presetId>.json)
  listPresets(): TavernAssetSummary[];
  getPreset(presetId: string): TavernPresetAsset | null;
  savePreset(preset: TavernPresetAsset): TavernPresetAsset;
  deletePreset(presetId: string): boolean;

  // Scripts (scripts/<scriptId>.json)
  listScripts(): TavernAssetSummary[];
  getScript(scriptId: string): TavernScriptAsset | null;
  saveScript(script: TavernScriptAsset): TavernScriptAsset;
  deleteScript(scriptId: string): boolean;

  // Regex sets (regex/<regexSetId>.json)
  listRegexSets(): TavernAssetSummary[];
  getRegexSet(regexSetId: string): TavernRegexSetAsset | null;
  saveRegexSet(regexSet: TavernRegexSetAsset): TavernRegexSetAsset;
  deleteRegexSet(regexSetId: string): boolean;

  // Plugin defaults (plugin-defaults/<scriptId>.json)
  getPluginDefaults(scriptId: string): Record<string, unknown> | null;
  savePluginDefaults(scriptId: string, defaults: Record<string, unknown>): void;
  deletePluginDefaults(scriptId: string): boolean;

  // Project-isolated runtime state (project-state/<projectId>/<scriptId>/{storage,metadata}.json)
  readProjectScriptStorage(projectId: string, scriptId: string): Record<string, string>;
  writeProjectScriptStorage(
    projectId: string,
    scriptId: string,
    data: Record<string, string>,
  ): void;
  readProjectScriptMetadata(projectId: string, scriptId: string): Record<string, unknown>;
  writeProjectScriptMetadata(
    projectId: string,
    scriptId: string,
    data: Record<string, unknown>,
  ): void;
  clearProjectState(projectId: string): void;

  // Domain allowlist (domain-allowlist.json)
  listDomainAllowlist(projectId?: string): TavernDomainAllowlistEntry[];
  upsertDomainAllowlistEntry(entry: TavernDomainAllowlistEntry): TavernDomainAllowlistEntry[];
  revokeDomainAllowlistEntry(entryId: string): {
    readonly removed: boolean;
    readonly entries: TavernDomainAllowlistEntry[];
  };

  // Precompiled routing matrix cache (routing-cache/<cacheKey>.json)
  getRoutingMatrix(cacheKey: string): TavernRoleRoutingMatrix | null;
  saveRoutingMatrix(matrix: TavernRoleRoutingMatrix): TavernRoleRoutingMatrix;
  writeRoutingMatrixCache(
    matrix: TavernRoleRoutingMatrix,
    options?: { readonly expectedCacheKey?: string },
  ): TavernRoleRoutingMatrix;
  findLatestRoutingMatrixForPreset(presetId: string): TavernRoleRoutingMatrix | null;
  deleteRoutingMatricesForPreset(presetId: string): number;
}

function resolveDefaultBaseDir(): string {
  return path.join(resolveHostPathsPort().getUserDataDir(), TAVERN_COMPAT_SUBDIR);
}

/**
 * Creates a filesystem-backed `<userData>/tavern-compat/` global asset store.
 * Zero pre-installed or bundled assets; all mutations use atomic temp+fsync+rename writes.
 */
export function createTavernAssetStore(options: TavernAssetStoreOptions = {}): TavernAssetStore {
  const getBaseDir = (): string => path.resolve(options.baseDir ?? resolveDefaultBaseDir());

  const resolveSubfile = (subdir: string, id: string, label: string): string => {
    const safeId = assertSafeTavernId(id, label);
    const dir = path.join(getBaseDir(), subdir);
    return assertStrictlyContained(dir, path.join(dir, `${safeId}.json`));
  };

  const resolveRootFile = (filename: string): string =>
    assertStrictlyContained(getBaseDir(), path.join(getBaseDir(), filename));

  const resolveProjectScriptFile = (
    projectId: string,
    scriptId: string,
    leaf: 'storage.json' | 'metadata.json',
  ): string => {
    const safeProj = assertSafeTavernId(projectId, 'projectId');
    const safeScript = assertSafeTavernId(scriptId, 'scriptId');
    const stateRoot = path.join(getBaseDir(), 'project-state');
    return assertStrictlyContained(stateRoot, path.join(stateRoot, safeProj, safeScript, leaf));
  };

  const readDisclaimersRaw = (): TavernDisclaimerReceipt[] =>
    readValidatedJsonArray(
      resolveRootFile('disclaimer-receipts.json'),
      tavernDisclaimerReceiptSchema,
    );

  const readAllowlistRaw = (): TavernDomainAllowlistEntry[] =>
    readValidatedJsonArray(
      resolveRootFile('domain-allowlist.json'),
      tavernDomainAllowlistEntrySchema,
    );

  return {
    getBaseDir,

    listDisclaimers(): TavernDisclaimerReceipt[] {
      return readDisclaimersRaw();
    },

    isModuleUnlocked(): boolean {
      return readDisclaimersRaw().some((r) => r.scope === 'module_unlock');
    },

    hasScriptDisclaimer(target: { readonly scriptId?: string; readonly sha256: string }): boolean {
      const normalizedSha = target.sha256.trim().toLowerCase();
      return readDisclaimersRaw().some(
        (r) =>
          r.scope === 'script_import' &&
          r.sha256 === normalizedSha &&
          (!target.scriptId || r.targetId === target.scriptId || r.targetId === normalizedSha),
      );
    },

    recordDisclaimer(receipt: TavernDisclaimerReceipt): TavernDisclaimerReceipt {
      const parsed = tavernDisclaimerReceiptSchema.parse(receipt);
      const current = readDisclaimersRaw();
      const filtered = current.filter(
        (item) =>
          !(
            item.scope === parsed.scope &&
            item.targetId === parsed.targetId &&
            item.sha256 === parsed.sha256
          ),
      );
      filtered.push(parsed);
      writeJsonAtomic(resolveRootFile('disclaimer-receipts.json'), filtered);
      return parsed;
    },

    listPresets(): TavernAssetSummary[] {
      return listValidatedSummaries(
        path.join(getBaseDir(), 'presets'),
        tavernPresetAssetSchema,
        toPresetSummary,
      );
    },

    getPreset(presetId: string): TavernPresetAsset | null {
      return readValidatedJsonFile(
        resolveSubfile('presets', presetId, 'presetId'),
        tavernPresetAssetSchema,
      );
    },

    savePreset(preset: TavernPresetAsset): TavernPresetAsset {
      const parsed = tavernPresetAssetSchema.parse(preset);
      writeJsonAtomic(resolveSubfile('presets', parsed.id, 'presetId'), parsed);
      return parsed;
    },

    deletePreset(presetId: string): boolean {
      const filePath = resolveSubfile('presets', presetId, 'presetId');
      if (!existsSync(filePath)) return false;
      unlinkSync(filePath);
      return true;
    },

    listScripts(): TavernAssetSummary[] {
      return listValidatedSummaries(
        path.join(getBaseDir(), 'scripts'),
        tavernScriptAssetSchema,
        toScriptSummary,
      );
    },

    getScript(scriptId: string): TavernScriptAsset | null {
      return readValidatedJsonFile(
        resolveSubfile('scripts', scriptId, 'scriptId'),
        tavernScriptAssetSchema,
      );
    },

    saveScript(script: TavernScriptAsset): TavernScriptAsset {
      const parsed = tavernScriptAssetSchema.parse(script);
      writeJsonAtomic(resolveSubfile('scripts', parsed.id, 'scriptId'), parsed);
      return parsed;
    },

    deleteScript(scriptId: string): boolean {
      const filePath = resolveSubfile('scripts', scriptId, 'scriptId');
      if (!existsSync(filePath)) return false;
      unlinkSync(filePath);
      return true;
    },

    listRegexSets(): TavernAssetSummary[] {
      return listValidatedSummaries(
        path.join(getBaseDir(), 'regex'),
        tavernRegexSetAssetSchema,
        toRegexSetSummary,
      );
    },

    getRegexSet(regexSetId: string): TavernRegexSetAsset | null {
      return readValidatedJsonFile(
        resolveSubfile('regex', regexSetId, 'regexSetId'),
        tavernRegexSetAssetSchema,
      );
    },

    saveRegexSet(regexSet: TavernRegexSetAsset): TavernRegexSetAsset {
      const parsed = tavernRegexSetAssetSchema.parse(regexSet);
      const filePath = resolveSubfile('regex', parsed.id, 'regexSetId');
      writeJsonAtomic(filePath, parsed);
      return parsed;
    },

    deleteRegexSet(regexSetId: string): boolean {
      const filePath = resolveSubfile('regex', regexSetId, 'regexSetId');
      if (!existsSync(filePath)) return false;
      unlinkSync(filePath);
      return true;
    },

    getPluginDefaults(scriptId: string): Record<string, unknown> | null {
      const filePath = resolveSubfile('plugin-defaults', scriptId, 'scriptId');
      try {
        const raw = readJsonFileOrNull(filePath);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        return raw as Record<string, unknown>;
      } catch {
        return null;
      }
    },

    savePluginDefaults(scriptId: string, defaults: Record<string, unknown>): void {
      const filePath = resolveSubfile('plugin-defaults', scriptId, 'scriptId');
      writeJsonAtomic(filePath, defaults);
    },

    deletePluginDefaults(scriptId: string): boolean {
      const filePath = resolveSubfile('plugin-defaults', scriptId, 'scriptId');
      if (!existsSync(filePath)) return false;
      unlinkSync(filePath);
      return true;
    },

    readProjectScriptStorage(projectId: string, scriptId: string): Record<string, string> {
      const filePath = resolveProjectScriptFile(projectId, scriptId, 'storage.json');
      try {
        const raw = readJsonFileOrNull(filePath);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        return sanitizeStringRecord(raw as Record<string, unknown>);
      } catch {
        return {};
      }
    },

    writeProjectScriptStorage(
      projectId: string,
      scriptId: string,
      data: Record<string, string>,
    ): void {
      const filePath = resolveProjectScriptFile(projectId, scriptId, 'storage.json');
      writeJsonAtomic(filePath, sanitizeStringRecord(data));
    },

    readProjectScriptMetadata(projectId: string, scriptId: string): Record<string, unknown> {
      const filePath = resolveProjectScriptFile(projectId, scriptId, 'metadata.json');
      try {
        const raw = readJsonFileOrNull(filePath);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        return raw as Record<string, unknown>;
      } catch {
        return {};
      }
    },

    writeProjectScriptMetadata(
      projectId: string,
      scriptId: string,
      data: Record<string, unknown>,
    ): void {
      const filePath = resolveProjectScriptFile(projectId, scriptId, 'metadata.json');
      writeJsonAtomic(filePath, data);
    },

    clearProjectState(projectId: string): void {
      const safeProj = assertSafeTavernId(projectId, 'projectId');
      const stateRoot = path.join(getBaseDir(), 'project-state');
      const projectDir = assertStrictlyContained(stateRoot, path.join(stateRoot, safeProj));
      if (existsSync(projectDir)) {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },

    listDomainAllowlist(projectId?: string): TavernDomainAllowlistEntry[] {
      const entries = readAllowlistRaw();
      if (!projectId) return entries;
      const safeProj = assertSafeTavernId(projectId, 'projectId');
      return entries.filter((e) => e.projectId === safeProj || e.projectId === '*');
    },

    upsertDomainAllowlistEntry(entry: TavernDomainAllowlistEntry): TavernDomainAllowlistEntry[] {
      const parsed = tavernDomainAllowlistEntrySchema.parse({
        ...entry,
        hostname: entry.hostname.trim().toLowerCase(),
      });
      if (parsed.projectId !== '*') assertSafeTavernId(parsed.projectId, 'projectId');
      assertSafeTavernId(parsed.scriptId, 'scriptId');
      const current = readAllowlistRaw();
      const filtered = current.filter(
        (item) =>
          item.id !== parsed.id &&
          !(
            item.projectId === parsed.projectId &&
            item.scriptId === parsed.scriptId &&
            item.hostname.toLowerCase() === parsed.hostname
          ),
      );
      filtered.push(parsed);
      writeJsonAtomic(resolveRootFile('domain-allowlist.json'), filtered);
      return filtered;
    },

    revokeDomainAllowlistEntry(entryId: string): {
      readonly removed: boolean;
      readonly entries: TavernDomainAllowlistEntry[];
    } {
      const current = readAllowlistRaw();
      const next = current.filter((item) => item.id !== entryId);
      const removed = next.length !== current.length;
      if (removed) {
        writeJsonAtomic(resolveRootFile('domain-allowlist.json'), next);
      }
      return { removed, entries: next };
    },

    getRoutingMatrix(cacheKey: string): TavernRoleRoutingMatrix | null {
      const filePath = resolveSubfile('routing-cache', cacheKey, 'cacheKey');
      try {
        const raw = readJsonFileOrNull(filePath);
        if (raw === null) return null;
        const parsed = tavernRoleRoutingMatrixSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },

    saveRoutingMatrix(matrix: TavernRoleRoutingMatrix): TavernRoleRoutingMatrix {
      const parsed = tavernRoleRoutingMatrixSchema.parse(matrix);
      const filePath = resolveSubfile('routing-cache', parsed.cacheKey, 'cacheKey');
      writeJsonAtomic(filePath, parsed);
      return parsed;
    },

    writeRoutingMatrixCache(
      matrix: TavernRoleRoutingMatrix,
      writeOpts?: { readonly expectedCacheKey?: string },
    ): TavernRoleRoutingMatrix {
      const parsed = tavernRoleRoutingMatrixSchema.parse(matrix);
      if (writeOpts?.expectedCacheKey && parsed.cacheKey !== writeOpts.expectedCacheKey) {
        throw new Error(
          `Routing matrix cacheKey mismatch: expected "${writeOpts.expectedCacheKey}", got "${parsed.cacheKey}".`,
        );
      }
      const filePath = resolveSubfile('routing-cache', parsed.cacheKey, 'cacheKey');
      const existingRaw = (() => {
        try {
          const raw = readJsonFileOrNull(filePath);
          if (raw === null) return null;
          const res = tavernRoleRoutingMatrixSchema.safeParse(raw);
          return res.success ? res.data : null;
        } catch {
          return null;
        }
      })();
      const shouldPreserveAnnotations =
        existingRaw !== null &&
        existingRaw.presetSha256 === parsed.presetSha256 &&
        existingRaw.smartAnnotations !== undefined &&
        Object.keys(existingRaw.smartAnnotations).length > 0 &&
        (!parsed.smartAnnotations || Object.keys(parsed.smartAnnotations).length === 0);
      const finalized = shouldPreserveAnnotations
        ? { ...parsed, smartAnnotations: existingRaw.smartAnnotations }
        : parsed;
      writeJsonAtomic(filePath, finalized);
      return finalized;
    },

    findLatestRoutingMatrixForPreset(presetId: string): TavernRoleRoutingMatrix | null {
      const safePresetId = assertSafeTavernId(presetId, 'presetId');
      const dir = path.join(getBaseDir(), 'routing-cache');
      let latest: TavernRoleRoutingMatrix | null = null;
      for (const file of listJsonFiles(dir)) {
        try {
          const parsed = tavernRoleRoutingMatrixSchema.safeParse(readJsonFileOrNull(file));
          if (!parsed.success || parsed.data.presetId !== safePresetId) continue;
          if (!latest || parsed.data.compiledAt > latest.compiledAt) {
            latest = parsed.data;
          }
        } catch {
          // Ignore malformed cache entries.
        }
      }
      return latest;
    },

    deleteRoutingMatricesForPreset(presetId: string): number {
      const safePresetId = assertSafeTavernId(presetId, 'presetId');
      const dir = path.join(getBaseDir(), 'routing-cache');
      let deleted = 0;
      for (const file of listJsonFiles(dir)) {
        try {
          const parsed = tavernRoleRoutingMatrixSchema.safeParse(readJsonFileOrNull(file));
          if (parsed.success && parsed.data.presetId === safePresetId) {
            unlinkSync(file);
            deleted += 1;
          }
        } catch {
          // Best-effort cache cleanup.
        }
      }
      return deleted;
    },
  };
}

let defaultAssetStore: TavernAssetStore | null = null;

export function getDefaultTavernAssetStore(): TavernAssetStore {
  if (!defaultAssetStore) {
    defaultAssetStore = createTavernAssetStore();
  }
  return defaultAssetStore;
}
