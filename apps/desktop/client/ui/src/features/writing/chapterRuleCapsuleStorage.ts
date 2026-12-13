import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../../shared/store/storage';

export type ChapterConsultationMode = 'auto' | 'force_on' | 'off';

export function readDismissedSpatialIssueIds(
  projectPath: string | null,
  chapterId: string,
): string[] {
  if (!projectPath) return [];
  try {
    const raw = readTypedStorage(
      STORAGE_KEYS.writingDismissedSpatialIssues(projectPath, chapterId),
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
  } catch {
    return [];
  }
}

export function writeDismissedSpatialIssueIds(
  projectPath: string | null,
  chapterId: string,
  ids: readonly string[],
): void {
  if (!projectPath) return;
  writeTypedStorage(
    STORAGE_KEYS.writingDismissedSpatialIssues(projectPath, chapterId),
    JSON.stringify(Array.from(new Set(ids))),
  );
}

export function isValidConsultationMode(val: unknown): val is ChapterConsultationMode {
  return val === 'auto' || val === 'force_on' || val === 'off';
}

export function normalizeConsultationModesMap(
  raw: unknown,
): Record<string, ChapterConsultationMode> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, ChapterConsultationMode> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isValidConsultationMode(v)) out[k] = v;
  }
  return out;
}

export function readStoredConsultationModes(
  projectPath: string | null,
): Record<string, ChapterConsultationMode> {
  if (!projectPath) return {};
  try {
    const raw = readTypedStorage(STORAGE_KEYS.writingConsultationModes(projectPath));
    if (!raw) return {};
    return normalizeConsultationModesMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeStoredConsultationModes(
  projectPath: string | null,
  map: Record<string, ChapterConsultationMode>,
): void {
  if (!projectPath) return;
  writeTypedStorage(STORAGE_KEYS.writingConsultationModes(projectPath), JSON.stringify(map));
}

export function readStoredCandidates(projectPath: string | null): Record<string, string[]> {
  if (!projectPath) return {};
  try {
    const raw = readTypedStorage(STORAGE_KEYS.writingCandidateTitles(projectPath));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) {
        out[k] = v.filter(
          (item): item is string => typeof item === 'string' && item.trim().length > 0,
        );
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeStoredCandidates(
  projectPath: string | null,
  map: Record<string, string[]>,
): void {
  if (!projectPath) return;
  writeTypedStorage(STORAGE_KEYS.writingCandidateTitles(projectPath), JSON.stringify(map));
}
