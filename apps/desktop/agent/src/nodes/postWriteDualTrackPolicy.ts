import {
  detectConservativeRatingScope,
  type CanonMemoryPolicy,
  type WriteWorldStateRequest,
} from '@closure/shared-contracts';
import type { AtlasSyncCandidate } from '../tool/atlas-sync';
import { extractChapterRuleOverrides } from '../writing-rules';
import type { MergedWorldWrite } from './world-state-merge';
import type { RelationshipGraphApplyAction } from './worldExtractorRelationSync';

export interface PostWriteDualTrackPolicy {
  readonly isInternalUnlocked: boolean;
  readonly canonMemoryPolicy: CanonMemoryPolicy;
  readonly shouldSkipPublicPostWrite: boolean;
  readonly shouldSanitizePublicPostWrite: boolean;
}

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const strOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

function extractChapterMetaFromArtifacts(
  artifacts: Readonly<Record<string, unknown>> | undefined,
  keys: ReadonlySet<string>,
): { distributionMode?: string; canonMemoryPolicy?: string } {
  if (!artifacts || keys.size === 0) return {};
  const directPolicy = asRec(artifacts['chapter_distribution_policy']);
  if (directPolicy) {
    return {
      distributionMode: strOf(directPolicy.distributionMode ?? directPolicy.distribution_mode),
      canonMemoryPolicy: strOf(directPolicy.canonMemoryPolicy ?? directPolicy.canon_memory_policy),
    };
  }
  const sources = [
    artifacts['chapters'],
    artifacts['episode_outlines'],
    asRec(asRec(artifacts['native_chapter_source_basis'])?.project)?.chapters,
  ];
  for (const list of sources) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const rec = asRec(item);
      if (!rec) continue;
      const ids = [rec.id, rec.chapterId, rec.chapter_id, rec.episodeId, rec.episode_id]
        .map(strOf)
        .filter((s): s is string => Boolean(s));
      if (!ids.some((id) => keys.has(id))) continue;
      return {
        distributionMode: strOf(rec.distributionMode ?? rec.distribution_mode),
        canonMemoryPolicy: strOf(rec.canonMemoryPolicy ?? rec.canon_memory_policy),
      };
    }
  }
  return {};
}

export function resolvePostWriteDualTrackPolicy(input: {
  projectPath?: string;
  artifacts?: Readonly<Record<string, unknown>>;
  episodeId?: string;
  chapterId?: string;
}): PostWriteDualTrackPolicy {
  const { projectPath, artifacts, episodeId } = input;
  const resolvedChapterId =
    strOf(input.chapterId) ??
    strOf(artifacts?.['target_chapter_id']) ??
    strOf(asRec(artifacts?.['native_enhanced_chapter_target'])?.chapterId) ??
    strOf(asRec(artifacts?.['chapter_accept'])?.chapterId) ??
    strOf(asRec(artifacts?.['draft.initial'])?.chapterId);

  const overrides = extractChapterRuleOverrides(artifacts, {
    ...(projectPath ? { projectPath } : {}),
    ...(episodeId ? { episodeId } : {}),
    ...(resolvedChapterId ? { chapterId: resolvedChapterId } : {}),
  });
  const lookupKeys = new Set<string>(
    [resolvedChapterId, strOf(episodeId)].filter((s): s is string => Boolean(s)),
  );
  const meta = extractChapterMetaFromArtifacts(artifacts, lookupKeys);

  const distributionMode =
    overrides?.distributionPolicy?.distributionMode ?? meta.distributionMode ?? 'public_platform';
  const isInternalUnlocked = distributionMode === 'internal_unlocked';
  const rawCanon = overrides?.distributionPolicy?.canonMemoryPolicy ?? meta.canonMemoryPolicy;
  const canonMemoryPolicy: CanonMemoryPolicy =
    rawCanon === 'isolated_if_branch' ||
    rawCanon === 'facts_only_sanitized' ||
    rawCanon === 'full_canon_merge'
      ? rawCanon
      : isInternalUnlocked
        ? 'facts_only_sanitized'
        : 'full_canon_merge';

  return {
    isInternalUnlocked,
    canonMemoryPolicy,
    shouldSkipPublicPostWrite: isInternalUnlocked && canonMemoryPolicy === 'isolated_if_branch',
    shouldSanitizePublicPostWrite:
      isInternalUnlocked && canonMemoryPolicy === 'facts_only_sanitized',
  };
}

export function isExplicitAdultText(value: unknown): boolean {
  if (typeof value === 'string') {
    return detectConservativeRatingScope({ text: value }) === 'adult_only';
  }
  if (!value || typeof value !== 'object') return false;
  try {
    return detectConservativeRatingScope({ text: JSON.stringify(value) }) === 'adult_only';
  } catch {
    return false;
  }
}

export function sanitizeStorySyncPatchesForFactsOnly<
  TPatch extends { field?: unknown; value?: unknown; reason?: unknown },
>(patches: readonly TPatch[]): TPatch[] {
  const out: TPatch[] = [];
  for (const patch of patches) {
    const field = strOf(patch.field);
    const adultVal = isExplicitAdultText(patch.value) || isExplicitAdultText(patch.reason);
    if (field === 'asset_cards' || field === 'relationship_graph') {
      if (
        adultVal &&
        patch.value &&
        typeof patch.value === 'object' &&
        !Array.isArray(patch.value)
      ) {
        out.push({
          ...patch,
          value: { ...(patch.value as Record<string, unknown>), ratingScope: 'adult_only' },
        });
      } else if (!adultVal) {
        out.push(patch);
      }
      continue;
    }
    if (!adultVal) out.push(patch);
  }
  return out;
}

export function sanitizeWorldWritesForFactsOnly<
  TWrite extends Pick<MergedWorldWrite, 'patches'> | Pick<WriteWorldStateRequest, 'patches'>,
>(writes: readonly TWrite[]): TWrite[] {
  return writes
    .map((w) => ({
      ...w,
      patches: w.patches.filter(
        (p) => !isExplicitAdultText(p.summary) && !isExplicitAdultText(p.value),
      ),
    }))
    .filter((w) => w.patches.length > 0);
}

export function sanitizeRelationActionsForFactsOnly(
  actions: readonly RelationshipGraphApplyAction[],
): RelationshipGraphApplyAction[] {
  return actions.filter((action) => {
    if (action.op === 'remove_edge') return true;
    const payload = action.op === 'add_edge' ? action.edge : action.patch;
    return (
      !isExplicitAdultText(payload.label) && !isExplicitAdultText(payload.originalRelationType)
    );
  });
}

export function sanitizeAtlasCandidatesForFactsOnly(
  candidates: readonly AtlasSyncCandidate[],
): AtlasSyncCandidate[] {
  return candidates.filter((c) => !isExplicitAdultText(c.locationTitle) && !isExplicitAdultText(c));
}

export function isAdultMarkedSchemaRecord(rec: unknown): boolean {
  const r = asRec(rec);
  if (!r) return false;
  if (r.adultOnly === true || r.adult_only === true || r.isAdultOnly === true) return true;
  const scope = strOf(
    r.ratingScope ??
      r.rating_scope ??
      r.contentMode ??
      r.content_mode ??
      r.distributionMode ??
      r.distribution_mode,
  )?.toLowerCase();
  return scope === 'adult_only' || scope === 'r18' || scope === 'internal_unlocked';
}

export function sanitizeCardSchemaForPublicTrack(
  rawSchema: Record<string, unknown>,
  allowAdult: boolean,
): Record<string, unknown> {
  if (allowAdult) return rawSchema;
  const out: Record<string, unknown> = { ...rawSchema };
  for (const key of ['customCategories', 'categories', 'customFields', 'fields'] as const) {
    if (Array.isArray(rawSchema[key])) {
      out[key] = (rawSchema[key] as unknown[]).filter((x) => !isAdultMarkedSchemaRecord(x));
    }
  }
  const byType = asRec(rawSchema.fieldsByType);
  if (byType) {
    out.fieldsByType = Object.fromEntries(
      Object.entries(byType).map(([k, v]) => [
        k,
        Array.isArray(v) ? v.filter((f) => !isAdultMarkedSchemaRecord(f)) : v,
      ]),
    );
  }
  return out;
}

export function doesSettingMdProposalContainAdultText(actions: readonly unknown[]): boolean {
  return actions.some((a) => {
    const rec = asRec(a);
    if (!rec) return false;
    const txt = [rec.replacement, rec.insertion, rec.value]
      .filter((v): v is string => typeof v === 'string')
      .join('\n');
    return txt.length > 0 && detectConservativeRatingScope({ text: txt }) === 'adult_only';
  });
}
