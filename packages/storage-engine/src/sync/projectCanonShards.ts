import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, promises as fsPromises, readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';

export const CANON_LAYOUT_VERSION = 2 as const;
export const CANON_DIR_NAME = 'canon';

export type CanonShardName = 'outline' | 'scenes' | 'cards' | 'promises';

export const CANON_SHARD_NAMES: readonly CanonShardName[] = [
  'outline',
  'scenes',
  'cards',
  'promises',
] as const;

export const CANON_SHARD_FILES: Readonly<Record<CanonShardName, string>> = {
  outline: 'canon/outline.yaml',
  scenes: 'canon/scenes.yaml',
  cards: 'canon/cards.yaml',
  promises: 'canon/promises.yaml',
};

/**
 * Exhaustive domain partition of `ProjectDocument` heavy sections into 4 canon shards.
 * Every remaining `ProjectDocument` top-level key (`meta`, `narrative_domain`,
 * `creative_brief`, `creative_preferences`, `world_sim_v2`, `field_metadata`,
 * `storyboard`, `video`, plus any unknown future keys) remains in lightweight `project.yaml`.
 */
export const CANON_SHARD_KEYS: Readonly<Record<CanonShardName, readonly string[]>> = {
  outline: [
    'outline_v2',
    'episode_outlines',
    'novel',
    'growth_curve',
    'pacing_curve',
    'emotion_curve',
    'arc_registry',
  ],
  scenes: ['scene_graph', 'script'],
  cards: ['asset_cards', 'world_setting', 'relationship_graph', 'assets'],
  promises: ['promise_registry', 'info_release_map'],
};

export const CANON_SHARD_KEY_TO_SHARD: Readonly<Record<string, CanonShardName>> = (() => {
  const map: Record<string, CanonShardName> = {};
  for (const shardName of CANON_SHARD_NAMES) {
    for (const key of CANON_SHARD_KEYS[shardName]) {
      map[key] = shardName;
    }
  }
  return map;
})();

const CANON_PATH_TO_SHARD: Readonly<Record<string, CanonShardName>> = {
  'canon/outline.yaml': 'outline',
  'canon/scenes.yaml': 'scenes',
  'canon/cards.yaml': 'cards',
  'canon/promises.yaml': 'promises',
};

const CANON_LAYOUT_METADATA_KEYS = new Set(['canon_layout_version', 'canon_shards']);

export function normalizeCanonRelativePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function getCanonShardNameForPath(filePath: string): CanonShardName | null {
  return CANON_PATH_TO_SHARD[normalizeCanonRelativePath(filePath)] ?? null;
}

export function isCanonShardFilePath(filePath: string): boolean {
  return getCanonShardNameForPath(filePath) !== null;
}

export function resolveCanonShardPath(projectPath: string, shard: CanonShardName): string {
  return path.join(projectPath, CANON_DIR_NAME, `${shard}.yaml`);
}

export function isShardedProjectRecord(raw: unknown): raw is Record<string, unknown> {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).canon_layout_version === CANON_LAYOUT_VERSION
  );
}

/**
 * Pure-read detection of whether `<projectPath>/project.yaml` is currently in
 * canon layout v2. Never modifies disk.
 */
export function detectShardedProjectOnDisk(projectPath: string): boolean {
  const rootPath = path.join(projectPath, 'project.yaml');
  if (!existsSync(rootPath)) return false;
  try {
    const raw = readFileSync(rootPath, 'utf8');
    // Fast check before YAML parse: avoid parsing multi-MB legacy project.yaml.
    if (!raw.includes('canon_layout_version')) return false;
    const parsed = YAML.parse(raw);
    return isShardedProjectRecord(parsed);
  } catch {
    return false;
  }
}

export interface SerializedCanonShard {
  readonly name: CanonShardName;
  readonly relativePath: string;
  readonly record: Record<string, unknown>;
  readonly yaml: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface SerializedCanonLayout {
  readonly layoutVersion: typeof CANON_LAYOUT_VERSION;
  readonly rootRecord: Record<string, unknown>;
  readonly rootYaml: string;
  readonly rootBytes: Buffer;
  readonly rootSha256: string;
  readonly rootByteLength: number;
  readonly shards: Readonly<Record<CanonShardName, SerializedCanonShard>>;
  readonly shardShas: Readonly<Record<CanonShardName, string>>;
  readonly totalByteLength: number;
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function serializeYamlObjectDeterministic(record: Record<string, unknown>): {
  yaml: string;
  bytes: Buffer;
  sha256: string;
  byteLength: number;
} {
  const yaml = Object.keys(record).length === 0 ? '{}\n' : YAML.stringify(record);
  const bytes = Buffer.from(yaml, 'utf8');
  return {
    yaml,
    bytes,
    sha256: sha256Buffer(bytes),
    byteLength: bytes.byteLength,
  };
}

interface CachedSerializedShard {
  readonly jsonFingerprint: string;
  readonly yaml: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly byteLength: number;
  diskIno?: bigint;
  diskSize?: bigint;
  diskMtimeNs?: bigint;
}

const MAX_SHARD_SERIALIZATION_CACHE_ENTRIES = 256;
const shardSerializationCache = new Map<string, CachedSerializedShard>();
let shardSelfWriteNotifier: ((fullPath: string) => void) | null = null;

/** Register a leaf self-write suppression hook (wired by `projectWatcher` to avoid static cycles). */
export function setCanonShardSelfWriteNotifier(
  notifier: ((fullPath: string) => void) | null,
): void {
  shardSelfWriteNotifier = notifier;
}

/** Notify the active watcher (if any) that `fullPath` is about to be written by the app. */
export function notifyCanonShardSelfWrite(fullPath: string): void {
  shardSelfWriteNotifier?.(fullPath);
}

function shardMemoKey(projectPath: string, shardName: CanonShardName): string {
  return `${path.resolve(projectPath).toLowerCase()}::${shardName}`;
}

function tryFastJsonFingerprint(record: Record<string, unknown>): string | null {
  try {
    return JSON.stringify(record);
  } catch {
    return null;
  }
}

function shardDiskMatchesMemo(shardPath: string, memo: CachedSerializedShard): boolean {
  if (memo.diskIno === undefined || memo.diskSize === undefined || memo.diskMtimeNs === undefined) {
    return false;
  }
  try {
    const st = lstatSync(shardPath, { bigint: true });
    return (
      !st.isSymbolicLink() &&
      st.isFile() &&
      st.ino !== 0n &&
      st.ino === memo.diskIno &&
      st.size === memo.diskSize &&
      st.mtimeNs === memo.diskMtimeNs
    );
  } catch {
    return false;
  }
}

function recordShardMemo(
  key: string,
  jsonFingerprint: string | null,
  serialized: { yaml: string; bytes: Buffer; sha256: string; byteLength: number },
): void {
  if (jsonFingerprint === null) return;
  shardSerializationCache.delete(key);
  if (shardSerializationCache.size >= MAX_SHARD_SERIALIZATION_CACHE_ENTRIES) {
    const oldest = shardSerializationCache.keys().next().value;
    if (oldest !== undefined) shardSerializationCache.delete(oldest);
  }
  shardSerializationCache.set(key, {
    jsonFingerprint,
    yaml: serialized.yaml,
    bytes: serialized.bytes,
    sha256: serialized.sha256,
    byteLength: serialized.byteLength,
  });
}

function stampShardMemoDiskStat(key: string, shardPath: string, expectedSha256: string): void {
  const memo = shardSerializationCache.get(key);
  if (!memo || memo.sha256 !== expectedSha256) return;
  try {
    const st = lstatSync(shardPath, { bigint: true });
    if (!st.isSymbolicLink() && st.isFile() && st.ino !== 0n) {
      memo.diskIno = st.ino;
      memo.diskSize = st.size;
      memo.diskMtimeNs = st.mtimeNs;
    }
  } catch {
    memo.diskIno = undefined;
    memo.diskSize = undefined;
    memo.diskMtimeNs = undefined;
  }
}

export function invalidateCanonShardSerializationCache(projectPath?: string): void {
  if (!projectPath) {
    shardSerializationCache.clear();
    return;
  }
  const prefix = `${path.resolve(projectPath).toLowerCase()}::`;
  for (const key of [...shardSerializationCache.keys()]) {
    if (key.startsWith(prefix)) shardSerializationCache.delete(key);
  }
}

/**
 * Losslessly partition any `ProjectDocument` (or plain object) into lightweight
 * root `project.yaml` + 4 domain shards under `canon/{outline,scenes,cards,promises}.yaml`.
 * When `projectPath` is supplied, unchanged shards reuse their previously serialized
 * YAML/SHA-256 via native V8 `JSON.stringify` fingerprinting (skipping JS `YAML.stringify`).
 */
export function splitProjectDocumentIntoShards(
  document: Record<string, unknown>,
  projectPath?: string,
): SerializedCanonLayout {
  const rootRecord: Record<string, unknown> = {};
  const shardRecords: Record<CanonShardName, Record<string, unknown>> = {
    outline: {},
    scenes: {},
    cards: {},
    promises: {},
  };

  for (const [key, value] of Object.entries(document)) {
    if (CANON_LAYOUT_METADATA_KEYS.has(key) || value === undefined) continue;
    const shardName = CANON_SHARD_KEY_TO_SHARD[key];
    if (shardName) {
      shardRecords[shardName][key] = value;
    } else {
      rootRecord[key] = value;
    }
  }

  const shards = {} as Record<CanonShardName, SerializedCanonShard>;
  const shardShas = {} as Record<CanonShardName, string>;
  let shardsTotalBytes = 0;

  for (const shardName of CANON_SHARD_NAMES) {
    const rec = shardRecords[shardName];
    let serialized: { yaml: string; bytes: Buffer; sha256: string; byteLength: number } | null =
      null;
    if (projectPath) {
      const key = shardMemoKey(projectPath, shardName);
      const cached = shardSerializationCache.get(key);
      const fp = tryFastJsonFingerprint(rec);
      if (cached && fp !== null && cached.jsonFingerprint === fp) {
        serialized = cached;
      } else {
        serialized = serializeYamlObjectDeterministic(rec);
        recordShardMemo(key, fp, serialized);
      }
    } else {
      serialized = serializeYamlObjectDeterministic(rec);
    }
    shards[shardName] = {
      name: shardName,
      relativePath: CANON_SHARD_FILES[shardName],
      record: rec,
      yaml: serialized.yaml,
      bytes: serialized.bytes,
      sha256: serialized.sha256,
      byteLength: serialized.byteLength,
    };
    shardShas[shardName] = serialized.sha256;
    shardsTotalBytes += serialized.byteLength;
  }

  const rootWithManifest: Record<string, unknown> = {
    canon_layout_version: CANON_LAYOUT_VERSION,
    ...rootRecord,
    canon_shards: { ...shardShas },
  };
  const rootSerialized = serializeYamlObjectDeterministic(rootWithManifest);

  return {
    layoutVersion: CANON_LAYOUT_VERSION,
    rootRecord: rootWithManifest,
    rootYaml: rootSerialized.yaml,
    rootBytes: rootSerialized.bytes,
    rootSha256: rootSerialized.sha256,
    rootByteLength: rootSerialized.byteLength,
    shards,
    shardShas,
    totalByteLength: rootSerialized.byteLength + shardsTotalBytes,
  };
}

export function computeCompositeShardedSha256(
  rootSha256: string,
  shardShas: Partial<Record<CanonShardName, string>>,
): string {
  const h = createHash('sha256');
  h.update('canon-v2|');
  h.update(rootSha256);
  for (const name of CANON_SHARD_NAMES) {
    h.update('|');
    h.update(name);
    h.update('=');
    h.update(shardShas[name] ?? '');
  }
  return h.digest('hex');
}

export interface AtomicShardReadResult<TStat> {
  readonly rawBuffer: Buffer;
  readonly cacheStat: TStat | null;
  readonly isSymlink: boolean;
}

export type AssembleShardedProjectResult<TStat> =
  | {
      readonly ok: true;
      readonly assembled: Record<string, unknown>;
      readonly compositeSha256: string;
      readonly shardShas: Partial<Record<CanonShardName, string>>;
      readonly shardStats: Partial<Record<CanonShardName, TStat>>;
      readonly allShardStatsValid: boolean;
    }
  | {
      readonly ok: false;
      readonly kind: 'corrupt-yaml';
      readonly error: string;
    };

function parseShardYamlContent(
  rawBuffer: Buffer,
  relativePath: string,
): { ok: true; record: Record<string, unknown> } | { ok: false; error: string } {
  const text = rawBuffer.toString('utf8').replace(/^\uFEFF/, '');
  if (text.trim().length === 0) {
    return { ok: true, record: {} };
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse ${relativePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (parsed === null || parsed === undefined) {
    return { ok: true, record: {} };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `Shard ${relativePath} must parse to a YAML object` };
  }
  return { ok: true, record: parsed as Record<string, unknown> };
}

function getDeclaredShards(rootParsed: Record<string, unknown>): ReadonlySet<CanonShardName> {
  const declared = rootParsed.canon_shards;
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
    return new Set();
  }
  const set = new Set<CanonShardName>();
  for (const shardName of CANON_SHARD_NAMES) {
    if (Object.prototype.hasOwnProperty.call(declared, shardName)) {
      set.add(shardName);
    }
  }
  return set;
}

/**
 * Assemble a sharded `ProjectDocument` synchronously from `rootParsed` + `canon/*.yaml`.
 * Pure read-only: never modifies disk.
 */
export function assembleShardedProjectSync<TStat = unknown>(
  projectPath: string,
  rootParsed: Record<string, unknown>,
  rootSha256: string,
  readFileAtomic?: (filePath: string) => AtomicShardReadResult<TStat>,
): AssembleShardedProjectResult<TStat> {
  const declared = getDeclaredShards(rootParsed);
  const assembled: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rootParsed)) {
    if (!CANON_LAYOUT_METADATA_KEYS.has(key)) {
      assembled[key] = value;
    }
  }

  const shardShas: Partial<Record<CanonShardName, string>> = {};
  const shardStats: Partial<Record<CanonShardName, TStat>> = {};
  let allShardStatsValid = true;

  for (const shardName of CANON_SHARD_NAMES) {
    const shardPath = resolveCanonShardPath(projectPath, shardName);
    const relPath = CANON_SHARD_FILES[shardName];
    if (!existsSync(shardPath)) {
      if (declared.has(shardName)) {
        return {
          ok: false,
          kind: 'corrupt-yaml',
          error: `Missing declared canon shard: ${relPath}`,
        };
      }
      continue;
    }

    let rawBuffer: Buffer;
    let stat: TStat | null = null;
    try {
      if (readFileAtomic) {
        const res = readFileAtomic(shardPath);
        rawBuffer = res.rawBuffer;
        stat = res.cacheStat;
        if (res.isSymlink || stat === null) allShardStatsValid = false;
      } else {
        rawBuffer = readFileSync(shardPath);
        allShardStatsValid = false;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && !declared.has(shardName)) {
        continue;
      }
      return {
        ok: false,
        kind: 'corrupt-yaml',
        error: `Unreadable canon shard ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const parsed = parseShardYamlContent(rawBuffer, relPath);
    if (!parsed.ok) {
      return { ok: false, kind: 'corrupt-yaml', error: parsed.error };
    }
    shardShas[shardName] = sha256Buffer(rawBuffer);
    if (stat !== null) {
      shardStats[shardName] = stat;
    }
    for (const [key, value] of Object.entries(parsed.record)) {
      if (!CANON_LAYOUT_METADATA_KEYS.has(key)) {
        assembled[key] = value;
      }
    }
  }

  return {
    ok: true,
    assembled,
    compositeSha256: computeCompositeShardedSha256(rootSha256, shardShas),
    shardShas,
    shardStats,
    allShardStatsValid,
  };
}

/**
 * Parallel async assembly of a sharded `ProjectDocument` using `Promise.all`.
 * Pure read-only: never modifies disk.
 */
export async function assembleShardedProjectAsync(
  projectPath: string,
  rootParsed: Record<string, unknown>,
  rootSha256: string,
): Promise<AssembleShardedProjectResult<never>> {
  const declared = getDeclaredShards(rootParsed);
  const assembled: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rootParsed)) {
    if (!CANON_LAYOUT_METADATA_KEYS.has(key)) {
      assembled[key] = value;
    }
  }

  const reads = await Promise.all(
    CANON_SHARD_NAMES.map(async (shardName) => {
      const shardPath = resolveCanonShardPath(projectPath, shardName);
      const relPath = CANON_SHARD_FILES[shardName];
      try {
        const rawBuffer = await fsPromises.readFile(shardPath);
        return { shardName, relPath, rawBuffer, missing: false as const, error: null };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { shardName, relPath, rawBuffer: null, missing: true as const, error: null };
        }
        return {
          shardName,
          relPath,
          rawBuffer: null,
          missing: false as const,
          error: `Unreadable canon shard ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }),
  );

  const shardShas: Partial<Record<CanonShardName, string>> = {};
  for (const item of reads) {
    if (item.error) {
      return { ok: false, kind: 'corrupt-yaml', error: item.error };
    }
    if (item.missing || !item.rawBuffer) {
      if (declared.has(item.shardName)) {
        return {
          ok: false,
          kind: 'corrupt-yaml',
          error: `Missing declared canon shard: ${item.relPath}`,
        };
      }
      continue;
    }
    const parsed = parseShardYamlContent(item.rawBuffer, item.relPath);
    if (!parsed.ok) {
      return { ok: false, kind: 'corrupt-yaml', error: parsed.error };
    }
    shardShas[item.shardName] = sha256Buffer(item.rawBuffer);
    for (const [key, value] of Object.entries(parsed.record)) {
      if (!CANON_LAYOUT_METADATA_KEYS.has(key)) {
        assembled[key] = value;
      }
    }
  }

  return {
    ok: true,
    assembled,
    compositeSha256: computeCompositeShardedSha256(rootSha256, shardShas),
    shardShas,
    shardStats: {},
    allShardStatsValid: false,
  };
}

export interface DirtyShardWriteSummary {
  readonly writtenShards: readonly CanonShardName[];
  readonly skippedShards: readonly CanonShardName[];
  readonly rootWritten: boolean;
  readonly totalBytesWritten: number;
}

function diskFileMatchesBytes(filePath: string, expectedBytes: Buffer): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const current = readFileSync(filePath);
    return current.byteLength === expectedBytes.byteLength && current.equals(expectedBytes);
  } catch {
    return false;
  }
}

export function hasShardedProjectFileMap(
  files: Readonly<Record<string, string | undefined>>,
  rootRecord?: Record<string, unknown>,
): boolean {
  if (rootRecord && isShardedProjectRecord(rootRecord)) return true;
  if (CANON_SHARD_NAMES.some((n) => files[CANON_SHARD_FILES[n]] !== undefined)) return true;
  const rawRoot = files['project.yaml'];
  if (!rawRoot || !rawRoot.includes('canon_layout_version')) return false;
  try {
    return isShardedProjectRecord(YAML.parse(rawRoot));
  } catch {
    return false;
  }
}

export function assembleLogicalProjectFromFileMap(
  files: Readonly<Record<string, string | undefined>>,
): Record<string, unknown> {
  const parseObj = (raw: string | undefined): Record<string, unknown> => {
    if (!raw?.trim()) return {};
    const parsed: unknown = YAML.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  };
  const root = parseObj(files['project.yaml']);
  const doc: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(root)) {
    if (!CANON_LAYOUT_METADATA_KEYS.has(k)) doc[k] = v;
  }
  for (const n of CANON_SHARD_NAMES) {
    const raw = files[CANON_SHARD_FILES[n]];
    if (raw !== undefined) {
      for (const [k, v] of Object.entries(parseObj(raw))) {
        if (!CANON_LAYOUT_METADATA_KEYS.has(k)) doc[k] = v;
      }
    }
  }
  return doc;
}

/**
 * Write ONLY dirty canon shards + root `project.yaml` atomically.
 * When `verifiedShardShas` is supplied from a stat-verified cache entry,
 * unchanged shards are skipped with 0 disk reads AND 0 disk writes.
 */
export function writeDirtyShardsSync(
  projectPath: string,
  layout: SerializedCanonLayout,
  verifiedShardShas?: Partial<Record<CanonShardName, string>>,
): DirtyShardWriteSummary {
  const canonDir = path.join(projectPath, CANON_DIR_NAME);
  if (!existsSync(canonDir)) {
    mkdirSync(canonDir, { recursive: true });
  }

  const writtenShards: CanonShardName[] = [];
  const skippedShards: CanonShardName[] = [];
  let totalBytesWritten = 0;

  for (const shardName of CANON_SHARD_NAMES) {
    const shard = layout.shards[shardName];
    const shardPath = resolveCanonShardPath(projectPath, shardName);
    const key = shardMemoKey(projectPath, shardName);
    const memo = shardSerializationCache.get(key);

    const fastCacheUnchanged =
      verifiedShardShas !== undefined &&
      verifiedShardShas[shardName] === shard.sha256 &&
      existsSync(shardPath);

    const fastMemoUnchanged =
      memo !== undefined && memo.sha256 === shard.sha256 && shardDiskMatchesMemo(shardPath, memo);

    if (
      fastCacheUnchanged ||
      fastMemoUnchanged ||
      (!verifiedShardShas && !fastMemoUnchanged && diskFileMatchesBytes(shardPath, shard.bytes))
    ) {
      skippedShards.push(shardName);
      stampShardMemoDiskStat(key, shardPath, shard.sha256);
      continue;
    }

    shardSelfWriteNotifier?.(shardPath);
    atomicWriteFileSync(shardPath, shard.bytes);
    writtenShards.push(shardName);
    totalBytesWritten += shard.byteLength;
    if (!memo || memo.sha256 !== shard.sha256) {
      recordShardMemo(key, tryFastJsonFingerprint(shard.record), shard);
    }
    stampShardMemoDiskStat(key, shardPath, shard.sha256);
  }

  const rootPath = path.join(projectPath, 'project.yaml');
  let rootWritten = false;
  if (!diskFileMatchesBytes(rootPath, layout.rootBytes)) {
    shardSelfWriteNotifier?.(rootPath);
    atomicWriteFileSync(rootPath, layout.rootBytes);
    rootWritten = true;
    totalBytesWritten += layout.rootByteLength;
  }

  return { writtenShards, skippedShards, rootWritten, totalBytesWritten };
}
