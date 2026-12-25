import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';

const BOM_CHAR_CODE = 0xfeff;
const CANON_LAYOUT_VERSION = 2;
const CANON_SHARD_NAMES = ['outline', 'scenes', 'cards', 'promises'] as const;
const CANON_LAYOUT_METADATA_KEYS = new Set(['canon_layout_version', 'canon_shards']);

function parseYamlRecord(raw: string): Record<string, unknown> | null {
  const cleaned = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
  if (cleaned.trim().length === 0) return {};
  const parsed: unknown = yaml.parse(cleaned);
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function getDeclaredShards(root: Record<string, unknown>): Set<string> {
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
  for (const [key, value] of Object.entries(root)) {
    if (!CANON_LAYOUT_METADATA_KEYS.has(key)) assembled[key] = value;
  }
  for (const record of shardRecords) {
    for (const [key, value] of Object.entries(record)) {
      if (!CANON_LAYOUT_METADATA_KEYS.has(key)) assembled[key] = value;
    }
  }
  return assembled;
}

/**
 * Pure read-only loader for `<projectPath>/project.yaml` that transparently
 * assembles Option A+ v2 `canon/{outline,scenes,cards,promises}.yaml` shards
 * when `canon_layout_version === 2`. Throws on malformed YAML or missing
 * declared shards; legacy inline documents are returned unchanged.
 */
export async function readProjectDocumentAssembled(
  projectPath: string,
): Promise<Record<string, unknown>> {
  const raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf8');
  const root = parseYamlRecord(raw);
  if (!root || (raw.trim().length === 0 && Object.keys(root).length === 0)) {
    throw new Error('project.yaml is not a YAML object');
  }
  if (root.canon_layout_version !== CANON_LAYOUT_VERSION) return root;

  const declared = getDeclaredShards(root);
  const shardRecords = await Promise.all(
    CANON_SHARD_NAMES.map(async (name): Promise<Record<string, unknown> | null> => {
      const rel = `canon/${name}.yaml`;
      const shardPath = path.join(projectPath, 'canon', `${name}.yaml`);
      let shardRaw: string;
      try {
        shardRaw = await readFile(shardPath, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && !declared.has(name)) return null;
        throw new Error(`Missing or unreadable canon shard: ${rel}`, { cause: err });
      }
      const parsed = parseYamlRecord(shardRaw);
      if (!parsed) throw new Error(`Canon shard ${rel} is not a YAML object`);
      return parsed;
    }),
  );
  return mergeRootAndShardRecords(
    root,
    shardRecords.filter((rec): rec is Record<string, unknown> => rec !== null),
  );
}

/**
 * Synchronous pure read-only twin of `readProjectDocumentAssembled` for final
 * pre-delivery source witness verification after async authority awaits.
 */
export function readProjectDocumentAssembledSync(projectPath: string): Record<string, unknown> {
  const raw = readFileSync(path.join(projectPath, 'project.yaml'), 'utf8');
  const root = parseYamlRecord(raw);
  if (!root || (raw.trim().length === 0 && Object.keys(root).length === 0)) {
    throw new Error('project.yaml is not a YAML object');
  }
  if (root.canon_layout_version !== CANON_LAYOUT_VERSION) return root;

  const declared = getDeclaredShards(root);
  const shardRecords: Array<Record<string, unknown>> = [];
  for (const name of CANON_SHARD_NAMES) {
    const rel = `canon/${name}.yaml`;
    const shardPath = path.join(projectPath, 'canon', `${name}.yaml`);
    if (!existsSync(shardPath)) {
      if (declared.has(name)) throw new Error(`Missing declared canon shard: ${rel}`);
      continue;
    }
    const parsed = parseYamlRecord(readFileSync(shardPath, 'utf8'));
    if (!parsed) throw new Error(`Canon shard ${rel} is not a YAML object`);
    shardRecords.push(parsed);
  }
  return mergeRootAndShardRecords(root, shardRecords);
}
