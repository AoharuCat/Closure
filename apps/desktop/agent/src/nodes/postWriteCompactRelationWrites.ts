import {
  collectAssetCardAliases,
  type AssetCard,
  type WriteWorldStateRequest,
} from '@closure/shared-contracts';
import type { RelationshipChangeCandidate } from './postWriteCompactPipeline';
import type { MergedWorldWrite } from './world-state-merge';

const escapeJsonPointerSegment = (seg: string): string =>
  seg.replace(/~/g, '~0').replace(/\//g, '~1');

const unescapeJsonPointerSegment = (seg: string): string =>
  seg.replace(/~1/g, '/').replace(/~0/g, '~');

function buildCanonicalEntityResolver(
  writes: readonly MergedWorldWrite[],
  assetCards?: readonly AssetCard[],
): (raw: string) => string {
  const map = new Map<string, string>();
  const reg = (alias: string | undefined, canonical: string) => {
    const k = alias?.trim().toLowerCase();
    if (k && !map.has(k)) map.set(k, canonical);
  };
  for (const c of assetCards ?? []) {
    const id = typeof c?.id === 'string' ? c.id.trim() : '';
    if (!id) continue;
    reg(id, id);
    if (typeof c.name === 'string') reg(c.name, id);
    for (const a of collectAssetCardAliases(c)) reg(a, id);
  }
  for (const w of writes) {
    for (const s of w.subjects) {
      const target = s.sourceCardId?.trim() || s.id?.trim();
      if (!target) continue;
      reg(s.id, target);
      reg(s.name, target);
    }
  }
  return (raw: string): string => {
    const clean = raw
      .trim()
      .replace(/^subject:\/\//, '')
      .trim();
    return clean ? (map.get(clean.toLowerCase()) ?? clean) : '';
  };
}

export function toCompactMergedWrites(
  writes: readonly WriteWorldStateRequest[],
  episodeId: string,
  storyTime: number,
  title: string,
  relationshipChanges?: readonly RelationshipChangeCandidate[],
  assetCards?: readonly AssetCard[],
): { mergedWrites: MergedWorldWrite[]; relationalWrites: MergedWorldWrite[] } {
  const mergedWrites: MergedWorldWrite[] = writes.map((w) => ({
    sliceId: w.slice.id,
    episodeId: w.slice.episodeId ?? episodeId,
    storyTime: w.slice.storyTime,
    title: w.slice.title,
    ...(w.slice.kind !== undefined ? { kind: w.slice.kind } : {}),
    ...(w.slice.summary !== undefined ? { summary: w.slice.summary } : {}),
    patches: [...w.patches],
    subjects: [...w.subjects],
  }));

  if (!relationshipChanges || relationshipChanges.length === 0) {
    return { mergedWrites, relationalWrites: mergedWrites };
  }

  const resolveId = buildCanonicalEntityResolver(mergedWrites, assetCards);
  const coveredPairs = new Set<string>();
  for (const w of mergedWrites) {
    for (const p of w.patches) {
      if (p.axis !== 'relational' || !p.path.startsWith('/relationship/')) continue;
      const rawTarget = p.path
        .slice('/relationship/'.length)
        .replace(/\/(?:emotionalOpenness|emotional_openness)$/, '')
        .trim();
      const fromId = resolveId(p.subjectId);
      const toId = resolveId(unescapeJsonPointerSegment(rawTarget));
      if (fromId && toId) coveredPairs.add([fromId, toId].sort().join('::'));
    }
  }

  const extraRelPatches: WriteWorldStateRequest['patches'] = [];
  for (const ch of relationshipChanges) {
    const from = resolveId(ch.from);
    const to = resolveId(ch.to);
    if (!from || !to || from === to) continue;
    const pairKey = [from, to].sort().join('::');
    if (coveredPairs.has(pairKey)) continue;
    coveredPairs.add(pairKey);
    const label = ch.changeSummary ? `${ch.relation}：${ch.changeSummary}` : ch.relation;
    extraRelPatches.push({
      subjectId: from,
      path: `/relationship/${escapeJsonPointerSegment(to)}`,
      op: 'replace',
      value: ch.emotionalOpenness
        ? { objective: label, emotionalOpenness: ch.emotionalOpenness }
        : label,
      axis: 'relational',
      summary: label,
    });
  }

  if (extraRelPatches.length === 0) {
    return { mergedWrites, relationalWrites: mergedWrites };
  }

  const relationalWrites: MergedWorldWrite[] =
    mergedWrites.length > 0
      ? [
          { ...mergedWrites[0]!, patches: [...mergedWrites[0]!.patches, ...extraRelPatches] },
          ...mergedWrites.slice(1),
        ]
      : [
          {
            sliceId: `${episodeId}:${storyTime}`,
            episodeId,
            storyTime,
            title,
            patches: extraRelPatches,
            subjects: [],
          },
        ];
  return { mergedWrites, relationalWrites };
}
