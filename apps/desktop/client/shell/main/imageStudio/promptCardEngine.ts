/**
 * PromptCard Evolution, Wildcard Expansion, Batch Matrix & Zero-Dependency XLSX/JSON Pack Engine.
 *
 * Pure TypeScript port of `monineko/PromptCard-Studio` (GPL-3.0, compliant with Closure AGPL-3.0-or-later §13).
 *
 * Implements:
 * - Split-Beta asymmetric weight sampling with closed-form inverse CDF `distance = 1 - (1 - u)^(1/b)`
 *   where `b = 12 - 11 * dispersion`, paired with integer-tenths fixed-point arithmetic (`-30..30`, zero float drift)
 * - `softBalanceWeights` group-level weight normalization
 * - Multi-round Deep Evolution + Aesthetic Branch **Gen-1 Backcross** (evolved child x Gen-1 root ancestor)
 *   with `WeightChange[]` lineage tracking and V5 space-before-`::` formatting (`0.4::artist:id ::`)
 * - `splitTopLevel` / `splitWeightedPrompt` (ASCII & CJK separator aware, nested bracket/weight safe)
 * - `<分类:名称>` / `<分类:随机>` / `<分类:顺序>` cycle-safe recursive card expansion (max depth = 20)
 * - `expandBatchMatrix` Cartesian product expansion with per-card weight & coefficient
 * - Zero-external-binary `.xlsx` import/export using `jszip`, including both standard Excel drawings AND
 *   **WPS `=DISPIMG("ID_xxx", 1)`** embedded cell images (`xl/cellimages.xml` + `_rels`), plus JSON style/card packs
 */

import JSZip from 'jszip';
import {
  promptCardCrossoverRequestSchema,
  visualWeightSamplingConfigSchema,
  type PromptCardCrossoverRequest,
  type VisualArtistMixEntry,
  type VisualWeightSamplingConfig,
} from '@closure/shared-contracts';

// ── 1. Deterministic PRNG & Integer-Tenths Fixed-Point Arithmetic (-30..30) ──

export type RandomFn = () => number;

/** Mulberry32 deterministic PRNG in `[0, 1)`. */
export function createSeededRng(seed: number): RandomFn {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const FIXED_TENTHS_MIN = -30;
export const FIXED_TENTHS_MAX = 30;

/** Converts a weight into integer tenths clamped to `[-30, 30]` (zero floating-point drift). */
export function toFixedTenths(weight: number): number {
  const scaled = Math.round(weight * 10);
  return Math.max(FIXED_TENTHS_MIN, Math.min(FIXED_TENTHS_MAX, scaled));
}

/** Converts integer tenths back to an exact single-decimal number (`-3.0 .. 3.0`). */
export function fromFixedTenths(tenths: number): number {
  const clamped = Math.max(FIXED_TENTHS_MIN, Math.min(FIXED_TENTHS_MAX, Math.round(tenths)));
  return clamped / 10;
}

/** Formats integer tenths cleanly as decimal string (e.g. `4 -> "0.4"`, `10 -> "1.0"`). */
export function formatFixedTenths(tenths: number): string {
  return fromFixedTenths(tenths).toFixed(1);
}

// ── 2. Split-Beta Asymmetric Weight Sampling & Soft Balance ──

/**
 * Closed-form inverse CDF for `Beta(1, b)` where `b = 12 - 11 * dispersion`.
 * Exact identity: `F(x) = 1 - (1 - x)^b  =>  F^{-1}(u) = 1 - (1 - u)^(1 / b)`.
 */
export function splitBetaDistance(u: number, dispersion: number): number {
  const safeU = Math.max(0, Math.min(1 - 1e-12, u));
  const safeD = Math.max(0, Math.min(1, dispersion));
  const b = 12 - 11 * safeD; // b in [1, 12]
  return 1 - Math.pow(1 - safeU, 1 / b);
}

/**
 * Samples an asymmetric weight from Split-Beta distribution quantized to integer tenths (`[-3.0, 3.0]`).
 */
export function sampleSplitBetaWeight(
  rawConfig: VisualWeightSamplingConfig,
  rng: RandomFn = Math.random,
): number {
  const cfg = visualWeightSamplingConfigSchema.parse(rawConfig);
  const lowerT = toFixedTenths(cfg.lower);
  const modeT = toFixedTenths(cfg.mode);
  const upperT = toFixedTenths(cfg.upper);

  const leftSpan = Math.max(0, modeT - lowerT);
  const rightSpan = Math.max(0, upperT - modeT);
  if (leftSpan === 0 && rightSpan === 0) {
    return fromFixedTenths(modeT);
  }

  const pLeft = leftSpan / (leftSpan + rightSpan);
  const goLeft = rng() < pLeft;
  const u = rng();

  let sampledTenths: number;
  if (goLeft && leftSpan > 0) {
    const dist = splitBetaDistance(u, cfg.leftDispersion);
    sampledTenths = Math.round(modeT - leftSpan * dist);
  } else {
    const dist = splitBetaDistance(u, cfg.rightDispersion);
    sampledTenths = Math.round(modeT + rightSpan * dist);
  }

  return fromFixedTenths(Math.max(lowerT, Math.min(upperT, sampledTenths)));
}

/**
 * Computes normalized PDF curve sample points for SVG `SplitBetaPreview` rendering.
 */
export function computeSplitBetaCurvePoints(
  rawConfig: VisualWeightSamplingConfig,
  steps = 40,
): Array<{ x: number; density: number }> {
  const cfg = visualWeightSamplingConfigSchema.parse(rawConfig);
  const span = cfg.upper - cfg.lower;
  if (span <= 0) {
    return [{ x: cfg.mode, density: 1 }];
  }
  const bLeft = 12 - 11 * cfg.leftDispersion;
  const bRight = 12 - 11 * cfg.rightDispersion;
  const leftSpan = Math.max(1e-6, cfg.mode - cfg.lower);
  const rightSpan = Math.max(1e-6, cfg.upper - cfg.mode);

  const rawPoints: Array<{ x: number; density: number }> = [];
  let maxDensity = 0;
  for (let i = 0; i <= steps; i++) {
    const x = cfg.lower + (span * i) / steps;
    let density: number;
    if (x <= cfg.mode) {
      const dist = Math.max(0, Math.min(1, (cfg.mode - x) / leftSpan));
      density = bLeft * Math.pow(Math.max(0, 1 - dist), bLeft - 1);
    } else {
      const dist = Math.max(0, Math.min(1, (x - cfg.mode) / rightSpan));
      density = bRight * Math.pow(Math.max(0, 1 - dist), bRight - 1);
    }
    if (density > maxDensity) maxDensity = density;
    rawPoints.push({ x: Math.round(x * 1000) / 1000, density });
  }

  return rawPoints.map((p) => ({
    x: p.x,
    density: maxDensity > 0 ? Math.round((p.density / maxDensity) * 1000) / 1000 : 0,
  }));
}

/**
 * Combination-level `soft_balance_weights`:
 * Shifts the group's average weight smoothly toward `targetMode` by `strength ∈ [0, 1]`
 * in integer-tenth fixed-point space, clamped strictly to `[lower, upper]`.
 */
export function softBalanceWeights(
  entries: readonly VisualArtistMixEntry[],
  strength: number,
  bounds: { lower: number; upper: number; mode: number },
): VisualArtistMixEntry[] {
  const s = Math.max(0, Math.min(1, strength));
  if (entries.length === 0 || s <= 0) {
    return entries.map((e) => ({ ...e, weight: fromFixedTenths(toFixedTenths(e.weight)) }));
  }

  const lowerT = toFixedTenths(bounds.lower);
  const upperT = toFixedTenths(bounds.upper);
  const targetT = toFixedTenths(bounds.mode);

  const tenthsList = entries.map((e) => toFixedTenths(e.weight));
  const avgT = tenthsList.reduce((acc, v) => acc + v, 0) / tenthsList.length;
  const shiftT = Math.round((targetT - avgT) * s);

  return entries.map((e, i) => {
    const balancedT = Math.max(lowerT, Math.min(upperT, tenthsList[i] + shiftT));
    return {
      ...e,
      weight: fromFixedTenths(balancedT),
    };
  });
}

/**
 * Formats an artist mix into a NovelAI string with a space before closing `::`
 * (`0.4::artist:wlop ::`) to prevent numeric-suffix artist ID adhesion.
 */
export function formatPromptCardArtistMix(
  entries: readonly VisualArtistMixEntry[],
  options: { prefixArtistNamespace?: boolean } = {},
): string {
  const usePrefix = options.prefixArtistNamespace !== false;
  return entries
    .map((entry) => {
      const cleanId = entry.artistId.trim().replace(/^artist:\s*/i, '');
      const label = usePrefix ? `artist:${cleanId}` : cleanId;
      const wStr = formatFixedTenths(toFixedTenths(entry.weight));
      return `${wStr}::${label} ::`;
    })
    .join(', ');
}

// ── 3. Evolution Engine (Basic Explore, Deep Evolution & Gen-1 Backcross) ──

export interface WeightChangeRecord {
  readonly artistId: string;
  readonly op: 'weight' | 'replace' | 'add' | 'remove' | 'backcross_inherit';
  readonly beforeWeight?: number;
  readonly afterWeight?: number;
  readonly replacedArtistId?: string;
}

export interface EvolvedStyleCandidate {
  readonly candidateIndex: number;
  readonly artistWeights: VisualArtistMixEntry[];
  readonly formattedPrompt: string;
  readonly parentIds: string[];
  readonly backcrossApplied: boolean;
  readonly ancestorParentId?: string;
  readonly evolvedParentId?: string;
  readonly weightChanges: WeightChangeRecord[];
}

export interface PromptCardEvolutionResult {
  readonly requestId: string;
  readonly mode: PromptCardCrossoverRequest['mode'];
  readonly familyId?: string;
  readonly rootParentSetId?: string;
  readonly seed: number;
  readonly candidates: EvolvedStyleCandidate[];
}

const DEFAULT_FALLBACK_ARTIST_POOL = [
  'wlop',
  'ask_(askzy)',
  'yoneyama_mai',
  'freng',
  'modare',
  'ciloranko',
  'nixeu',
  'mika_pikazo',
  'hiten',
  'kantoku',
  'lack',
  'redjuice',
  'toi8',
  'vofan',
  'tid',
  'blue_gk',
  'rei_(sanbonzakura)',
  'wada_arco',
];

function pickWeightedIndex(weights: readonly number[], rng: RandomFn): number {
  const total = weights.reduce((a, b) => a + Math.max(0, b), 0);
  if (total <= 0) return Math.floor(rng() * weights.length);
  let cursor = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    cursor -= Math.max(0, weights[i]);
    if (cursor <= 0) return i;
  }
  return weights.length - 1;
}

function dedupeArtistsById(entries: readonly VisualArtistMixEntry[]): VisualArtistMixEntry[] {
  const map = new Map<string, VisualArtistMixEntry>();
  for (const e of entries) {
    const key = e.artistId.trim().toLowerCase();
    if (!map.has(key)) {
      map.set(key, { ...e, weight: fromFixedTenths(toFixedTenths(e.weight)) });
    }
  }
  return Array.from(map.values());
}

function crossoverArtistLists(
  parentA: readonly VisualArtistMixEntry[],
  parentB: readonly VisualArtistMixEntry[],
  cfg: VisualWeightSamplingConfig,
  rng: RandomFn,
  isBackcross: boolean,
): { entries: VisualArtistMixEntry[]; changes: WeightChangeRecord[] } {
  const changes: WeightChangeRecord[] = [];
  const merged = new Map<string, VisualArtistMixEntry>();
  const mapA = new Map(parentA.map((e) => [e.artistId.toLowerCase(), e]));
  const mapB = new Map(parentB.map((e) => [e.artistId.toLowerCase(), e]));

  // Shared genes: interpolate weight in integer tenths
  for (const [key, a] of mapA.entries()) {
    const b = mapB.get(key);
    if (b) {
      const avgT = Math.round((toFixedTenths(a.weight) + toFixedTenths(b.weight)) / 2);
      merged.set(key, { ...a, weight: fromFixedTenths(avgT) });
      if (isBackcross) {
        changes.push({
          artistId: a.artistId,
          op: 'backcross_inherit',
          beforeWeight: a.weight,
          afterWeight: fromFixedTenths(avgT),
        });
      }
    }
  }

  // Unique genes from both parents: guarantee at least one from each parent when available
  const onlyA = parentA.filter((e) => !mapB.has(e.artistId.toLowerCase()));
  const onlyB = parentB.filter((e) => !mapA.has(e.artistId.toLowerCase()));

  if (onlyA.length > 0) {
    const pickA = onlyA[Math.floor(rng() * onlyA.length)];
    merged.set(pickA.artistId.toLowerCase(), { ...pickA });
  }
  if (onlyB.length > 0) {
    const pickB = onlyB[Math.floor(rng() * onlyB.length)];
    merged.set(pickB.artistId.toLowerCase(), { ...pickB });
    if (isBackcross) {
      changes.push({
        artistId: pickB.artistId,
        op: 'backcross_inherit',
        afterWeight: pickB.weight,
      });
    }
  }

  for (const e of [...onlyA, ...onlyB]) {
    if (merged.size >= cfg.maxArtistCount) break;
    const key = e.artistId.toLowerCase();
    if (!merged.has(key) && rng() < 0.5) {
      merged.set(key, { ...e });
    }
  }

  return { entries: Array.from(merged.values()), changes };
}

function applyGuaranteedLocalMutation(
  entries: VisualArtistMixEntry[],
  pool: readonly string[],
  cfg: VisualWeightSamplingConfig,
  rng: RandomFn,
): { entries: VisualArtistMixEntry[]; change: WeightChangeRecord } {
  const next = entries.map((e) => ({ ...e }));
  const lowerT = toFixedTenths(cfg.lower);
  const upperT = toFixedTenths(cfg.upper);
  const existingKeys = new Set(next.map((e) => e.artistId.toLowerCase()));
  const availablePool = pool.filter((id) => !existingKeys.has(id.toLowerCase()));

  const possibleOps: Array<'weight' | 'replace' | 'add' | 'remove'> = ['weight'];
  if (availablePool.length > 0 && next.length > 0) possibleOps.push('replace');
  if (availablePool.length > 0 && next.length < cfg.maxArtistCount) possibleOps.push('add');
  if (next.length > cfg.minArtistCount) possibleOps.push('remove');

  const op = possibleOps[Math.floor(rng() * possibleOps.length)];

  if (op === 'add' && availablePool.length > 0) {
    const addedId = availablePool[Math.floor(rng() * availablePool.length)];
    const w = sampleSplitBetaWeight(cfg, rng);
    next.push({ artistId: addedId, weight: w, role: 'companion' });
    return {
      entries: next,
      change: { artistId: addedId, op: 'add', afterWeight: w },
    };
  }

  if (op === 'remove' && next.length > cfg.minArtistCount) {
    const idx = Math.floor(rng() * next.length);
    const [removed] = next.splice(idx, 1);
    return {
      entries: next,
      change: { artistId: removed.artistId, op: 'remove', beforeWeight: removed.weight },
    };
  }

  if (op === 'replace' && availablePool.length > 0 && next.length > 0) {
    const idx = Math.floor(rng() * next.length);
    const prev = next[idx];
    const replacementId = availablePool[Math.floor(rng() * availablePool.length)];
    const newWeight = sampleSplitBetaWeight(cfg, rng);
    next[idx] = { artistId: replacementId, weight: newWeight, role: prev.role };
    return {
      entries: next,
      change: {
        artistId: replacementId,
        op: 'replace',
        replacedArtistId: prev.artistId,
        beforeWeight: prev.weight,
        afterWeight: newWeight,
      },
    };
  }

  // Default guaranteed weight mutation (always shifts by at least 0.1 if range allows)
  const idx = Math.floor(rng() * next.length);
  const target = next[idx];
  const oldT = toFixedTenths(target.weight);
  let newT = toFixedTenths(sampleSplitBetaWeight(cfg, rng));
  if (newT === oldT && upperT > lowerT) {
    const step = oldT + 1 <= upperT ? 1 : -1;
    newT = oldT + step;
  }
  const newWeight = fromFixedTenths(newT);
  next[idx] = { ...target, weight: newWeight };
  return {
    entries: next,
    change: {
      artistId: target.artistId,
      op: 'weight',
      beforeWeight: target.weight,
      afterWeight: newWeight,
    },
  };
}

/**
 * Executes Split-Beta basic exploration, multi-round deep evolution, or Gen-1 Backcross aesthetic branching.
 */
export function evolvePromptCardGeneration(
  rawRequest: PromptCardCrossoverRequest,
): PromptCardEvolutionResult {
  const req = promptCardCrossoverRequestSchema.parse(rawRequest);
  const seed = req.seed ?? 20261120;
  const rng = createSeededRng(seed);
  const cfg = req.samplingConfig;
  const pool =
    req.artistPoolIds && req.artistPoolIds.length > 0
      ? req.artistPoolIds
      : DEFAULT_FALLBACK_ARTIST_POOL;

  const candidates: EvolvedStyleCandidate[] = [];

  for (let i = 0; i < req.candidateCount; i++) {
    let entries: VisualArtistMixEntry[] = [];
    const parentIds: string[] = [];
    const weightChanges: WeightChangeRecord[] = [];
    let backcrossApplied = false;
    let ancestorParentId: string | undefined;
    let evolvedParentId: string | undefined;

    if (req.mode === 'basic_explore') {
      const targetCount =
        cfg.minArtistCount + Math.floor(rng() * (cfg.maxArtistCount - cfg.minArtistCount + 1));
      const shuffled = [...pool];
      for (let k = shuffled.length - 1; k > 0; k--) {
        const j = Math.floor(rng() * (k + 1));
        [shuffled[k], shuffled[j]] = [shuffled[j], shuffled[k]];
      }
      entries = shuffled.slice(0, Math.min(targetCount, shuffled.length)).map((artistId, idx) => ({
        artistId,
        weight: sampleSplitBetaWeight(cfg, rng),
        role: idx === 0 ? 'primary' : 'companion',
      }));
    } else if (req.mode === 'aesthetic_branch_backcross') {
      // Gen-1 Backcross: ALWAYS cross an evolved aesthetic child with a Gen-1 root ancestor!
      const ancestors = req.parents.filter((p) => p.isRootAncestor);
      const evolved = req.parents.filter((p) => !p.isRootAncestor);

      const ancestorPool = ancestors.length > 0 ? ancestors : [req.parents[0]];
      const evolvedPool = evolved.length > 0 ? evolved : [req.parents[req.parents.length - 1]];

      const ancIdx = pickWeightedIndex(
        ancestorPool.map((p) => p.preference),
        rng,
      );
      const evoIdx = pickWeightedIndex(
        evolvedPool.map((p) => p.preference),
        rng,
      );
      const ancestor = ancestorPool[ancIdx];
      const childParent = evolvedPool[evoIdx];

      ancestorParentId = ancestor.parentId;
      evolvedParentId = childParent.parentId;
      parentIds.push(childParent.parentId, ancestor.parentId);
      backcrossApplied = true;

      const crossed = crossoverArtistLists(
        childParent.artistWeights,
        ancestor.artistWeights,
        cfg,
        rng,
        true,
      );
      entries = crossed.entries;
      weightChanges.push(...crossed.changes);

      const mutated = applyGuaranteedLocalMutation(entries, pool, cfg, rng);
      entries = mutated.entries;
      weightChanges.push(mutated.change);
    } else {
      // deep_evolution or card_matrix_crossover
      const prefs = req.parents.map((p) => p.preference);
      const p1Idx = pickWeightedIndex(prefs, rng);
      const p1 = req.parents[p1Idx];
      parentIds.push(p1.parentId);

      // 65% crossover chance when >= 2 parents exist
      if (req.parents.length >= 2 && rng() < 0.65) {
        let p2Idx = pickWeightedIndex(prefs, rng);
        if (p2Idx === p1Idx) {
          p2Idx = (p1Idx + 1) % req.parents.length;
        }
        const p2 = req.parents[p2Idx];
        parentIds.push(p2.parentId);
        const crossed = crossoverArtistLists(p1.artistWeights, p2.artistWeights, cfg, rng, false);
        entries = crossed.entries;
        weightChanges.push(...crossed.changes);
      } else {
        entries = p1.artistWeights.map((e) => ({ ...e }));
      }

      // 10% fresh random pool injection if room remains
      if (rng() < 0.1 && entries.length < cfg.maxArtistCount) {
        const existing = new Set(entries.map((e) => e.artistId.toLowerCase()));
        const fresh = pool.filter((id) => !existing.has(id.toLowerCase()));
        if (fresh.length > 0) {
          const picked = fresh[Math.floor(rng() * fresh.length)];
          const w = sampleSplitBetaWeight(cfg, rng);
          entries.push({ artistId: picked, weight: w, role: 'accent' });
          weightChanges.push({ artistId: picked, op: 'add', afterWeight: w });
        }
      }

      // Guaranteed >= 1 local mutation per child
      const mutated = applyGuaranteedLocalMutation(entries, pool, cfg, rng);
      entries = mutated.entries;
      weightChanges.push(mutated.change);
    }

    // Enforce artist count bounds + deduplication + soft_balance_weights
    entries = dedupeArtistsById(entries).slice(0, cfg.maxArtistCount);
    while (entries.length < cfg.minArtistCount) {
      const existing = new Set(entries.map((e) => e.artistId.toLowerCase()));
      const nextId = pool.find((id) => !existing.has(id.toLowerCase()));
      if (!nextId) break;
      entries.push({
        artistId: nextId,
        weight: sampleSplitBetaWeight(cfg, rng),
        role: 'companion',
      });
    }

    const balanced = softBalanceWeights(entries, cfg.softBalanceStrength, {
      lower: cfg.lower,
      upper: cfg.upper,
      mode: cfg.mode,
    });

    candidates.push({
      candidateIndex: i,
      artistWeights: balanced,
      formattedPrompt: formatPromptCardArtistMix(balanced),
      parentIds,
      backcrossApplied,
      ...(ancestorParentId ? { ancestorParentId } : {}),
      ...(evolvedParentId ? { evolvedParentId } : {}),
      weightChanges,
    });
  }

  return {
    requestId: req.requestId,
    mode: req.mode,
    familyId: req.familyId,
    rootParentSetId: req.rootParentSetId,
    seed,
    candidates,
  };
}

// ── 4. Top-Level Prompt Splitting (`splitTopLevel` / `splitWeightedPrompt`) ──

/**
 * Splits a prompt on ASCII/CJK commas (`,`, `，`) while respecting nested `weight::...::`,
 * `{...}`, `[...]`, `(...)`, and `<...>` card reference tokens.
 */
export function splitTopLevel(input: string): string[] {
  const out: string[] = [];
  let buf = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let angleDepth = 0;
  let inWeightBlock = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (ch === ':' && next === ':') {
      // Detect opening `number::` vs closing `::`
      if (!inWeightBlock && /(?:^|[\s,，])(-?\d+(?:\.\d+)?)$/.test(buf)) {
        inWeightBlock = true;
      } else if (inWeightBlock) {
        inWeightBlock = false;
      }
      buf += '::';
      i += 1;
      continue;
    }

    if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '<') angleDepth += 1;
    else if (ch === '>' && angleDepth > 0) angleDepth -= 1;

    const atTop =
      !inWeightBlock &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      angleDepth === 0;

    if (atTop && (ch === ',' || ch === '，' || ch === '\n')) {
      const trimmed = buf.trim();
      if (trimmed) out.push(trimmed);
      buf = '';
      continue;
    }

    buf += ch;
  }

  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

export interface WeightedPromptSegment {
  readonly raw: string;
  readonly text: string;
  readonly weight: number;
}

export function splitWeightedPrompt(input: string): WeightedPromptSegment[] {
  return splitTopLevel(input).map((raw) => {
    const match = /^(-?\d+(?:\.\d+)?)::(.+?)::$/.exec(raw);
    if (match) {
      return {
        raw,
        text: match[2].trim(),
        weight: fromFixedTenths(toFixedTenths(Number(match[1]))),
      };
    }
    return { raw, text: raw, weight: 1.0 };
  });
}

// ── 5. Cycle-Safe Recursive `<分类:名称>` / `<分类:随机>` / `<分类:顺序>` Expansion (Max Depth = 20) ──

export const PROMPT_CARD_MAX_RECURSION_DEPTH = 20;

export interface PromptCardItem {
  readonly id: string;
  readonly category: string;
  readonly name: string;
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly weight?: number;
  readonly tags?: readonly string[];
  readonly imageBase64?: string;
  readonly imageMimeType?: string;
  readonly sourceMediaPath?: string;
}

export interface PromptCardExpansionResult {
  readonly expandedPrompt: string;
  readonly resolvedCards: Array<{ category: string; name: string; id: string }>;
  readonly warnings: string[];
  readonly cycleDetected: boolean;
  readonly maxDepthReached: boolean;
}

const CARD_TOKEN_RE = /<([^<>:：]+)[:：]([^<>]+)>/g;

/**
 * Expands `<分类:名称>`, `<分类:随机>` (or `<category:random>`), and `<分类:顺序>` (or `<category:seq>`)
 * recursively with cycle detection (stack check preserves raw token) and hard max depth = 20.
 */
export function expandPromptCardTokens(
  template: string,
  cards: readonly PromptCardItem[],
  options: {
    seed?: number;
    rng?: RandomFn;
    sequentialCursors?: Map<string, number>;
    maxDepth?: number;
  } = {},
): PromptCardExpansionResult {
  const rng = options.rng ?? createSeededRng(options.seed ?? 42);
  const cursors = options.sequentialCursors ?? new Map<string, number>();
  const maxDepth = Math.min(
    PROMPT_CARD_MAX_RECURSION_DEPTH,
    Math.max(1, options.maxDepth ?? PROMPT_CARD_MAX_RECURSION_DEPTH),
  );

  const byCategory = new Map<string, PromptCardItem[]>();
  const byKey = new Map<string, PromptCardItem>();
  for (const card of cards) {
    const catKey = card.category.trim();
    const list = byCategory.get(catKey) ?? [];
    list.push(card);
    byCategory.set(catKey, list);
    byKey.set(`${catKey}::${card.name.trim()}`, card);
  }

  const resolvedCards: Array<{ category: string; name: string; id: string }> = [];
  const warnings: string[] = [];
  let cycleDetected = false;
  let maxDepthReached = false;

  const resolveText = (text: string, depth: number, activeStack: Set<string>): string => {
    return text.replace(CARD_TOKEN_RE, (fullMatch, rawCat: string, rawSel: string) => {
      if (depth >= maxDepth) {
        maxDepthReached = true;
        warnings.push(`Max recursion depth (${maxDepth}) reached at token ${fullMatch}`);
        return fullMatch;
      }

      const category = rawCat.trim();
      const selector = rawSel.trim();
      const catCards = byCategory.get(category);
      if (!catCards || catCards.length === 0) {
        warnings.push(`Unknown card category "${category}" in ${fullMatch}`);
        return fullMatch;
      }

      let chosen: PromptCardItem | undefined;
      const selLower = selector.toLowerCase();
      if (selector === '随机' || selLower === 'random') {
        chosen = catCards[Math.floor(rng() * catCards.length)];
      } else if (selector === '顺序' || selLower === 'seq' || selLower === 'sequential') {
        const cur = cursors.get(category) ?? 0;
        chosen = catCards[cur % catCards.length];
        cursors.set(category, cur + 1);
      } else {
        chosen = byKey.get(`${category}::${selector}`);
      }

      if (!chosen) {
        warnings.push(`Card not found: ${fullMatch}`);
        return fullMatch;
      }

      const stackKey = `${chosen.category}::${chosen.name}`;
      if (activeStack.has(stackKey)) {
        cycleDetected = true;
        warnings.push(
          `Cycle detected while expanding ${fullMatch} (stack: ${Array.from(activeStack).join(' -> ')})`,
        );
        return fullMatch;
      }

      resolvedCards.push({ category: chosen.category, name: chosen.name, id: chosen.id });

      const nextStack = new Set(activeStack);
      nextStack.add(stackKey);
      const innerExpanded = resolveText(chosen.prompt, depth + 1, nextStack);

      if (chosen.weight !== undefined && toFixedTenths(chosen.weight) !== 10) {
        const wStr = formatFixedTenths(toFixedTenths(chosen.weight));
        return `${wStr}::${innerExpanded} ::`;
      }
      return innerExpanded;
    });
  };

  const expandedPrompt = resolveText(template, 0, new Set<string>());
  return {
    expandedPrompt,
    resolvedCards,
    warnings,
    cycleDetected,
    maxDepthReached,
  };
}

// ── 6. Cartesian Product Batch Matrix Expansion (`expandBatchMatrix`) ──

export interface BatchMatrixSlotItem {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly weight?: number;
  readonly coefficient?: number;
}

export interface BatchMatrixSlot {
  readonly category: string;
  readonly items: readonly BatchMatrixSlotItem[];
}

export interface BatchMatrixExpandedItem {
  readonly index: number;
  readonly label: string;
  readonly prompt: string;
  readonly selections: Array<{
    category: string;
    itemId: string;
    label: string;
    copyIndex: number;
  }>;
}

export interface BatchMatrixExpansionResult {
  readonly totalCombinations: number;
  readonly truncated: boolean;
  readonly items: BatchMatrixExpandedItem[];
}

/**
 * Expands multi-slot card combinations via full Cartesian product (`角色 × 动作 × 画师串 × 自定义`),
 * honoring per-card weight wrapping and `coefficient` repetition count.
 */
export function expandBatchMatrix(
  slots: readonly BatchMatrixSlot[],
  options: { basePrefix?: string; baseSuffix?: string; maxCombinations?: number } = {},
): BatchMatrixExpansionResult {
  const nonEmptySlots = slots.filter((s) => s.items.length > 0);
  if (nonEmptySlots.length === 0) {
    return { totalCombinations: 0, truncated: false, items: [] };
  }

  const maxCombinations = Math.max(1, options.maxCombinations ?? 500);

  // Expand each slot's items by coefficient
  const expandedSlotOptions = nonEmptySlots.map((slot) => {
    const opts: Array<{ item: BatchMatrixSlotItem; copyIndex: number }> = [];
    for (const item of slot.items) {
      const coeff = Math.max(1, Math.min(16, Math.trunc(item.coefficient ?? 1)));
      for (let c = 0; c < coeff; c++) {
        opts.push({ item, copyIndex: c });
      }
    }
    return { category: slot.category, options: opts };
  });

  let totalCombinations = 1;
  for (const s of expandedSlotOptions) {
    totalCombinations *= s.options.length;
  }

  const results: BatchMatrixExpandedItem[] = [];
  const prefix = options.basePrefix?.trim() ?? '';
  const suffix = options.baseSuffix?.trim() ?? '';

  const recurse = (
    slotIdx: number,
    chosen: Array<{ category: string; item: BatchMatrixSlotItem; copyIndex: number }>,
  ): void => {
    if (results.length >= maxCombinations) return;
    if (slotIdx === expandedSlotOptions.length) {
      const promptParts: string[] = [];
      if (prefix) promptParts.push(prefix);
      for (const entry of chosen) {
        const cleanPrompt = entry.item.prompt.trim();
        if (!cleanPrompt) continue;
        if (entry.item.weight !== undefined && toFixedTenths(entry.item.weight) !== 10) {
          const wStr = formatFixedTenths(toFixedTenths(entry.item.weight));
          promptParts.push(`${wStr}::${cleanPrompt} ::`);
        } else {
          promptParts.push(cleanPrompt);
        }
      }
      if (suffix) promptParts.push(suffix);

      results.push({
        index: results.length,
        label: chosen.map((c) => c.item.label).join(' × '),
        prompt: promptParts.join(', '),
        selections: chosen.map((c) => ({
          category: c.category,
          itemId: c.item.id,
          label: c.item.label,
          copyIndex: c.copyIndex,
        })),
      });
      return;
    }

    const currentSlot = expandedSlotOptions[slotIdx];
    for (const opt of currentSlot.options) {
      if (results.length >= maxCombinations) break;
      recurse(slotIdx + 1, [...chosen, { category: currentSlot.category, ...opt }]);
    }
  };

  recurse(0, []);

  return {
    totalCombinations,
    truncated: totalCombinations > results.length,
    items: results,
  };
}

// ── 7. Zero-Dependency `.xlsx` (including WPS `DISPIMG()`) & JSON Style Pack Import/Export ──

export interface PromptCardPackJson {
  readonly formatVersion: 1;
  readonly packName: string;
  readonly exportedAt: string;
  readonly cards: PromptCardItem[];
}

export function exportPromptCardPackJson(
  packName: string,
  cards: readonly PromptCardItem[],
): string {
  const payload: PromptCardPackJson = {
    formatVersion: 1,
    packName: packName.trim() || 'Closure PromptCard Pack',
    exportedAt: new Date().toISOString(),
    cards: cards.map((c) => ({ ...c })),
  };
  return JSON.stringify(payload, null, 2);
}

export function importPromptCardPackJson(jsonText: string): PromptCardPackJson {
  const parsed = JSON.parse(jsonText) as Record<string, unknown>;
  const rawCards: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.cards)
      ? parsed.cards
      : [];

  const seenNames = new Map<string, number>();
  const cards: PromptCardItem[] = [];
  for (let i = 0; i < rawCards.length; i++) {
    const row = rawCards[i] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object') continue;
    const category = String(row.category ?? row.group ?? '默认').trim() || '默认';
    const rawName = String(row.name ?? row.title ?? `Card ${i + 1}`).trim() || `Card ${i + 1}`;
    const prompt = String(row.prompt ?? row.positivePrompt ?? row.positive ?? '').trim();
    if (!prompt) continue;

    const dedupeKey = `${category}::${rawName}`;
    const count = seenNames.get(dedupeKey) ?? 0;
    seenNames.set(dedupeKey, count + 1);
    const uniqueName = count === 0 ? rawName : `${rawName} (${count})`;

    cards.push({
      id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `card-${i + 1}`,
      category,
      name: uniqueName,
      prompt,
      ...(typeof row.negativePrompt === 'string' && row.negativePrompt.trim()
        ? { negativePrompt: row.negativePrompt.trim() }
        : {}),
      ...(typeof row.weight === 'number' && Number.isFinite(row.weight)
        ? { weight: fromFixedTenths(toFixedTenths(row.weight)) }
        : {}),
      ...(typeof row.imageBase64 === 'string' ? { imageBase64: row.imageBase64 } : {}),
      ...(typeof row.imageMimeType === 'string' ? { imageMimeType: row.imageMimeType } : {}),
    });
  }

  return {
    formatVersion: 1,
    packName:
      typeof parsed.packName === 'string' && parsed.packName.trim()
        ? parsed.packName.trim()
        : 'Imported PromptCard Pack',
    exportedAt:
      typeof parsed.exportedAt === 'string' && parsed.exportedAt.trim()
        ? parsed.exportedAt.trim()
        : new Date().toISOString(),
    cards,
  };
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXmlEntities(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function guessImageMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

function parseRelMap(relsXml: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!relsXml) return map;
  const re = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"[^>]*\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(relsXml)) !== null) {
    map.set(m[1], m[2]);
  }
  return map;
}

function resolveZipRelativePath(baseDir: string, target: string): string {
  const cleaned = target.replace(/^\/+/, '');
  if (cleaned.startsWith('xl/')) return cleaned;
  const joined = `${baseDir}/${cleaned}`;
  const parts: string[] = [];
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

export const PROMPT_CARD_XLSX_MAX_ENTRIES = 2_000;
export const PROMPT_CARD_XLSX_MAX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024;
export const PROMPT_CARD_XLSX_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export interface PromptCardXlsxLimits {
  readonly maxEntries?: number;
  readonly maxSingleEntryBytes?: number;
  readonly maxTotalBytes?: number;
}

function readXlsxZipEntryBounded(entry: JSZip.JSZipObject, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stream = entry.nodeStream('nodebuffer');
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        stream.pause();
        (stream as { destroy?: () => void }).destroy?.();
      } catch {
        /* ignore */
      }
      reject(err);
    };
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(
          new Error(
            `XLSX_ZIP_BOMB_LIMIT_EXCEEDED: 条目 "${entry.name}" 解压字节超过上限 (${maxBytes} B)`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err: Error) => fail(err));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

/** Zero-dep `.xlsx` PromptCard parser (multi-sheet, drawings, WPS `DISPIMG`, bounded ZIP inflation). */
export async function parsePromptCardsFromXlsxBuffer(
  buffer: Uint8Array | Buffer,
  limits: PromptCardXlsxLimits = {},
): Promise<PromptCardItem[]> {
  const maxEntries = limits.maxEntries ?? PROMPT_CARD_XLSX_MAX_ENTRIES;
  const maxSingleEntryBytes = limits.maxSingleEntryBytes ?? PROMPT_CARD_XLSX_MAX_SINGLE_ENTRY_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? PROMPT_CARD_XLSX_MAX_TOTAL_BYTES;
  const zip = await JSZip.loadAsync(buffer);
  const allEntryNames = Object.keys(zip.files);
  if (allEntryNames.length > maxEntries) {
    throw new Error(
      `XLSX_ZIP_BOMB_LIMIT_EXCEEDED: ZIP 条目数 (${allEntryNames.length}) 超过上限 (${maxEntries})`,
    );
  }
  let totalUncompressed = 0;
  const readBoundedBuf = async (entryPath: string): Promise<Buffer | null> => {
    const entry = zip.file(entryPath);
    if (!entry || entry.dir) return null;
    const remaining = maxTotalBytes - totalUncompressed;
    if (remaining <= 0) {
      throw new Error(`XLSX_ZIP_BOMB_LIMIT_EXCEEDED: 累计解压字节超过上限 (${maxTotalBytes} B)`);
    }
    const buf = await readXlsxZipEntryBounded(entry, Math.min(maxSingleEntryBytes, remaining));
    totalUncompressed += buf.byteLength;
    return buf;
  };
  const readBoundedText = async (entryPath: string): Promise<string | null> => {
    const buf = await readBoundedBuf(entryPath);
    return buf ? buf.toString('utf8') : null;
  };

  // 1. Parse sharedStrings.xml
  const sharedStrings: string[] = [];
  const ssXml = await readBoundedText('xl/sharedStrings.xml');
  if (ssXml) {
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/gi) ?? [];
    for (const si of siMatches) {
      const tParts = Array.from(si.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi)).map((m) =>
        decodeXmlEntities(m[1]),
      );
      sharedStrings.push(tParts.join(''));
    }
  }

  // 2. Parse WPS cellimages.xml (`DISPIMG("ID_xxx", 1)`) -> media path map
  const dispImgMediaMap = new Map<string, string>();
  const cellImagesXml = await readBoundedText('xl/cellimages.xml');
  const cellImagesRelsXml = await readBoundedText('xl/_rels/cellimages.xml.rels');
  if (cellImagesXml && cellImagesRelsXml) {
    const relMap = parseRelMap(cellImagesRelsXml);
    const picBlocks = cellImagesXml.match(/<(?:xdr:)?pic\b[\s\S]*?<\/(?:xdr:)?pic>/gi) ?? [];
    for (const pic of picBlocks) {
      const nameMatch = /<(?:xdr:)?cNvPr\b[^>]*\bname="([^"]+)"/i.exec(pic);
      const embedMatch = /\br:embed="([^"]+)"/i.exec(pic);
      if (nameMatch && embedMatch) {
        const target = relMap.get(embedMatch[1]);
        if (target) dispImgMediaMap.set(nameMatch[1], resolveZipRelativePath('xl', target));
      }
    }
  }

  // 3. Parse standard Excel floating drawings (`xl/drawings/drawing*.xml`) -> row-indexed media map per drawing
  const drawingRowImages = new Map<string, Map<number, string>>();
  const drawingFiles = allEntryNames.filter((f) => /^xl\/drawings\/drawing\d+\.xml$/i.test(f));
  for (const drawingPath of drawingFiles) {
    const drawingXml = await readBoundedText(drawingPath);
    if (!drawingXml) continue;
    const baseName = drawingPath.slice(drawingPath.lastIndexOf('/') + 1);
    const relsXml = await readBoundedText(`xl/drawings/_rels/${baseName}.rels`);
    const relMap = parseRelMap(relsXml);
    const rowMap = new Map<number, string>();
    const anchors =
      drawingXml.match(
        /<(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)>/gi,
      ) ?? [];
    for (const anchor of anchors) {
      const rowMatch = /<(?:xdr:)?from>[\s\S]*?<(?:xdr:)?row>(\d+)<\/(?:xdr:)?row>/i.exec(anchor);
      const embedMatch = /\br:embed="([^"]+)"/i.exec(anchor);
      if (rowMatch && embedMatch) {
        const target = relMap.get(embedMatch[1]);
        if (target)
          rowMap.set(Number(rowMatch[1]) + 1, resolveZipRelativePath('xl/drawings', target));
      }
    }
    drawingRowImages.set(drawingPath, rowMap);
  }

  // 4. Resolve sheet list & names from workbook.xml
  const sheets: Array<{ name: string; path: string }> = [];
  const wbXml = await readBoundedText('xl/workbook.xml');
  const wbRelsXml = await readBoundedText('xl/_rels/workbook.xml.rels');
  if (wbXml && wbRelsXml) {
    const wbRels = parseRelMap(wbRelsXml);
    const sheetMatches = wbXml.matchAll(
      /<sheet\b[^>]*\bname="([^"]+)"[^>]*\br:id="([^"]+)"[^>]*\/?>/gi,
    );
    for (const m of sheetMatches) {
      const target = wbRels.get(m[2]);
      if (target)
        sheets.push({ name: decodeXmlEntities(m[1]), path: resolveZipRelativePath('xl', target) });
    }
  }
  if (sheets.length === 0) {
    for (const filePath of allEntryNames) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(filePath))
        sheets.push({ name: 'Sheet1', path: filePath });
    }
  }

  const seenNames = new Map<string, number>();
  const mediaCache = new Map<string, string | null>();
  const cards: PromptCardItem[] = [];
  let cardSeq = 1;

  for (const sheet of sheets) {
    const sheetXml = await readBoundedText(sheet.path);
    if (!sheetXml) continue;

    // Check if sheet links to a drawing
    const sheetBase = sheet.path.slice(sheet.path.lastIndexOf('/') + 1);
    const sheetRelsXml = await readBoundedText(`xl/worksheets/_rels/${sheetBase}.rels`);
    let sheetDrawingMap: Map<number, string> | undefined;
    if (sheetRelsXml) {
      const sRels = parseRelMap(sheetRelsXml);
      for (const target of sRels.values()) {
        if (target.includes('drawings/')) {
          const resolved = resolveZipRelativePath('xl/worksheets', target);
          sheetDrawingMap = drawingRowImages.get(resolved);
        }
      }
    }

    const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/gi) ?? [];
    let headerCols: Record<string, number> | null = null;

    for (const rowXml of rowMatches) {
      const rowNumMatch = /\br="(\d+)"/.exec(rowXml);
      const rowNum = rowNumMatch ? Number(rowNumMatch[1]) : 0;

      const cellMap = new Map<number, { value: string; formula: string }>();
      const cellMatches = rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/gi) ?? [];
      let fallbackCol = 0;

      for (const cellXml of cellMatches) {
        const refMatch = /\br="([A-Z]+)\d+"/i.exec(cellXml);
        const colIdx = refMatch ? columnLettersToIndex(refMatch[1].toUpperCase()) : fallbackCol;
        fallbackCol = colIdx + 1;

        const typeMatch = /\bt="([^"]+)"/.exec(cellXml);
        const cellType = typeMatch ? typeMatch[1] : '';
        const fMatch = /<f\b[^>]*>([\s\S]*?)<\/f>/i.exec(cellXml);
        const formula = fMatch ? decodeXmlEntities(fMatch[1]) : '';

        let value = '';
        if (cellType === 'inlineStr') {
          const tParts = Array.from(cellXml.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi)).map(
            (m) => decodeXmlEntities(m[1]),
          );
          value = tParts.join('');
        } else {
          const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(cellXml);
          if (vMatch) {
            const rawV = decodeXmlEntities(vMatch[1]);
            value = cellType === 's' ? (sharedStrings[Number(rawV)] ?? '') : rawV;
          }
        }
        cellMap.set(colIdx, { value: value.trim(), formula: formula.trim() });
      }

      if (cellMap.size === 0) continue;

      // Detect header row on first non-empty row
      if (!headerCols) {
        const probe: Record<string, number> = {};
        let looksLikeHeader = false;
        for (const [colIdx, cell] of cellMap.entries()) {
          const h = cell.value.toLowerCase();
          if (/^(名称|name|title|卡名|卡片名)$/.test(h)) {
            probe.name = colIdx;
            looksLikeHeader = true;
          } else if (/^(提示词|prompt|positive|正面|tag|tags)$/.test(h)) {
            probe.prompt = colIdx;
            looksLikeHeader = true;
          } else if (/^(分类|category|group|分组)$/.test(h)) {
            probe.category = colIdx;
            looksLikeHeader = true;
          } else if (/^(负面|negative|uc|反向)$/.test(h)) {
            probe.negative = colIdx;
            looksLikeHeader = true;
          } else if (/^(权重|weight)$/.test(h)) {
            probe.weight = colIdx;
            looksLikeHeader = true;
          } else if (/^(图片|image|cover|封面|预览)$/.test(h)) {
            probe.image = colIdx;
            looksLikeHeader = true;
          }
        }
        if (looksLikeHeader) {
          headerCols = probe;
          continue;
        }
        // Fallback positional layout: [name, prompt, negative?, category?]
        headerCols = { name: 0, prompt: 1, negative: 2, category: 3 };
      }

      const getVal = (idx: number | undefined): string =>
        idx !== undefined ? (cellMap.get(idx)?.value ?? '') : '';

      const prompt = getVal(headerCols.prompt);
      if (!prompt) continue;

      const category = getVal(headerCols.category) || sheet.name || '默认';
      const rawName = getVal(headerCols.name) || `Card ${cardSeq}`;
      const negativePrompt = getVal(headerCols.negative);
      const rawWeight = getVal(headerCols.weight);
      const parsedWeight = rawWeight ? Number(rawWeight) : Number.NaN;

      // Resolve image: check WPS DISPIMG("ID_xxx", ...) in any cell on this row, else Excel drawing row map
      let mediaPath: string | undefined;
      for (const cell of cellMap.values()) {
        const dispMatch =
          /DISPIMG\(\s*"([^"]+)"/i.exec(cell.formula) ?? /DISPIMG\(\s*"([^"]+)"/i.exec(cell.value);
        if (dispMatch && dispImgMediaMap.has(dispMatch[1])) {
          mediaPath = dispImgMediaMap.get(dispMatch[1]);
          break;
        }
      }
      if (!mediaPath && sheetDrawingMap && rowNum > 0) {
        mediaPath = sheetDrawingMap.get(rowNum);
      }

      let imageBase64: string | undefined;
      let imageMimeType: string | undefined;
      if (mediaPath) {
        if (!mediaCache.has(mediaPath)) {
          const mediaBuf = await readBoundedBuf(mediaPath);
          mediaCache.set(mediaPath, mediaBuf ? mediaBuf.toString('base64') : null);
        }
        const cached = mediaCache.get(mediaPath);
        if (cached) {
          imageBase64 = cached;
          imageMimeType = guessImageMimeType(mediaPath);
        }
      }

      // Non-overwriting duplicate name disambiguation: `name`, `name (1)`, `name (2)`
      const dedupeKey = `${category}::${rawName}`;
      const count = seenNames.get(dedupeKey) ?? 0;
      seenNames.set(dedupeKey, count + 1);
      const uniqueName = count === 0 ? rawName : `${rawName} (${count})`;

      cards.push({
        id: `xlsx-card-${cardSeq++}`,
        category,
        name: uniqueName,
        prompt,
        ...(negativePrompt ? { negativePrompt } : {}),
        ...(Number.isFinite(parsedWeight)
          ? { weight: fromFixedTenths(toFixedTenths(parsedWeight)) }
          : {}),
        ...(imageBase64 ? { imageBase64, imageMimeType, sourceMediaPath: mediaPath } : {}),
      });
    }
  }

  return cards;
}

/** Generates a minimal valid `.xlsx` buffer from PromptCards via `jszip` (with optional WPS `=DISPIMG(...)`). */
export async function exportPromptCardsToXlsxBuffer(
  cards: readonly PromptCardItem[],
  options: { sheetName?: string; embedWpsDispImg?: boolean } = {},
): Promise<Buffer> {
  const zip = new JSZip();
  const sheetName = options.sheetName?.trim() || 'PromptCards';
  const embedWps = options.embedWpsDispImg !== false;
  const cellImageEntries: Array<{
    dispId: string;
    rId: string;
    mediaName: string;
    base64: string;
  }> = [];
  const rowsXml: string[] = [
    `<row r="1"><c r="A1" t="inlineStr"><is><t>category</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c><c r="C1" t="inlineStr"><is><t>prompt</t></is></c><c r="D1" t="inlineStr"><is><t>negative</t></is></c><c r="E1" t="inlineStr"><is><t>weight</t></is></c><c r="F1" t="inlineStr"><is><t>image</t></is></c></row>`,
  ];

  for (let i = 0; i < cards.length; i++) {
    const c = cards[i];
    const r = i + 2;
    let imgCell = `<c r="F${r}" t="inlineStr"><is><t></t></is></c>`;
    if (embedWps && c.imageBase64) {
      const idx = cellImageEntries.length + 1;
      const dispId = `ID_CARD_${idx}`;
      const rId = `rIdImg${idx}`;
      const mediaName = `image${idx}.${c.imageMimeType === 'image/jpeg' ? 'jpg' : 'png'}`;
      cellImageEntries.push({ dispId, rId, mediaName, base64: c.imageBase64 });
      imgCell = `<c r="F${r}" t="str"><f>_xlfn.DISPIMG("${dispId}",1)</f><v>=DISPIMG("${dispId}",1)</v></c>`;
    }
    rowsXml.push(
      `<row r="${r}">` +
        `<c r="A${r}" t="inlineStr"><is><t>${escapeXmlEntities(c.category)}</t></is></c>` +
        `<c r="B${r}" t="inlineStr"><is><t>${escapeXmlEntities(c.name)}</t></is></c>` +
        `<c r="C${r}" t="inlineStr"><is><t>${escapeXmlEntities(c.prompt)}</t></is></c>` +
        `<c r="D${r}" t="inlineStr"><is><t>${escapeXmlEntities(c.negativePrompt ?? '')}</t></is></c>` +
        `<c r="E${r}"><v>${c.weight !== undefined ? fromFixedTenths(toFixedTenths(c.weight)) : 1}</v></c>` +
        `${imgCell}</row>`,
    );
  }

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXmlEntities(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml.join('')}</sheetData></worksheet>`,
  );

  if (cellImageEntries.length > 0) {
    const picXml = cellImageEntries
      .map(
        (img, i) =>
          `<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 1}" name="${img.dispId}"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${img.rId}"/></xdr:blipFill></xdr:pic></etc:cellImage>`,
      )
      .join('');
    zip.file(
      'xl/cellimages.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><etc:cellImages xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${picXml}</etc:cellImages>`,
    );
    const rels = cellImageEntries
      .map(
        (img) =>
          `<Relationship Id="${img.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${img.mediaName}"/>`,
      )
      .join('');
    zip.file(
      'xl/_rels/cellimages.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    );
    for (const img of cellImageEntries) {
      zip.file(`xl/media/${img.mediaName}`, Buffer.from(img.base64, 'base64'));
    }
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}
