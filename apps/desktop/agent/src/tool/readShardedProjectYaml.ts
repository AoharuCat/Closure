import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';

const BOM_CHAR_CODE = 0xfeff;
export const CANON_LAYOUT_VERSION = 2 as const;
export const CANON_SHARD_NAMES = ['outline', 'scenes', 'cards', 'promises'] as const;
export type CanonShardName = (typeof CANON_SHARD_NAMES)[number];
export const CANON_SHARD_FILES: Readonly<Record<CanonShardName, string>> = {
  outline: 'canon/outline.yaml',
  scenes: 'canon/scenes.yaml',
  cards: 'canon/cards.yaml',
  promises: 'canon/promises.yaml',
};
const CANON_LAYOUT_METADATA_KEYS = new Set(['canon_layout_version', 'canon_shards']);
export type ProjectYamlReadErrorKind = 'unreadable' | 'malformed_yaml' | 'non_object';

export class ProjectYamlReadError extends Error {
  readonly kind: ProjectYamlReadErrorKind;
  readonly isShardError: boolean;
  constructor(
    kind: ProjectYamlReadErrorKind,
    message: string,
    options?: { cause?: unknown; isShardError?: boolean },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ProjectYamlReadError';
    this.kind = kind;
    this.isShardError = options?.isShardError === true;
  }
}

export function isShardedProjectYamlRecord(raw: unknown): raw is Record<string, unknown> {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).canon_layout_version === CANON_LAYOUT_VERSION
  );
}

export function isShardedProjectYamlText(raw: string | undefined): boolean {
  if (!raw || !raw.includes('canon_layout_version')) return false;
  try {
    const cleaned = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
    return isShardedProjectYamlRecord(yaml.parse(cleaned, { schema: 'core' }));
  } catch {
    return false;
  }
}

function parseYamlRecord(
  raw: string,
  label: string,
  allowEmpty: boolean,
  isShardError: boolean,
): Record<string, unknown> {
  const cleaned = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
  if (cleaned.trim().length === 0) {
    if (allowEmpty) return {};
    throw new ProjectYamlReadError('non_object', `${label} is not a YAML object`, { isShardError });
  }
  let parsed: unknown;
  try {
    parsed = yaml.parse(cleaned, { schema: 'core' });
  } catch (err) {
    throw new ProjectYamlReadError('malformed_yaml', `Malformed YAML in ${label}`, {
      cause: err,
      isShardError,
    });
  }
  if (parsed === null || parsed === undefined) {
    if (allowEmpty) return {};
    throw new ProjectYamlReadError('non_object', `${label} is not a YAML object`, { isShardError });
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProjectYamlReadError('non_object', `${label} is not a YAML object`, { isShardError });
  }
  return parsed as Record<string, unknown>;
}

function getDeclaredShards(root: Record<string, unknown>): Set<CanonShardName> {
  const declared = root.canon_shards;
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return new Set();
  return new Set(
    CANON_SHARD_NAMES.filter((name) => Object.prototype.hasOwnProperty.call(declared, name)),
  );
}

function mergeRootAndShardRecords(
  root: Record<string, unknown>,
  shardRecords: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const assembled: Record<string, unknown> = {};
  for (const rec of [root, ...shardRecords]) {
    for (const [k, v] of Object.entries(rec)) {
      if (!CANON_LAYOUT_METADATA_KEYS.has(k)) assembled[k] = v;
    }
  }
  return assembled;
}

const wrapUnreadable = (msg: string, cause: unknown, isShardError: boolean) =>
  new ProjectYamlReadError('unreadable', msg, { cause, isShardError });

/**
 * Pure read-only loader for `<projectPath>/project.yaml` assembling Option A+ v2
 * `canon/{outline,scenes,cards,promises}.yaml` shards when `canon_layout_version === 2`.
 * Fail-closed on malformed YAML or missing declared shards; zero `project.json` fallback.
 */
export async function readProjectDocumentAssembled(
  projectPath: string,
): Promise<Record<string, unknown>> {
  const raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf8').catch((err) => {
    throw wrapUnreadable('project.yaml unreadable', err, false);
  });
  const root = parseYamlRecord(raw, 'project.yaml', false, false);
  if (!isShardedProjectYamlRecord(root)) return root;
  const declared = getDeclaredShards(root);
  const shardRecords = await Promise.all(
    CANON_SHARD_NAMES.map(async (name): Promise<Record<string, unknown> | null> => {
      const rel = CANON_SHARD_FILES[name];
      const shardRaw = await readFile(path.join(projectPath, 'canon', `${name}.yaml`), 'utf8').then(
        (text) => text,
        (err) => {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && !declared.has(name)) return null;
          throw wrapUnreadable(`Missing or unreadable canon shard: ${rel}`, err, true);
        },
      );
      return shardRaw === null ? null : parseYamlRecord(shardRaw, rel, true, true);
    }),
  );
  return mergeRootAndShardRecords(
    root,
    shardRecords.filter((rec): rec is Record<string, unknown> => rec !== null),
  );
}

/** Synchronous pure read-only twin of `readProjectDocumentAssembled`. */
export function readProjectDocumentAssembledSync(projectPath: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path.join(projectPath, 'project.yaml'), 'utf8');
  } catch (err) {
    throw wrapUnreadable('project.yaml unreadable', err, false);
  }
  const root = parseYamlRecord(raw, 'project.yaml', false, false);
  if (!isShardedProjectYamlRecord(root)) return root;
  const declared = getDeclaredShards(root);
  const shardRecords: Array<Record<string, unknown>> = [];
  for (const name of CANON_SHARD_NAMES) {
    const rel = CANON_SHARD_FILES[name];
    const shardPath = path.join(projectPath, 'canon', `${name}.yaml`);
    if (!existsSync(shardPath)) {
      if (declared.has(name))
        throw new ProjectYamlReadError('unreadable', `Missing declared canon shard: ${rel}`, {
          isShardError: true,
        });
      continue;
    }
    let shardRaw: string;
    try {
      shardRaw = readFileSync(shardPath, 'utf8');
    } catch (err) {
      throw wrapUnreadable(`Unreadable canon shard: ${rel}`, err, true);
    }
    shardRecords.push(parseYamlRecord(shardRaw, rel, true, true));
  }
  return mergeRootAndShardRecords(root, shardRecords);
}

export function getProjectYamlFilePaths(projectPath: string): string[] {
  return [
    path.join(projectPath, 'project.yaml'),
    ...CANON_SHARD_NAMES.map((name) => path.join(projectPath, 'canon', `${name}.yaml`)),
  ];
}

/** Composite `size:mtimeMs` fingerprint for `project.yaml` + `canon/*.yaml` (zero YAML parse). */
export function getProjectYamlStatSignatureSync(projectPath: string): string {
  if (!projectPath) return '0:0';
  return getProjectYamlFilePaths(projectPath)
    .map((filePath) => {
      try {
        const st = statSync(filePath);
        return `${st.size}:${st.mtimeMs}`;
      } catch {
        return '0:0';
      }
    })
    .join('|');
}

export function getProjectYamlMaxMtimeMsSync(projectPath: string): number {
  if (!projectPath) return 0;
  let maxMtimeMs = 0;
  for (const filePath of getProjectYamlFilePaths(projectPath)) {
    try {
      if (existsSync(filePath)) maxMtimeMs = Math.max(maxMtimeMs, statSync(filePath).mtimeMs);
    } catch {
      /* ignore unreadable stat */
    }
  }
  return maxMtimeMs;
}

/**
 * Atomically mutate a target shard section in either v2 sharded layout (updating only
 * `canon/<shard>.yaml` + `root.canon_shards[shard]` sha256) or legacy monolithic `project.yaml`.
 */
export function updateProjectShardRecordSync(
  projectPath: string,
  shard: CanonShardName,
  mutate: (record: Record<string, unknown>) => boolean,
  stringifyOptions?: yaml.DocumentOptions &
    yaml.SchemaOptions &
    yaml.ParseOptions &
    yaml.CreateNodeOptions &
    yaml.ToStringOptions,
): boolean {
  const rootPath = path.resolve(projectPath, 'project.yaml');
  if (!existsSync(rootPath)) return false;
  const root = parseYamlRecord(readFileSync(rootPath, 'utf8'), 'project.yaml', false, false);
  if (!isShardedProjectYamlRecord(root)) {
    if (!mutate(root)) return false;
    atomicWriteFileSync(rootPath, yaml.stringify(root, stringifyOptions), 'utf8');
    return true;
  }
  const shardPath = path.resolve(projectPath, 'canon', `${shard}.yaml`);
  const shardDoc = existsSync(shardPath)
    ? parseYamlRecord(readFileSync(shardPath, 'utf8'), CANON_SHARD_FILES[shard], true, true)
    : {};
  if (!mutate(shardDoc)) return false;
  const shardBytes = Buffer.from(yaml.stringify(shardDoc, stringifyOptions), 'utf8');
  const canonDir = path.dirname(shardPath);
  if (!existsSync(canonDir)) mkdirSync(canonDir, { recursive: true });
  atomicWriteFileSync(shardPath, shardBytes);
  const shardSha = createHash('sha256').update(shardBytes).digest('hex');
  const prevShards =
    root.canon_shards && typeof root.canon_shards === 'object' && !Array.isArray(root.canon_shards)
      ? (root.canon_shards as Record<string, unknown>)
      : {};
  root.canon_shards = { ...prevShards, [shard]: shardSha };
  atomicWriteFileSync(rootPath, yaml.stringify(root, stringifyOptions), 'utf8');
  return true;
}
