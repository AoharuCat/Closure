import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import type { ResolvedModel } from '@closure/shared-contracts';
import { vectorWriterDb as getDb } from './vectorIntegration';
import {
  qualifyWriterEntries,
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  VECTOR_POLICIES,
  vectorIntegrationDescriptor,
} from './vectorIntegration';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { readImageAssetFile, IMAGE_ASSET_PREPROCESSING } from '../fs/imageAssetSource';
import { vectorDigest } from '@closure/storage-engine/db/vectorStore';
import { registeredAssetEntryId } from '@closure/storage-engine/db/registeredAssetIdentity';
import { migrateRegisteredAssetRelations } from './relationIndexer';
export { registeredAssetEntryId } from '@closure/storage-engine/db/registeredAssetIdentity';

/** Legacy encoding helpers remain for the identity migration's retained old-vec snapshot. */
export const EMBED_DIM = 1024;
export function parseVecDimFromSql(sql: string | null | undefined): number | null {
  const match = sql?.match(/float\[(\d+)\]/);
  return match ? Number(match[1]) : null;
}
export function getCurrentVecDim(_db: Database.Database): number | null {
  return vectorIntegrationDescriptor()?.dimension ?? null;
}
/** Space/dimension changes select immutable Lance bindings; they never DROP a healthy generation. */
export function ensureEntryVecDim(_db: Database.Database, newDim: number): boolean {
  const descriptor = vectorIntegrationDescriptor();
  if (!descriptor || descriptor.dimension !== newDim)
    throw new Error('vector-integration/explicit-recipe-dimension-required');
  return false;
}
export function materializeBody(name: string | null, summary: string | null): string {
  return [name, summary].filter((value): value is string => Boolean(value)).join('\n');
}
export function floatArrayToBuffer(arr: number[]): Buffer {
  const buffer = Buffer.alloc(arr.length * 4);
  arr.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
}
export type ReindexDeps = {
  resolveModel?: () => ResolvedModel | null;
  embed?: (model: ResolvedModel, body: string) => Promise<number[]>;
  force?: boolean;
  signal?: AbortSignal;
};
export function shouldSkipForModelMismatch(
  prevailingModel: string | null,
  resolvedModelId: string,
): boolean {
  return prevailingModel !== null && prevailingModel !== resolvedModelId;
}
type AssetProjection = {
  project_id: string;
  source_kind: string;
  content_hash: string | null;
  source_proof_json: string | null;
};
function ownsAssetProjection(row: AssetProjection, projectId: string, assetId: string): boolean {
  if (row.project_id !== projectId || row.source_kind !== 'asset_card' || !row.source_proof_json)
    return false;
  try {
    const proof = JSON.parse(row.source_proof_json) as {
      work?: { namespace?: string; registryId?: string };
      original?: { kind?: string; projectId?: string; id?: string };
    };
    return (
      proof.work?.namespace === 'project' &&
      proof.work.registryId === projectId &&
      ['asset', 'image-asset'].includes(proof.original?.kind ?? '') &&
      proof.original?.projectId === projectId &&
      proof.original.id === assetId
    );
  } catch {
    return false;
  }
}
function deleteOwnedAssetProjection(projectId: string, assetId: string, entryId: string): void {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT project_id,source_kind,content_hash,source_proof_json FROM closure_entry WHERE entry_id=?',
    )
    .get(entryId) as AssetProjection | undefined;
  if (row && ownsAssetProjection(row, projectId, assetId)) {
    const canonical = registeredAssetEntryId(projectId, assetId);
    if (entryId !== canonical) migrateRegisteredAssetRelations(db, projectId, entryId, canonical);
    db.prepare('DELETE FROM closure_entry WHERE entry_id=?').run(entryId);
  }
}

export async function reindexAsset(
  projectId: string,
  assetId: string,
  deps: ReindexDeps = {},
): Promise<void> {
  const db = getDb();
  const read = () =>
    db
      .prepare(
        'SELECT asset_name, summary, asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
      )
      .get(projectId, assetId) as
      | { asset_name: string; summary: string | null; asset_type: string }
      | undefined;
  const row = read();
  if (!row) {
    await reindexAssetDelete(projectId, assetId);
    return;
  }
  const image = row.asset_type === 'image';
  const imageRow = image
    ? (db
        .prepare(
          'SELECT asset_name, summary, asset_type, relative_path, version, asset_status, updated_at FROM project_assets WHERE project_id=? AND asset_id=?',
        )
        .get(projectId, assetId) as { relative_path: string })
    : undefined;
  const projectPath = image ? getProjectById(projectId)?.path : undefined;
  if (image && !projectPath) throw new Error('image-asset/work-unregistered');
  const original = image
    ? {
        kind: 'image-asset' as const,
        projectId,
        id: assetId,
        value: JSON.stringify(imageRow),
        relativePath: imageRow!.relative_path,
        file: readImageAssetFile(projectPath!, imageRow!.relative_path).identity,
      }
    : { kind: 'asset' as const, projectId, id: assetId, value: JSON.stringify(row) };
  const source = await captureVectorSource(projectId, [], original);
  const body = materializeBody(row.asset_name, row.summary);
  const hash = image
    ? vectorDigest({ original, body, preprocessing: IMAGE_ASSET_PREPROCESSING })
    : createHash('sha256').update(body).digest('hex');
  const entryId = registeredAssetEntryId(projectId, assetId);
  const policy = image ? VECTOR_POLICIES.images : VECTOR_POLICIES.assets;
  const readProjection = () =>
    db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(entryId);
  const baseline = JSON.stringify(readProjection());
  const existing = readProjection() as AssetProjection | undefined;
  if (existing && !ownsAssetProjection(existing, projectId, assetId))
    throw new Error('closure-indexer/entry-id-owned-by-other-source');
  if (
    !deps.force &&
    existing?.content_hash === hash &&
    (await hasCurrentVectorProjection('entry', entryId, policy)) &&
    (await qualifyWriterEntries('entry', [entryId])).length === 1 &&
    source.current()
  )
    return;
  const prepared = await prepareWriterVectors(source, policy, hash, [
    {
      entryId,
      vectorId: `${entryId}#body`,
      kind: 'body',
      title: '',
      text: body,
      occurrence: assetId,
      ...(image ? { image: true as const } : {}),
    },
  ]);
  try {
    db.transaction(() => {
      prepared.assertCurrent();
      if (
        JSON.stringify(readProjection()) !== baseline ||
        JSON.stringify(read()) !== JSON.stringify(row)
      )
        return;
      // A raw legacy ID can equal another registered asset's canonical ID.
      // Only its exact persisted original identity authorizes retiring that address.
      deleteOwnedAssetProjection(projectId, assetId, assetId);
      deleteOwnedAssetProjection(projectId, assetId, `${projectId}:${assetId}`);
      if (!prepared.vectors && existing?.content_hash === hash) {
        // The body hash excludes asset_type. Publish the newly observed original's
        // lexical metadata together with its proof, retaining only the old dense facts.
        db.prepare(
          "UPDATE closure_entry SET entry_type=?,name=?,body_text=? WHERE project_id=? AND entry_id=? AND source_kind='asset_card'",
        ).run(row.asset_type, row.asset_name, body, projectId, entryId);
        prepared.publish(hash);
        return;
      }
      db.prepare(`INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,visibility,content_hash,model,dim,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,datetime('now')) ON CONFLICT(entry_id) DO UPDATE SET
        entry_type=excluded.entry_type,name=excluded.name,body_text=excluded.body_text,content_hash=excluded.content_hash,
        model=excluded.model,dim=excluded.dim,updated_at=datetime('now')`).run(
        entryId,
        projectId,
        row.asset_type,
        'asset_card',
        row.asset_name,
        body,
        'known',
        prepared.vectors ? hash : null,
        prepared.modelId,
        prepared.vectors?.[0]?.length ?? null,
      );
      prepared.publish(hash);
    })();
  } finally {
    prepared.dispose();
  }
}
export async function reindexAssetDelete(projectId: string, assetId: string): Promise<void> {
  getDb().transaction(() => {
    deleteOwnedAssetProjection(projectId, assetId, registeredAssetEntryId(projectId, assetId));
    deleteOwnedAssetProjection(projectId, assetId, assetId);
    deleteOwnedAssetProjection(projectId, assetId, `${projectId}:${assetId}`);
  })();
}
export async function reindexAll(
  projectId: string,
  deps: ReindexDeps = {},
): Promise<{
  reindexed: number;
  dimChanged: boolean;
  newDim: number | null;
  failures: Array<{ assetId: string; reason: string }>;
}> {
  if (deps.signal?.aborted)
    return {
      reindexed: 0,
      dimChanged: false,
      newDim: vectorIntegrationDescriptor()?.dimension ?? null,
      failures: [],
    };
  const db = getDb();
  // Migrate longer raw legacy IDs before their shorter canonical-address owners.
  const rows = db
    .prepare(
      'SELECT asset_id,asset_type FROM project_assets WHERE project_id=? ORDER BY length(asset_id) DESC,asset_id',
    )
    .all(projectId) as Array<{ asset_id: string; asset_type: string }>;
  let reindexed = 0;
  const failures: Array<{ assetId: string; reason: string }> = [];
  for (const { asset_id, asset_type } of rows) {
    await yieldToEventLoop();
    if (deps.signal?.aborted) break;
    try {
      await reindexAsset(projectId, asset_id, { ...deps, force: deps.force !== false });
      const entryId = registeredAssetEntryId(projectId, asset_id);
      if (
        db
          .prepare(
            "SELECT 1 FROM closure_entry WHERE project_id=? AND entry_id=? AND source_kind='asset_card'",
          )
          .get(projectId, entryId) &&
        (await hasCurrentVectorProjection(
          'entry',
          entryId,
          asset_type === 'image' ? VECTOR_POLICIES.images : VECTOR_POLICIES.assets,
        )) &&
        (await qualifyWriterEntries('entry', [entryId])).length === 1
      )
        reindexed++;
    } catch (error) {
      if (deps.signal?.aborted) break;
      failures.push({ assetId: asset_id, reason: String(error) });
    }
  }
  return {
    reindexed,
    dimChanged: false,
    newDim: vectorIntegrationDescriptor()?.dimension ?? null,
    failures,
  };
}
