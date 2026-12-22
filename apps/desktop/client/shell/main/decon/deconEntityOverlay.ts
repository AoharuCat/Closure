import type { DeconDictionaryEntry, DeconEntity, DeconEntityType } from '@closure/shared-contracts';

export const DECON_ENTITY_OVERRIDE_OPS = ['rename', 'alias_patch', 'merge_into', 'ignore'] as const;
export type DeconEntityOverrideOp = (typeof DECON_ENTITY_OVERRIDE_OPS)[number];

export interface DeconEntityOverride {
  overrideId: string;
  materialRef: string;
  sourceCanonical: string;
  op: DeconEntityOverrideOp;
  targetName: string | null;
  targetType: DeconEntityType | null;
  addAliases: string[];
  removeAliases: string[];
  note: string | null;
  updatedAt: string;
}

export interface DeconEntityOverrideState {
  overridden: boolean;
  ignored?: boolean;
  appliedOverrideIds: string[];
  originalCanonicals: string[];
  primarySourceCanonical: string;
  mergedFrom: string[];
  ops: DeconEntityOverrideOp[];
}

export type EffectiveDeconEntity = DeconEntity & {
  overrideState?: DeconEntityOverrideState;
};

export interface ApplyDeconEntityOverridesResult {
  entities: EffectiveDeconEntity[];
  ignoredEntities: EffectiveDeconEntity[];
  overrideCount: number;
  ignoredCount: number;
}

export type EntityMergeCycleValidation =
  | { ok: true }
  | { ok: false; reason: 'empty-target' | 'self-merge' | 'cycle'; cyclePath?: string[] };

const cmpText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const cleanList = (values: readonly string[]): string[] => [
  ...new Set(values.map((v) => v.trim()).filter(Boolean)),
];

function indexOverrides(overrides: readonly DeconEntityOverride[]) {
  const bySource = new Map<string, DeconEntityOverride>();
  const ignoredSet = new Set<string>();
  const mergeParent = new Map<string, string>();
  const renameTarget = new Map<string, string>();
  for (const ov of overrides) {
    const src = ov.sourceCanonical.trim();
    if (!src) continue;
    bySource.set(src, ov);
    if (ov.op === 'ignore') ignoredSet.add(src);
    const tgt = ov.targetName?.trim() ?? '';
    if (tgt && tgt !== src) {
      if (ov.op === 'merge_into') mergeParent.set(src, tgt);
      else if (ov.op === 'rename') renameTarget.set(src, tgt);
    }
  }
  const rootCache = new Map<string, string>();
  const findMergeRoot = (start: string): string => {
    const cached = rootCache.get(start);
    if (cached !== undefined) return cached;
    const chain: string[] = [];
    const visiting = new Set<string>();
    let cur = start;
    while (!visiting.has(cur)) {
      visiting.add(cur);
      chain.push(cur);
      const next = mergeParent.get(cur) ?? renameTarget.get(cur);
      if (next === undefined || ignoredSet.has(next)) break;
      cur = next;
    }
    for (const node of chain) rootCache.set(node, cur);
    return cur;
  };
  return { bySource, ignoredSet, findMergeRoot };
}

/** Validate before persisting a `merge_into` override that it creates no self-loop or directed cycle. */
export function validateEntityMergeNoCycle(
  overrides: readonly DeconEntityOverride[],
  sourceCanonical: string,
  targetName: string,
): EntityMergeCycleValidation {
  const src = sourceCanonical.trim();
  const tgt = targetName.trim();
  if (!tgt) return { ok: false, reason: 'empty-target' };
  if (src === tgt) return { ok: false, reason: 'self-merge' };
  const edges = new Map<string, string>();
  for (const ov of overrides) {
    const from = ov.sourceCanonical.trim();
    const to = ov.targetName?.trim() ?? '';
    if (
      from &&
      to &&
      from !== to &&
      from !== src &&
      (ov.op === 'merge_into' || ov.op === 'rename')
    ) {
      edges.set(from, to);
    }
  }
  edges.set(src, tgt);
  const cyclePath = [src];
  const visited = new Set<string>([src]);
  let cur: string | undefined = tgt;
  while (cur !== undefined) {
    cyclePath.push(cur);
    if (visited.has(cur)) return { ok: false, reason: 'cycle', cyclePath };
    visited.add(cur);
    cur = edges.get(cur);
  }
  return { ok: true };
}

interface Bucket {
  materialRef: string;
  derivedHash: string;
  canonicalName: string;
  type: DeconEntityType;
  typeExplicit: boolean;
  primaryMentions: number;
  aliases: Set<string>;
  removed: Set<string>;
  mentions: Map<number, number>;
  mergedFrom: Set<string>;
  overrideMergedFrom: Set<string>;
  primarySourceCanonical: string | null;
  primarySourceExact: boolean;
  typeVotes: Record<string, number>;
  hallucinationFiltered: boolean;
  hasNonFiltered: boolean;
  extraAudit: Record<string, unknown>;
  overrideIds: Set<string>;
  originalCanonicals: Set<string>;
  ops: Set<DeconEntityOverrideOp>;
}

/**
 * Deterministic 4-step non-destructive entity overlay:
 * 1) isolate `ignore` entities; 2) apply `rename` / `alias_patch`;
 * 3) resolve `merge_into` with Union-Find path compression; 4) coalesce duplicates & sort.
 */
export function applyDeconEntityOverrides(
  rawEntities: readonly DeconEntity[],
  overrides: readonly DeconEntityOverride[],
): ApplyDeconEntityOverridesResult {
  if (overrides.length === 0) {
    return {
      entities: [...rawEntities].sort((a, b) => cmpText(a.canonicalName, b.canonicalName)),
      ignoredEntities: [],
      overrideCount: 0,
      ignoredCount: 0,
    };
  }
  const { bySource, findMergeRoot } = indexOverrides(overrides);
  const ignoredEntities: EffectiveDeconEntity[] = [];
  const buckets = new Map<string, Bucket>();

  for (const e of rawEntities) {
    const ov = bySource.get(e.canonicalName);
    if (ov?.op === 'ignore') {
      ignoredEntities.push({
        ...e,
        aliases: [...e.aliases],
        mentions: e.mentions.map((m) => ({ ...m })),
        audit: { ...e.audit },
        overrideState: {
          overridden: true,
          ignored: true,
          appliedOverrideIds: [ov.overrideId],
          originalCanonicals: [e.canonicalName],
          primarySourceCanonical: e.canonicalName,
          mergedFrom: [],
          ops: ['ignore'],
        },
      });
      continue;
    }

    let nextName = e.canonicalName;
    let nextType: DeconEntityType = e.type;
    let typeExplicit = false;
    let aliases = cleanList(e.aliases);
    const removed = ov ? cleanList(ov.removeAliases) : [];
    let isMergedSource = false;
    if (ov?.op === 'rename') {
      const target = ov.targetName?.trim() ?? '';
      if (target && target !== e.canonicalName) {
        aliases = cleanList([...aliases, e.canonicalName]);
        const resolved = findMergeRoot(target);
        nextName = resolved;
        if (resolved !== target) {
          aliases = cleanList([...aliases, target]);
          isMergedSource = true;
        }
      }
      if (ov.targetType) {
        nextType = ov.targetType;
        typeExplicit = true;
      }
      aliases = cleanList([...aliases, ...ov.addAliases]);
    } else if (ov?.op === 'alias_patch') {
      if (ov.targetType) {
        nextType = ov.targetType;
        typeExplicit = true;
      }
      aliases = cleanList([...aliases, ...ov.addAliases]);
    } else if (ov?.op === 'merge_into') {
      const root = findMergeRoot(e.canonicalName);
      if (root !== e.canonicalName) {
        nextName = root;
        isMergedSource = true;
      }
      if (ov.targetType) {
        nextType = ov.targetType;
        typeExplicit = true;
      }
      aliases = cleanList([...aliases, ...ov.addAliases]);
    }

    const totalMentions = e.mentions.reduce((acc, m) => acc + m.count, 0);
    let bucket = buckets.get(nextName);
    if (!bucket) {
      const {
        hallucinationFiltered: _h,
        mergedFrom: _m,
        typeVotes: _t,
        ...extraAudit
      } = e.audit ?? {};
      bucket = {
        materialRef: e.materialRef,
        derivedHash: e.derivedHash,
        canonicalName: nextName,
        type: nextType,
        typeExplicit,
        primaryMentions: isMergedSource ? -1 : totalMentions,
        aliases: new Set<string>(),
        removed: new Set<string>(),
        mentions: new Map<number, number>(),
        mergedFrom: new Set<string>(),
        overrideMergedFrom: new Set<string>(),
        primarySourceCanonical: null,
        primarySourceExact: false,
        typeVotes: {},
        hallucinationFiltered: e.audit?.hallucinationFiltered === true,
        hasNonFiltered: e.audit?.hallucinationFiltered !== true,
        extraAudit,
        overrideIds: new Set<string>(),
        originalCanonicals: new Set<string>(),
        ops: new Set<DeconEntityOverrideOp>(),
      };
      buckets.set(nextName, bucket);
    } else {
      if (typeExplicit && !bucket.typeExplicit) {
        bucket.type = nextType;
        bucket.typeExplicit = true;
      } else if (
        !bucket.typeExplicit &&
        !isMergedSource &&
        totalMentions > bucket.primaryMentions
      ) {
        bucket.type = nextType;
        bucket.primaryMentions = totalMentions;
      }
      if (e.audit?.hallucinationFiltered !== true) {
        bucket.hasNonFiltered = true;
        bucket.hallucinationFiltered = false;
      }
    }

    bucket.originalCanonicals.add(e.canonicalName);
    if (!isMergedSource) {
      const isExact = e.canonicalName === nextName;
      if (bucket.primarySourceCanonical === null || (isExact && !bucket.primarySourceExact)) {
        bucket.primarySourceCanonical = e.canonicalName;
        bucket.primarySourceExact = isExact;
      }
    }
    for (const a of aliases) bucket.aliases.add(a);
    for (const r of removed) bucket.removed.add(r);
    if (isMergedSource && e.canonicalName !== nextName) {
      bucket.aliases.add(e.canonicalName);
      bucket.mergedFrom.add(e.canonicalName);
      bucket.overrideMergedFrom.add(e.canonicalName);
    }
    for (const mf of e.audit?.mergedFrom ?? []) bucket.mergedFrom.add(mf);
    for (const [k, v] of Object.entries(e.audit?.typeVotes ?? {})) {
      bucket.typeVotes[k] = (bucket.typeVotes[k] ?? 0) + v;
    }
    for (const m of e.mentions) {
      bucket.mentions.set(m.chapterIndex, (bucket.mentions.get(m.chapterIndex) ?? 0) + m.count);
    }
    if (ov) {
      bucket.overrideIds.add(ov.overrideId);
      bucket.ops.add(ov.op);
    }
  }

  const entities: EffectiveDeconEntity[] = [...buckets.values()].map((b) => {
    const mergedFrom = [...b.mergedFrom].sort(cmpText);
    return {
      materialRef: b.materialRef,
      derivedHash: b.derivedHash,
      canonicalName: b.canonicalName,
      type: b.type,
      aliases: [...b.aliases]
        .filter((a) => a !== b.canonicalName && !b.removed.has(a))
        .sort(cmpText),
      mentions: [...b.mentions.entries()]
        .sort((a, bPair) => a[0] - bPair[0])
        .map(([chapterIndex, count]) => ({ chapterIndex, count })),
      audit: {
        ...b.extraAudit,
        ...(b.hallucinationFiltered && !b.hasNonFiltered ? { hallucinationFiltered: true } : {}),
        ...(mergedFrom.length > 0 ? { mergedFrom } : {}),
        ...(Object.keys(b.typeVotes).length > 0 ? { typeVotes: b.typeVotes } : {}),
      },
      ...(b.overrideIds.size > 0
        ? {
            overrideState: {
              overridden: true,
              appliedOverrideIds: [...b.overrideIds].sort(cmpText),
              originalCanonicals: [...b.originalCanonicals].sort(cmpText),
              primarySourceCanonical: b.primarySourceCanonical ?? b.canonicalName,
              mergedFrom: [...b.overrideMergedFrom].sort(cmpText),
              ops: [...b.ops].sort(cmpText),
            },
          }
        : {}),
    };
  });

  entities.sort((a, b) => cmpText(a.canonicalName, b.canonicalName));
  ignoredEntities.sort((a, b) => cmpText(a.canonicalName, b.canonicalName));
  return {
    entities,
    ignoredEntities,
    overrideCount: overrides.length,
    ignoredCount: ignoredEntities.length,
  };
}

/** Apply entity overrides to P1a dictionary entries (drop ignored, resolve rename/merge, dedupe). */
export function applyDeconDictionaryOverrides(
  dictEntries: readonly DeconDictionaryEntry[],
  overrides: readonly DeconEntityOverride[],
): DeconDictionaryEntry[] {
  if (overrides.length === 0) return [...dictEntries];
  const { bySource, ignoredSet, findMergeRoot } = indexOverrides(overrides);
  const byName = new Map<string, { entry: DeconDictionaryEntry; explicitType: boolean }>();
  for (const entry of dictEntries) {
    if (ignoredSet.has(entry.name)) continue;
    const ov = bySource.get(entry.name);
    let nextName = entry.name;
    let nextType = entry.type;
    let explicitType = false;
    if (ov?.op === 'rename') {
      const target = ov.targetName?.trim() ?? '';
      if (target) nextName = findMergeRoot(target);
      if (ov.targetType) {
        nextType = ov.targetType;
        explicitType = true;
      }
    } else if (ov?.op === 'merge_into') {
      nextName = findMergeRoot(entry.name);
      if (ov.targetType) {
        nextType = ov.targetType;
        explicitType = true;
      }
    } else if (ov?.op === 'alias_patch' && ov.targetType) {
      nextType = ov.targetType;
      explicitType = true;
    }
    if (ignoredSet.has(nextName)) continue;
    const prev = byName.get(nextName);
    byName.set(nextName, {
      entry: {
        name: nextName,
        type: prev ? (explicitType && !prev.explicitType ? nextType : prev.entry.type) : nextType,
        confidence: prev ? Math.max(prev.entry.confidence, entry.confidence) : entry.confidence,
      },
      explicitType: Boolean(prev?.explicitType || explicitType),
    });
  }
  return [...byName.values()].map((item) => item.entry);
}
