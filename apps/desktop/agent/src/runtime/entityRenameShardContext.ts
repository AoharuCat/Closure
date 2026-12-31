import * as yaml from 'yaml';
import { isAdultOnlyAssetCard, type CardSchemaSpec } from '@closure/shared-contracts';
import {
  CANON_SHARD_FILES,
  CANON_SHARD_NAMES,
  isShardedProjectYamlRecord,
  type CanonShardName,
} from '../tool/readShardedProjectYaml';
import { asRecord, sha256, type EntityRenameStorage } from './entityRenameHelpers';

export class EntityRenameError extends Error {
  readonly code:
    | 'showcase-sandbox-readonly'
    | 'permission-denied'
    | 'entity-not-found'
    | 'invalid-project-yaml'
    | 'rating-track-blocked'
    | 'preview-blockers'
    | 'baseline-drift'
    | 'cas-hash-mismatch'
    | 'transaction-rolled-back';
  readonly rollbackFailed?: readonly string[];
  constructor(
    code: EntityRenameError['code'],
    message: string,
    rollbackFailed?: readonly string[],
  ) {
    super(message);
    this.name = 'EntityRenameError';
    this.code = code;
    if (rollbackFailed && rollbackFailed.length > 0) this.rollbackFailed = [...rollbackFailed];
  }
}

const SECTION_TO_SHARD: Readonly<Record<string, CanonShardName>> = {
  asset_cards: 'cards',
  world_setting: 'cards',
  relationship_graph: 'cards',
  outline_v2: 'outline',
  outline: 'outline',
  episode_outlines: 'outline',
  promise_registry: 'promises',
  scene_graph: 'scenes',
};

interface LoadedCanonShardState {
  readonly filePath: string;
  readonly rawYaml: string;
  readonly hasBom: boolean;
  readonly yamlDoc: yaml.Document.Parsed;
  readonly parsed: Record<string, unknown>;
  touched: boolean;
  count: number;
}

export interface ShardedEntityRenameYamlContext {
  readonly parsedDoc: Record<string, unknown>;
  readonly setInSection: (yamlPath: readonly (string | number)[], value: unknown) => void;
  readonly collectShardFileChanges: () => Array<{
    readonly filePath: string;
    readonly targetKind: 'project_yaml';
    readonly beforeHash: string;
    readonly afterHash: string;
    readonly beforeContent: string;
    readonly afterContent: string;
    readonly replacementCount: number;
  }>;
}

function getDeclaredCanonShards(parsedRoot: Record<string, unknown>): Set<CanonShardName> {
  const declared = parsedRoot.canon_shards;
  if (declared === undefined) return new Set();
  const declaredRec = asRecord(declared);
  if (!declaredRec) {
    throw new EntityRenameError(
      'invalid-project-yaml',
      'entity-rename: project.yaml canon_shards must be a YAML mapping',
    );
  }
  return new Set(
    CANON_SHARD_NAMES.filter((name) => Object.prototype.hasOwnProperty.call(declaredRec, name)),
  );
}

function hasAdultAssetCardInRecord(
  parsed: Record<string, unknown>,
  entityId: string,
  cardSchema?: CardSchemaSpec | null,
): boolean {
  const cards = Array.isArray(parsed.asset_cards) ? parsed.asset_cards : [];
  return cards.some((raw) => {
    const rec = asRecord(raw);
    return Boolean(rec && rec.id === entityId && isAdultOnlyAssetCard(rec, cardSchema));
  });
}

/**
 * Loads Option A+ v2 `canon/{outline,scenes,cards,promises}.yaml` shards when
 * `project.yaml` declares `canon_layout_version === 2`, preserving YAML comments
 * per shard and keeping root `canon_shards.<name>` SHA-256 hashes synchronized.
 * Strictly Fail-Closed on missing declared shards, malformed YAML, or non-object shards.
 */
export async function loadEntityRenameYamlContext(
  storage: EntityRenameStorage,
  rootDoc: yaml.Document.Parsed,
  parsedRoot: Record<string, unknown>,
): Promise<ShardedEntityRenameYamlContext> {
  const isSharded = isShardedProjectYamlRecord(parsedRoot);
  const shardState: Partial<Record<CanonShardName, LoadedCanonShardState>> = {};
  const parsedDoc: Record<string, unknown> = { ...parsedRoot };

  if (isSharded) {
    const declaredShards = getDeclaredCanonShards(parsedRoot);
    for (const shardName of CANON_SHARD_NAMES) {
      const shardRelPath = CANON_SHARD_FILES[shardName];
      const shardRaw = await storage.readText(shardRelPath);
      if (shardRaw === undefined) {
        if (declaredShards.has(shardName)) {
          throw new EntityRenameError(
            'invalid-project-yaml',
            `entity-rename: missing declared canon shard "${shardRelPath}"`,
          );
        }
        continue;
      }
      const shardHasBom = shardRaw.startsWith('\uFEFF');
      const shardBody = shardHasBom ? shardRaw.slice(1) : shardRaw;
      const shardDoc = yaml.parseDocument(shardBody);
      if (shardDoc.errors.length > 0) {
        throw new EntityRenameError(
          'invalid-project-yaml',
          `entity-rename: malformed YAML in canon shard "${shardRelPath}": ${shardDoc.errors[0]?.message ?? 'parse error'}`,
        );
      }
      let parsedShard: Record<string, unknown>;
      if (shardBody.trim().length === 0 || shardDoc.contents === null) {
        parsedShard = {};
      } else {
        const rec = asRecord(shardDoc.toJS());
        if (!rec) {
          throw new EntityRenameError(
            'invalid-project-yaml',
            `entity-rename: canon shard "${shardRelPath}" parsed as non-object`,
          );
        }
        parsedShard = rec;
      }
      shardState[shardName] = {
        filePath: shardRelPath,
        rawYaml: shardRaw,
        hasBom: shardHasBom,
        yamlDoc: shardDoc,
        parsed: parsedShard,
        touched: false,
        count: 0,
      };
      for (const [key, value] of Object.entries(parsedShard)) {
        if (key !== 'canon_layout_version' && key !== 'canon_shards') {
          parsedDoc[key] = value;
        }
      }
    }
  }

  const setInSection = (yamlPath: readonly (string | number)[], value: unknown): void => {
    const topKey = typeof yamlPath[0] === 'string' ? yamlPath[0] : '';
    const shardName = isSharded ? SECTION_TO_SHARD[topKey] : undefined;
    const shard = shardName ? shardState[shardName] : undefined;
    if (shard && Object.prototype.hasOwnProperty.call(shard.parsed, topKey)) {
      shard.yamlDoc.setIn(yamlPath, value);
      shard.touched = true;
      shard.count += 1;
      return;
    }
    rootDoc.setIn(yamlPath, value);
  };

  const collectShardFileChanges = () => {
    const changes: Array<{
      readonly filePath: string;
      readonly targetKind: 'project_yaml';
      readonly beforeHash: string;
      readonly afterHash: string;
      readonly beforeContent: string;
      readonly afterContent: string;
      readonly replacementCount: number;
    }> = [];
    for (const shardName of CANON_SHARD_NAMES) {
      const shard = shardState[shardName];
      if (!shard || !shard.touched) continue;
      const nextShardYaml = (shard.hasBom ? '\uFEFF' : '') + shard.yamlDoc.toString();
      const nextShardHash = sha256(nextShardYaml);
      rootDoc.setIn(['canon_shards', shardName], nextShardHash);
      changes.push({
        filePath: shard.filePath,
        targetKind: 'project_yaml',
        beforeHash: sha256(shard.rawYaml),
        afterHash: nextShardHash,
        beforeContent: shard.rawYaml,
        afterContent: nextShardYaml,
        replacementCount: shard.count,
      });
    }
    return changes;
  };

  return { parsedDoc, setInSection, collectShardFileChanges };
}

/**
 * Fail-Closed adult asset-card check for raw YAML text.
 * Returns `true` (blocked) on missing/malformed/non-object YAML so callers under
 * `allowAdult === false` can never Fail-Open past unreadable or corrupted YAML.
 */
export function hasAdultAssetCardInYaml(
  rawYaml: string | undefined,
  entityId: string,
  cardSchema?: CardSchemaSpec | null,
  options?: { readonly allowEmpty?: boolean },
): boolean {
  if (rawYaml === undefined) return true;
  const body = rawYaml.startsWith('\uFEFF') ? rawYaml.slice(1) : rawYaml;
  if (body.trim().length === 0) return options?.allowEmpty !== true;
  try {
    const doc = yaml.parseDocument(body);
    if (doc.errors.length > 0) return true;
    if (doc.contents === null) return options?.allowEmpty !== true;
    const parsed = asRecord(doc.toJS());
    if (!parsed) return true;
    return hasAdultAssetCardInRecord(parsed, entityId, cardSchema);
  } catch {
    return true;
  }
}

/**
 * Fail-Closed storage check for `undoEntityRename` under `allowAdult === false`.
 * Rejects (returns `true`) whenever `project.yaml` or a declared `canon/cards.yaml`
 * shard is missing, unreadable, malformed, or contains an adult-only matching card.
 */
export async function hasAdultAssetCardInProjectStorage(
  storage: EntityRenameStorage,
  entityId: string,
  cardSchema?: CardSchemaSpec | null,
): Promise<boolean> {
  let rootYaml: string | undefined;
  try {
    rootYaml = await storage.readText('project.yaml');
  } catch {
    return true;
  }
  if (rootYaml === undefined) return true;
  const rootBody = rootYaml.startsWith('\uFEFF') ? rootYaml.slice(1) : rootYaml;
  if (rootBody.trim().length === 0) return true;
  let parsedRoot: Record<string, unknown> | undefined;
  try {
    const rootDoc = yaml.parseDocument(rootBody);
    if (rootDoc.errors.length > 0) return true;
    parsedRoot = asRecord(rootDoc.toJS());
  } catch {
    return true;
  }
  if (!parsedRoot) return true;
  if (hasAdultAssetCardInRecord(parsedRoot, entityId, cardSchema)) return true;
  if (!isShardedProjectYamlRecord(parsedRoot)) return false;

  let declaredShards: Set<CanonShardName>;
  try {
    declaredShards = getDeclaredCanonShards(parsedRoot);
  } catch {
    return true;
  }
  let cardsShardYaml: string | undefined;
  try {
    cardsShardYaml = await storage.readText(CANON_SHARD_FILES.cards);
  } catch {
    return true;
  }
  if (cardsShardYaml === undefined) {
    return declaredShards.has('cards');
  }
  return hasAdultAssetCardInYaml(cardsShardYaml, entityId, cardSchema, { allowEmpty: true });
}
