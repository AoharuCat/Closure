import { z } from 'zod';
import { isPlainRecord } from '../utils/pureHelpers';
import type { CognitionSnapshot } from './cognition';
import { detectConservativeRatingScope } from './effective-rating-track';
import {
  type ConflictRumorEntry,
  conflictRumorEntrySchema,
  type EpistemicAcquisitionTier,
  normalizeEpistemicFactKey,
  stableEpistemicJson,
} from './epistemic-gating';
import type { WorldPatch } from './world-state';
const s1 = z.string().min(1);
export const EPISTEMIC_PARTITION_DEFAULT_MAX_CHARS = 1400;
export const MAX_TEMPORAL_LAG_CHAIN_DEPTH = 32;
const MAX_SHARED_FACTS = 8;
const MAX_PRIVATE_LINES = 6;
const OBJECTIVE_AXES = new Set(['physical', 'relational', 'factional']);
const BUCKET_SET = new Set(['knows', 'believes', 'suspects', 'misunderstands']);
const ADULT_MARKER_RE =
  /<!--\s*\/?\s*ADULT_ONLY\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\s*\/?\s*adult_only\s*\]|rating[_ ]?scope\s*[:=]\s*['"]?adult_only|distribution[_ ]?mode\s*[:=]\s*['"]?internal_unlocked|canon[_ ]?memory[_ ]?policy\s*[:=]\s*['"]?(?:isolated_if_branch|facts_only_sanitized)|adult[_ ]?only\s*[:=]\s*true|explicit[_ ]?adult\s*[:=]\s*true|尺度轨[:：]\s*R18/i;
export const temporalFactLagRecordSchema = z.object({
  factId: s1,
  subjectKey: s1,
  subjectName: s1,
  predicate: s1,
  value: s1,
  status: z.enum(['candidate', 'confirmed', 'superseded', 'rejected']),
  supersedesFactId: s1.optional(),
  validFromChapterId: s1.optional(),
  validFromOrdinal: z.number().int().optional(),
  ratingScope: z.enum(['general', 'adult_only']).default('general'),
});
export type TemporalFactLagRecord = z.infer<typeof temporalFactLagRecordSchema>;
export const temporalCognitionLagItemSchema = z.object({
  characterId: s1,
  characterName: s1,
  subjectKey: s1,
  predicate: s1,
  staleFactId: s1,
  staleBeliefValue: s1,
  currentFactId: s1,
  currentWorldValue: s1,
  supersededAtChapterId: s1.optional(),
  chainDepth: z.number().int().min(1),
  sourceKind: z.enum(['temporal_ledger', 'world_patch_fallback']),
});
export type TemporalCognitionLagItem = z.infer<typeof temporalCognitionLagItemSchema>;
export const sharedSceneFactItemSchema = z.object({
  factKey: s1,
  summary: s1,
  holderIds: z.array(s1).min(2),
});
export type SharedSceneFactItem = z.infer<typeof sharedSceneFactItemSchema>;
export const characterPrivateCognitionBlockSchema = z.object({
  characterId: s1,
  characterName: s1,
  exclusiveKnown: z.array(s1),
  privateMisbeliefs: z.array(s1),
  outdatedLag: z.array(temporalCognitionLagItemSchema),
  conflictRumors: z.array(conflictRumorEntrySchema),
});
export type CharacterPrivateCognitionBlock = z.infer<typeof characterPrivateCognitionBlockSchema>;
export const ensembleEpistemicPartitionSchema = z.object({
  onStageCharacterIds: z.array(s1),
  sharedSceneFacts: z.array(sharedSceneFactItemSchema),
  privateBlocks: z.array(characterPrivateCognitionBlockSchema),
  renderedMarkdown: z.string(),
});
export type EnsembleEpistemicPartition = z.infer<typeof ensembleEpistemicPartitionSchema>;
export interface CharacterFactEpistemicExtension {
  acquisitionTier?: EpistemicAcquisitionTier;
  conflictRumors?: ConflictRumorEntry[];
}
export interface TemporalLagTargetCharacter {
  id: string;
  name: string;
}
export interface TemporalLagKnowledgeEvent {
  characterId: string;
  factId?: string;
  subjectKey?: string;
  predicate?: string;
  factKey?: string;
  value: unknown;
  status?: 'believes_true' | 'suspects' | 'believes_false' | 'unaware';
  storyTime?: number;
}
export interface ComputeTemporalCognitionLagInput {
  characters: readonly TemporalLagTargetCharacter[];
  cognitionSnapshot?: CognitionSnapshot;
  knowledgeEvents?: readonly TemporalLagKnowledgeEvent[];
  temporalFacts?: readonly TemporalFactLagRecord[];
  worldPatches?: readonly WorldPatch[];
  allowAdult: boolean;
  targetOrdinal?: number;
}
export interface CompileEnsembleEpistemicPartitionInput {
  onStageCharacters: readonly TemporalLagTargetCharacter[];
  cognitionSnapshot?: CognitionSnapshot;
  outdatedLagItems?: readonly TemporalCognitionLagItem[];
  allowAdult: boolean;
  maxChars?: number;
}

type LagItem = TemporalCognitionLagItem;
type PrivBlock = CharacterPrivateCognitionBlock;
const norm = normalizeEpistemicFactKey;
const sj = stableEpistemicJson;
const nt = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '');
const ADULT_VAL_RE = /^(?:adult_only|internal_unlocked|isolated_if_branch|facts_only_sanitized)$/;
/** Fail-Closed 双轨成人信号探测器（全龄轨在求交/差集与替代链遍历前物理剥离）。 */
export function containsEpistemicAdultSignal(value: unknown, depth = 0): boolean {
  if (depth > 8 || value == null) return false;
  if (typeof value === 'string') {
    const t = value.trim();
    return Boolean(
      t && (ADULT_MARKER_RE.test(t) || detectConservativeRatingScope({ text: t }) === 'adult_only'),
    );
  }
  if (Array.isArray(value)) return value.some((v) => containsEpistemicAdultSignal(v, depth + 1));
  if (!isPlainRecord(value)) return false;
  const r = value;
  const strVals = [r.ratingScope, r.rating_scope, r.distributionMode, r.canonMemoryPolicy];
  if (r.adultOnly === true || r.adult_only === true || r.explicitAdult === true) return true;
  if (strVals.some((v) => typeof v === 'string' && ADULT_VAL_RE.test(v))) return true;
  return Object.values(r).some((v) => containsEpistemicAdultSignal(v, depth + 1));
}
const hasAdult = containsEpistemicAdultSignal;
const formatVal = (v: unknown): string => {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (!isPlainRecord(v)) return v == null ? '' : sj(v);
  const s =
    typeof v.objective === 'string' ? v.objective : typeof v.value === 'string' ? v.value : '';
  return s.trim() || sj(v);
};
const labelOfPath = (path: string) => {
  const ps = path.trim().replace(/^\/+/, '').split('/').filter(Boolean);
  return ps.length >= 2 && BUCKET_SET.has(ps[0]!) ? ps.slice(1).join('/') : ps.join('/') || path;
};
type Belief = readonly [string, string, string, string?, string?, string?, number?];
type Node = readonly [string, string, string, string, string, string?, number?];
type Chain = readonly [Node, Node[], 'temporal_ledger' | 'world_patch_fallback'];

function collectBeliefs(charId: string, input: ComputeTemporalCognitionLagInput): Belief[] {
  const out: Belief[] = [];
  const view = input.cognitionSnapshot?.characters.find((c) => c.characterSubjectId === charId);
  for (const f of view?.facts ?? []) out.push([norm(f.path), formatVal(f.value), f.status]);
  for (const ev of input.knowledgeEvents ?? []) {
    if (ev.characterId !== charId) continue;
    const { factId: id, subjectKey: s, predicate: p, storyTime: t, status: st } = ev;
    const fk = ev.factKey ? norm(ev.factKey) : s && p ? nt(`${s}:${p}`) : nt(id ?? '');
    out.push([fk, formatVal(ev.value), st ?? 'believes_true', id, s, p, t]);
  }
  if (!out.length && input.worldPatches?.length) {
    const latest = new Map<string, WorldPatch>();
    for (const p of input.worldPatches) {
      const prevT = latest.get(p.path)?.storyTime ?? -Infinity;
      if (p.axis === 'cognitive' && p.subjectId === charId && prevT <= p.storyTime)
        latest.set(p.path, p);
    }
    for (const p of latest.values()) {
      if (p.op !== 'replace') continue;
      const b = p.path.replace(/^\/+/, '').split('/')[0];
      const st =
        b === 'misunderstands' ? 'believes_false' : b === 'suspects' ? 'suspects' : 'believes_true';
      out.push([norm(p.path), formatVal(p.value), st, '', '', '', p.storyTime]);
    }
  }
  return out;
}
function matchesNode(
  [fkRaw, val, , factId, subj, pred]: Belief,
  [nId, nSubj, nName, nPred, nVal]: Node,
): boolean {
  if (factId === nId) return true;
  const [na, nb] = [nt(val), nt(nVal)];
  if (!na || !nb || (na !== nb && (nb.length < 2 || !na.includes(nb)))) return false;
  const [ns, nn, np] = [nt(nSubj), nt(nName), nt(nPred)];
  if (subj && pred && (nt(subj) === ns || nt(subj) === nn) && nt(pred) === np) return true;
  const fk = nt(fkRaw);
  if (!fk) return false;
  if (fk === nt(nId) || fk === np) return true;
  const flat = fk.replace(/[:/._-]+/g, '');
  return (
    flat === `${ns}${np}` ||
    flat === `${nn}${np}` ||
    ((fk.includes(ns) || Boolean(nn && fk.includes(nn))) && fk.includes(np))
  );
}
function buildLedgerChains(input: ComputeTemporalCognitionLagInput): Chain[] {
  const active = (f: TemporalFactLagRecord) => f.status === 'confirmed' || f.status === 'candidate';
  const safe = (input.temporalFacts ?? []).filter((f) => {
    const aOk =
      input.allowAdult ||
      (f.ratingScope !== 'adult_only' &&
        !hasAdult([f.subjectKey, f.subjectName, f.predicate, f.value]));
    const oOk =
      input.targetOrdinal === undefined ||
      f.validFromOrdinal === undefined ||
      f.validFromOrdinal <= input.targetOrdinal;
    return aOk && oOk;
  });
  const byId = new Map(safe.map((f) => [f.factId, f]));
  const sup = new Set(
    safe.flatMap((f) => (active(f) && f.supersedesFactId ? [f.supersedesFactId] : [])),
  );
  const toN = (f: TemporalFactLagRecord): Node => {
    const ch = f.validFromChapterId ?? '';
    return [f.factId, f.subjectKey, f.subjectName, f.predicate, f.value, ch];
  };
  const chains: Chain[] = [];
  for (const f of safe) {
    if (!active(f) || !f.supersedesFactId || sup.has(f.factId)) continue;
    const seen = new Set([f.factId]);
    const anc: Node[] = [];
    let cur: string | undefined = f.supersedesFactId;
    while (cur && anc.length < MAX_TEMPORAL_LAG_CHAIN_DEPTH) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const prev = byId.get(cur);
      if (!prev) break;
      anc.push(toN(prev));
      cur = prev.supersedesFactId;
    }
    if (anc.length) chains.push([toN(f), anc, 'temporal_ledger']);
  }
  return chains;
}
function buildPatchChains(input: ComputeTemporalCognitionLagInput) {
  const grouped = new Map<string, WorldPatch[]>();
  const cogTime = new Map<string, Map<string, number>>();
  for (const p of input.worldPatches ?? []) {
    if (p.axis === 'cognitive') {
      const m = cogTime.get(p.subjectId) ?? cogTime.set(p.subjectId, new Map()).get(p.subjectId)!;
      const fk = norm(p.path);
      if ((m.get(fk) ?? -Infinity) < p.storyTime) m.set(fk, p.storyTime);
      continue;
    }
    if (!OBJECTIVE_AXES.has(p.axis) || p.op !== 'replace') continue;
    if (!input.allowAdult && hasAdult([p.subjectId, p.path, p.value, p.summary])) continue;
    const k = `${p.subjectId}\0${p.path}`;
    (grouped.get(k) ?? grouped.set(k, []).get(k)!).push(p);
  }
  const chains: Chain[] = [];
  for (const raw of grouped.values()) {
    const trans: WorldPatch[] = [];
    for (const p of raw.slice().sort((a, b) => a.storyTime - b.storyTime)) {
      if (!trans.length || sj(trans[trans.length - 1]!.value) !== sj(p.value)) trans.push(p);
    }
    if (trans.length < 2) continue;
    const headP = trans[trans.length - 1]!;
    const pred = headP.path.replace(/^\/+/, '');
    if (!formatVal(headP.value)) continue;
    const toN = ({ id, subjectId: s, value, storyTime: t }: WorldPatch): Node => [
      id,
      s,
      s,
      pred,
      formatVal(value),
      '',
      t,
    ];
    const prevs = trans.slice(0, -1).reverse().slice(0, MAX_TEMPORAL_LAG_CHAIN_DEPTH);
    const anc = prevs.filter((p) => p.storyTime < headP.storyTime && formatVal(p.value)).map(toN);
    if (anc.length) chains.push([toN(headP), anc, 'world_patch_fallback']);
  }
  return { chains, cogTime };
}
/** 计算客观世界事实已替代但角色认知滞后的时间差条目（空时态账本自动降级至 WorldPatch）。 */
export function computeTemporalCognitionLag(input: ComputeTemporalCognitionLagInput): LagItem[] {
  if (!input.characters.length) return [];
  const { chains, cogTime } = input.temporalFacts?.length
    ? { chains: buildLedgerChains(input), cogTime: undefined }
    : buildPatchChains(input);
  const out: LagItem[] = [];
  for (const ch of input.characters) {
    const beliefs = collectBeliefs(ch.id, input);
    const activeB = beliefs.filter((b) => b[2] === 'believes_true' || b[2] === 'suspects');
    if (!activeB.length) continue;
    for (const [head, anc, sourceKind] of chains) {
      if (activeB.some((b) => matchesNode(b, head))) continue;
      for (let i = 0; i < anc.length; i++) {
        const old = anc[i]!;
        const hit = activeB.find((b) => matchesNode(b, old));
        if (!hit) continue;
        if (sourceKind === 'world_patch_fallback' && head[6] !== undefined) {
          const tKnown = hit[6] ?? cogTime?.get(ch.id)?.get(hit[0]);
          if (tKnown !== undefined && tKnown >= head[6]) continue;
        }
        const [currentFactId, subjectKey, , predicate, currentWorldValue, chId] = head;
        out.push({
          characterId: ch.id,
          characterName: ch.name,
          subjectKey,
          predicate,
          staleFactId: old[0],
          staleBeliefValue: old[4],
          currentFactId,
          currentWorldValue,
          chainDepth: i + 1,
          sourceKind,
          ...(chId ? { supersededAtChapterId: chId } : {}),
        });
        break;
      }
    }
  }
  return out;
}
const sanitizeAttr = (s: string) => s.replace(/["<>\r\n]/g, ' ').trim() || '未命名角色';
const clip = (s: string, m: number) =>
  m <= 0 ? '' : s.length <= m ? s : m === 1 ? s[0]! : `${s.slice(0, m - 1).trimEnd()}…`;
export function renderPartitionMarkdown(
  shared: readonly SharedSceneFactItem[],
  blocks: readonly PrivBlock[],
  truthByChar: ReadonlyMap<string, ReadonlyMap<string, string>>,
  maxChars: number,
): string {
  if (maxChars <= 0) return '';
  const H_S = '【本场共知事实】（以下事实在场全员已知，可直接自然对话引用）';
  const H_P =
    '【角色私有认知分舱】（严禁跨角色串知：A 的 private_cognition 内容，B 未经本章交互绝不可表现知情）';
  const selS: string[] = [];
  const selP: string[][] = blocks.map(() => []);
  const render = () => {
    const xml = blocks.flatMap((b, i) =>
      selP[i]!.length
        ? [
            `<private_cognition of="${sanitizeAttr(b.characterName)}">\n${selP[i]!.join('\n')}\n</private_cognition>`,
          ]
        : [],
    );
    const out = selS.length ? [`${H_S}\n${selS.join('\n')}`] : [];
    if (xml.length) out.push(`${H_P}\n${xml.join('\n')}`);
    return out.join('\n\n');
  };
  const push = (dst: string[], line: string, cap = Infinity) => {
    if (dst.length >= cap) return;
    dst.push(line);
    const full = render().length;
    if (full <= maxChars) return;
    dst.pop();
    const avail = maxChars - (full - line.length);
    if (avail >= 16) {
      dst.push(clip(line, avail));
      if (render().length > maxChars) dst.pop();
    }
  };
  blocks.forEach((b, i) => {
    const tm = truthByChar.get(b.characterId);
    for (const r of b.conflictRumors) {
      const t = tm?.get(r.factPath) || labelOfPath(r.factPath);
      const s = r.sourceSubjectId ? `（来自:${r.sourceSubjectId}）` : '';
      push(
        selP[i]!,
        `- [真伪冲突张力] 亲历「${t}」，但听闻流言「${formatVal(r.claimedValue)}」${s}`,
        MAX_PRIVATE_LINES,
      );
    }
    for (const l of b.outdatedLag)
      push(
        selP[i]!,
        `- [蒙在鼓里/世界已变] 仍以为「${l.predicate}=${l.staleBeliefValue}」，不知世界事实已变更为「${l.predicate}=${l.currentWorldValue}」`,
        MAX_PRIVATE_LINES,
      );
  });
  blocks.forEach((b, i) => {
    for (const x of b.exclusiveKnown) push(selP[i]!, `- [独知] ${x}`, MAX_PRIVATE_LINES);
    for (const x of b.privateMisbeliefs) push(selP[i]!, `- [误判/怀疑] ${x}`, MAX_PRIVATE_LINES);
  });
  for (const sf of shared) push(selS, `- ${sf.summary}`);
  return render();
}
/** 编译多角色同台公/私认知分舱（全龄防侧信道过滤 + 严守 maxChars 闭合 XML 标签）。 */
export function compileEnsembleEpistemicPartition(
  input: CompileEnsembleEpistemicPartitionInput,
): EnsembleEpistemicPartition | undefined {
  const chars = input.onStageCharacters;
  if (!chars.length) return undefined;
  const okA = (v: unknown) => input.allowAdult || !hasAdult(v);
  const truthBy = new Map<string, Map<string, string>>();
  const perChar = chars.map((ch) => {
    const known = new Map<string, { hash: string; text: string }>();
    const mis: string[] = [];
    const rums: ConflictRumorEntry[] = [];
    const tMap = new Map<string, string>();
    const view = input.cognitionSnapshot?.characters.find((c) => c.characterSubjectId === ch.id);
    for (const f of view?.facts ?? []) {
      if (!okA([f.path, f.value])) continue;
      const v = formatVal(f.value);
      const text = v && v !== 'true' ? `${labelOfPath(f.path)}：${v}` : labelOfPath(f.path);
      tMap.set(f.path, text);
      if (f.status === 'believes_true') known.set(norm(f.path), { hash: sj(f.value), text });
      else if (f.status === 'believes_false' || f.status === 'suspects') mis.push(text);
      for (const r of f.conflictRumors ?? [])
        if (okA([r.factPath, r.claimedValue, r.summary])) rums.push(r);
    }
    const lags = (input.outdatedLagItems ?? []).filter(
      (x) =>
        x.characterId === ch.id &&
        okA([x.subjectKey, x.predicate, x.staleBeliefValue, x.currentWorldValue]),
    );
    truthBy.set(ch.id, tMap);
    return { ch, known, mis, rums, lags };
  });
  const holderIds = chars.map((c) => c.id);
  const sharedSceneFacts: SharedSceneFactItem[] = [];
  const sharedKeys = new Set<string>();
  if (perChar.length >= 2) {
    for (const fk of new Set(perChar.flatMap((c) => [...c.known.keys()]))) {
      const first = perChar[0]!.known.get(fk);
      if (!first || !perChar.every((c) => c.known.get(fk)?.hash === first.hash)) continue;
      sharedKeys.add(fk);
      if (sharedSceneFacts.length < MAX_SHARED_FACTS)
        sharedSceneFacts.push({ factKey: fk, summary: first.text, holderIds });
    }
  }
  const privateBlocks: PrivBlock[] = [];
  for (const { ch, known, mis, rums, lags } of perChar) {
    const exclusiveKnown =
      perChar.length < 2
        ? []
        : [...known].flatMap(([fk, e]) => {
            if (sharedKeys.has(fk)) return [];
            const co = perChar
              .filter((o) => o.ch.id !== ch.id && o.known.get(fk)?.hash === e.hash)
              .map((o) => o.ch.name);
            return [
              `${e.text}${co.length ? `（仅与${co.join('、')}共知，其他人不知）` : `（仅${ch.name}知晓）`}`,
            ];
          });
    if (exclusiveKnown.length || mis.length || lags.length || rums.length)
      privateBlocks.push({
        characterId: ch.id,
        characterName: ch.name,
        exclusiveKnown,
        privateMisbeliefs: mis,
        outdatedLag: lags,
        conflictRumors: rums,
      });
  }
  if (!sharedSceneFacts.length && !privateBlocks.length) return undefined;
  const max = input.maxChars ?? EPISTEMIC_PARTITION_DEFAULT_MAX_CHARS;
  const renderedMarkdown = renderPartitionMarkdown(sharedSceneFacts, privateBlocks, truthBy, max);
  return { onStageCharacterIds: holderIds, sharedSceneFacts, privateBlocks, renderedMarkdown };
}
