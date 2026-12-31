import { z } from 'zod';
import { isForbiddenProtoKey, isPlainRecord } from '../utils/pureHelpers';
import {
  addEpistemicSetEntry as addSet,
  collectRumorCandidateKeysBySubject,
  detectInferenceCycles,
  type EpistemicGateCandidate as Cand,
  type EpistemicStrSetMap as StrSetMap,
} from './epistemic-gating-helpers';
import type { ReducedState, WorldPatch, WorldPatchInput } from './world-state';

const s1 = z.string().min(1);
const nn = z.number().int().nonnegative();
/** 5 级单调认知获取优先级：数值越大权威越高。 */
export const EPISTEMIC_ACQUISITION_TIERS = [
  'RUMOR_FALSE',
  'HEARSAY',
  'INFERRED',
  'WITNESS',
  'ACTOR',
] as const;
export const epistemicAcquisitionTierSchema = z.enum(EPISTEMIC_ACQUISITION_TIERS);
export type EpistemicAcquisitionTier = z.infer<typeof epistemicAcquisitionTierSchema>;
export const EPISTEMIC_TIER_RANK: Readonly<Record<EpistemicAcquisitionTier, number>> = {
  RUMOR_FALSE: 1,
  HEARSAY: 2,
  INFERRED: 3,
  WITNESS: 4,
  ACTOR: 5,
};
export const EPISTEMIC_TIERS_STATE_KEY = '__epistemicTiers';
export const CONFLICT_RUMORS_STATE_KEY = '__conflictRumors';
export const MAX_CONFLICT_RUMORS_PER_PATH = 8;
type Tier = EpistemicAcquisitionTier;
const TK = EPISTEMIC_TIERS_STATE_KEY;
const RK = CONFLICT_RUMORS_STATE_KEY;
const BUCKETS = ['knows', 'believes', 'suspects', 'misunderstands'] as const;
const BUCKET_SET: ReadonlySet<string> = new Set(BUCKETS);
const PRESENCE_PATHS = new Set(['/presence_scene', '/scenePresence', '/location']);

export const epistemicPatchMetaSchema = z.object({
  acquisitionTier: epistemicAcquisitionTierSchema,
  requiresAbilities: z.array(s1).max(8).optional(),
  noticedCue: s1.optional(),
  requiresNoticedCue: z.boolean().optional(),
  basisFactIds: z.array(s1).max(12).optional(),
  sourceSubjectId: s1.optional(),
  fabricatedBySource: z.boolean().optional(),
  targetFactKey: s1.optional(),
});
export type EpistemicPatchMeta = z.infer<typeof epistemicPatchMetaSchema>;
export const conflictRumorEntrySchema = z.object({
  rumorId: s1,
  factPath: s1,
  claimedValue: z.unknown(),
  claimedTier: epistemicAcquisitionTierSchema,
  sourceSubjectId: s1.optional(),
  evidenceSceneId: s1.optional(),
  summary: s1.optional(),
  storyTime: z.number().int(),
  patchId: s1.optional(),
});
export type ConflictRumorEntry = z.infer<typeof conflictRumorEntrySchema>;
export const EPISTEMIC_REJECTION_REASONS = [
  'missing_ability',
  'missing_noticed_cue',
  'missing_premise',
  'inference_cycle',
  'uninformed_source',
  'not_present_at_scene',
] as const;
export const epistemicRejectionReasonSchema = z.enum(EPISTEMIC_REJECTION_REASONS);
export type EpistemicRejectionReason = z.infer<typeof epistemicRejectionReasonSchema>;
export const epistemicGateRejectionSchema = z.object({
  subjectId: s1,
  path: s1,
  acquisitionTier: epistemicAcquisitionTierSchema,
  reason: epistemicRejectionReasonSchema,
  detail: s1,
  missingItems: z.array(s1).optional(),
  evidenceSceneId: s1.optional(),
});
export type EpistemicGateRejection = z.infer<typeof epistemicGateRejectionSchema>;
export const epistemicGateAuditSchema = z.object({
  evaluatedCount: nn,
  acceptedCount: nn,
  rejectedCount: nn,
  fixedPointIterations: nn,
  rejections: z.array(epistemicGateRejectionSchema),
});
export type EpistemicGateAudit = z.infer<typeof epistemicGateAuditSchema>;
export type CognitiveArbitrationOutcome =
  | { action: 'apply'; nextTier?: Tier; clearConflictRumors?: boolean }
  | { action: 'route_conflict_rumor'; entry: ConflictRumorEntry }
  | { action: 'skip_redundant' };
export interface CharacterAbilityProfile {
  subjectId: string;
  abilityTokens: readonly string[];
  presentSceneIds?: readonly string[];
  /** False when card has no explicit structured abilities catalog (soft/unverified). */
  hasStructuredAbilities?: boolean;
}
export interface EvaluateEpistemicGateInput {
  writes: readonly { sliceId: string; storyTime: number; patches: readonly WorldPatchInput[] }[];
  priorKnownBySubject: ReadonlyMap<string, ReadonlySet<string>>;
  priorRumorOrBeliefBySubject?: ReadonlyMap<string, ReadonlySet<string>>;
  abilityProfilesBySubject: ReadonlyMap<string, CharacterAbilityProfile>;
  concealedFactKeys?: ReadonlySet<string>;
  verifiedGroundingPatchKeys?: ReadonlySet<string>;
  sameChapterActiveSubjects?: ReadonlySet<string>;
}
export interface EvaluateEpistemicGateResult {
  acceptedPatchesBySlice: ReadonlyMap<string, WorldPatchInput[]>;
  audit: EpistemicGateAudit;
}

type Meta = EpistemicPatchMeta;
type Rumor = ConflictRumorEntry;
type Rej = EpistemicGateRejection;
export const rankEpistemicTier = (t: Tier | undefined): number => (t ? EPISTEMIC_TIER_RANK[t] : 0);
const isTier = (v: unknown): v is Tier =>
  typeof v === 'string' && Object.hasOwn(EPISTEMIC_TIER_RANK, v);
const unesc = (t: string) => t.replace(/~1/g, '/').replace(/~0/g, '~');
const parsePtr = (p: string) => {
  if (!p) return [];
  const s = p.startsWith('/') ? p.split('/').slice(1).map(unesc) : null;
  return s && !s.some(isForbiddenProtoKey) ? s : null;
};
const bag = <T>(s: ReducedState, k: string, init = false) =>
  isPlainRecord(s[k])
    ? (s[k] as Record<string, T>)
    : init
      ? ((s[k] = {}) as Record<string, T>)
      : undefined;
/** 确定性 JSON 序列化（按对象键排序，用于去重与语义相等比较）。 */
export function stableEpistemicJson(v: unknown): string {
  if (typeof v !== 'object' || v === null) return JSON.stringify(v) ?? 'undefined';
  if (Array.isArray(v)) return `[${v.map(stableEpistemicJson).join(',')}]`;
  const r = v as Record<string, unknown>;
  const kvs = Object.keys(r)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableEpistemicJson(r[k])}`);
  return `{${kvs.join(',')}}`;
}
const sj = stableEpistemicJson;
/** 规范化事实键：剥离前导认知桶前缀并统一空白与大小写。 */
export function normalizeEpistemicFactKey(raw: string): string {
  const s = (raw ?? '').trim();
  if (!s) return '';
  const ps = (s.startsWith('/') ? s.slice(1) : s).split('/').map((x) => unesc(x).trim());
  const eff = ps.length >= 2 && BUCKET_SET.has(ps[0]!.toLowerCase()) ? ps.slice(1) : ps;
  return eff.filter(Boolean).join('/').replace(/\s+/g, ' ').trim().toLowerCase();
}
const norm = normalizeEpistemicFactKey;
/** 剥离 ReducedState 内部认知门控元数据键，防裸键泄露到非认知 Prompt。 */
export function stripInternalEpistemicStateKeys(state: ReducedState): ReducedState {
  if (!Object.hasOwn(state, TK) && !Object.hasOwn(state, RK)) return state;
  return Object.fromEntries(Object.entries(state).filter(([k]) => k !== TK && k !== RK));
}
export function extractEpistemicTiersFromReducedState(
  state: ReducedState,
): ReadonlyMap<string, Tier> {
  const entries = Object.entries(bag<unknown>(state, TK) ?? {});
  return new Map(entries.filter((e): e is [string, Tier] => isTier(e[1])));
}
export function extractConflictRumorsFromReducedState(
  state: ReducedState,
): ReadonlyMap<string, Rumor[]> {
  const m = new Map<string, Rumor[]>();
  for (const [k, list] of Object.entries(bag<unknown>(state, RK) ?? {})) {
    const ok = Array.isArray(list)
      ? list.filter((i): i is Rumor => conflictRumorEntrySchema.safeParse(i).success)
      : [];
    if (ok.length) m.set(k, structuredClone(ok));
  }
  return m;
}
function makeRumor(
  p: WorldPatch,
  factPath: string,
  claimedTier: Tier,
  pre = 'rumor',
  val = p.value,
) {
  const { id: patchId, storyTime, evidenceSceneId, summary, epistemicMeta } = p;
  const e: Rumor = {
    rumorId: `${pre}:${patchId}`,
    factPath,
    claimedValue: structuredClone(val),
    claimedTier,
    storyTime,
    patchId,
  };
  if (epistemicMeta?.sourceSubjectId) e.sourceSubjectId = epistemicMeta.sourceSubjectId;
  if (evidenceSceneId) e.evidenceSceneId = evidenceSceneId;
  if (summary) e.summary = summary;
  return e;
}
/** 5 级单调认知仲裁纯函数（amendment 恒定最高作者覆写权；存量无分级 patch 保持 LWW）。 */
export function arbitrateCognitivePatch(input: {
  patch: WorldPatch;
  currentValue: unknown;
  currentTier: Tier | undefined;
}): CognitiveArbitrationOutcome {
  const { patch, currentValue, currentTier } = input;
  const inTier = patch.epistemicMeta?.acquisitionTier;
  if (patch.source === 'amendment')
    return { action: 'apply', ...(inTier && { nextTier: inTier }), clearConflictRumors: true };
  if (!currentTier) return inTier ? { action: 'apply', nextTier: inTier } : { action: 'apply' };
  const eff: Tier = inTier ?? 'HEARSAY';
  if (EPISTEMIC_TIER_RANK[eff] >= EPISTEMIC_TIER_RANK[currentTier])
    return { action: 'apply', nextTier: eff };
  if (patch.op === 'replace' && sj(patch.value) !== sj(currentValue))
    return { action: 'route_conflict_rumor', entry: makeRumor(patch, patch.path, eff) };
  return { action: 'skip_redundant' };
}
function appendRumor(state: ReducedState, path: string, entry: Rumor): void {
  const b = bag<Rumor[]>(state, RK, true)!;
  const list = Array.isArray(b[path]) ? b[path]! : (b[path] = []);
  const sig = (e: Rumor) =>
    `${sj(e.claimedValue)}|${e.sourceSubjectId ?? ''}|${e.evidenceSceneId ?? ''}`;
  if (list.some((x) => sig(x) === sig(entry))) return;
  if (list.length >= MAX_CONFLICT_RUMORS_PER_PATH) list.shift();
  list.push({ ...entry, factPath: path });
}
function findSlot(state: ReducedState, inPath: string) {
  const tiers = bag<unknown>(state, TK);
  const tAt = (p: string) => (isTier(tiers?.[p]) ? (tiers![p] as Tier) : undefined);
  const segs = parsePtr(inPath);
  let best: { path: string; value: unknown; tier: Tier | undefined } | undefined;
  if (segs && segs.length >= 2 && BUCKET_SET.has(segs[0]!)) {
    const fk = norm(inPath);
    for (const b of BUCKETS)
      for (const [k, value] of Object.entries(bag<unknown>(state, b) ?? {})) {
        const p = `/${b}/${k}`;
        if (norm(p) !== fk) continue;
        const tier = tAt(p);
        const d = rankEpistemicTier(tier) - rankEpistemicTier(best?.tier);
        if (!best || d > 0 || (d === 0 && p === inPath)) best = { path: p, value, tier };
      }
  }
  if (best || !segs) return best;
  const val = segs.reduce<unknown>((c, s) => (isPlainRecord(c) ? c[s] : undefined), state);
  const t = tAt(inPath);
  return val !== undefined || t !== undefined ? { path: inPath, value: val, tier: t } : undefined;
}
/** 供 world-state-reduce.applyPatches 调用的认知单调门控桥接（非认知轴或无分级历史零开销透传）。 */
export function prepareCognitivePatchArbitration(
  state: ReducedState,
  patch: WorldPatch,
): { decision: 'passthrough' } | { decision: 'skip' } | { decision: 'apply'; commit: () => void } {
  const hasState = Object.hasOwn(state, TK) || Object.hasOwn(state, RK);
  if (patch.axis !== 'cognitive' || (!patch.epistemicMeta && !hasState))
    return { decision: 'passthrough' };
  const ex = findSlot(state, patch.path);
  const out = arbitrateCognitivePatch({ patch, currentValue: ex?.value, currentTier: ex?.tier });
  if (out.action === 'skip_redundant') return { decision: 'skip' };
  if (out.action === 'route_conflict_rumor') {
    appendRumor(state, ex?.path ?? patch.path, out.entry);
    return { decision: 'skip' };
  }
  return {
    decision: 'apply',
    commit: () => {
      const p = patch.path;
      const tiers = bag<Tier>(state, TK);
      const rums = bag<Rumor[]>(state, RK);
      if (ex && ex.path !== p && patch.op === 'replace') {
        const segs = parsePtr(ex.path);
        const b = segs && segs.length >= 2 ? bag<unknown>(state, segs[0]!) : undefined;
        if (b && segs) {
          delete b[segs.slice(1).join('/')];
          if (!Object.keys(b).length) delete state[segs[0]!];
        }
        delete tiers?.[ex.path];
        const moved = rums?.[ex.path];
        delete rums?.[ex.path];
        if (Array.isArray(moved) && !out.clearConflictRumors)
          moved.forEach((m) => appendRumor(state, p, m));
      }
      if (out.clearConflictRumors && rums) {
        delete rums[p];
        if (ex) delete rums[ex.path];
      }
      if (patch.op === 'remove' && patch.value === undefined) {
        delete tiers?.[p];
        delete rums?.[p];
      } else if (out.nextTier) (tiers ?? bag<Tier>(state, TK, true)!)[p] = out.nextTier;
      else if (patch.source === 'amendment') delete tiers?.[p];
      const up =
        ex?.tier === 'RUMOR_FALSE' && (out.nextTier === 'ACTOR' || out.nextTier === 'WITNESS');
      const diff = ex?.value !== undefined && sj(ex.value) !== sj(patch.value);
      if (up && patch.op === 'replace' && diff)
        appendRumor(state, p, makeRumor(patch, p, 'RUMOR_FALSE', 'archived-rumor', ex.value));
      const cur = bag<Rumor[]>(state, RK);
      if (patch.op === 'replace' && Array.isArray(cur?.[p])) {
        const kept = cur[p]!.filter((e) => sj(e.claimedValue) !== sj(patch.value));
        if (kept.length) cur[p] = kept;
        else delete cur[p];
      }
      for (const k of [TK, RK])
        if (bag(state, k) && !Object.keys(bag(state, k)!).length) delete state[k];
    },
  };
}
const normBasis = (m: Meta) => (m.basisFactIds ?? []).map(norm).filter(Boolean);
/** 入库前纯代码固定点 DAG 闭包校验（零 LLM、O(N²) 有界迭代、绝不静默丢弃）。 */
export function evaluateEpistemicAdmissionGate(
  input: EvaluateEpistemicGateInput,
): EvaluateEpistemicGateResult {
  const cands: Cand[] = [];
  const known: StrSetMap = new Map();
  const belief: StrSetMap = new Map();
  const present: StrSetMap = new Map();
  const scenePhys: StrSetMap = new Map();
  const concealed = new Set([...(input.concealedFactKeys ?? [])].map(norm).filter(Boolean));
  const verifiedGrounding = input.verifiedGroundingPatchKeys ?? new Set<string>();
  const activeSubj = new Set(
    [...(input.sameChapterActiveSubjects ?? [])].map((s) => s.trim()).filter(Boolean),
  );
  for (const [s, set] of input.priorKnownBySubject)
    for (const k of set) addSet(belief, s, addSet(known, s, norm(k)));
  for (const [s, set] of input.priorRumorOrBeliefBySubject ?? [])
    for (const k of set) addSet(belief, s, norm(k));
  for (const [s, p] of input.abilityProfilesBySubject)
    for (const sid of p.presentSceneIds ?? []) addSet(present, s, sid.trim());
  for (const w of input.writes)
    w.patches.forEach((p, idx) => {
      if (p.axis !== 'cognitive') {
        if (p.op === 'remove') return;
        activeSubj.add(p.subjectId);
        if (p.axis !== 'physical') return;
        if (PRESENCE_PATHS.has(p.path)) {
          for (const v of Array.isArray(p.value) ? p.value : [p.value])
            if (typeof v === 'string') addSet(present, p.subjectId, v.trim());
        } else {
          const pfk = norm(p.path);
          addSet(belief, p.subjectId, addSet(known, p.subjectId, pfk));
          if (p.evidenceSceneId?.trim() && !concealed.has(pfk))
            addSet(scenePhys, p.evidenceSceneId.trim(), pfk);
        }
        return;
      }
      const fk = norm(p.path);
      const m = p.epistemicMeta;
      if (!m) {
        activeSubj.add(p.subjectId);
        const b = parsePtr(p.path)?.[0];
        const k = b === 'knows' || b === 'believes' ? addSet(known, p.subjectId, fk) : fk;
        return void addSet(belief, p.subjectId, k);
      }
      cands.push([`${w.sliceId}#${idx}`, p, m, fk, m.targetFactKey ? norm(m.targetFactKey) : '']);
    });
  for (const [s, scenes] of present)
    for (const sid of scenes)
      for (const pfk of scenePhys.get(sid) ?? []) addSet(belief, s, addSet(known, s, pfk));
  const cycles = detectInferenceCycles(cands, normBasis);
  const rumorCandKeysBySubj = collectRumorCandidateKeysBySubject(cands);
  const pending = new Set(cands);
  const rejected = new Map<string, Rej>();
  let acceptedCount = 0;
  const reject = (c: Cand, reason: EpistemicRejectionReason, detail: string, miss?: string[]) => {
    pending.delete(c);
    const [key, { subjectId, path, evidenceSceneId }, { acquisitionTier }] = c;
    const rec: Rej = { subjectId, path, acquisitionTier, reason, detail };
    if (miss?.length) rec.missingItems = miss;
    if (evidenceSceneId) rec.evidenceSceneId = evidenceSceneId;
    rejected.set(key, rec);
  };
  const admit = (c: Cand, beliefOnly = false): true => {
    pending.delete(c);
    acceptedCount += 1;
    for (const k of [c[3], c[4]])
      addSet(belief, c[1].subjectId, beliefOnly ? k : addSet(known, c[1].subjectId, k));
    return true;
  };
  const isHid = (fk: string, tk: string) => concealed.has(fk) || Boolean(tk && concealed.has(tk));
  const hasSrc = (src: string | undefined, c: Cand) =>
    Boolean(src && (belief.get(src)?.has(c[3]) || (c[4] && belief.get(src)?.has(c[4]))));
  const isPresentAt = (subj: string, sid: string | undefined) =>
    Boolean(!sid || !present.get(subj)?.size || present.get(subj)!.has(sid));
  const isOnstage = (subj: string, sid: string | undefined) =>
    Boolean(((present.get(subj)?.size ?? 0) > 0 || activeSubj.has(subj)) && isPresentAt(subj, sid));
  for (const c of cands) {
    const [, p, m, fk, tk] = c;
    const t = m.acquisitionTier;
    const prof = input.abilityProfilesBySubject.get(p.subjectId);
    const toks = (prof?.abilityTokens ?? []).map((x) => x.trim().toLowerCase());
    const missAb =
      !prof || prof.hasStructuredAbilities !== false
        ? (m.requiresAbilities ?? []).filter((r) => {
            const q = r.trim().toLowerCase();
            return q && !toks.some((k) => k && (k.includes(q) || q.includes(k)));
          })
        : [];
    const cueReq = Boolean(
      m.requiresNoticedCue || ((t === 'WITNESS' || t === 'INFERRED') && isHid(fk, tk)),
    );
    const blankCue = m.noticedCue !== undefined && !m.noticedCue.trim();
    const sid = p.evidenceSceneId?.trim();
    if (t === 'INFERRED' && cycles.get(p.subjectId)?.has(fk))
      reject(c, 'inference_cycle', `推理循环: ${(m.basisFactIds ?? []).join(' -> ')}`);
    else if (missAb.length) reject(c, 'missing_ability', `缺专长: ${missAb.join('、')}`, missAb);
    else if ((cueReq || blankCue) && !m.noticedCue?.trim())
      reject(c, 'missing_noticed_cue', `缺观察契机: ${fk}`);
    else if ((t === 'ACTOR' || t === 'WITNESS') && !isPresentAt(p.subjectId, sid))
      reject(c, 'not_present_at_scene', `未在场次 ${sid}`);
  }
  let iters = 0;
  for (const cap = pending.size + 1; pending.size > 0 && iters < cap; ) {
    iters += 1;
    let moved = false;
    for (const c of [...pending]) {
      const [key, p, m, fk, tk] = c;
      const t = m.acquisitionTier;
      const src = m.sourceSubjectId?.trim();
      const sid = p.evidenceSceneId?.trim();
      const b = t === 'INFERRED' ? normBasis(m) : [];
      const kSubj = known.get(p.subjectId);
      const bSubj = belief.get(p.subjectId);
      const rSubj = rumorCandKeysBySubj.get(p.subjectId);
      const rumorOnly = b.some((x) => (bSubj?.has(x) || rSubj?.has(x)) && !kSubj?.has(x));
      const okInf =
        t === 'INFERRED' &&
        ((b.length > 0 && b.every((x) => kSubj?.has(x))) ||
          (!rumorOnly &&
            !isHid(fk, tk) &&
            !b.some((x) => concealed.has(x)) &&
            Boolean(m.noticedCue?.trim()) &&
            verifiedGrounding.has(key) &&
            isOnstage(p.subjectId, sid)));
      const okHs = t === 'HEARSAY' && Boolean(src && src !== p.subjectId && hasSrc(src, c));
      const listenerCanHearOnstage = input.abilityProfilesBySubject.has(p.subjectId)
        ? isOnstage(p.subjectId, sid)
        : Boolean(sid && isPresentAt(p.subjectId, sid));
      const okOnstageHs =
        t === 'HEARSAY' &&
        Boolean(src && src !== p.subjectId && !isHid(fk, tk) && verifiedGrounding.has(key)) &&
        isOnstage(src!, sid) &&
        listenerCanHearOnstage;
      if (t === 'ACTOR' || t === 'WITNESS') {
        activeSubj.add(p.subjectId);
        moved = admit(c);
      } else if (okInf || okHs) moved = admit(c);
      else if (okOnstageHs) {
        for (const k of [fk, tk]) addSet(belief, src!, addSet(known, src!, k));
        moved = admit(c);
      } else if (t === 'RUMOR_FALSE' && (m.fabricatedBySource || hasSrc(src, c)))
        moved = admit(c, true);
    }
    if (!moved) break;
  }
  for (const c of [...pending]) {
    const [, p, m, fk] = c;
    if (m.acquisitionTier === 'INFERRED') {
      const b = normBasis(m);
      const miss = b.length
        ? b.filter((x) => !known.get(p.subjectId)?.has(x))
        : ['(未声明 basisFactIds)'];
      reject(c, 'missing_premise', `缺推理前提: ${miss.join('、')}`, miss);
    } else
      reject(c, 'uninformed_source', `来源 ${m.sourceSubjectId?.trim() || '未知'} 未掌握 ${fk}`);
  }
  const acceptedPatchesBySlice = new Map(
    input.writes.map((w) => [
      w.sliceId,
      w.patches.filter((_, i) => !rejected.has(`${w.sliceId}#${i}`)),
    ]),
  );
  const rejections = cands.flatMap(([k]) => (rejected.has(k) ? [rejected.get(k)!] : []));
  return {
    acceptedPatchesBySlice,
    audit: {
      evaluatedCount: cands.length,
      acceptedCount,
      rejectedCount: rejections.length,
      fixedPointIterations: iters,
      rejections,
    },
  };
}
