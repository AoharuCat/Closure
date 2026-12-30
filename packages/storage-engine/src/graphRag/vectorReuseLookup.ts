import type Database from 'better-sqlite3';

export interface ReusableGraphVectorsOptions {
  readonly projectId: string;
  readonly embeddingRecipeId: string;
  readonly completionMarker: string;
  readonly expectedDimension?: number;
  readonly neededTexts?: ReadonlySet<string>;
}

export interface ReusableGraphVectorsResult {
  readonly vectors: Map<string, Buffer>;
  readonly dimension: number | null;
  readonly sourceGraphCount: number;
}

export interface EmbedWithVectorReuseResult {
  readonly blobs: Buffer[];
  readonly reusedCount: number;
  readonly embeddedCount: number;
}

export function normalizeEmbedText(text: string): string {
  return text.length > 0 ? text : ' ';
}

export function buildEntityEmbedText(name: string, label: string, description: string): string {
  return description ? `${name} (${label}): ${description}` : `${name} (${label})`;
}

export function buildRelationFactText(
  sourceName: string,
  predicate: string,
  targetName: string,
  description: string,
): string {
  const trimmed = description.trim();
  const edge = `(${sourceName}, ${predicate}, ${targetName})`;
  return trimmed ? `${edge}: ${trimmed}` : edge;
}

export function validateReusableVectorBlob(
  blob: unknown,
  expectedDimension: number,
): Buffer | null {
  if (!Number.isInteger(expectedDimension) || expectedDimension <= 0) return null;
  if (!(blob instanceof Uint8Array) || blob.byteLength !== expectedDimension * 4) return null;
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  const floats = new Float32Array(copy.buffer, 0, expectedDimension);
  for (let i = 0; i < expectedDimension; i += 1) {
    if (!Number.isFinite(floats[i]!)) return null;
  }
  return Buffer.from(copy.buffer, 0, copy.byteLength);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasTable(db: Database.Database, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

/**
 * Loads validated content-addressed embedding blobs from completed graphs matching the
 * exact `(projectId, embeddingRecipeId, embedding_dimension)` vector space.
 * Incomplete graphs, corrupt JSON, wrong byte lengths, and non-finite floats fail closed.
 */
export function loadReusableGraphVectors(
  db: Database.Database,
  options: ReusableGraphVectorsOptions,
): ReusableGraphVectorsResult {
  const vectors = new Map<string, Buffer>();
  const hasDim = options.expectedDimension !== undefined;
  const badDim =
    hasDim && (!Number.isInteger(options.expectedDimension) || options.expectedDimension! <= 0);
  if (
    badDim ||
    (options.neededTexts && options.neededTexts.size === 0) ||
    !hasTable(db, 'graph_meta')
  ) {
    return {
      vectors,
      dimension: badDim ? null : (options.expectedDimension ?? null),
      sourceGraphCount: 0,
    };
  }
  const metaSql = hasDim
    ? 'SELECT graph_name, binding_json, embedding_dimension FROM graph_meta WHERE completion_marker = ? AND embedding_dimension = ? ORDER BY built_at_ms DESC'
    : 'SELECT graph_name, binding_json, embedding_dimension FROM graph_meta WHERE completion_marker = ? ORDER BY built_at_ms DESC';
  const metaRows = (
    hasDim
      ? db.prepare(metaSql).all(options.completionMarker, options.expectedDimension!)
      : db.prepare(metaSql).all(options.completionMarker)
  ) as Array<{ graph_name: string; binding_json: string; embedding_dimension: number }>;

  const selectChunks = hasTable(db, 'chunks')
    ? db.prepare('SELECT content, embedding_blob FROM chunks WHERE graph_name = ?')
    : null;
  const selectEntities = hasTable(db, 'entities')
    ? db.prepare(
        'SELECT label, name, properties_json, embedding_blob FROM entities WHERE graph_name = ?',
      )
    : null;
  const selectRelations = hasTable(db, 'relations')
    ? db.prepare('SELECT fact_text, embedding_blob FROM relations WHERE graph_name = ?')
    : null;
  let resolvedDimension: number | null = hasDim ? options.expectedDimension! : null;
  let sourceGraphCount = 0;
  const isFull = () => Boolean(options.neededTexts && vectors.size >= options.neededTexts.size);

  const storeCandidate = (rawText: string, rawBlob: unknown, dim: number): void => {
    const key = normalizeEmbedText(rawText);
    if ((options.neededTexts && !options.neededTexts.has(key)) || vectors.has(key)) return;
    const valid = validateReusableVectorBlob(rawBlob, dim);
    if (valid) vectors.set(key, valid);
  };

  for (const meta of metaRows) {
    if (isFull()) break;
    if (!Number.isInteger(meta.embedding_dimension) || meta.embedding_dimension <= 0) continue;
    const binding = parseJsonObject(meta.binding_json);
    if (
      !binding ||
      binding.projectId !== options.projectId ||
      binding.embeddingRecipeId !== options.embeddingRecipeId
    ) {
      continue;
    }
    if (resolvedDimension === null) resolvedDimension = meta.embedding_dimension;
    else if (meta.embedding_dimension !== resolvedDimension) continue;
    sourceGraphCount += 1;

    if (selectChunks) {
      for (const row of selectChunks.all(meta.graph_name) as Array<{
        content: string;
        embedding_blob: unknown;
      }>) {
        if (isFull()) break;
        storeCandidate(row.content, row.embedding_blob, resolvedDimension);
      }
    }
    if (selectEntities && !isFull()) {
      for (const row of selectEntities.all(meta.graph_name) as Array<{
        label: string;
        name: string;
        properties_json: string;
        embedding_blob: unknown;
      }>) {
        if (isFull()) break;
        const props = parseJsonObject(row.properties_json);
        if (!props || typeof props.description !== 'string') continue;
        storeCandidate(
          buildEntityEmbedText(row.name, row.label, props.description),
          row.embedding_blob,
          resolvedDimension,
        );
      }
    }
    if (selectRelations && !isFull()) {
      for (const row of selectRelations.all(meta.graph_name) as Array<{
        fact_text: string;
        embedding_blob: unknown;
      }>) {
        if (isFull()) break;
        storeCandidate(row.fact_text, row.embedding_blob, resolvedDimension);
      }
    }
  }

  return { vectors, dimension: resolvedDimension, sourceGraphCount };
}

/**
 * Reuses validated entries from `vectorCache` and invokes `embedMisses` strictly once per
 * unique uncached text. Newly computed blobs are written back into `vectorCache` so
 * subsequent buckets in the same build share them.
 */
export async function embedWithVectorReuse(
  texts: readonly string[],
  vectorCache: Map<string, Buffer>,
  embedMisses: (missTexts: readonly string[]) => Promise<readonly Buffer[]>,
): Promise<EmbedWithVectorReuseResult> {
  if (texts.length === 0) return { blobs: [], reusedCount: 0, embeddedCount: 0 };
  const keys = texts.map(normalizeEmbedText);
  const missTexts: string[] = [];
  const seenMisses = new Set<string>();
  let reusedCount = 0;

  for (const key of keys) {
    if (vectorCache.has(key)) reusedCount += 1;
    else if (!seenMisses.has(key)) {
      seenMisses.add(key);
      missTexts.push(key);
    }
  }

  if (missTexts.length > 0) {
    const missBlobs = await embedMisses(missTexts);
    if (missBlobs.length !== missTexts.length) {
      throw new Error(
        `Vector reuse embed callback count mismatch: expected ${missTexts.length}, got ${missBlobs.length}`,
      );
    }
    for (let i = 0; i < missTexts.length; i += 1) vectorCache.set(missTexts[i]!, missBlobs[i]!);
  }

  return {
    blobs: keys.map((key) => vectorCache.get(key)!),
    reusedCount,
    embeddedCount: missTexts.length,
  };
}

export async function resolveGraphBuildVectors(
  db: Database.Database,
  options: Omit<ReusableGraphVectorsOptions, 'neededTexts'> & {
    readonly chunkTexts: readonly string[];
    readonly entityTexts: readonly string[];
    readonly relationTexts: readonly string[];
    readonly embedMisses: (missTexts: readonly string[]) => Promise<readonly Buffer[]>;
  },
): Promise<{
  readonly chunkEmbeddings: Buffer[];
  readonly entityEmbeddings: Buffer[];
  readonly relationEmbeddings: Buffer[];
}> {
  const { chunkTexts, entityTexts, relationTexts, embedMisses } = options;
  const neededTexts = new Set(
    [...chunkTexts, ...entityTexts, ...relationTexts].map(normalizeEmbedText),
  );
  const cache = loadReusableGraphVectors(db, { ...options, neededTexts }).vectors;
  const chunkEmbeddings = (await embedWithVectorReuse(chunkTexts, cache, embedMisses)).blobs;
  const entityEmbeddings = (await embedWithVectorReuse(entityTexts, cache, embedMisses)).blobs;
  const relationEmbeddings = (await embedWithVectorReuse(relationTexts, cache, embedMisses)).blobs;
  return { chunkEmbeddings, entityEmbeddings, relationEmbeddings };
}
