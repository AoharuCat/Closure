import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

export const VECTOR_SPACE_PROBE_SAMPLE_COUNT = 3;
export const VECTOR_SPACE_PROBE_MIN_TEXT_LEN = 24;
export const VECTOR_SPACE_PROBE_MEDIAN_THRESHOLD = 0.985;
export const VECTOR_SPACE_PROBE_MIN_THRESHOLD = 0.97;
export const VECTOR_SPACE_ALIASES_DDL =
  "CREATE TABLE IF NOT EXISTS vector_space_aliases(old_space_key TEXT NOT NULL,new_space_key TEXT NOT NULL,dims INTEGER NOT NULL,verdict TEXT NOT NULL CHECK(verdict IN('equivalent','incompatible')),median_cosine REAL NOT NULL,min_cosine REAL NOT NULL,sample_count INTEGER NOT NULL,probed_at_ms INTEGER NOT NULL,PRIMARY KEY(old_space_key,new_space_key));CREATE INDEX IF NOT EXISTS idx_vector_space_aliases_new ON vector_space_aliases(new_space_key,dims,verdict);";

export type VectorSpaceVerdict = 'equivalent' | 'incompatible';
type Vec = readonly number[] | Float32Array;
type EmbedFn = (texts: readonly string[], signal?: AbortSignal) => Promise<readonly Vec[]>;
export type ProbeReason =
  | 'identical-space'
  | 'cached'
  | 'dimension-mismatch'
  | 'sandbox-blocked'
  | 'insufficient-general-samples'
  | 'embed-failed'
  | 'probed-equivalent'
  | 'probed-incompatible';
export interface VectorSpaceAliasRecord {
  oldSpaceKey: string;
  newSpaceKey: string;
  dims: number;
  verdict: VectorSpaceVerdict;
  medianCosine: number;
  minCosine: number;
  sampleCount: number;
  probedAtMs: number;
}
export interface VectorSpaceProbeSample {
  text: string;
  oldVector: Vec;
  ratingScope: 'general' | 'adult_only' | string;
  contentHash?: string;
}
export interface ProbeVectorSpaceInput {
  db?: Database.Database;
  projectId?: string;
  projectDir?: string;
  oldSpaceKey: string;
  newSpaceKey: string;
  oldDims: number;
  newDims: number;
  samples?: readonly VectorSpaceProbeSample[];
  loadSamples?: () =>
    | Promise<readonly VectorSpaceProbeSample[]>
    | readonly VectorSpaceProbeSample[];
  embedTexts: EmbedFn;
  signal?: AbortSignal;
  now?: () => number;
}
export interface ProbeVectorSpaceResult {
  verdict: VectorSpaceVerdict;
  cached: boolean;
  reason: ProbeReason;
  medianCosine: number;
  minCosine: number;
  sampleCount: number;
}

export function isSandboxVectorProbeTarget(projectId?: string, projectDir?: string): boolean {
  if (projectId?.trim() === '00000') return true;
  if (!projectDir) return false;
  const n = projectDir.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  return n.includes('/showcase-sandbox/') || n.endsWith('/00000') || n === '00000';
}

export function decodeProbeFloat32Blob(blob: unknown, expectedDim?: number): Float32Array | null {
  if (!Buffer.isBuffer(blob) || !blob.byteLength || blob.byteLength % 4 !== 0) return null;
  const dim = blob.byteLength / 4;
  if (expectedDim !== undefined && dim !== expectedDim) return null;
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  const f32 = new Float32Array(copy.buffer, 0, dim);
  for (let i = 0; i < dim; i++) if (!Number.isFinite(f32[i]!)) return null;
  return f32;
}

function isValidVec(vec: Vec, dims: number): boolean {
  if (vec.length !== dims || dims <= 0) return false;
  let sq = 0;
  for (let i = 0; i < dims; i++) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) return false;
    sq += v * v;
  }
  return sq > 1e-12;
}

export function computeCosineSimilarity(a: Vec, b: Vec): number {
  if (a.length !== b.length || !a.length) return Number.NaN;
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!,
      vb = b[i]!;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return Number.NaN;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  return na <= 1e-12 || nb <= 1e-12 ? Number.NaN : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function ensureVectorSpaceAliasesTable(db: Database.Database): void {
  if (db.open && !db.readonly) db.exec(VECTOR_SPACE_ALIASES_DDL);
}

export function hasSqliteTable(db: Database.Database | undefined, name: string): boolean {
  try {
    return Boolean(
      db?.open && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name),
    );
  } catch {
    return false;
  }
}

export function readCachedSpaceEquivalence(
  db: Database.Database | undefined,
  a: string,
  b: string,
  dims: number,
): VectorSpaceAliasRecord | null {
  if (!hasSqliteTable(db, 'vector_space_aliases')) return null;
  try {
    const sql = `SELECT old_space_key AS oldSpaceKey, new_space_key AS newSpaceKey, dims, verdict,
      median_cosine AS medianCosine, min_cosine AS minCosine, sample_count AS sampleCount, probed_at_ms AS probedAtMs
      FROM vector_space_aliases
      WHERE ((old_space_key=? AND new_space_key=?) OR (old_space_key=? AND new_space_key=?)) AND dims=?
      ORDER BY probed_at_ms DESC LIMIT 1`;
    return (db!.prepare(sql).get(a, b, b, a, dims) as VectorSpaceAliasRecord | undefined) ?? null;
  } catch {
    return null;
  }
}

export function persistSpaceEquivalence(
  db: Database.Database | undefined,
  r: VectorSpaceAliasRecord,
): void {
  if (!db?.open || db.readonly) return;
  try {
    ensureVectorSpaceAliasesTable(db);
    db.prepare(
      `INSERT OR REPLACE INTO vector_space_aliases
       (old_space_key,new_space_key,dims,verdict,median_cosine,min_cosine,sample_count,probed_at_ms)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(
      r.oldSpaceKey,
      r.newSpaceKey,
      r.dims,
      r.verdict,
      r.medianCosine,
      r.minCosine,
      r.sampleCount,
      r.probedAtMs,
    );
  } catch {
    // Best-effort cache write.
  }
}

export function resolveEquivalentSpaceKeys(
  db: Database.Database | undefined,
  targetKey: string,
  dims?: number,
): string[] {
  if (!targetKey.trim() || !hasSqliteTable(db, 'vector_space_aliases')) return [];
  try {
    const withDims = dims !== undefined && dims > 0;
    const sql = `SELECT old_space_key AS a, new_space_key AS b FROM vector_space_aliases
      WHERE verdict='equivalent' ${withDims ? 'AND dims=?' : ''} AND (old_space_key=? OR new_space_key=?)`;
    const params = withDims ? [dims, targetKey, targetKey] : [targetKey, targetKey];
    const rows = db!.prepare(sql).all(...params) as Array<{ a: string; b: string }>;
    const out = new Set<string>();
    for (const r of rows) {
      if (r.a !== targetKey) out.add(r.a);
      if (r.b !== targetKey) out.add(r.b);
    }
    return [...out];
  } catch {
    return [];
  }
}

export function selectSafeProbeSamples(
  candidates: readonly VectorSpaceProbeSample[],
  expectedDims: number,
): Array<{ text: string; contentHash: string; oldVector: Vec }> {
  const seen = new Set<string>();
  const picked: Array<{ text: string; contentHash: string; oldVector: Vec }> = [];
  for (const item of candidates) {
    if (item.ratingScope !== 'general') continue;
    const text = item.text.replace(/\r\n?/g, '\n').trim();
    if (text.length < VECTOR_SPACE_PROBE_MIN_TEXT_LEN || !isValidVec(item.oldVector, expectedDims))
      continue;
    const contentHash =
      item.contentHash?.trim() || createHash('sha256').update(text, 'utf8').digest('hex');
    if (seen.has(contentHash)) continue;
    seen.add(contentHash);
    picked.push({ text, contentHash, oldVector: item.oldVector });
    if (picked.length >= VECTOR_SPACE_PROBE_SAMPLE_COUNT) break;
  }
  return picked;
}

const mkRes = (
  verdict: VectorSpaceVerdict,
  cached: boolean,
  reason: ProbeReason,
  medianCosine = 0,
  minCosine = 0,
  sampleCount = 0,
): ProbeVectorSpaceResult => ({ verdict, cached, reason, medianCosine, minCosine, sampleCount });

export async function probeVectorSpaceEquivalence(
  input: ProbeVectorSpaceInput,
): Promise<ProbeVectorSpaceResult> {
  const { oldSpaceKey, newSpaceKey, oldDims, newDims, db } = input;
  if (!Number.isInteger(oldDims) || oldDims <= 0 || oldDims !== newDims)
    return mkRes('incompatible', false, 'dimension-mismatch');
  if (oldSpaceKey === newSpaceKey) return mkRes('equivalent', true, 'identical-space', 1, 1);
  if (isSandboxVectorProbeTarget(input.projectId, input.projectDir))
    return mkRes('incompatible', false, 'sandbox-blocked');

  const cached = readCachedSpaceEquivalence(db, oldSpaceKey, newSpaceKey, oldDims);
  if (cached) {
    const { verdict, medianCosine, minCosine, sampleCount } = cached;
    return mkRes(verdict, true, 'cached', medianCosine, minCosine, sampleCount);
  }
  const raw = input.samples ?? (input.loadSamples ? await input.loadSamples() : []);
  const selected = selectSafeProbeSamples(raw, oldDims);
  if (selected.length < 3)
    return mkRes('incompatible', false, 'insufficient-general-samples', 0, 0, selected.length);
  input.signal?.throwIfAborted();
  let newVecs: readonly Vec[];
  try {
    newVecs = await input.embedTexts(
      selected.map((s) => s.text),
      input.signal,
    );
  } catch {
    return mkRes('incompatible', false, 'embed-failed', 0, 0, selected.length);
  }
  const cosines: number[] = [];
  for (let i = 0; newVecs.length === 3 && i < 3; i++) {
    const c = isValidVec(newVecs[i]!, newDims)
      ? computeCosineSimilarity(selected[i]!.oldVector, newVecs[i]!)
      : Number.NaN;
    if (!Number.isFinite(c)) break;
    cosines.push(c);
  }
  let median = 0,
    min = 0,
    verdict: VectorSpaceVerdict = 'incompatible';
  if (cosines.length === 3) {
    cosines.sort((a, b) => a - b);
    [min, median] = [cosines[0]!, cosines[1]!];
    if (median >= VECTOR_SPACE_PROBE_MEDIAN_THRESHOLD && min >= VECTOR_SPACE_PROBE_MIN_THRESHOLD)
      verdict = 'equivalent';
  }
  persistSpaceEquivalence(db, {
    oldSpaceKey,
    newSpaceKey,
    dims: oldDims,
    verdict,
    medianCosine: median,
    minCosine: min,
    sampleCount: selected.length,
    probedAtMs: (input.now ?? Date.now)(),
  });
  return mkRes(
    verdict,
    false,
    verdict === 'equivalent' ? 'probed-equivalent' : 'probed-incompatible',
    median,
    min,
    selected.length,
  );
}

export async function loadReusableDerivedChunkVectors(input: {
  db: Database.Database;
  projectId?: string;
  projectDir?: string;
  targetModelSig: string;
  embedTexts?: EmbedFn;
  signal?: AbortSignal;
}): Promise<Map<string, { blob: Buffer; dim: number }>> {
  const { db, targetModelSig } = input;
  const map = new Map<string, { blob: Buffer; dim: number }>();
  const addSigs = (sigs: readonly string[]) => {
    if (!sigs.length) return;
    const sql = `SELECT rating_scope AS s, normalized_chunk_hash AS h, embedding_blob AS b, embedding_dim AS d
      FROM derived_index_chunks WHERE model_sig IN (${sigs.map(() => '?').join(',')}) AND embedding_blob IS NOT NULL AND embedding_dim>0`;
    for (const r of db.prepare(sql).all(...sigs) as Array<{
      s: string;
      h: string;
      b: Buffer;
      d: number;
    }>) {
      const k = `${r.s}\0${r.h}`;
      if (!map.has(k) && decodeProbeFloat32Blob(r.b, r.d)) map.set(k, { blob: r.b, dim: r.d });
    }
  };
  addSigs([targetModelSig, ...resolveEquivalentSpaceKeys(db, targetModelSig)]);
  if (
    map.size > 0 ||
    !input.embedTexts ||
    isSandboxVectorProbeTarget(input.projectId, input.projectDir)
  )
    return map;

  const priors = db
    .prepare(
      "SELECT model_sig AS sig,embedding_dim AS dim FROM derived_index_chunks WHERE model_sig<>? AND model_sig<>'' AND rating_scope='general' AND embedding_blob IS NOT NULL AND embedding_dim>0 GROUP BY model_sig,embedding_dim ORDER BY COUNT(1) DESC LIMIT 3",
    )
    .all(targetModelSig) as Array<{ sig: string; dim: number }>;
  const sSql =
    "SELECT text_content AS t,normalized_chunk_hash AS h,rating_scope AS s,embedding_blob AS b,embedding_dim AS d FROM derived_index_chunks WHERE model_sig=? AND embedding_dim=? AND rating_scope='general' AND embedding_blob IS NOT NULL AND length(text_content)>=? LIMIT 24";
  for (const p of priors) {
    input.signal?.throwIfAborted();
    type SRow = { t: string; h: string; s: string; b: Buffer; d: number };
    const samples = (
      db.prepare(sSql).all(p.sig, p.dim, VECTOR_SPACE_PROBE_MIN_TEXT_LEN) as SRow[]
    ).flatMap((r) => {
      const oldVector = decodeProbeFloat32Blob(r.b, r.d);
      return oldVector ? [{ text: r.t, oldVector, ratingScope: r.s, contentHash: r.h }] : [];
    });
    const probe = await probeVectorSpaceEquivalence({
      ...input,
      oldSpaceKey: p.sig,
      newSpaceKey: targetModelSig,
      oldDims: p.dim,
      newDims: p.dim,
      samples,
      embedTexts: input.embedTexts,
    });
    if (probe.verdict === 'equivalent') {
      addSigs([p.sig]);
      break;
    }
  }
  return map;
}
