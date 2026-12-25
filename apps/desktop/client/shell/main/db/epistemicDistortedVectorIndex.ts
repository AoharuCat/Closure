import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { batchCosineTopK, normalizeVectorL2 } from '@closure/native-core';
import {
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  extractConflictRumorsFromReducedState,
  reduceSubject,
  type EffectiveRatingTrack,
  type RatingScope,
  type WorldPatch,
} from '@closure/shared-contracts';
import {
  decodeProbeFloat32Blob,
  hasSqliteTable,
  isSandboxVectorProbeTarget,
} from './vectorSpaceProbe';

export const EPISTEMIC_DISTORTED_TIERS = [
  'believes',
  'suspects',
  'misunderstands',
  'rumor',
] as const;
export type EpistemicDistortedTier = (typeof EPISTEMIC_DISTORTED_TIERS)[number];
export const EPISTEMIC_BELIEF_VECTORS_DDL =
  "CREATE TABLE IF NOT EXISTS epistemic_belief_vectors(belief_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,character_id TEXT NOT NULL,tier TEXT NOT NULL CHECK(tier IN('believes','suspects','misunderstands','rumor')),story_time_ordinal INTEGER NOT NULL,rating_scope TEXT NOT NULL CHECK(rating_scope IN('general','adult_only')),subjective_text TEXT NOT NULL,content_hash TEXT NOT NULL,model_sig TEXT NOT NULL,dims INTEGER NOT NULL,embedding BLOB NOT NULL,updated_at_ms INTEGER NOT NULL);CREATE INDEX IF NOT EXISTS idx_epistemic_belief_vectors_lookup ON epistemic_belief_vectors(project_id,character_id,rating_scope,story_time_ordinal);CREATE INDEX IF NOT EXISTS idx_epistemic_belief_vectors_model ON epistemic_belief_vectors(project_id,model_sig);";

type Vec = readonly number[] | Float32Array;
type BeliefEmbedFn = (input: {
  ratingScope: RatingScope;
  texts: readonly string[];
  signal?: AbortSignal;
}) => Promise<readonly Vec[]>;
export interface EpistemicBeliefRecordInput {
  beliefId?: string;
  characterId: string;
  tier: EpistemicDistortedTier;
  storyTimeOrdinal: number;
  ratingScope: RatingScope;
  subjectiveText: string;
}
export interface SyncEpistemicBeliefVectorsInput {
  db: Database.Database;
  projectId: string;
  projectDir?: string;
  modelSig: string;
  beliefs?: readonly EpistemicBeliefRecordInput[];
  worldDb?: Database.Database;
  adultEpisodeIds?: ReadonlySet<string>;
  adultSubjectIds?: ReadonlySet<string>;
  equivalentModelSigs?: readonly string[];
  embedTexts?: BeliefEmbedFn;
  replaceAllForProject?: boolean;
  signal?: AbortSignal;
  now?: () => number;
}
export interface SyncEpistemicBeliefVectorsResult {
  synced: number;
  reused: number;
  embedded: number;
  pruned: number;
  skippedReason?: 'sandbox' | 'readonly' | 'no-embedder';
}
export interface QueryEpistemicBeliefVectorsInput {
  db: Database.Database;
  projectId: string;
  characterIds: readonly string[];
  storyTimeOrdinal: number;
  targetTrack?: EffectiveRatingTrack;
  ratingScope?: RatingScope;
  adultSubjectIds?: ReadonlySet<string>;
  query?: string;
  queryVector?: Vec;
  topK?: number;
  minCosine?: number;
}
export interface EpistemicBeliefVectorHit extends Required<EpistemicBeliefRecordInput> {
  contentHash: string;
  cosineScore: number;
  backend: 'sqlite-vec' | 'js-cosine' | 'lexical-fallback';
  vector?: Float32Array;
}
type BeliefRow = Omit<EpistemicBeliefVectorHit, 'cosineScore' | 'backend' | 'vector'> & {
  dims: number;
  embedding: Buffer;
  distance?: number;
};

const TIER_SET: ReadonlySet<string> = new Set(EPISTEMIC_DISTORTED_TIERS);
const SUBJ_KEYS =
  'character_perceived,subjective,believed,belief,reader_perceived,claim,text,summary'.split(',');
const OBJ_KEYS = new Set(['objective', 'objective_truth', 'canon_truth']);
const BELIEF_SELECT =
  'belief_id AS beliefId,character_id AS characterId,tier,story_time_ordinal AS storyTimeOrdinal,rating_scope AS ratingScope,subjective_text AS subjectiveText,content_hash AS contentHash,dims,embedding';
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const encodeF32 = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const tryJson = (raw: string | null): unknown => {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};
export const isSandboxEpistemicTarget = isSandboxVectorProbeTarget;

function normalizeL2(vec: Vec): Float32Array | null {
  if (!vec.length) return null;
  return normalizeVectorL2(vec instanceof Float32Array ? vec : Float32Array.from(vec));
}

export function ensureEpistemicBeliefVectorsTable(db: Database.Database): void {
  if (db.open && !db.readonly) db.exec(EPISTEMIC_BELIEF_VECTORS_DDL);
}

/** Strip objective truth keys so canon facts never enter subjective belief embeddings. */
export function extractSubjectiveValueText(value: unknown, summary?: string | null): string {
  const s = summary?.trim() ?? '';
  if (typeof value === 'string') return value.trim() || s;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    for (const k of SUBJ_KEYS) {
      if (typeof rec[k] === 'string' && (rec[k] as string).trim()) return (rec[k] as string).trim();
    }
    const entries = Object.entries(rec);
    const hadObj = entries.some(([k]) => OBJ_KEYS.has(k.toLowerCase()));
    const clean = Object.fromEntries(entries.filter(([k]) => !OBJ_KEYS.has(k.toLowerCase())));
    return Object.keys(clean).length ? JSON.stringify(clean) : hadObj ? '' : s;
  }
  return value == null ? s : s ? `${s}: ${String(value)}` : String(value);
}

function detectTier(p: string, meta?: WorldPatch['epistemicMeta']): EpistemicDistortedTier | null {
  const seg = p.replace(/^\/+/, '').split('/')[0]?.toLowerCase() ?? '';
  if (seg === 'believes' || seg === 'suspects' || seg === 'misunderstands') return seg;
  return seg === 'rumor' || seg === 'rumors' || meta?.acquisitionTier === 'RUMOR_FALSE'
    ? 'rumor'
    : null;
}

function inferScope(
  val: unknown,
  epId: string | null,
  adults?: ReadonlySet<string>,
  subjectId?: string,
  adultSubjects?: ReadonlySet<string>,
  text?: string,
): RatingScope {
  if (epId && adults?.has(epId)) return 'adult_only';
  if (subjectId && adultSubjects?.has(subjectId)) return 'adult_only';
  const r =
    val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
  if (
    r &&
    (r.rating_scope === 'adult_only' || r.ratingScope === 'adult_only' || r.adult_only === true)
  ) {
    return 'adult_only';
  }
  if (text && detectConservativeRatingScope({ text }) === 'adult_only') return 'adult_only';
  return 'general';
}

export function extractDistortedBeliefsFromWorldDb(
  worldDb: Database.Database,
  projectId: string,
  adultEpisodeIds?: ReadonlySet<string>,
  adultSubjectIds?: ReadonlySet<string>,
): EpistemicBeliefRecordInput[] {
  if (!worldDb.open) return [];
  try {
    const sql =
      "SELECT p.id,p.slice_id AS sliceId,p.subject_id AS subjectId,p.path,p.op,p.value,p.source,p.summary,p.evidence_scene_id AS evidenceSceneId,p.epistemic_meta_json AS metaJson,s.story_time AS storyTime,s.episode_id AS episodeId FROM closure_world_patch p JOIN closure_world_slice s ON s.id=p.slice_id AND s.project_id=p.project_id WHERE p.project_id=? AND p.axis='cognitive' ORDER BY s.story_time ASC,p.rowid ASC";
    const out: EpistemicBeliefRecordInput[] = [];
    const seen = new Set<string>();
    const bySubj = new Map<string, WorldPatch[]>();
    const epByPatchId = new Map<string, string | null>();
    const push = (key: string, b: Omit<EpistemicBeliefRecordInput, 'beliefId'>) => {
      const beliefId = `eb_${sha(key).slice(0, 24)}`;
      if (!b.subjectiveText || seen.has(beliefId)) return;
      seen.add(beliefId);
      out.push({ beliefId, ...b, storyTimeOrdinal: Math.floor(b.storyTimeOrdinal) });
    };
    for (const r of worldDb.prepare(sql).all(projectId) as Array<Record<string, unknown>>) {
      const val = tryJson((r.value as string | null) ?? null);
      const m = r.metaJson ? tryJson(String(r.metaJson)) : undefined;
      const meta = m && typeof m === 'object' ? (m as WorldPatch['epistemicMeta']) : undefined;
      const subj = String(r.subjectId);
      const epId = (r.episodeId as string | null) ?? null;
      epByPatchId.set(String(r.id), epId);
      const patch = {
        ...r,
        projectId,
        axis: 'cognitive' as const,
        value: val,
        ...(meta ? { epistemicMeta: meta } : {}),
      } as unknown as WorldPatch;
      bySubj.set(subj, [...(bySubj.get(subj) ?? []), patch]);
      const tier = r.op === 'remove' ? null : detectTier(String(r.path), meta);
      if (tier) {
        const subjectiveText = extractSubjectiveValueText(
          val,
          (r.summary as string | null) ?? null,
        );
        push(`${projectId}\0${subj}\0${tier}\0${String(r.path)}`, {
          characterId: subj,
          tier,
          storyTimeOrdinal: Number(r.storyTime),
          ratingScope: inferScope(
            val,
            epId,
            adultEpisodeIds,
            subj,
            adultSubjectIds,
            subjectiveText,
          ),
          subjectiveText,
        });
      }
    }
    for (const [subj, patches] of bySubj) {
      for (const [fp, rumors] of extractConflictRumorsFromReducedState(
        reduceSubject(patches, subj).state,
      )) {
        for (const rm of rumors) {
          const rmEpId = rm.patchId ? (epByPatchId.get(rm.patchId) ?? null) : null;
          const subjectiveText = extractSubjectiveValueText(rm.claimedValue, rm.summary);
          push(`${projectId}\0${subj}\0rumor\0${fp}\0${rm.rumorId}`, {
            characterId: subj,
            tier: 'rumor',
            storyTimeOrdinal: rm.storyTime,
            ratingScope: inferScope(
              rm.claimedValue,
              rmEpId,
              adultEpisodeIds,
              subj,
              adultSubjectIds,
              subjectiveText,
            ),
            subjectiveText,
          });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function syncEpistemicBeliefVectors(
  input: SyncEpistemicBeliefVectorsInput,
): Promise<SyncEpistemicBeliefVectorsResult> {
  const { db, projectId, modelSig } = input;
  if (isSandboxEpistemicTarget(projectId, input.projectDir))
    return { synced: 0, reused: 0, embedded: 0, pruned: 0, skippedReason: 'sandbox' };
  if (!db.open || db.readonly)
    return { synced: 0, reused: 0, embedded: 0, pruned: 0, skippedReason: 'readonly' };

  const raw =
    input.beliefs ??
    (input.worldDb
      ? extractDistortedBeliefsFromWorldDb(
          input.worldDb,
          projectId,
          input.adultEpisodeIds,
          input.adultSubjectIds,
        )
      : []);
  type NormBelief = Required<EpistemicBeliefRecordInput> & { contentHash: string };
  const byId = new Map<string, NormBelief>();
  for (const b of raw) {
    const cid = b.characterId.trim();
    const txt = b.subjectiveText.replace(/\r\n?/g, '\n').trim();
    if (!TIER_SET.has(b.tier) || !cid || !txt || !Number.isFinite(b.storyTimeOrdinal)) continue;
    const contentHash = sha(txt);
    const beliefId =
      b.beliefId?.trim() ||
      `eb_${sha(`${projectId}\0${cid}\0${b.tier}\0${contentHash}`).slice(0, 24)}`;
    const isAdult =
      b.ratingScope === 'adult_only' ||
      input.adultSubjectIds?.has(cid) === true ||
      detectConservativeRatingScope({ text: txt }) === 'adult_only';
    byId.set(beliefId, {
      beliefId,
      characterId: cid,
      tier: b.tier,
      storyTimeOrdinal: Math.floor(b.storyTimeOrdinal),
      ratingScope: isAdult ? 'adult_only' : 'general',
      subjectiveText: txt,
      contentHash,
    });
  }
  const items = [...byId.values()];
  ensureEpistemicBeliefVectorsTable(db);
  const sigs = [modelSig, ...(input.equivalentModelSigs ?? [])].filter((s) => s.trim());
  const existing = new Map<string, { blob: Buffer; dims: number }>();
  if (sigs.length) {
    const sql = `SELECT rating_scope AS s,content_hash AS h,embedding AS b,dims AS d FROM epistemic_belief_vectors WHERE project_id=? AND model_sig IN (${sigs.map(() => '?').join(',')}) AND dims>0`;
    for (const r of db.prepare(sql).all(projectId, ...sigs) as Array<{
      s: RatingScope;
      h: string;
      b: Buffer;
      d: number;
    }>) {
      const k = `${r.s}\0${r.h}`;
      if (!existing.has(k) && decodeProbeFloat32Blob(r.b, r.d))
        existing.set(k, { blob: r.b, dims: r.d });
    }
  }
  const resolved = new Map<string, { blob: Buffer; dims: number }>();
  const missing = new Map<RatingScope, NormBelief[]>();
  let [reused, embedded, synced, pruned] = [0, 0, 0, 0];
  for (const it of items) {
    const hit = existing.get(`${it.ratingScope}\0${it.contentHash}`);
    if (hit) {
      resolved.set(it.beliefId, hit);
      reused += 1;
    } else missing.set(it.ratingScope, [...(missing.get(it.ratingScope) ?? []), it]);
  }
  for (const [scope, bucket] of input.embedTexts ? missing : []) {
    input.signal?.throwIfAborted();
    const texts = bucket.map((b) => b.subjectiveText);
    const vecs = await input.embedTexts!({ ratingScope: scope, texts, signal: input.signal });
    bucket.forEach((b, i) => {
      const unit = vecs[i] ? normalizeL2(vecs[i]!) : null;
      if (!unit) return;
      resolved.set(b.beliefId, { blob: encodeF32(unit), dims: unit.length });
      embedded += 1;
    });
  }
  const ts = (input.now ?? Date.now)();
  db.transaction(() => {
    const upsert = db.prepare(
      'INSERT OR REPLACE INTO epistemic_belief_vectors(belief_id,project_id,character_id,tier,story_time_ordinal,rating_scope,subjective_text,content_hash,model_sig,dims,embedding,updated_at_ms) VALUES(@beliefId,@projectId,@characterId,@tier,@storyTimeOrdinal,@ratingScope,@subjectiveText,@contentHash,@modelSig,@dims,@embedding,@ts)',
    );
    const kept: string[] = [];
    for (const it of items) {
      const vec = resolved.get(it.beliefId);
      if (!vec) continue;
      upsert.run({ ...it, projectId, modelSig, dims: vec.dims, embedding: vec.blob, ts });
      kept.push(it.beliefId);
      synced += 1;
    }
    if (input.replaceAllForProject !== false) {
      const del = kept.length
        ? db
            .prepare(
              'DELETE FROM epistemic_belief_vectors WHERE project_id=? AND belief_id NOT IN (SELECT value FROM json_each(?))',
            )
            .run(projectId, JSON.stringify(kept))
        : db.prepare('DELETE FROM epistemic_belief_vectors WHERE project_id=?').run(projectId);
      pruned = del.changes;
    }
  })();
  const skippedReason =
    missing.size > 0 && !input.embedTexts ? ('no-embedder' as const) : undefined;
  return { synced, reused, embedded, pruned, ...(skippedReason ? { skippedReason } : {}) };
}

function probeVec(db: Database.Database): boolean {
  try {
    const u = encodeF32(Float32Array.from([1, 0]));
    const r = db.prepare('SELECT vec_distance_cosine(?,?) AS d').get(u, u) as
      | { d?: number }
      | undefined;
    return typeof r?.d === 'number' && Number.isFinite(r.d);
  } catch {
    return false;
  }
}

export function queryEpistemicBeliefVectors(
  input: QueryEpistemicBeliefVectorsInput,
): EpistemicBeliefVectorHit[] {
  if (!hasSqliteTable(input.db, 'epistemic_belief_vectors')) return [];
  const charIds = [...new Set(input.characterIds.map((c) => c.trim()).filter(Boolean))];
  if (!charIds.length || !Number.isFinite(input.storyTimeOrdinal)) return [];
  const allowAdult =
    input.targetTrack !== undefined
      ? doesEffectiveRatingTrackAllowAdult(input.targetTrack)
      : input.ratingScope === 'adult_only';
  const safeCharIds =
    !allowAdult && input.adultSubjectIds?.size
      ? charIds.filter((cid) => !input.adultSubjectIds!.has(cid))
      : charIds;
  if (!safeCharIds.length) return [];
  const isRowAllowed = (r: BeliefRow) =>
    allowAdult ||
    (r.ratingScope !== 'adult_only' &&
      !input.adultSubjectIds?.has(r.characterId) &&
      detectConservativeRatingScope({ text: r.subjectiveText }) !== 'adult_only');
  const where = `project_id=? AND character_id IN (${safeCharIds.map(() => '?').join(',')}) AND story_time_ordinal<=? ${allowAdult ? '' : "AND rating_scope='general'"}`;
  const baseParams: unknown[] = [
    input.projectId,
    ...safeCharIds,
    Math.floor(input.storyTimeOrdinal),
  ];
  const topK = Math.max(1, Math.floor(input.topK ?? 12));
  const queryUnit = input.queryVector ? normalizeL2(input.queryVector) : null;
  const finish = (hits: EpistemicBeliefVectorHit[]) =>
    hits
      .sort((a, b) => b.cosineScore - a.cosineScore || a.beliefId.localeCompare(b.beliefId))
      .slice(0, topK);

  if (queryUnit) {
    const minCosine = input.minCosine ?? 0.2;
    const dim = queryUnit.length;
    let backend: 'sqlite-vec' | 'js-cosine' = probeVec(input.db) ? 'sqlite-vec' : 'js-cosine';
    const jsSql = `SELECT ${BELIEF_SELECT} FROM epistemic_belief_vectors WHERE ${where} AND dims=?`;
    let rows: BeliefRow[];
    if (backend === 'sqlite-vec') {
      try {
        const vSql = `SELECT ${BELIEF_SELECT},vec_distance_cosine(embedding,?) AS distance FROM epistemic_belief_vectors WHERE ${where} AND dims=? AND length(embedding)=? ORDER BY distance ASC,belief_id ASC LIMIT ?`;
        rows = input.db
          .prepare(vSql)
          .all(encodeF32(queryUnit), ...baseParams, dim, dim * 4, topK * 4) as BeliefRow[];
      } catch {
        backend = 'js-cosine';
        rows = input.db.prepare(jsSql).all(...baseParams, dim) as BeliefRow[];
      }
    } else rows = input.db.prepare(jsSql).all(...baseParams, dim) as BeliefRow[];
    if (backend === 'js-cosine') {
      const allowedRows = rows.filter(
        (r) => isRowAllowed(r) && r.dims === dim && r.embedding.byteLength === dim * 4,
      );
      const topHits = batchCosineTopK(
        queryUnit,
        allowedRows.map((r) => r.embedding),
        dim,
        topK * 4,
        minCosine,
        true,
      );
      return finish(
        topHits.flatMap((hit) => {
          const r = allowedRows[hit.index]!;
          const vec = decodeProbeFloat32Blob(r.embedding, r.dims);
          const unit = vec?.length === dim ? normalizeL2(vec) : null;
          if (!unit) return [];
          const { dims: _d, embedding: _e, distance: _dist, ...base } = r;
          return [{ ...base, cosineScore: hit.cosine, backend, vector: unit }];
        }),
      );
    }
    return finish(
      rows.flatMap((r) => {
        if (!isRowAllowed(r)) return [];
        if (typeof r.distance !== 'number' || !Number.isFinite(r.distance)) return [];
        const cosine = 1 - r.distance;
        if (cosine < minCosine) return [];
        const vec = decodeProbeFloat32Blob(r.embedding, r.dims);
        const unit = vec?.length === dim ? normalizeL2(vec) : null;
        if (!unit) return [];
        const { dims: _d, embedding: _e, distance: _dist, ...base } = r;
        return [{ ...base, cosineScore: cosine, backend, vector: unit }];
      }),
    );
  }

  const terms = (input.query ?? '')
    .replace(/["*:()^，。！？、,.!?;；:：]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2);
  if (!terms.length) return [];
  const lexSql = `SELECT ${BELIEF_SELECT} FROM epistemic_belief_vectors WHERE ${where} ORDER BY story_time_ordinal DESC,belief_id ASC`;
  return finish(
    (input.db.prepare(lexSql).all(...baseParams) as BeliefRow[]).flatMap((r) => {
      if (!isRowAllowed(r)) return [];
      const low = r.subjectiveText.toLowerCase();
      const m = terms.reduce((n, t) => n + (low.includes(t) ? 1 : 0), 0);
      if (!m) return [];
      const { dims: _d, embedding: _e, ...base } = r;
      return [{ ...base, cosineScore: m / terms.length, backend: 'lexical-fallback' as const }];
    }),
  );
}
export function readEpistemicBeliefVersionStamp(db: Database.Database, projectId: string): string {
  if (!hasSqliteTable(db, 'epistemic_belief_vectors')) return '0:0';
  try {
    const r = db
      .prepare(
        'SELECT COUNT(1) AS cnt,COALESCE(MAX(updated_at_ms),0) AS maxTs FROM epistemic_belief_vectors WHERE project_id=?',
      )
      .get(projectId) as { cnt?: number; maxTs?: number } | undefined;
    return `${r?.cnt ?? 0}:${r?.maxTs ?? 0}`;
  } catch {
    return '0:0';
  }
}
