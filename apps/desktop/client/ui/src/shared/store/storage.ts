/**
 * Single-source typed renderer storage gateway.
 *
 * All renderer `localStorage` access MUST go through this module (enforced by
 * `scripts/check-architecture.mjs` rule `no-bare-renderer-localstorage`).
 * Legacy `orison_` prefix compatibility has been retired in 0.5.0.
 */

export const STORAGE_PREFIX = 'closure_';

/**
 * Retained type-compatible error export for cross-package test imports;
 * legacy `orison_` prefix migration itself has been retired in 0.5.0.
 */
export class StorageNamespaceError extends Error {
  constructor(
    readonly key: string,
    readonly reason: 'conflict' | 'write-unconfirmed',
  ) {
    super(`closure-storage-${reason}:${key}`);
  }
}

/**
 * Canonical registry of direct-key and scoped-prefix renderer storage keys.
 * Direct keys preserve their exact historical storage key strings to avoid
 * invalidating active 0.5.0 user state while centralizing every key in one place.
 */
export const STORAGE_KEYS = {
  // App / UI settings & preferences
  streamCursorBlink: 'closure.streamCursorBlink',
  localeHint: 'closure:locale-hint',
  diagnosticPrompts: 'closure-diagnostic-prompts',
  agentSessionTitles: 'closure:agent-session-titles',
  customThemeSeed: 'closure:custom-theme-seed:v1',
  composerBeamStyle: 'closure:composer-beam-style:v1',

  // Model provisioning
  antigravityAutoProvisionDismissed: 'closure:antigravity-cli:auto-provision-dismissed',
  antigravityAutoProvisionedKeyIds: 'closure:antigravity-cli:auto-provisioned-key-ids',

  // Writing rules & writing workspace drawers
  legacyWritingPresets: 'closure.writingPresets.v1',
  writingReferenceDrawerOpen: 'closure.writing.referenceDrawerOpen.v1',
  writingReferenceDrawerWidth: 'closure.writing.referenceDrawerWidth.v1',
  auditRescueDrawerWidth: 'closure.writing.auditRescueDrawerWidth.v1',

  // Studio settings pages
  studioPreferences: 'closure.studio.preferences',
  studioBlankModel: 'nps.blank-model',
  studioService: 'closure.studio.service',
  studioNetwork: 'closure.studio.network',
  studioUsage: 'closure.studio.usage',

  // Scoped prefixes (used with key builders below and `listStorageKeysWithPrefix`)
  prefixes: {
    atlasManagedImage: 'closure.atlas.managed-image:',
    atlasStoryAuthoring: 'closure.atlas.story-authoring:',
    atlasArchiveAdoption: 'closure.atlas.archive-adoption:',
    outlineEpisodeLocationRefs: 'closure.outline.epLocationRefs.v1:',
    outlineEpisodePrecheck: 'closure:outline-precheck:v1:',
    writingPreAuditSnapshot: 'closure.writing.preAuditSnapshot.v1:',
    writingDismissedSpatialIssues: 'closure.writing.dismissedSpatialIssues.v1:',
    writingConsultationModes: 'closure.writing.consultationModes.v1:',
    writingCandidateTitles: 'closure.writing.candidateTitles.v1:',
    writingChapterOverrides: 'closure.writing.chapterOverrides.v1:',
    /** Reserved for Visual Studio `StyleEvolutionLab` (per-project evolution workspace). */
    visualEvolutionState: 'closure:visual-evolution:v1:',
    dismissedEnhancedGoals: 'closure:enhanced-dismissed:v1:',
    dismissedOverviewCoverHints: 'closure:overview-cover-dismissed:v1:',
  },

  // Scoped key builders
  atlasManagedImage: (projectId: string) => `closure.atlas.managed-image:${projectId}`,
  atlasStoryAuthoring: (projectId: string) => `closure.atlas.story-authoring:${projectId}`,
  atlasArchiveAdoption: (projectId: string) => `closure.atlas.archive-adoption:${projectId}`,
  outlineEpisodeLocationRefs: (projectPath: string) =>
    `closure.outline.epLocationRefs.v1:${projectPath}`,
  outlineEpisodePrecheck: (encodedProjectPath: string, encodedPhaseId: string) =>
    `closure:outline-precheck:v1:${encodedProjectPath}::${encodedPhaseId}`,
  writingPreAuditSnapshot: (projectKey: string, chapterId: string) =>
    `closure.writing.preAuditSnapshot.v1:${projectKey}:${chapterId}`,
  writingDismissedSpatialIssues: (projectPath: string, chapterId: string) =>
    `closure.writing.dismissedSpatialIssues.v1:${projectPath}:${chapterId}`,
  writingConsultationModes: (projectPath: string) =>
    `closure.writing.consultationModes.v1:${projectPath}`,
  writingCandidateTitles: (projectPath: string) =>
    `closure.writing.candidateTitles.v1:${projectPath}`,
  writingChapterOverrides: (projectPath: string) =>
    `closure.writing.chapterOverrides.v1:${projectPath}`,
  /** Reserved for Visual Studio `StyleEvolutionLab` (`closure:visual-evolution:v1:${projectId}`). */
  visualEvolutionState: (projectId: string) => `closure:visual-evolution:v1:${projectId}`,
  dismissedEnhancedGoals: (projectKey: string) => `closure:enhanced-dismissed:v1:${projectKey}`,
  dismissedOverviewCoverHints: (projectId: string) =>
    `closure:overview-cover-dismissed:v1:${projectId}`,
} as const;

export type TypedStorageStaticKey = Exclude<
  {
    [K in keyof typeof STORAGE_KEYS]: (typeof STORAGE_KEYS)[K] extends string
      ? (typeof STORAGE_KEYS)[K]
      : never;
  }[keyof typeof STORAGE_KEYS],
  never
>;

export type TypedStoragePrefix = (typeof STORAGE_KEYS.prefixes)[keyof typeof STORAGE_KEYS.prefixes];

export interface TypedStorageAccessOptions {
  /**
   * When true, rethrows underlying `Storage` exceptions (quota / access denied)
   * instead of returning fallback/false. Used by fail-closed recovery flows.
   */
  throwOnError?: boolean;
}

export interface TypedJsonReadOptions<T> extends TypedStorageAccessOptions {
  /** Optional structural validator/normalizer; returning `null` yields `fallback`. */
  validate?: (parsed: unknown) => T | null;
}

export interface TypedJsonWriteOptions extends TypedStorageAccessOptions {
  /** Optional `JSON.stringify` indent spacing. */
  space?: number;
}

function getBrowserStorage(): Storage | null {
  if (typeof globalThis === 'undefined') return null;
  try {
    const candidate = globalThis.localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

/** Read a raw string by exact key from renderer storage. */
export function readTypedStorage(key: string, options?: TypedStorageAccessOptions): string | null {
  const store = getBrowserStorage();
  if (!store) return null;
  try {
    return store.getItem(key);
  } catch (error) {
    if (options?.throwOnError) throw error;
    return null;
  }
}

/** Write a raw string by exact key into renderer storage. Returns true on success. */
export function writeTypedStorage(
  key: string,
  value: string,
  options?: TypedStorageAccessOptions,
): boolean {
  const store = getBrowserStorage();
  if (!store) return false;
  try {
    store.setItem(key, value);
    return true;
  } catch (error) {
    if (options?.throwOnError) throw error;
    return false;
  }
}

/** Remove an entry by exact key from renderer storage. Returns true on success. */
export function removeTypedStorage(key: string, options?: TypedStorageAccessOptions): boolean {
  const store = getBrowserStorage();
  if (!store) return false;
  try {
    store.removeItem(key);
    return true;
  } catch (error) {
    if (options?.throwOnError) throw error;
    return false;
  }
}

/** Read and JSON-parse an entry by exact key with fallback and optional validation. */
export function readTypedJsonStorage<T>(
  key: string,
  fallback: T,
  options?: TypedJsonReadOptions<T>,
): T {
  const raw = readTypedStorage(key, options);
  if (raw === null || raw.length === 0) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (options?.validate) {
      const validated = options.validate(parsed);
      return validated === null ? fallback : validated;
    }
    return parsed as T;
  } catch (error) {
    if (options?.throwOnError) throw error;
    return fallback;
  }
}

/** JSON-serialize and write an entry by exact key. Returns true on success. */
export function writeTypedJsonStorage<T>(
  key: string,
  value: T,
  options?: TypedJsonWriteOptions,
): boolean {
  try {
    const serialized =
      options?.space !== undefined
        ? JSON.stringify(value, null, options.space)
        : JSON.stringify(value);
    return writeTypedStorage(key, serialized, options);
  } catch (error) {
    if (options?.throwOnError) throw error;
    return false;
  }
}

/** List all renderer storage keys matching a given prefix (sorted lexicographically). */
export function listStorageKeysWithPrefix(prefix: string): string[] {
  const store = getBrowserStorage();
  if (!store) return [];
  try {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key !== null && key.startsWith(prefix)) {
        keys.push(key);
      }
    }
    keys.sort();
    return keys;
  } catch {
    return [];
  }
}

// ── Prefixed `closure_` namespace API (zero-breakage compatibility) ──────────

function readPrefixedRaw(key: string): string | null {
  return localStorage.getItem(STORAGE_PREFIX + key);
}

export function storageGet<T>(key: string, fallback: T): T {
  const raw = readPrefixedRaw(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function storageGetString(key: string, fallback: string): string {
  return readPrefixedRaw(key) ?? fallback;
}

export function storageSet(key: string, value: unknown): void {
  localStorage.setItem(
    STORAGE_PREFIX + key,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}

export function storageRemove(key: string): void {
  localStorage.removeItem(STORAGE_PREFIX + key);
}

export const storage = {
  getRaw: readPrefixedRaw,
  get: storageGet,
  getString: storageGetString,
  set: storageSet,
  remove: storageRemove,
};
