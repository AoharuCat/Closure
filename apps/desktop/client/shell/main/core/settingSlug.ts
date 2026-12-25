/**
 * Pure setting-doc slug validation & normalization helpers.
 * Extracted from `ipc/toolHandlers/settingMdHandlers.ts` so `core/workbenchEffects.ts`,
 * `runtime/researchAuthor/`, and `runtime/deepInquiry/` have zero upward `ipc/` imports.
 * Note: `resolveSettingMdTarget` (which scans `settings/*.md` via `db/settingMdPaths`)
 * stays optionally DI-backed via `registerSettingMdListFn` so `core/` stays zero-upward-dep.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { settingMdUpdateRequestSchema } from '@closure/shared-contracts';

const SETTING_SLUG_MAX_LEN = 80;
const MAX_CONFLICT_ATTEMPTS = 100;

const WINDOWS_RESERVED = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

export function slugifySettingDoc(input: string): string {
  const stem = input.replace(/\.md$/i, '');
  let slug = stem
    .replace(/[^\w一-鿿-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SETTING_SLUG_MAX_LEN)
    .replace(/^-+|-+$/g, '');
  if (!slug) slug = 'untitled';
  if (WINDOWS_RESERVED.has(slug.toLowerCase())) slug = `${slug}-doc`;
  return slug;
}

export function isSafeSettingSlug(input: string): boolean {
  const s = input.trim();
  if (!s || s.length > SETTING_SLUG_MAX_LEN) return false;
  if (s !== input) return false;
  if (s.startsWith('.')) return false;
  if (s.includes('..')) return false;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (WINDOWS_RESERVED.has(s.toLowerCase())) return false;
  return /^[\w一-鿿][\w一-鿿-]*$/.test(s);
}

export type ListSettingMdFilesFn = (
  projectDir: string,
) => ReadonlyArray<{ settingId: string; filePath: string }>;

const LIST_SYM = Symbol.for('closure.settingSlugListFilesFn');

export function registerSettingMdListFilesFn(fn: ListSettingMdFilesFn | null): void {
  (globalThis as Record<symbol, unknown>)[LIST_SYM] = fn;
}

function listSettingMdFilesViaHook(
  projectDir: string,
): ReadonlyArray<{ settingId: string; filePath: string }> {
  const fn = (globalThis as Record<symbol, unknown>)[LIST_SYM] as
    | ListSettingMdFilesFn
    | null
    | undefined;
  return typeof fn === 'function' ? fn(projectDir) : [];
}

/** Conflict-free slug for `create_file`; uses injected `listSettingMdFiles` hook when registered. */
export function pickConflictFreeSettingSlug(
  projectDir: string,
  baseSlug: string,
  existingIdsOverride?: ReadonlySet<string>,
): string {
  let existingIds: ReadonlySet<string>;
  if (existingIdsOverride) {
    existingIds = existingIdsOverride;
  } else {
    try {
      existingIds = new Set(listSettingMdFilesViaHook(projectDir).map((f) => f.settingId));
    } catch {
      existingIds = new Set();
    }
  }
  const settingsDir = path.join(projectDir, 'settings');
  const taken = (slug: string): boolean =>
    // sync-fs-allow: moved-security-guard
    existingIds.has(slug) || existsSync(path.join(settingsDir, `${slug}.md`));
  if (!taken(baseSlug)) return baseSlug;
  for (let n = 2; n <= MAX_CONFLICT_ATTEMPTS; n += 1) {
    const candidate = `${baseSlug}-${n}`;
    if (!taken(candidate)) return candidate;
  }
  return `${baseSlug}-${Date.now()}`;
}

/** Same concrete target algorithm for native grant boundary and held-lock writer. */
export function resolveSettingMdTarget(
  projectDir: string,
  params: Record<string, unknown>,
  filesOverride?: ReadonlyArray<{ settingId: string; filePath: string }>,
): string {
  const parsed = settingMdUpdateRequestSchema.parse(params);
  const files = filesOverride ?? listSettingMdFilesViaHook(projectDir);
  if (parsed.settingId !== undefined) {
    if (!isSafeSettingSlug(parsed.settingId)) throw new Error('workbench-setting-id-invalid');
    const expectedPath = path.resolve(projectDir, 'settings', `${parsed.settingId}.md`);
    if (
      files.some(
        (file) =>
          file.settingId === parsed.settingId && path.resolve(file.filePath) !== expectedPath,
      )
    )
      throw new Error('workbench-setting-id-path-conflict');
    return parsed.settingId;
  }
  const create = parsed.actions.find((action) => action.op === 'create_file');
  if (!create || create.op !== 'create_file') throw new Error('workbench-setting-target-required');
  return pickConflictFreeSettingSlug(
    projectDir,
    slugifySettingDoc(create.title),
    new Set(files.map((f) => f.settingId)),
  );
}
