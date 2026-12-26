import {
  hasAdultPromiseMetaInText,
  isAdultOnlyAssetCard,
  resolveEffectivePromiseRatingScope,
  shouldExcludeChapterFromTrack,
  type AssetCard,
  type CardSchemaSpec,
  type PromiseMetaEntryInput,
} from '@closure/shared-contracts';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { buildProjectChapterTrackMap } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
  valueContainsAdultSignal,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { collectAdultProjectEpisodeIds } from './worldStateRepository';

const ADULT_ONLY_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export interface ProjectAdultIsolationScope {
  readonly adultCustomCategoryIds: ReadonlySet<string>;
  readonly adultCardIds: ReadonlySet<string>;
  readonly adultEpisodeIds: ReadonlySet<string>;
  readonly adultChapterIds: ReadonlySet<string>;
  readonly adultSceneIds: ReadonlySet<string>;
  readonly adultPromiseIds: ReadonlySet<string>;
  readonly adultPhaseIds: ReadonlySet<string>;
  readonly adultDecisionIds: ReadonlySet<string>;
  readonly allHiddenIds: ReadonlySet<string>;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const trimmedStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function collectStrs(...values: unknown[]): string[] {
  const out: string[] = [];
  for (const val of values) {
    if (typeof val === 'string') {
      const s = val.trim();
      if (s) out.push(s);
    } else if (Array.isArray(val)) {
      for (const item of val) if (typeof item === 'string' && item.trim()) out.push(item.trim());
    }
  }
  return out;
}

export function hasAdultPromiseMetaInValue(value: unknown, depth = 0): boolean {
  if (depth > 10 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    return hasAdultPromiseMetaInText(value) || hasAdultRestrictedTextContent(value);
  }
  if (Array.isArray(value)) return value.some((v) => hasAdultPromiseMetaInValue(v, depth + 1));
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return (
      resolveEffectivePromiseRatingScope(rec as PromiseMetaEntryInput) === 'adult_only' ||
      Object.values(rec).some((v) => hasAdultPromiseMetaInValue(v, depth + 1))
    );
  }
  return false;
}

function hasAdultPromiseSignal(
  rec: Record<string, unknown>,
  adultCustomCategoryIds: ReadonlySet<string>,
): boolean {
  return (
    resolveEffectivePromiseRatingScope(rec as PromiseMetaEntryInput) === 'adult_only' ||
    hasAdultPromiseMetaInValue(rec) ||
    isRestrictedJsonRecord(rec, ADULT_ONLY_OPTS) ||
    valueContainsAdultSignal(rec, adultCustomCategoryIds)
  );
}

/**
 * Single-source Fail-Closed hidden-adult scope collector in the `db/` layer,
 * shared by `foreshadowIndexer` and `creativeFieldDualTrackGuard`.
 */
export function collectProjectAdultIsolationScopeCore(
  projectDir: string,
  doc: Record<string, unknown> | null | undefined,
  extraAdultCustomCategoryIds?: ReadonlySet<string>,
): ProjectAdultIsolationScope {
  const adultCustomCategoryIds = new Set<string>(extraAdultCustomCategoryIds ?? []);
  const adultCardIds = new Set<string>();
  const adultEpisodeIds = new Set<string>();
  const adultChapterIds = new Set<string>();
  const adultSceneIds = new Set<string>();
  const adultPromiseIds = new Set<string>();
  const adultPhaseIds = new Set<string>();
  const adultDecisionIds = new Set<string>();

  let cardSchemaSpec: CardSchemaSpec | null = null;
  if (projectDir.trim()) {
    try {
      for (const epId of collectAdultProjectEpisodeIds(projectDir)) adultEpisodeIds.add(epId);
    } catch {
      /* fallback to document scan */
    }
    try {
      cardSchemaSpec = readCardSchemaOptionalSync(projectDir);
      for (const cat of cardSchemaSpec?.customCategories ?? []) {
        if (cat.adultOnly === true && cat.id.trim()) {
          adultCustomCategoryIds.add(cat.id.trim().toLowerCase());
        }
      }
    } catch {
      cardSchemaSpec = null;
    }
    try {
      for (const [chId, meta] of buildProjectChapterTrackMap(projectDir).entries()) {
        if (shouldExcludeChapterFromTrack(meta, 'all_ages')) adultChapterIds.add(chId);
      }
    } catch {
      /* ignore */
    }
  }

  if (doc && typeof doc === 'object') {
    for (const rawCard of Array.isArray(doc.asset_cards) ? doc.asset_cards : []) {
      const card = asRecord(rawCard) as (Partial<AssetCard> & Record<string, unknown>) | undefined;
      const id = card ? trimmedStr(card.id) : '';
      if (!card || !id) continue;
      if (
        isAdultOnlyAssetCard(card as AssetCard, cardSchemaSpec) ||
        isRestrictedJsonRecord(card, ADULT_ONLY_OPTS) ||
        valueContainsAdultSignal(card, adultCustomCategoryIds)
      ) {
        adultCardIds.add(id);
      }
    }
    const episodeIndexById = new Map<string, number>();
    for (const rawEp of Array.isArray(doc.episode_outlines) ? doc.episode_outlines : []) {
      const ep = asRecord(rawEp);
      const id = ep ? trimmedStr(ep.id) : '';
      if (!ep || !id) continue;
      if (typeof ep.index === 'number' && Number.isInteger(ep.index) && ep.index >= 0) {
        episodeIndexById.set(id, ep.index);
      }
      if (valueContainsAdultSignal(ep, adultCustomCategoryIds)) adultEpisodeIds.add(id);
    }
    const novel = asRecord(doc.novel);
    const adultEpisodeIndices = new Set<number>();
    const addChIdx = (ch: Record<string, unknown>) => {
      if (typeof ch.index === 'number' && Number.isInteger(ch.index) && ch.index >= 0) {
        adultEpisodeIndices.add(ch.index);
      } else if (
        typeof ch.sort_order === 'number' &&
        Number.isInteger(ch.sort_order) &&
        ch.sort_order >= 0
      ) {
        adultEpisodeIndices.add(ch.sort_order);
      }
    };
    for (const rawCh of Array.isArray(novel?.chapters) ? novel.chapters : []) {
      const ch = asRecord(rawCh);
      if (!ch) continue;
      const chId = trimmedStr(ch.id);
      const epRefs = collectStrs(ch.episodeRefs, ch.episode_ref);
      const isChAdult =
        (chId && adultChapterIds.has(chId)) || valueContainsAdultSignal(ch, adultCustomCategoryIds);
      if (isChAdult) {
        if (chId) adultChapterIds.add(chId);
        addChIdx(ch);
        for (const epId of epRefs) adultEpisodeIds.add(epId);
      } else if (epRefs.some((epId) => adultEpisodeIds.has(epId))) {
        if (chId) adultChapterIds.add(chId);
        addChIdx(ch);
      }
    }
    for (const [epId, idx] of episodeIndexById) {
      if (adultEpisodeIds.has(epId)) adultEpisodeIndices.add(idx);
    }
    const sceneGraph = asRecord(doc.scene_graph);
    for (const rawNode of Array.isArray(sceneGraph?.nodes) ? sceneGraph.nodes : []) {
      const node = asRecord(rawNode);
      const id = node ? trimmedStr(node.id) : '';
      if (!node || !id) continue;
      const cardRefs = collectStrs(
        node.assetRefs,
        node.characterIds,
        node.location_refs,
        node.locationIds,
      );
      const pl = asRecord(node.placement);
      const po = asRecord(node.presentationOrder);
      const spans = Array.isArray(node.presentationSpans)
        ? node.presentationSpans.flatMap((sp) => {
            const sr = asRecord(sp);
            return sr ? [sr.episodeId, sr.chapterId] : [sp];
          })
        : [];
      const epRefs = collectStrs(
        node.episodeId,
        spans,
        pl?.episodeId,
        pl?.episodeIds,
        pl?.chapterId,
        pl?.chapterIds,
      );
      if (
        (typeof po?.chapter === 'number' && adultEpisodeIndices.has(po.chapter)) ||
        epRefs.some((ep) => adultEpisodeIds.has(ep) || adultChapterIds.has(ep)) ||
        cardRefs.some((c) => adultCardIds.has(c)) ||
        valueContainsAdultSignal(node, adultCustomCategoryIds)
      ) {
        adultSceneIds.add(id);
      }
    }
    const promiseReg = asRecord(doc.promise_registry);
    const childEntries: Array<{ item: Record<string, unknown>; fallbackPromiseId?: string }> = [];
    for (const rawP of Array.isArray(promiseReg?.promises) ? promiseReg.promises : []) {
      const p = asRecord(rawP);
      const id = p ? trimmedStr(p.id) : '';
      if (!p || !id) continue;
      const pCardRefs = collectStrs(p.related_asset_ids, p.assetRefs, p.characterIds);
      const pEpRefs = collectStrs(
        p.deadlineEpisodeId,
        p.resolvedChapter,
        p.episodeId,
        p.sourceRefs,
      );
      if (
        hasAdultPromiseSignal(p, adultCustomCategoryIds) ||
        pCardRefs.some((c) => adultCardIds.has(c)) ||
        pEpRefs.some((ep) => adultEpisodeIds.has(ep) || adultChapterIds.has(ep))
      ) {
        adultPromiseIds.add(id);
      }
      if (Array.isArray(p.milestones)) {
        for (const rawMs of p.milestones) {
          const ms = asRecord(rawMs);
          if (ms) childEntries.push({ item: ms, fallbackPromiseId: id });
        }
      }
    }
    for (const key of ['beats', 'arrangements', 'occurrences', 'milestones'] as const) {
      for (const rawItem of Array.isArray(promiseReg?.[key])
        ? (promiseReg[key] as unknown[])
        : []) {
        const item = asRecord(rawItem);
        if (item) childEntries.push({ item });
      }
    }
    const childIdsByPromiseId = new Map<string, string[]>();
    for (const { item, fallbackPromiseId } of childEntries) {
      const itemId = trimmedStr(item.id);
      const parentIds = Array.from(new Set(collectStrs(item.promiseId, fallbackPromiseId)));
      for (const pid of parentIds) {
        if (!itemId) continue;
        const list = childIdsByPromiseId.get(pid) ?? [];
        list.push(itemId);
        childIdsByPromiseId.set(pid, list);
      }
      const gr = asRecord(item.groundingRef);
      const pl = asRecord(item.placement);
      const epRefs = collectStrs(
        item.episodeId,
        item.chapterId,
        item.sourceRef,
        item.sourceRefs,
        gr?.episodeId,
        gr?.chapterId,
        gr?.sourceRef,
        asRecord(gr?.sourceRef)?.sourceId,
        pl?.episodeId,
        pl?.episodeIds,
        pl?.chapterId,
        pl?.chapterIds,
      );
      const sceneRefs = collectStrs(item.sceneRef, item.sceneId, item.sceneIds);
      const cardRefs = collectStrs(
        item.assetRefs,
        item.characterIds,
        item.related_asset_ids,
        item.location_refs,
        item.locationIds,
      );
      if (
        (typeof item.chapterIndex === 'number' && adultEpisodeIndices.has(item.chapterIndex)) ||
        epRefs.some((ep) => adultEpisodeIds.has(ep) || adultChapterIds.has(ep)) ||
        sceneRefs.some((sc) => adultSceneIds.has(sc)) ||
        cardRefs.some((c) => adultCardIds.has(c)) ||
        hasAdultPromiseSignal(item, adultCustomCategoryIds)
      ) {
        for (const pid of parentIds) adultPromiseIds.add(pid);
        if (itemId) adultPromiseIds.add(itemId);
      }
    }
    for (const [pId, childIds] of childIdsByPromiseId) {
      if (adultPromiseIds.has(pId)) for (const cid of childIds) adultPromiseIds.add(cid);
    }
    const outline = asRecord(doc.outline_v2);
    const scanUnits = (units: unknown) => {
      for (const rawUnit of Array.isArray(units) ? units : []) {
        const unit = asRecord(rawUnit);
        const uid = unit ? trimmedStr(unit.id) : '';
        if (uid && unit && valueContainsAdultSignal(unit, adultCustomCategoryIds)) {
          adultPhaseIds.add(uid);
        }
      }
    };
    for (const rawPhase of Array.isArray(outline?.phases) ? outline.phases : []) {
      const phase = asRecord(rawPhase);
      if (!phase) continue;
      const { story_units: rawUnits, ...phaseOwnFields } = phase;
      const id = trimmedStr(phase.id);
      if (id && valueContainsAdultSignal(phaseOwnFields, adultCustomCategoryIds)) {
        adultPhaseIds.add(id);
      }
      scanUnits(rawUnits);
    }
    scanUnits(outline?.story_units);
    for (const rawDec of Array.isArray(novel?.story_decisions) ? novel.story_decisions : []) {
      const dec = asRecord(rawDec);
      const id = dec ? trimmedStr(dec.id) : '';
      if (id && dec && valueContainsAdultSignal(dec, adultCustomCategoryIds)) {
        adultDecisionIds.add(id);
      }
    }
  }

  return {
    adultCustomCategoryIds,
    adultCardIds,
    adultEpisodeIds,
    adultChapterIds,
    adultSceneIds,
    adultPromiseIds,
    adultPhaseIds,
    adultDecisionIds,
    allHiddenIds: new Set<string>([
      ...adultCardIds,
      ...adultEpisodeIds,
      ...adultChapterIds,
      ...adultSceneIds,
      ...adultPromiseIds,
      ...adultPhaseIds,
      ...adultDecisionIds,
    ]),
  };
}
