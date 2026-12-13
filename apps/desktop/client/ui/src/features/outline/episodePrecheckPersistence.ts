import {
  episodeBatchReviewReportSchema,
  type EpisodeBatchReviewReport,
} from '@closure/shared-contracts';
import { createEntry, readFile, writeFile } from '../../shared/api/filesystem';
import {
  readTypedStorage,
  removeTypedStorage,
  STORAGE_KEYS,
  writeTypedStorage,
} from '../../shared/store/storage';
import { normalizePath } from '../../shared/utils/paths';

export interface PersistedEpisodePrecheckRecord {
  version: 1;
  projectPath: string;
  phaseId: string;
  updatedAtMs: number;
  rangePreset?: string;
  report: EpisodeBatchReviewReport;
}

const MEMORY_CACHE = new Map<string, PersistedEpisodePrecheckRecord>();

function cacheKey(projectPath: string, phaseId: string): string {
  return `${normalizePath(projectPath)}::${phaseId}`;
}

function storageKey(projectPath: string, phaseId: string): string {
  return STORAGE_KEYS.outlineEpisodePrecheck(
    encodeURIComponent(normalizePath(projectPath)),
    encodeURIComponent(phaseId),
  );
}

function safePhaseFilename(phaseId: string): string {
  const cleaned = phaseId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return cleaned || 'phase';
}

function precheckDirPath(projectPath: string): string {
  return normalizePath(`${projectPath}/.closure/outline-precheck`);
}

function precheckFilePath(projectPath: string, phaseId: string): string {
  return normalizePath(`${precheckDirPath(projectPath)}/${safePhaseFilename(phaseId)}.json`);
}

function parsePersistedRecord(
  raw: string | null | undefined,
  expectedProjectPath: string,
  expectedPhaseId: string,
): PersistedEpisodePrecheckRecord | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.phaseId !== expectedPhaseId) return null;
    if (
      typeof parsed.projectPath === 'string' &&
      normalizePath(parsed.projectPath) !== normalizePath(expectedProjectPath)
    ) {
      return null;
    }
    const reportCheck = episodeBatchReviewReportSchema.safeParse(parsed.report);
    if (!reportCheck.success) return null;
    const updatedAtMs =
      typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs)
        ? parsed.updatedAtMs
        : Date.now();
    return {
      version: 1,
      projectPath: normalizePath(expectedProjectPath),
      phaseId: expectedPhaseId,
      updatedAtMs,
      ...(typeof parsed.rangePreset === 'string' ? { rangePreset: parsed.rangePreset } : {}),
      report: reportCheck.data,
    };
  } catch {
    return null;
  }
}

export function getCachedEpisodePrecheck(
  projectPath: string | null | undefined,
  phaseId: string | null | undefined,
): PersistedEpisodePrecheckRecord | null {
  if (!projectPath || !phaseId) return null;
  const key = cacheKey(projectPath, phaseId);
  const mem = MEMORY_CACHE.get(key);
  if (mem) return mem;
  const localRaw = readTypedStorage(storageKey(projectPath, phaseId));
  const parsed = parsePersistedRecord(localRaw, projectPath, phaseId);
  if (parsed) {
    MEMORY_CACHE.set(key, parsed);
    return parsed;
  }
  return null;
}

export async function loadPersistedEpisodePrecheck(
  projectPath: string | null | undefined,
  phaseId: string | null | undefined,
): Promise<PersistedEpisodePrecheckRecord | null> {
  if (!projectPath || !phaseId) return null;
  const cached = getCachedEpisodePrecheck(projectPath, phaseId);
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.closureDesktop?.fs?.readFile === 'function'
    ) {
      const diskRaw = await readFile(precheckFilePath(projectPath, phaseId));
      const parsed = parsePersistedRecord(diskRaw, projectPath, phaseId);
      if (parsed) {
        if (!cached || parsed.updatedAtMs >= cached.updatedAtMs) {
          MEMORY_CACHE.set(cacheKey(projectPath, phaseId), parsed);
          writeTypedStorage(storageKey(projectPath, phaseId), JSON.stringify(parsed));
          return parsed;
        }
      }
    }
  } catch {
    // Fallback cleanly to memory/localStorage cache
  }
  return cached;
}

export async function savePersistedEpisodePrecheck(
  projectPath: string | null | undefined,
  phaseId: string | null | undefined,
  report: EpisodeBatchReviewReport,
  rangePreset?: string,
): Promise<PersistedEpisodePrecheckRecord | null> {
  if (!projectPath || !phaseId) return null;
  const record: PersistedEpisodePrecheckRecord = {
    version: 1,
    projectPath: normalizePath(projectPath),
    phaseId,
    updatedAtMs: Date.now(),
    ...(rangePreset ? { rangePreset } : {}),
    report,
  };
  const json = JSON.stringify(record, null, 2);
  MEMORY_CACHE.set(cacheKey(projectPath, phaseId), record);

  writeTypedStorage(storageKey(projectPath, phaseId), json);

  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.closureDesktop?.fs?.writeFile === 'function'
    ) {
      const closureDir = normalizePath(`${projectPath}/.closure`);
      const targetDir = precheckDirPath(projectPath);
      const targetFile = precheckFilePath(projectPath, phaseId);
      if (typeof window.closureDesktop.fs.createEntry === 'function') {
        await createEntry(closureDir, true).catch(() => false);
        await createEntry(targetDir, true).catch(() => false);
        await createEntry(targetFile, false).catch(() => false);
      }
      await writeFile(targetFile, json);
    }
  } catch {
    // Memory + localStorage persistence remains valid even if desktop FS write fails
  }
  return record;
}

export async function clearPersistedEpisodePrecheck(
  projectPath: string | null | undefined,
  phaseId: string | null | undefined,
): Promise<void> {
  if (!projectPath || !phaseId) return;
  MEMORY_CACHE.delete(cacheKey(projectPath, phaseId));
  removeTypedStorage(storageKey(projectPath, phaseId));
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.closureDesktop?.fs?.writeFile === 'function'
    ) {
      await writeFile(precheckFilePath(projectPath, phaseId), '');
    }
  } catch {
    // Ignore
  }
}

export function resetEpisodePrecheckMemoryCacheForTest(): void {
  MEMORY_CACHE.clear();
}
