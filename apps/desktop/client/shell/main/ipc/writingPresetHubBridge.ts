import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  writingPresetSchema,
  type WritingPreset,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  resolveClosureConfigDir,
  resolveClosureDataDir,
} from '@closure/shell-core/bootstrap/closureUserDirs';
import { getLogger } from '@closure/shell-core/logger';
import { isSafePath } from '@closure/shell-core/core/pathGuard';
import {
  ADULT_DELETE_ERR,
  ADULT_SAVE_ERR,
  hasAdultStyleCard,
  hasLegacyAdultPresetFile,
  isAdultOnlyWritingPreset,
  isAdultOnlyWritingPresetPayload,
  isPlainObj,
  presetHubPackToWritingPreset,
  readJsonFileSync,
  readMigrationLedgerFile,
  readPresetHubPackFile,
  resolveHubPackPath,
  SAFE_PRESET_ID_RE,
  toAllowedPreset,
  writingPresetToPresetHubPack,
} from './writingPresetHubCodec';

export {
  hasAdultStyleCard,
  isAdultOnlyWritingPreset,
  isAdultOnlyWritingPresetPayload,
  presetHubPackToWritingPreset,
  writingPresetToPresetHubPack,
};

const LEGACY_SUBDIR = 'writing-presets';
const LEDGER_FILE = '.writing-presets-migration.json';
let presetHubRootOverride: string | null = null;
let closureUserHomeOverride: string | null = null;

export interface LegacyWritingPresetsMigrationReport {
  migratedCount: number;
  skippedCount: number;
  failedCount: number;
  migratedIds: string[];
}

export const setPresetHubDirOverride = (dir: string | null): void => {
  presetHubRootOverride = dir ? path.resolve(dir) : null;
};
export const setClosureUserHomeOverride = (dir: string | null): void => {
  closureUserHomeOverride = dir ? path.resolve(dir) : null;
};
export const getEffectiveClosureUserRoot = (): string =>
  closureUserHomeOverride
    ? path.join(closureUserHomeOverride, WORKSPACE_DIRECTORY_NAME)
    : resolveClosureConfigDir();

export function getEffectivePresetHubRoot(): string {
  if (presetHubRootOverride) return presetHubRootOverride;
  if (closureUserHomeOverride)
    return path.join(closureUserHomeOverride, WORKSPACE_DIRECTORY_NAME, 'preset-hub');
  return path.join(resolveClosureDataDir(), 'preset-hub');
}

export const getPresetHubPacksDir = (presetHubRoot?: string): string =>
  path.join(presetHubRoot ? path.resolve(presetHubRoot) : getEffectivePresetHubRoot(), 'packs');

export function getLegacyWritingPresetsCandidateDirs(): string[] {
  if (closureUserHomeOverride)
    return [path.join(closureUserHomeOverride, WORKSPACE_DIRECTORY_NAME, LEGACY_SUBDIR)];
  if (presetHubRootOverride) return [path.join(path.dirname(presetHubRootOverride), LEGACY_SUBDIR)];
  const cfg = path.join(resolveClosureConfigDir(), LEGACY_SUBDIR);
  const data = path.join(resolveClosureDataDir(), LEGACY_SUBDIR);
  return path.resolve(cfg) === path.resolve(data) ? [cfg] : [cfg, data];
}

/** Idempotently migrates legacy `writing-presets/*.json` into `preset-hub/packs/*.json` while preserving originals. */
export function migrateLegacyWritingPresetsToPresetHub(options?: {
  legacyDirs?: readonly string[];
  presetHubRoot?: string;
}): LegacyWritingPresetsMigrationReport {
  const hubRoot = options?.presetHubRoot
    ? path.resolve(options.presetHubRoot)
    : getEffectivePresetHubRoot();
  const packsDir = path.join(hubRoot, 'packs');
  const ledgerPath = path.join(hubRoot, LEDGER_FILE);
  const report: LegacyWritingPresetsMigrationReport = {
    migratedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    migratedIds: [],
  };
  let migratedIds: Record<string, string> | null = null;
  let dirty = false;

  for (const legacyDir of options?.legacyDirs ?? getLegacyWritingPresetsCandidateDirs()) {
    if (!existsSync(legacyDir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(legacyDir).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.json')) continue;
      const srcPath = path.join(legacyDir, entry);
      if (!isSafePath(legacyDir, srcPath)) continue;
      try {
        if (!statSync(srcPath).isFile()) continue;
        const parsed = writingPresetSchema.safeParse(readJsonFileSync(srcPath));
        const presetId = parsed.success ? parsed.data.presetId.trim() : '';
        if (!parsed.success || !SAFE_PRESET_ID_RE.test(presetId)) {
          report.failedCount += 1;
          continue;
        }
        migratedIds ??= readMigrationLedgerFile(ledgerPath);
        if (presetId in migratedIds) {
          report.skippedCount += 1;
          continue;
        }
        const targetPath = path.join(packsDir, `${presetId}.json`);
        if (!isSafePath(packsDir, targetPath)) {
          report.failedCount += 1;
          continue;
        }
        const now = new Date().toISOString();
        if (existsSync(targetPath)) {
          migratedIds[presetId] = now;
          dirty = true;
          report.skippedCount += 1;
          continue;
        }
        mkdirSync(packsDir, { recursive: true });
        const pack = writingPresetToPresetHubPack(parsed.data);
        atomicWriteFileSync(targetPath, `${JSON.stringify(pack, null, 2)}\n`, 'utf-8');
        migratedIds[presetId] = now;
        dirty = true;
        report.migratedCount += 1;
        report.migratedIds.push(presetId);
      } catch (err) {
        report.failedCount += 1;
        getLogger().warn(
          { srcPath, err: err instanceof Error ? err.message : String(err) },
          '[preset-hub:migrate-legacy] skip unreadable preset',
        );
      }
    }
  }
  if (dirty && migratedIds) {
    try {
      mkdirSync(hubRoot, { recursive: true });
      atomicWriteFileSync(
        ledgerPath,
        `${JSON.stringify({ version: 1, migratedIds }, null, 2)}\n`,
        'utf-8',
      );
    } catch {
      /* Non-fatal: existing target packs remain idempotent via existsSync. */
    }
  }
  return report;
}

export function listWritingPresetsFromHub(options?: { allowAdult?: boolean }): WritingPreset[] {
  const allowAdult = options?.allowAdult === true;
  migrateLegacyWritingPresetsToPresetHub();
  const packsDir = getPresetHubPacksDir();
  if (!existsSync(packsDir)) return [];
  const presets: WritingPreset[] = [];
  for (const entry of readdirSync(packsDir).sort()) {
    if (!entry.toLowerCase().endsWith('.json')) continue;
    const fullPath = path.join(packsDir, entry);
    if (!isSafePath(packsDir, fullPath) || !statSync(fullPath).isFile()) continue;
    const preset = toAllowedPreset(readPresetHubPackFile(fullPath), allowAdult);
    if (preset) presets.push(preset);
  }
  return presets;
}

export function loadWritingPresetFromHub(
  presetId: string,
  options?: { allowAdult?: boolean },
): WritingPreset | null {
  const filePath = resolveHubPackPath(getPresetHubPacksDir(), presetId);
  migrateLegacyWritingPresetsToPresetHub();
  return toAllowedPreset(readPresetHubPackFile(filePath), options?.allowAdult === true);
}

export function saveWritingPresetToHub(
  input: unknown,
  options?: { allowAdult?: boolean },
): WritingPreset {
  const now = new Date().toISOString();
  const rawObj = isPlainObj(input) ? input : {};
  const candidate = writingPresetSchema.parse({
    ...rawObj,
    createdAt: typeof rawObj.createdAt === 'string' && rawObj.createdAt ? rawObj.createdAt : now,
    updatedAt: now,
  });
  const filePath = resolveHubPackPath(getPresetHubPacksDir(), candidate.presetId);
  migrateLegacyWritingPresetsToPresetHub();
  const existing = readPresetHubPackFile(filePath);
  const adult = isAdultOnlyWritingPreset(candidate);
  const blocked =
    adult ||
    existing.isAdult ||
    hasLegacyAdultPresetFile(getLegacyWritingPresetsCandidateDirs(), candidate.presetId);
  if (options?.allowAdult !== true && blocked) throw new Error(ADULT_SAVE_ERR);
  const persisted: WritingPreset =
    adult && !candidate.isAdultR18Only ? { ...candidate, isAdultR18Only: true } : candidate;
  mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(
    filePath,
    `${JSON.stringify(writingPresetToPresetHubPack(persisted, existing.createdAt), null, 2)}\n`,
    'utf-8',
  );
  return persisted;
}

export function deleteWritingPresetFromHub(
  presetId: string,
  options?: { allowAdult?: boolean },
): { deleted: boolean } {
  const filePath = resolveHubPackPath(getPresetHubPacksDir(), presetId);
  migrateLegacyWritingPresetsToPresetHub();
  const legacyAdult = hasLegacyAdultPresetFile(
    getLegacyWritingPresetsCandidateDirs(),
    presetId.trim(),
  );
  const exists = existsSync(filePath);
  const existing = exists
    ? readPresetHubPackFile(filePath)
    : { isAdult: false, isWritingRules: false };
  if (options?.allowAdult !== true && (existing.isAdult || legacyAdult))
    throw new Error(ADULT_DELETE_ERR);
  if (!exists || !existing.isWritingRules) return { deleted: false };
  rmSync(filePath, { force: true });
  return { deleted: true };
}
