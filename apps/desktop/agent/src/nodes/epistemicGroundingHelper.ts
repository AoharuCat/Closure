import { stripChapterFrontmatter, type WorldPatchInput } from '@closure/shared-contracts';
import { chapterFinalSourceText } from '@closure/shared-contracts/server';
import type { RunSnapshot } from '../contracts/run';
import type { EpistemicGateableWrite } from './epistemicAdmissionBridge';

const MIN_GROUNDING_QUOTE_CHARS = 4;
const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['"', '"'],
  ["'", "'"],
];

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const sliceIdOf = (w: EpistemicGateableWrite): string => ('sliceId' in w ? w.sliceId : w.slice.id);
const storyTimeOf = (w: EpistemicGateableWrite): number =>
  'sliceId' in w ? w.storyTime : w.slice.storyTime;

function stripOuterQuotes(raw: string): string {
  let cur = raw.trim();
  for (const [open, close] of QUOTE_PAIRS) {
    if (cur.length > open.length + close.length && cur.startsWith(open) && cur.endsWith(close)) {
      cur = cur.slice(open.length, cur.length - close.length).trim();
    }
  }
  return cur;
}

/** Verify that a grounding quote (or ellipsis-joined verbatim excerpts) actually occurs in chapter prose. */
export function isGroundingQuoteVerifiedInProse(
  rawQuote: unknown,
  normalizedProse: string,
): boolean {
  if (typeof rawQuote !== 'string' || !normalizedProse) return false;
  const cleaned = rawQuote.replace(/\r\n/g, '\n').trim();
  if (cleaned.length < MIN_GROUNDING_QUOTE_CHARS) return false;
  if (normalizedProse.includes(cleaned)) return true;
  const unwrapped = stripOuterQuotes(cleaned);
  if (unwrapped.length >= MIN_GROUNDING_QUOTE_CHARS && normalizedProse.includes(unwrapped)) {
    return true;
  }
  const parts = unwrapped
    .split(/…+|\.{3,}/)
    .map((seg) => stripOuterQuotes(seg).trim())
    .filter((seg) => seg.length >= MIN_GROUNDING_QUOTE_CHARS);
  return (
    parts.length >= 2 &&
    parts.some((seg) => seg.length >= 6) &&
    parts.every((seg) => normalizedProse.includes(seg))
  );
}

/** Extract normalized chapter body prose (frontmatter & BOM stripped, LF normalized) from a run snapshot. */
export function extractNormalizedChapterProse(run: RunSnapshot): string {
  const draft = asRecord(run.artifacts['draft.initial']);
  const draftText = typeof draft?.text === 'string' ? draft.text : undefined;
  const raw = chapterFinalSourceText(run.artifacts, draftText) ?? draftText ?? '';
  if (!raw) return '';
  return stripChapterFrontmatter(raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'));
}

function patchMatchKey(storyTime: number, patch: WorldPatchInput): string {
  return `${storyTime}|${patch.subjectId}|${patch.path}|${patch.op}`;
}

function buildCognitiveArtifactGroundingQueues(
  run: RunSnapshot,
  normalizedProse: string,
): Map<string, boolean[]> {
  const queues = new Map<string, boolean[]>();
  const cog = asRecord(run.artifacts['world_events.cognitive']);
  if (!cog || !Array.isArray(cog.patches) || typeof cog.storyTime !== 'number') return queues;

  const verifiedByIdx = new Set<number>();
  if (Array.isArray(cog.sourceAnnotations)) {
    for (const rawAnn of cog.sourceAnnotations) {
      const ann = asRecord(rawAnn);
      const wp = asRecord(ann?.worldPatch);
      const src = asRecord(ann?.source);
      if (
        typeof wp?.patchIndex === 'number' &&
        isGroundingQuoteVerifiedInProse(src?.quote, normalizedProse)
      ) {
        verifiedByIdx.add(wp.patchIndex);
      }
    }
  }

  cog.patches.forEach((rawPatch, idx) => {
    const p = asRecord(rawPatch);
    if (!p || typeof p.subjectId !== 'string' || typeof p.path !== 'string') return;
    const op = typeof p.op === 'string' ? p.op : 'replace';
    const key = `${cog.storyTime}|${p.subjectId}|${p.path}|${op}`;
    const ok =
      verifiedByIdx.has(idx) || isGroundingQuoteVerifiedInProse(p.grounding, normalizedProse);
    let list = queues.get(key);
    if (!list) queues.set(key, (list = []));
    list.push(ok);
  });
  return queues;
}

/**
 * Collect `${sliceId}#${patchIndex}` keys for cognitive patches whose `grounding` quote
 * (or aligned `sourceAnnotations` quote) is verified verbatim in the current chapter prose.
 */
export function collectVerifiedGroundingPatchKeys(
  run: RunSnapshot,
  writes: readonly EpistemicGateableWrite[],
): Set<string> {
  const verified = new Set<string>();
  const normalizedProse = extractNormalizedChapterProse(run);
  if (!normalizedProse) return verified;

  const cogQueues = buildCognitiveArtifactGroundingQueues(run, normalizedProse);
  for (const write of writes) {
    const sid = sliceIdOf(write);
    const st = storyTimeOf(write);
    write.patches.forEach((patch, idx) => {
      if (patch.axis !== 'cognitive') return;
      const directGrounding = (patch as { grounding?: unknown }).grounding;
      if (isGroundingQuoteVerifiedInProse(directGrounding, normalizedProse)) {
        verified.add(`${sid}#${idx}`);
        return;
      }
      const q = cogQueues.get(patchMatchKey(st, patch));
      if (q && q.length > 0 && q.shift() === true) {
        verified.add(`${sid}#${idx}`);
      }
    });
  }
  return verified;
}

/**
 * Collect subject IDs (propagated across explicit card/subject equivalence links) that are
 * demonstrably active onstage in the current chapter via non-remove non-cognitive patches.
 * Cognitive ACTOR/WITNESS activity is recorded inside the admission gate only after presence passes.
 */
export function collectSameChapterActiveSubjects(
  writes: readonly EpistemicGateableWrite[],
  linkedIdsOf: (id: string) => readonly string[],
): Set<string> {
  const active = new Set<string>();
  for (const write of writes) {
    for (const patch of write.patches) {
      if (patch.op === 'remove' || patch.axis === 'cognitive') continue;
      for (const linked of linkedIdsOf(patch.subjectId)) active.add(linked);
    }
  }
  return active;
}
