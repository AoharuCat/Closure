import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { sha256HexFile } from './chunkedBlobCodec';
import {
  assertNoSymlinkPath,
  detectCaseCollisions,
  isPortableProjectFile,
  normalizePortablePath,
  type PortableFilterOptions,
} from './portablePathRules';
import {
  CLOUD_SYNC_SCHEMA_VERSION,
  CLOUD_SYNC_STATE_REL_PATH,
  CloudSyncError,
  type LocalSyncState,
  type SyncTreeEntry,
  type SyncTreeManifest,
  type VisualManifestV1,
} from './types';

const STREAM_HASH_THRESHOLD_BYTES = 4 * 1024 * 1024;
const PROJECT_YAML_REL = 'project.yaml';

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function findMetaBlockRange(lines: readonly string[]): {
  start: number;
  end: number;
  childIndent: string;
} | null {
  const start = lines.findIndex((line) => /^meta:\s*(?:#.*)?$/.test(line));
  if (start < 0) return null;
  let childIndent = '  ';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indentMatch = /^(\s+)/.exec(line);
    if (!indentMatch) {
      end = i;
      break;
    }
    if (childIndent === '  ' && indentMatch[1]!.length > 0) {
      childIndent = indentMatch[1]!;
    }
  }
  return { start, end, childIndent };
}

/** Strips local 5-digit `meta.project_id` so portable hashes and cloud manifests stay device-neutral. */
export function stripLocalProjectIdFromYaml(rawYaml: string): string {
  const eol = rawYaml.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = rawYaml.endsWith('\n');
  const lines = rawYaml.split(/\r?\n/);
  if (hadTrailingNewline && lines[lines.length - 1] === '') lines.pop();
  const meta = findMetaBlockRange(lines);
  if (!meta) return rawYaml;

  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i > meta.start && i < meta.end && /^\s+project_id\s*:/.test(line)) {
      continue;
    }
    kept.push(line);
  }
  return kept.join(eol) + (hadTrailingNewline ? eol : '');
}

/** Re-applies this machine's 5-digit `meta.project_id` onto portable `project.yaml` content. */
export function applyLocalProjectIdToYaml(rawYaml: string, localProjectId: string): string {
  const trimmedId = localProjectId.trim();
  if (!/^\d{5}$/.test(trimmedId)) {
    throw new CloudSyncError(
      'path-unsafe',
      `Invalid 5-digit local project_id: "${localProjectId}"`,
    );
  }
  const eol = rawYaml.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = rawYaml.endsWith('\n');
  const lines = rawYaml.split(/\r?\n/);
  if (hadTrailingNewline && lines[lines.length - 1] === '') lines.pop();
  const meta = findMetaBlockRange(lines);

  if (!meta) {
    const next = [...lines, 'meta:', `  project_id: '${trimmedId}'`];
    return next.join(eol) + eol;
  }

  let replaced = false;
  const out = [...lines];
  for (let i = meta.start + 1; i < meta.end; i += 1) {
    if (/^\s+project_id\s*:/.test(out[i]!)) {
      out[i] = `${meta.childIndent}project_id: '${trimmedId}'`;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    out.splice(meta.start + 1, 0, `${meta.childIndent}project_id: '${trimmedId}'`);
  }
  return out.join(eol) + (hadTrailingNewline ? eol : '');
}

export function extractLocalProjectIdFromYaml(rawYaml: string): string | null {
  const lines = rawYaml.split(/\r?\n/);
  const meta = findMetaBlockRange(lines);
  if (!meta) return null;
  for (let i = meta.start + 1; i < meta.end; i += 1) {
    const match = /^\s+project_id\s*:\s*['"]?(\d{5})['"]?\s*(?:#.*)?$/.exec(lines[i]!);
    if (match) return match[1]!;
  }
  return null;
}

export interface ScanPortableSyncTreeOptions extends PortableFilterOptions {
  readonly syncId: string;
  readonly title: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly localModelOnly?: boolean;
  readonly nowIso?: string;
  readonly virtualEntries?: Readonly<Record<string, Uint8Array>>;
}

export interface ScanPortableSyncTreeResult {
  readonly manifest: SyncTreeManifest;
  readonly caseCollisions: Array<{ readonly folded: string; readonly variants: string[] }>;
}

function collectPortableFiles(
  projectRoot: string,
  currentDir: string,
  opts: PortableFilterOptions,
  out: string[],
): void {
  const dirents = readdirSync(currentDir, { withFileTypes: true });
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue;
    const abs = path.join(currentDir, dirent.name);
    const rel = normalizePortablePath(path.relative(projectRoot, abs));
    if (dirent.isDirectory()) {
      const lower = rel.toLowerCase();
      if (lower === '.git' || lower === '.orison' || lower === 'materials/.derived') continue;
      if (lower.startsWith('.closure-migration-')) continue;
      if (lower === '.closure') {
        if (opts.includeSwipes) {
          const swipesDir = path.join(abs, 'chapter-swipes');
          if (existsSync(swipesDir)) {
            assertNoSymlinkPath(swipesDir);
            collectPortableFiles(projectRoot, swipesDir, opts, out);
          }
        }
        continue;
      }
      collectPortableFiles(projectRoot, abs, opts, out);
      continue;
    }
    if (!dirent.isFile()) continue;
    if (!isPortableProjectFile(rel, opts)) continue;
    out.push(rel);
  }
}

export async function scanPortableSyncTree(
  projectPath: string,
  options: ScanPortableSyncTreeOptions,
): Promise<ScanPortableSyncTreeResult> {
  const root = path.resolve(projectPath);
  const relPaths: string[] = [];
  collectPortableFiles(root, root, options, relPaths);
  relPaths.sort();

  const entries: Record<string, SyncTreeEntry> = {};
  for (const rel of relPaths) {
    const abs = path.join(root, rel);
    assertNoSymlinkPath(abs);
    if (rel.toLowerCase() === PROJECT_YAML_REL) {
      const portableText = stripLocalProjectIdFromYaml(decodeFileToUtf8(readFileSync(abs)));
      const portableBytes = Buffer.from(portableText, 'utf8');
      entries[rel] = {
        path: rel,
        sha256: sha256Hex(portableBytes),
        size: portableBytes.byteLength,
        mtimeMs: Math.round(statSync(abs).mtimeMs),
      };
      continue;
    }
    const stat = statSync(abs);
    if (stat.size >= STREAM_HASH_THRESHOLD_BYTES) {
      const hashed = await sha256HexFile(abs);
      entries[rel] = {
        path: rel,
        sha256: hashed.sha256,
        size: hashed.size,
        mtimeMs: Math.round(stat.mtimeMs),
      };
    } else {
      const buf = readFileSync(abs);
      entries[rel] = {
        path: rel,
        sha256: sha256Hex(buf),
        size: buf.byteLength,
        mtimeMs: Math.round(stat.mtimeMs),
      };
    }
  }

  if (options.virtualEntries) {
    for (const [rawRel, bytes] of Object.entries(options.virtualEntries)) {
      const rel = normalizePortablePath(rawRel);
      entries[rel] = {
        path: rel,
        sha256: sha256Hex(bytes),
        size: bytes.byteLength,
      };
    }
  }

  const allPaths = Object.keys(entries).sort();
  const caseCollisions = detectCaseCollisions(allPaths);
  return {
    manifest: {
      schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
      syncId: options.syncId,
      title: options.title,
      createdAt: options.nowIso ?? new Date().toISOString(),
      deviceId: options.deviceId,
      deviceName: options.deviceName,
      includeHindsight: options.includeHindsight,
      includeSwipes: options.includeSwipes,
      ...(options.localModelOnly !== undefined ? { localModelOnly: options.localModelOnly } : {}),
      entries,
    },
    caseCollisions,
  };
}

export interface ThreeWayTreeDiff {
  readonly upload: string[];
  readonly download: string[];
  readonly deleteLocal: string[];
  readonly deleteRemote: string[];
  readonly conflicts: string[];
  readonly unchanged: string[];
}

export function computeThreeWayTreeDiff(
  base: SyncTreeManifest | undefined,
  local: SyncTreeManifest,
  remote: SyncTreeManifest,
): ThreeWayTreeDiff {
  const keys = new Set<string>([
    ...Object.keys(base?.entries ?? {}),
    ...Object.keys(local.entries),
    ...Object.keys(remote.entries),
  ]);
  const upload: string[] = [];
  const download: string[] = [];
  const deleteLocal: string[] = [];
  const deleteRemote: string[] = [];
  const conflicts: string[] = [];
  const unchanged: string[] = [];

  for (const key of [...keys].sort()) {
    const b = base?.entries[key]?.sha256;
    const l = local.entries[key]?.sha256;
    const r = remote.entries[key]?.sha256;

    if (l === r) {
      unchanged.push(key);
      continue;
    }
    if (l === b) {
      if (r === undefined) deleteLocal.push(key);
      else download.push(key);
      continue;
    }
    if (r === b) {
      if (l === undefined) deleteRemote.push(key);
      else upload.push(key);
      continue;
    }
    conflicts.push(key);
  }
  return { upload, download, deleteLocal, deleteRemote, conflicts, unchanged };
}

export function readLocalSyncState(projectPath: string): LocalSyncState | null {
  const filePath = path.join(path.resolve(projectPath), CLOUD_SYNC_STATE_REL_PATH);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(decodeFileToUtf8(readFileSync(filePath))) as Partial<LocalSyncState>;
    if (!parsed || parsed.schemaVersion !== CLOUD_SYNC_SCHEMA_VERSION || !parsed.syncId) {
      return null;
    }
    return parsed as LocalSyncState;
  } catch {
    return null;
  }
}

export function writeLocalSyncState(projectPath: string, state: LocalSyncState): void {
  const filePath = path.join(path.resolve(projectPath), CLOUD_SYNC_STATE_REL_PATH);
  assertNoSymlinkPath(filePath);
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function encodeVisualManifestV1(manifest: VisualManifestV1): string {
  const normalized: VisualManifestV1 = {
    schemaVersion: 1,
    generatedAt: manifest.generatedAt,
    assets: [...manifest.assets].sort((a, b) => a.assetId.localeCompare(b.assetId)),
    derivations: [...manifest.derivations].sort((a, b) =>
      a.derivationId.localeCompare(b.derivationId),
    ),
    uses: [...manifest.uses].sort((a, b) => a.useId.localeCompare(b.useId)),
  };
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

export function decodeVisualManifestV1(raw: string): VisualManifestV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new CloudSyncError('integrity-mismatch', 'Invalid visual-manifest JSON', { cause });
  }
  const obj = parsed as Partial<VisualManifestV1> | null;
  if (
    !obj ||
    obj.schemaVersion !== 1 ||
    typeof obj.generatedAt !== 'string' ||
    !Array.isArray(obj.assets) ||
    !Array.isArray(obj.derivations) ||
    !Array.isArray(obj.uses)
  ) {
    throw new CloudSyncError('integrity-mismatch', 'Malformed VisualManifestV1 payload');
  }
  return {
    schemaVersion: 1,
    generatedAt: obj.generatedAt,
    assets: obj.assets,
    derivations: obj.derivations,
    uses: obj.uses,
  };
}
