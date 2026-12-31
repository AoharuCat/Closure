import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  setTextModelReadinessProbe,
  stripStructuredRestrictedBlocks,
} from '@closure/desktop-agent';
import {
  detectConservativeRatingScope,
  isStyleExemplarLibraryActive,
  normalizeSettingMdContent,
  projectStyleExemplarLibrarySchema,
  type DeconStyleExemplarPack,
  type DeconStylePayload,
  type DeconStyleProperNoun,
  type Material,
  type ProjectStyleExemplarLibrary,
  type StyleExemplarItem,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { mergeDeconStyleCard } from '../decon/styleExport';
import { registerSelfWrite } from '../fs/projectWatcher';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { readRedactedModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { readTaskModelSlots } from '@closure/shell-core/config/taskModelSlots';
import { assertWritableSafePath, isSafePath } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';

export const STYLE_EXEMPLARS_REL_PATH = 'settings/style-exemplars.json';
const STYLE_EXEMPLARS_NOTIFY_PATH = '/settings/style-exemplars.json';
const STYLE_MD_NOTIFY_PATH = '/settings/style.md';
const RESTRICTED_STRIP_OPTS = { stripAdultOnly: true, stripAuthorOnly: true } as const;

export async function syncDeconExemplarPackToProject(
  projectPath: string,
  jobId: string,
  materialRef: string,
  pack: DeconStyleExemplarPack,
  syncedAt: string,
): Promise<ProjectStyleExemplarLibrary> {
  return writeProjectStyleExemplarLibrary(
    projectPath,
    projectStyleExemplarLibrarySchema.parse({
      schemaVersion: 1,
      enabled: true,
      muteAbstractStyleRules: true,
      densityTier: 'deep',
      ratingScope: pack.ratingScope,
      source: {
        kind: 'decon',
        jobId,
        materialId: pack.materialId,
        materialRef,
        bookTitle: pack.bookTitle,
        syncedAt,
      },
      exemplars: pack.exemplars,
      prohibitions: pack.prohibitions ?? [],
      sourceProperNouns: pack.sourceProperNouns,
      updatedAt: syncedAt,
    }),
  );
}

export function readStyleMdBodySync(projectPath: string): string {
  try {
    const p = path.join(projectPath, 'settings', 'style.md');
    return existsSync(p)
      ? readFileSync(p, 'utf-8')
          .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
          .trim()
      : '';
  } catch {
    return '';
  }
}

export function resolveStyleExemplarsPath(projectPath: string): string {
  return path.join(path.resolve(projectPath), 'settings', 'style-exemplars.json');
}

export function isDeconMaterialAdultRestrictedShared(material: Material | null): boolean {
  if (material === null) return false;
  return (
    detectConservativeRatingScope({
      explicitScope: material.ratingScope,
      name: material.name,
      filePath: material.provenance.sourcePath,
      title: material.provenance.description ?? undefined,
    }) === 'adult_only'
  );
}

export function sanitizeTextForAllAges(text: string): string {
  return stripStructuredRestrictedBlocks(text, RESTRICTED_STRIP_OPTS);
}

export function sanitizeExemplarItemsForTrack(
  items: readonly StyleExemplarItem[],
  allowAdult: boolean,
): StyleExemplarItem[] {
  if (allowAdult) return [...items];
  const out: StyleExemplarItem[] = [];
  for (const item of items) {
    if (item.ratingScope === 'adult_only') continue;
    const excerptText = sanitizeTextForAllAges(item.excerptText);
    if (excerptText.trim().length < 100) continue;
    const craftNote =
      item.craftNote !== undefined ? sanitizeTextForAllAges(item.craftNote).trim() : '';
    const { craftNote: _rawCraftNote, ...restItem } = item;
    out.push({
      ...restItem,
      title: sanitizeTextForAllAges(item.title) || item.title,
      moodTags: item.moodTags.map((t) => sanitizeTextForAllAges(t)).filter(Boolean),
      ...(craftNote ? { craftNote } : {}),
      excerptText,
      charCount: excerptText.length,
    });
  }
  return out;
}

function sanitizeProperNounsForTrack(
  nouns: readonly DeconStyleProperNoun[],
  allowAdult: boolean,
): DeconStyleProperNoun[] {
  if (allowAdult) return [...nouns];
  return nouns
    .map((n) => ({ ...n, term: sanitizeTextForAllAges(n.term).trim() }))
    .filter((n) => n.term.length >= 2);
}

export function sanitizeProhibitionsForTrack(
  prohibitions: readonly string[] | undefined,
  allowAdult: boolean,
): string[] {
  if (!prohibitions || prohibitions.length === 0) return [];
  if (allowAdult) return [...prohibitions];
  return prohibitions.map((p) => sanitizeTextForAllAges(p).trim()).filter(Boolean);
}

export function filterStyleExemplarLibraryForTrack(
  library: ProjectStyleExemplarLibrary | null,
  allowAdult: boolean,
): { library: ProjectStyleExemplarLibrary | null; hiddenByTrack: boolean } {
  if (!library) return { library: null, hiddenByTrack: false };
  if (!allowAdult && library.ratingScope === 'adult_only') {
    return { library: null, hiddenByTrack: true };
  }
  if (allowAdult) return { library, hiddenByTrack: false };
  return {
    library: {
      ...library,
      exemplars: sanitizeExemplarItemsForTrack(library.exemplars, false),
      prohibitions: sanitizeProhibitionsForTrack(library.prohibitions, false),
      sourceProperNouns: sanitizeProperNounsForTrack(library.sourceProperNouns, false),
    },
    hiddenByTrack: false,
  };
}

export function filterDeconExemplarPackForTrack(
  pack: DeconStyleExemplarPack | null,
  allowAdult: boolean,
): { exemplarPack: DeconStyleExemplarPack | null; hiddenByTrack: boolean } {
  if (!pack) return { exemplarPack: null, hiddenByTrack: false };
  if (!allowAdult && pack.ratingScope === 'adult_only') {
    return { exemplarPack: null, hiddenByTrack: true };
  }
  if (allowAdult) return { exemplarPack: pack, hiddenByTrack: false };
  const exemplars = sanitizeExemplarItemsForTrack(pack.exemplars, false);
  if (exemplars.length === 0) return { exemplarPack: null, hiddenByTrack: true };
  return {
    exemplarPack: {
      ...pack,
      exemplars,
      prohibitions: sanitizeProhibitionsForTrack(pack.prohibitions, false),
      sourceProperNouns: sanitizeProperNounsForTrack(pack.sourceProperNouns, false),
    },
    hiddenByTrack: false,
  };
}

export function readProjectStyleExemplarLibrarySync(
  projectPath: string,
): ProjectStyleExemplarLibrary | null {
  try {
    const filePath = resolveStyleExemplarsPath(projectPath);
    if (!isSafePath(path.resolve(projectPath), filePath)) return null;
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    const parsed = projectStyleExemplarLibrarySchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface ActiveProjectStyleExemplarState {
  readonly hasActiveStyleExemplars: boolean;
  readonly hiddenByTrack: boolean;
  readonly library: ProjectStyleExemplarLibrary | null;
  readonly sourceProperNouns: readonly DeconStyleProperNoun[];
}

export function loadActiveProjectStyleExemplarState(
  projectPath: string,
  allowAdult: boolean,
): ActiveProjectStyleExemplarState {
  const raw = readProjectStyleExemplarLibrarySync(projectPath);
  const filtered = filterStyleExemplarLibraryForTrack(raw, allowAdult);
  const active = isStyleExemplarLibraryActive(filtered.library);
  return {
    hasActiveStyleExemplars: active,
    hiddenByTrack: filtered.hiddenByTrack,
    library: filtered.library,
    sourceProperNouns: filtered.library?.sourceProperNouns ?? [],
  };
}

export function checkConfiguredTextModelForProject(_projectPath: string): {
  configured: boolean;
  reason?: string;
} {
  try {
    const config = readRedactedModelConfigFromDisk();
    const hasEnabledTextModel = config.keys.some((k) =>
      k.models.some((m) => m.enabled && m.capability === 'text' && m.id.trim().length > 0),
    );
    if (hasEnabledTextModel) return { configured: true };
    const slots = readTaskModelSlots();
    if (
      slots &&
      Object.values(slots).some((s) => Boolean(s?.keyId?.trim() && s?.modelId?.trim()))
    ) {
      return { configured: true };
    }
    return {
      configured: false,
      reason: 'no-enabled-text-model-key',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      configured: false,
      reason: msg || 'model-config-unreadable',
    };
  }
}

export function sanitizeStylePayloadForProjection(
  payload: DeconStylePayload,
  pack: DeconStyleExemplarPack,
  allowAdult: boolean,
): DeconStylePayload {
  if (allowAdult) return { ...payload, exemplarPack: pack };
  const sections = Object.fromEntries(
    Object.entries(payload.sections).map(([k, v]) => [k, v ? sanitizeTextForAllAges(v) : v]),
  ) as DeconStylePayload['sections'];
  return { ...payload, sections, exemplarPack: pack };
}

export function registerTextModelReadinessProbeBridge(): void {
  setTextModelReadinessProbe(checkConfiguredTextModelForProject);
}

export async function writeProjectStyleExemplarLibrary(
  projectPath: string,
  library: ProjectStyleExemplarLibrary,
): Promise<ProjectStyleExemplarLibrary> {
  const validated = projectStyleExemplarLibrarySchema.parse(library);
  const run = (): ProjectStyleExemplarLibrary => {
    const target = resolveStyleExemplarsPath(projectPath);
    assertWritableSafePath(target);
    mkdirSync(path.dirname(target), { recursive: true });
    registerSelfWrite(target);
    atomicWriteFileSync(target, `${JSON.stringify(validated, null, 2)}\n`, 'utf-8');
    try {
      notifyUI({ type: 'file:changed', projectPath, path: STYLE_EXEMPLARS_NOTIFY_PATH });
    } catch {
      // Best-effort UI notification in headless tests.
    }
    return validated;
  };
  return isProjectLockHeld(projectPath) ? run() : withProjectLock(projectPath, run);
}

/** Projects a `DeconStylePayload` (or exemplar pack summary) into `settings/style.md` preserving manual sections. */
export async function projectStyleExemplarsToStyleMd(
  projectPath: string,
  payload: DeconStylePayload,
  bookTitle: string,
): Promise<{ writtenSections: string[]; content: string }> {
  if (isShowcaseSandboxTarget({ projectDir: projectPath })) {
    return { writtenSections: [], content: '' };
  }
  const target = path.join(path.resolve(projectPath), 'settings', 'style.md');
  assertWritableSafePath(target);
  const run = () => {
    let existingBody: string | null = null;
    try {
      existingBody = normalizeSettingMdContent(readFileSync(target, 'utf-8')) ?? null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const merged = mergeDeconStyleCard(existingBody, payload, bookTitle || '未命名材料');
    mkdirSync(path.dirname(target), { recursive: true });
    registerSelfWrite(target);
    atomicWriteFileSync(target, merged.content, 'utf-8');
    return merged;
  };
  const merged = isProjectLockHeld(projectPath) ? run() : await withProjectLock(projectPath, run);
  try {
    notifyUI({ type: 'file:changed', projectPath, path: STYLE_MD_NOTIFY_PATH });
  } catch {
    // Best-effort notification.
  }
  return merged;
}
