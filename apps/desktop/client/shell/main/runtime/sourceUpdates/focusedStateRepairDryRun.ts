import { z } from 'zod';
import {
  FOCUSED_REPAIR_MAX_CANDIDATE_OPS,
  applyPatches,
  extractJsonCandidate,
  hasForbiddenJsonPointerSegment,
  maskReasoningBlocks,
  parseWorldStatePointer,
  reduceSubject,
  worldPatchAxisSchema,
  worldPatchOpSchema,
  type FocusedRepairDiffEntry,
  type ReducedState,
  type WorldPatch,
  type WorldPatchAxis,
  type WorldPatchInput,
  type WorldSubject,
} from '@closure/shared-contracts';
import type {
  FocusedRepairChapterSnapshot,
  FocusedRepairSliceEdit,
} from '../../db/focusedStateRepairRepository';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export const FOCUSED_REPAIR_MAX_CONTEXT_SUBJECTS = 12 as const;
export const FOCUSED_REPAIR_MAX_CONTEXT_PATCHES = 40 as const;
export const FOCUSED_REPAIR_MAX_PROSE_EXCERPT_CHARS = 3000 as const;

export const focusedRepairCandidateOpSchema = z
  .object({
    sliceId: z.string().min(1),
    subjectId: z.string().min(1),
    axis: worldPatchAxisSchema,
    path: z.string().min(1),
    op: worldPatchOpSchema,
    value: z.unknown().optional(),
    rationale: z.string().trim().min(1).max(300),
  })
  .strict();
export type FocusedRepairCandidateOp = z.infer<typeof focusedRepairCandidateOpSchema>;

export const focusedRepairLlmOutputSchema = z.object({
  summary: z.string().trim().min(1).max(400),
  ops: z.array(focusedRepairCandidateOpSchema).max(FOCUSED_REPAIR_MAX_CANDIDATE_OPS),
});
export type FocusedRepairLlmOutput = z.infer<typeof focusedRepairLlmOutputSchema>;

export interface BoundedFocusedRepairContext {
  readonly episodeId: string;
  readonly allowedAxes: readonly WorldPatchAxis[];
  readonly slices: readonly { id: string; storyTime: number; title: string; kind?: string }[];
  readonly subjects: readonly {
    id: string;
    type: string;
    name?: string;
    currentState: ReducedState;
  }[];
  readonly existingPatches: readonly Omit<WorldPatch, 'id' | 'evidenceSceneId'>[];
  readonly proseExcerpt: string;
}

export type FocusedRepairDryRunResult =
  | {
      readonly ok: true;
      readonly diffs: readonly FocusedRepairDiffEntry[];
      readonly sliceEdits: readonly FocusedRepairSliceEdit[];
      readonly opByDiffId: ReadonlyMap<string, FocusedRepairCandidateOp>;
    }
  | {
      readonly ok: false;
      readonly code: 'dry_run_rejected' | 'zero_effective_change';
      readonly reason: string;
      readonly diagnostics: readonly string[];
    };

const ALL_AXES: readonly WorldPatchAxis[] = worldPatchAxisSchema.options;
const STRICT_BOTH = { stripAuthorOnly: true, stripAdultOnly: true } as const;

function stableJson(val: unknown): string {
  if (val === undefined) return '__undefined__';
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableJson).join(',')}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

export const stableJsonEqual = (a: unknown, b: unknown): boolean => stableJson(a) === stableJson(b);

function readPointerValue(root: ReducedState, pointer: string): unknown {
  const segs = parseWorldStatePointer(pointer);
  if (segs === null) return undefined;
  let cur: unknown = root;
  for (const seg of segs) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      cur = Object.hasOwn(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
    } else if (Array.isArray(cur)) {
      const idx = Number(seg);
      cur = Number.isInteger(idx) && idx >= 0 && idx < cur.length ? cur[idx] : undefined;
    } else return undefined;
  }
  return cur;
}

function hasRestrictedPayload(val: unknown): boolean {
  if (typeof val === 'string') return hasAdultRestrictedTextContent(val);
  if (!val || typeof val !== 'object') return false;
  if (Array.isArray(val)) return val.some(hasRestrictedPayload);
  const rec = val as Record<string, unknown>;
  if (isRestrictedJsonRecord(rec, STRICT_BOTH)) return true;
  return Object.entries(rec).some(
    ([k, v]) => hasAdultRestrictedTextContent(k) || hasRestrictedPayload(v),
  );
}

const isSubjectRestricted = (s: WorldSubject): boolean =>
  hasAdultRestrictedTextContent(s.id) ||
  (s.name !== undefined && hasAdultRestrictedTextContent(s.name)) ||
  isRestrictedJsonRecord(s as unknown as Record<string, unknown>, STRICT_BOTH);

function buildProseExcerpt(body: string, keywords: readonly string[], maxChars: number): string {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;
  const paras = trimmed
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length === 0) return trimmed.slice(0, maxChars);
  const kws = keywords.map((k) => k.toLowerCase());
  const ranked = paras
    .map((text, idx) => ({
      idx,
      text,
      score: kws.filter((kw) => text.toLowerCase().includes(kw)).length,
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked: number[] = [];
  let used = 0;
  for (const { idx, text } of ranked) {
    const cost = text.length + (picked.length > 0 ? 2 : 0);
    if (used + cost <= maxChars) {
      picked.push(idx);
      used += cost;
    }
  }
  if (picked.length === 0) return trimmed.slice(0, maxChars);
  const joined = picked
    .sort((a, b) => a - b)
    .map((i) => paras[i]!)
    .join('\n\n');
  return joined.slice(0, maxChars);
}

/** Assemble bounded chapter context (<=12 subjects, <=40 patches, <=3000 prose chars). */
export function buildBoundedRepairContext(input: {
  readonly snapshot: FocusedRepairChapterSnapshot;
  readonly chapterBody: string;
  readonly instruction: string;
  readonly allowAdult: boolean;
  readonly targetAxes?: readonly WorldPatchAxis[];
}): BoundedFocusedRepairContext {
  const { snapshot, chapterBody, instruction, allowAdult, targetAxes } = input;
  const allowedAxes = targetAxes?.length ? [...targetAxes] : [...ALL_AXES];
  const axisSet = new Set<WorldPatchAxis>(allowedAxes);
  const sanitized = stripRestrictedTextBlocks(chapterBody, {
    stripAuthorOnly: true,
    stripAdultOnly: !allowAdult,
  });

  const subjectById = new Map(
    snapshot.subjects.filter((s) => allowAdult || !isSubjectRestricted(s)).map((s) => [s.id, s]),
  );
  const freq = new Map<string, number>();
  for (const sl of snapshot.chapterSlices) {
    for (const p of sl.patches) {
      if (subjectById.has(p.subjectId) && (allowAdult || !hasRestrictedPayload(p.value))) {
        freq.set(p.subjectId, (freq.get(p.subjectId) ?? 0) + 1);
      }
    }
  }

  const lowInst = instruction.toLowerCase();
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (seen.size < FOCUSED_REPAIR_MAX_CONTEXT_SUBJECTS) seen.add(id);
  };
  const ranked = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [id] of ranked) addId(id);
  for (const s of subjectById.values()) {
    if (lowInst.includes(s.id.toLowerCase()) || (s.name && lowInst.includes(s.name.toLowerCase())))
      addId(s.id);
  }

  const subjects = [...seen].map((id) => {
    const s = subjectById.get(id)!;
    const { state } = reduceSubject(snapshot.historyPatchesBySubject.get(id) ?? [], id);
    const currentState = allowAdult ? state : pruneRestrictedJsonValue(state, STRICT_BOTH);
    return { id: s.id, type: s.type, ...(s.name ? { name: s.name } : {}), currentState };
  });

  const existingPatches: Omit<WorldPatch, 'id' | 'evidenceSceneId'>[] = [];
  for (const sl of snapshot.chapterSlices) {
    for (const p of sl.patches) {
      if (existingPatches.length >= FOCUSED_REPAIR_MAX_CONTEXT_PATCHES) break;
      if (!seen.has(p.subjectId) || !axisSet.has(p.axis)) continue;
      if (
        !allowAdult &&
        (hasAdultRestrictedTextContent(p.path) ||
          (p.summary !== undefined && hasAdultRestrictedTextContent(p.summary)) ||
          hasRestrictedPayload(p.value))
      ) {
        continue;
      }
      const { subjectId, axis, source, path, op, value, summary } = p;
      existingPatches.push({
        sliceId: sl.id,
        storyTime: sl.storyTime,
        subjectId,
        axis,
        source,
        path,
        op,
        ...(value !== undefined ? { value } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
    }
  }

  const tokens = instruction.split(/[\s,.;:!?，。；：！？、"'()（）【】[\]/]+/);
  const keywords = [...new Set(tokens.map((t) => t.trim()).filter((t) => t.length >= 2))].slice(
    0,
    16,
  );
  for (const s of subjects) if (s.name) keywords.push(s.name);
  const slices = snapshot.chapterSlices.map(({ id, storyTime, title, kind }) =>
    kind !== undefined ? { id, storyTime, title, kind } : { id, storyTime, title },
  );
  return {
    episodeId: snapshot.episodeId,
    allowedAxes,
    slices,
    subjects,
    existingPatches,
    proseExcerpt: buildProseExcerpt(sanitized, keywords, FOCUSED_REPAIR_MAX_PROSE_EXCERPT_CHARS),
  };
}

/** Parse and validate LLM JSON output (tolerates optional markdown JSON fences and reasoning blocks). */
export function parseFocusedRepairLlmOutput(
  rawText: string,
): { ok: true; data: FocusedRepairLlmOutput } | { ok: false; error: string } {
  const candidate =
    extractJsonCandidate(rawText, { root: 'object' }) ??
    extractJsonCandidate(rawText, { root: 'any' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate ?? maskReasoningBlocks(rawText).strippedText.trim());
  } catch (err) {
    return {
      ok: false,
      error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const check = focusedRepairLlmOutputSchema.safeParse(parsed);
  if (!check.success) {
    const iss = check.error.issues[0];
    return { ok: false, error: `schema: ${iss?.path.join('.') || 'root'} ${iss?.message}` };
  }
  return { ok: true, data: check.data };
}

const mergeKey = (op: Pick<FocusedRepairCandidateOp, 'sliceId' | 'subjectId' | 'path' | 'axis'>) =>
  `${op.sliceId}\u0000${op.subjectId}\u0000${op.path}\u0000${op.axis}`;

const failDryRun = (
  code: 'dry_run_rejected' | 'zero_effective_change',
  reason: string,
  diagnostics: readonly string[],
): FocusedRepairDryRunResult => ({ ok: false, code, reason, diagnostics });

function validateGate1(
  ops: readonly FocusedRepairCandidateOp[],
  sliceById: ReadonlyMap<string, unknown>,
  subjectById: ReadonlyMap<string, WorldSubject>,
  allowAdult: boolean,
  axisSet: ReadonlySet<WorldPatchAxis> | undefined,
): string[] {
  const errors: string[] = [];
  ops.forEach((op, i) => {
    if (!sliceById.has(op.sliceId)) errors.push(`op[${i}]: unknown sliceId ${op.sliceId}`);
    if (
      !op.path.startsWith('/') ||
      hasForbiddenJsonPointerSegment(op.path) ||
      parseWorldStatePointer(op.path) === null
    ) {
      errors.push(`op[${i}]: forbidden or invalid path ${op.path}`);
    }
    if (op.op !== 'remove' && op.value === undefined) errors.push(`op[${i}]: missing value`);
    if (axisSet && !axisSet.has(op.axis)) errors.push(`op[${i}]: axis ${op.axis} disallowed`);
    if (!allowAdult) {
      const sub = subjectById.get(op.subjectId);
      const restricted =
        (sub && isSubjectRestricted(sub)) ||
        hasAdultRestrictedTextContent(op.subjectId) ||
        hasAdultRestrictedTextContent(op.path) ||
        hasAdultRestrictedTextContent(op.rationale) ||
        hasRestrictedPayload(op.value);
      if (restricted) errors.push(`op[${i}]: adult content forbidden on general track`);
    }
  });
  return errors;
}

/** Deterministic in-memory dry-run on cloned world state with 3 hard rejection gates. */
export function runFocusedRepairDryRunInMemory(input: {
  readonly snapshot: FocusedRepairChapterSnapshot;
  readonly candidateOps: readonly FocusedRepairCandidateOp[];
  readonly allowAdult: boolean;
  readonly targetAxes?: readonly WorldPatchAxis[];
}): FocusedRepairDryRunResult {
  const { snapshot, candidateOps, allowAdult, targetAxes } = input;
  if (candidateOps.length === 0) {
    return failDryRun('zero_effective_change', '模型未产出需要校正的补丁', ['empty candidateOps']);
  }
  if (candidateOps.length > FOCUSED_REPAIR_MAX_CANDIDATE_OPS) {
    return failDryRun(
      'dry_run_rejected',
      `候选补丁超过上限 (${FOCUSED_REPAIR_MAX_CANDIDATE_OPS})`,
      [`count ${candidateOps.length}`],
    );
  }

  const sliceById = new Map(snapshot.chapterSlices.map((s) => [s.id, s]));
  const subjectById = new Map(snapshot.subjects.map((s) => [s.id, s]));
  const axisSet = targetAxes?.length ? new Set(targetAxes) : undefined;
  const gate1 = validateGate1(candidateOps, sliceById, subjectById, allowAdult, axisSet);
  if (gate1.length > 0)
    return failDryRun('dry_run_rejected', '候选补丁未通过协议或安全校验', gate1);

  const opsBySub = new Map<string, FocusedRepairCandidateOp[]>();
  const pushMap = (
    m: Map<string, FocusedRepairCandidateOp[]>,
    k: string,
    v: FocusedRepairCandidateOp,
  ) => {
    const arr = m.get(k);
    if (arr) arr.push(v);
    else m.set(k, [v]);
  };
  for (const op of candidateOps) pushMap(opsBySub, op.subjectId, op);

  const beforeMap = new Map<string, ReducedState>();
  const afterMap = new Map<string, ReducedState>();
  const gate2: string[] = [];
  for (const [subId, ops] of opsBySub) {
    const base = structuredClone(snapshot.historyPatchesBySubject.get(subId) ?? []) as WorldPatch[];
    beforeMap.set(subId, applyPatches({}, base).state);
    const keys = new Set(ops.map(mergeKey));
    const kept = base.filter((p) => !(p.source === 'amendment' && keys.has(mergeKey(p))));
    const next = structuredClone(kept) as WorldPatch[];
    ops.forEach((op, idx) => {
      const { sliceId, subjectId, path, axis, rationale } = op;
      next.push({
        id: `dry-${subId}-${idx}`,
        sliceId,
        subjectId,
        path,
        op: op.op,
        ...(op.value !== undefined ? { value: structuredClone(op.value) } : {}),
        axis,
        source: 'amendment',
        summary: rationale,
        storyTime: sliceById.get(sliceId)!.storyTime,
      });
    });
    const reduced = applyPatches({}, next);
    if (reduced.issues.length > 0) {
      for (const iss of reduced.issues)
        gate2.push(`${subId} ${iss.path} [${iss.code}]: ${iss.message}`);
    } else afterMap.set(subId, reduced.state);
  }
  if (gate2.length > 0) return failDryRun('dry_run_rejected', '内存归约试跑发现补丁冲突', gate2);

  const diffs: FocusedRepairDiffEntry[] = [];
  const opByDiffId = new Map<string, FocusedRepairCandidateOp>();
  const effBySlice = new Map<string, FocusedRepairCandidateOp[]>();
  for (const cand of candidateOps) {
    const beforeVal = readPointerValue(beforeMap.get(cand.subjectId) ?? {}, cand.path);
    const afterVal = readPointerValue(afterMap.get(cand.subjectId) ?? {}, cand.path);
    if (stableJsonEqual(beforeVal, afterVal)) continue;
    const id = `diff-${diffs.length + 1}`;
    const { sliceId, subjectId, axis, path, op, rationale } = cand;
    const subName = subjectById.get(subjectId)?.name;
    diffs.push({
      id,
      subjectId,
      ...(subName !== undefined ? { subjectName: subName } : {}),
      axis,
      sliceId,
      storyTime: sliceById.get(sliceId)!.storyTime,
      path,
      op,
      ...(beforeVal !== undefined ? { beforeValue: structuredClone(beforeVal) } : {}),
      ...(afterVal !== undefined ? { afterValue: structuredClone(afterVal) } : {}),
      rationale,
    });
    opByDiffId.set(id, cand);
    pushMap(effBySlice, sliceId, cand);
  }
  if (diffs.length === 0) {
    return failDryRun('zero_effective_change', '试跑后所有目标字段均无有效变化', ['no-op diffs']);
  }

  const sliceEdits: FocusedRepairSliceEdit[] = [...effBySlice].map(([sliceId, ops]) => {
    const { id, storyTime, kind, title, summary, episodeId } = sliceById.get(sliceId)!;
    const newSubs: WorldSubject[] = [];
    const seenNew = new Set<string>();
    const amendmentPatches: WorldPatchInput[] = ops.map((c) => {
      if (!subjectById.has(c.subjectId) && !seenNew.has(c.subjectId)) {
        seenNew.add(c.subjectId);
        const col = c.subjectId.indexOf(':');
        const type = col > 0 ? c.subjectId.slice(0, col) : 'entity';
        newSubs.push({ id: c.subjectId, type, firstSeenStoryTime: storyTime });
      }
      return {
        subjectId: c.subjectId,
        path: c.path,
        op: c.op,
        ...(c.value !== undefined ? { value: structuredClone(c.value) } : {}),
        axis: c.axis,
        summary: c.rationale,
      };
    });
    return {
      slice: { id, storyTime, kind, title, summary, episodeId: episodeId ?? snapshot.episodeId },
      amendmentPatches,
      ...(newSubs.length > 0 ? { subjects: newSubs } : {}),
    };
  });
  return { ok: true, diffs, sliceEdits, opByDiffId };
}
