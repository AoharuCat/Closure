import type { EpistemicPatchMeta } from './epistemic-gating';
import type { WorldPatchInput } from './world-state';

export type EpistemicStrSetMap = Map<string, Set<string>>;
export type EpistemicGateCandidate = readonly [
  string,
  WorldPatchInput,
  EpistemicPatchMeta,
  string,
  string,
];

export const addEpistemicSetEntry = (m: EpistemicStrSetMap, k: string, v: string): string => {
  if (v) (m.get(k) ?? m.set(k, new Set()).get(k)!).add(v);
  return v;
};

/** 3 色 DFS 检出同主体 `INFERRED` 候选集中的推理环（含自环）。 */
export function detectInferenceCycles(
  cands: readonly EpistemicGateCandidate[],
  normBasis: (meta: EpistemicPatchMeta) => string[],
): EpistemicStrSetMap {
  const bySubj = new Map<string, EpistemicStrSetMap>();
  for (const [, p, m, fk] of cands) {
    if (m.acquisitionTier !== 'INFERRED') continue;
    const adj = bySubj.get(p.subjectId) ?? bySubj.set(p.subjectId, new Map()).get(p.subjectId)!;
    for (const b of normBasis(m)) addEpistemicSetEntry(adj, fk, b);
  }
  const res: EpistemicStrSetMap = new Map();
  for (const [subj, adj] of bySubj) {
    const col = new Map<string, number>();
    const stk: string[] = [];
    const cyc = new Set<string>();
    const dfs = (u: string) => {
      col.set(u, 1);
      stk.push(u);
      for (const v of adj.get(u) ?? []) {
        if (col.get(v) === 1) stk.slice(Math.max(0, stk.indexOf(v))).forEach((n) => cyc.add(n));
        else if (!col.get(v) && adj.has(v)) dfs(v);
      }
      stk.pop();
      col.set(u, 2);
    };
    for (const n of adj.keys()) if (!col.get(n)) dfs(n);
    if (cyc.size) res.set(subj, cyc);
  }
  return res;
}

/** 预收集同章全部 `RUMOR_FALSE` 候选键（含 path 与 targetFactKey），防评估顺序依赖绕过。 */
export function collectRumorCandidateKeysBySubject(
  cands: readonly EpistemicGateCandidate[],
): EpistemicStrSetMap {
  const map: EpistemicStrSetMap = new Map();
  for (const [, p, m, fk, tk] of cands) {
    if (m.acquisitionTier !== 'RUMOR_FALSE') continue;
    addEpistemicSetEntry(map, p.subjectId, fk);
    addEpistemicSetEntry(map, p.subjectId, tk);
  }
  return map;
}
