import { stripChapterFrontmatter, type WorldPatchAxis } from '@closure/shared-contracts';
import {
  sourceAnnotationCandidateSchema,
  type SourceAnnotationCandidate,
} from '@closure/shared-contracts/server';
import type { AxisExtraction } from './world-state-merge';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function normalizeProseForAnnotationSpan(prose: string): string {
  return stripChapterFrontmatter(prose.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'));
}

function realignLocator(value: unknown, normalizedProse: string): unknown {
  if (!isRecord(value)) return value;
  const { quote, bodyStart, bodyEnd } = value;
  if (typeof quote !== 'string' || quote.length === 0) return value;
  const exactSpan =
    typeof bodyStart === 'number' &&
    typeof bodyEnd === 'number' &&
    Number.isSafeInteger(bodyStart) &&
    Number.isSafeInteger(bodyEnd) &&
    bodyStart >= 0 &&
    bodyEnd > bodyStart &&
    bodyEnd - bodyStart === quote.length &&
    normalizedProse.slice(bodyStart, bodyEnd) === quote;
  if (exactSpan) return value;
  const idx = normalizedProse.indexOf(quote);
  if (idx >= 0 && normalizedProse.lastIndexOf(quote) === idx) {
    return { ...value, bodyStart: idx, bodyEnd: idx + quote.length };
  }
  return value;
}

function realignTimeField(value: unknown, normalizedProse: string): unknown {
  if (!isRecord(value) || !('source' in value)) return value;
  return { ...value, source: realignLocator(value.source, normalizedProse) };
}

function realignCognitionEndpoint(value: unknown, normalizedProse: string): unknown {
  if (!isRecord(value)) return value;
  const next: Record<string, unknown> = { ...value };
  if ('source' in next) next.source = realignLocator(next.source, normalizedProse);
  if ('time' in next) next.time = realignTimeField(next.time, normalizedProse);
  return next;
}

function realignAnnotationCandidate(raw: unknown, normalizedProse: string): unknown {
  if (!isRecord(raw)) return raw;
  const next: Record<string, unknown> = { ...raw };
  if ('source' in next) next.source = realignLocator(next.source, normalizedProse);
  if (isRecord(next.promise) && 'eventTime' in next.promise) {
    next.promise = {
      ...next.promise,
      eventTime: realignTimeField(next.promise.eventTime, normalizedProse),
    };
  }
  if (isRecord(next.worldPatch) && 'time' in next.worldPatch) {
    next.worldPatch = {
      ...next.worldPatch,
      time: realignTimeField(next.worldPatch.time, normalizedProse),
    };
  }
  if (isRecord(next.worldPatchTime) && 'time' in next.worldPatchTime) {
    next.worldPatchTime = {
      ...next.worldPatchTime,
      time: realignTimeField(next.worldPatchTime.time, normalizedProse),
    };
  }
  if (isRecord(next.cognition)) {
    const cognition: Record<string, unknown> = { ...next.cognition };
    if ('acquisition' in cognition) {
      cognition.acquisition = realignCognitionEndpoint(cognition.acquisition, normalizedProse);
    }
    if ('disclosure' in cognition) {
      cognition.disclosure = realignCognitionEndpoint(cognition.disclosure, normalizedProse);
    }
    next.cognition = cognition;
  }
  return next;
}

function locatorMatchesProse(
  loc: { quote: string; bodyStart: number; bodyEnd: number } | undefined,
  normalizedProse: string,
): boolean {
  if (loc === undefined) return true;
  return (
    loc.bodyEnd <= normalizedProse.length &&
    normalizedProse.slice(loc.bodyStart, loc.bodyEnd) === loc.quote
  );
}

function candidateLocatorsMatchProse(
  candidate: SourceAnnotationCandidate,
  normalizedProse: string,
): boolean {
  return (
    locatorMatchesProse(candidate.source, normalizedProse) &&
    locatorMatchesProse(candidate.promise?.eventTime?.source, normalizedProse) &&
    locatorMatchesProse(candidate.worldPatch?.time?.source, normalizedProse) &&
    locatorMatchesProse(candidate.worldPatchTime?.time?.source, normalizedProse) &&
    locatorMatchesProse(candidate.cognition?.acquisition?.source, normalizedProse) &&
    locatorMatchesProse(candidate.cognition?.acquisition?.time?.source, normalizedProse) &&
    locatorMatchesProse(candidate.cognition?.disclosure?.source, normalizedProse) &&
    locatorMatchesProse(candidate.cognition?.disclosure?.time?.source, normalizedProse)
  );
}

/**
 * Validate optional `sourceAnnotations` candidates individually so a single
 * malformed entry never discards valid subjects/patches. When `prose` is
 * supplied, mechanically realign only quotes that occur uniquely verbatim,
 * then verify every parsed locator matches the exact normalized prose slice.
 */
export function parseAndRealignSourceAnnotations(
  rawAnnotations: readonly unknown[] | undefined,
  prose?: string,
): SourceAnnotationCandidate[] | undefined {
  if (rawAnnotations === undefined) return undefined;
  const normalizedProse = prose !== undefined ? normalizeProseForAnnotationSpan(prose) : undefined;
  const valid: SourceAnnotationCandidate[] = [];
  for (const raw of rawAnnotations) {
    const candidate =
      normalizedProse !== undefined ? realignAnnotationCandidate(raw, normalizedProse) : raw;
    const parsed = sourceAnnotationCandidateSchema.safeParse(candidate);
    if (
      parsed.success &&
      (normalizedProse === undefined || candidateLocatorsMatchProse(parsed.data, normalizedProse))
    ) {
      valid.push(parsed.data);
    }
  }
  return valid;
}

/** Grounding already expresses the model's claim. Locate only unique verbatim
 * quotes mechanically; repeated text requires the model's explicit UTF-16 span. */
export function attachWorldPatchEvidence(
  extraction: AxisExtraction,
  prose: string,
  axis: WorldPatchAxis,
): AxisExtraction {
  const normalized = normalizeProseForAnnotationSpan(prose);
  const rows = [...(extraction.sourceAnnotations ?? [])];
  extraction.patches.forEach((patch, patchIndex) => {
    if (rows.some((row) => row.worldPatch?.patchIndex === patchIndex)) return;
    const quote = patch.grounding;
    if (!quote) return;
    const start = normalized.indexOf(quote);
    if (start < 0 || normalized.indexOf(quote, start + 1) !== -1) return;
    rows.push({
      id: `${axis}:patch:${patchIndex}`,
      source: { quote, bodyStart: start, bodyEnd: start + quote.length },
      worldPatch: { patchIndex, domain: 'unknown' },
    });
  });
  return rows.length ? { ...extraction, sourceAnnotations: rows } : extraction;
}
