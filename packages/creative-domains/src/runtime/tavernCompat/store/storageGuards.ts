import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  isForbiddenProtoKey,
  type TavernAssetSummary,
  type TavernPresetAsset,
  type TavernRegexSetAsset,
  type TavernScriptAsset,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_DEVICE_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;

export const MAX_SCRIPT_STORAGE_KEYS = 512;
export const MAX_SCRIPT_STORAGE_VALUE_BYTES = 256 * 1024;

/**
 * Strictly validates a single filesystem path segment (id / projectId / cacheKey).
 * Rejects path traversal (`..`, `/`, `\`), null bytes, leading dots, and Windows device names.
 */
export function assertSafeTavernId(value: string, label = 'id'): string {
  if (typeof value !== 'string') {
    throw new Error(`tavern-compat/invalid-${label}: expected string`);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    !SAFE_SEGMENT_RE.test(trimmed) ||
    WINDOWS_DEVICE_NAME_RE.test(trimmed)
  ) {
    throw new Error(`tavern-compat/invalid-${label}: unsafe segment "${value}"`);
  }
  return trimmed;
}

/** Derives a safe, deterministic project state key when no registered 5-digit projectId is supplied. */
export function deriveSafeTavernProjectId(
  projectPath: string,
  explicitProjectId?: string | null,
): string {
  if (typeof explicitProjectId === 'string' && explicitProjectId.trim().length > 0) {
    return assertSafeTavernId(explicitProjectId.trim(), 'projectId');
  }
  const normalized = path.resolve(projectPath).replace(/\\/g, '/');
  const folded = process.platform === 'linux' ? normalized : normalized.toLowerCase();
  const digest = createHash('sha256').update(folded, 'utf-8').digest('hex').slice(0, 16);
  return `proj-${digest}`;
}

export function assertStrictlyContained(rootDir: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`tavern-compat/path-escape: "${resolvedTarget}" escapes "${resolvedRoot}"`);
  }
  return resolvedTarget;
}

export function readJsonFileOrNull(filePath: string): unknown | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf-8');
  if (Buffer.byteLength(raw, 'utf-8') > MAX_JSON_FILE_BYTES) {
    throw new Error(`tavern-compat/file-too-large: ${path.basename(filePath)}`);
  }
  return JSON.parse(raw) as unknown;
}

export function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
}

export function listJsonFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'),
    )
    .map((entry) => path.join(dirPath, entry.name))
    .sort();
}

export function sanitizeStringRecord(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && !isForbiddenProtoKey(k)) {
      out[k] = v;
    }
  }
  return out;
}

export interface SandboxStorageMutationEvent {
  readonly projectId: string;
  readonly scriptId: string;
  readonly action: 'set' | 'remove' | 'clear';
  readonly key?: string;
  readonly value?: string;
}

export interface ScriptStorageBackend {
  readProjectScriptStorage(projectId: string, scriptId: string): Record<string, string>;
  writeProjectScriptStorage(
    projectId: string,
    scriptId: string,
    data: Record<string, string>,
  ): void;
}

/**
 * Hardened host-side persistence for sandbox `localStorage` mutations (B3):
 * validates safe `projectId`/`scriptId`, rejects prototype-pollution keys,
 * enforces per-script key count (<=512) & value byte size (<=256 KiB), and never throws.
 */
export function applySandboxedStorageMutation(
  store: ScriptStorageBackend,
  ev: SandboxStorageMutationEvent,
  onRejected?: (err: unknown) => void,
): boolean {
  try {
    const projectId = assertSafeTavernId(ev.projectId, 'projectId');
    const scriptId = assertSafeTavernId(ev.scriptId, 'scriptId');
    if (ev.action === 'clear') {
      store.writeProjectScriptStorage(projectId, scriptId, {});
      return true;
    }
    if (!ev.key || isForbiddenProtoKey(ev.key)) return false;
    const prev = store.readProjectScriptStorage(projectId, scriptId);
    const next = sanitizeStringRecord(prev);
    if (ev.action === 'remove') {
      delete next[ev.key];
      store.writeProjectScriptStorage(projectId, scriptId, next);
      return true;
    }
    if (
      typeof ev.value !== 'string' ||
      Buffer.byteLength(ev.value, 'utf-8') > MAX_SCRIPT_STORAGE_VALUE_BYTES
    ) {
      return false;
    }
    if (!(ev.key in next) && Object.keys(next).length >= MAX_SCRIPT_STORAGE_KEYS) {
      return false;
    }
    next[ev.key] = ev.value;
    store.writeProjectScriptStorage(projectId, scriptId, next);
    return true;
  } catch (err) {
    onRejected?.(err);
    return false;
  }
}

export function toPresetSummary(preset: TavernPresetAsset): TavernAssetSummary {
  return {
    id: preset.id,
    name: preset.name,
    sha256: preset.sha256,
    importedAt: preset.importedAt,
    originalFilename: preset.originalFilename,
    itemCount: preset.prompts.length,
  };
}

export function toScriptSummary(script: TavernScriptAsset): TavernAssetSummary {
  return {
    id: script.id,
    name: script.name,
    sha256: script.sha256,
    importedAt: script.importedAt,
    ...(script.originalFilename ? { originalFilename: script.originalFilename } : {}),
    itemCount: script.button?.buttons.length ?? 0,
    sourceKind: script.sourceKind,
    ...(script.sourcePresetId ? { sourcePresetId: script.sourcePresetId } : {}),
    disclaimerAcceptedAt: script.disclaimerAcceptedAt,
    ...(script.overlapAssessment ? { overlapAssessment: script.overlapAssessment } : {}),
  };
}

export function toRegexSetSummary(regexSet: TavernRegexSetAsset): TavernAssetSummary {
  return {
    id: regexSet.id,
    name: regexSet.name,
    sha256: regexSet.sha256,
    importedAt: regexSet.importedAt,
    ...(regexSet.originalFilename ? { originalFilename: regexSet.originalFilename } : {}),
    itemCount: regexSet.scripts.length,
    sourceKind: regexSet.sourceKind,
    ...(regexSet.sourcePresetId ? { sourcePresetId: regexSet.sourcePresetId } : {}),
  };
}

interface SafeParseSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
}

export function readValidatedJsonFile<T>(filePath: string, schema: SafeParseSchema<T>): T | null {
  try {
    const raw = readJsonFileOrNull(filePath);
    if (raw === null) return null;
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function readValidatedJsonArray<T>(filePath: string, schema: SafeParseSchema<T>): T[] {
  try {
    const raw = readJsonFileOrNull(filePath);
    if (!Array.isArray(raw)) return [];
    const valid: T[] = [];
    for (const item of raw) {
      const parsed = schema.safeParse(item);
      if (parsed.success) valid.push(parsed.data);
    }
    return valid;
  } catch {
    return [];
  }
}

export function listValidatedSummaries<T>(
  dirPath: string,
  schema: SafeParseSchema<T>,
  toSummary: (asset: T) => TavernAssetSummary,
): TavernAssetSummary[] {
  const summaries: TavernAssetSummary[] = [];
  for (const file of listJsonFiles(dirPath)) {
    const item = readValidatedJsonFile(file, schema);
    if (item !== null) summaries.push(toSummary(item));
  }
  return summaries.sort((a, b) => b.importedAt.localeCompare(a.importedAt));
}
