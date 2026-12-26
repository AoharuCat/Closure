/**
 * Single-source Fail-Closed dual-track write guard & hidden-adult scope collector
 * shared across creative-field tool handlers.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  isAdultOnlyAssetCard,
  shouldExcludeChapterFromTrack,
  type AssetCard,
  type CardSchemaSpec,
} from '@closure/shared-contracts';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import {
  buildProjectChapterTrackMap,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
  valueContainsAdultSignal,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
export { valueContainsAdultSignal };

const ADULT_RESTRICTED_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const PROMISE_LEDGER_META_OPEN_RE = /<!--\s*closure-foreshadow-meta/gi;
const PROMISE_LEDGER_META_RE =
  /<!--\s*closure-foreshadow-meta(?:\s*:\s*|\s+)(\{[\s\S]*?\})\s*-->/gi;

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}
const trimmedStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function collectStrings(...values: unknown[]): string[] {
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

function isAdultRatingScopeField(rec: Record<string, unknown>): boolean {
  for (const raw of [rec.ratingScope, rec.rating_scope]) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string' || raw.trim().toLowerCase() !== 'general') return true;
  }
  return false;
}

function hasAdultPromiseMetaComment(text: unknown): boolean {
  if (typeof text !== 'string' || !text.toLowerCase().includes('closure-foreshadow-meta'))
    return false;
  const totalOpenings = (text.match(PROMISE_LEDGER_META_OPEN_RE) ?? []).length;
  PROMISE_LEDGER_META_RE.lastIndex = 0;
  let parsedCount = 0;
  let match: RegExpExecArray | null;
  while ((match = PROMISE_LEDGER_META_RE.exec(text)) !== null) {
    const rawJson = match[1];
    if (!rawJson) return true;
    try {
      const rec = asRecord(JSON.parse(rawJson));
      if (
        !rec ||
        isAdultRatingScopeField(rec) ||
        isRestrictedJsonRecord(rec, ADULT_RESTRICTED_OPTS)
      )
        return true;
      parsedCount += 1;
    } catch {
      return true;
    }
  }
  return (
    (totalOpenings > 0 && parsedCount !== totalOpenings) || hasAdultRestrictedTextContent(text)
  );
}

function hasAdultPromiseRecordSignal(
  rec: Record<string, unknown>,
  adultCustomCategoryIds: ReadonlySet<string>,
): boolean {
  return (
    isAdultRatingScopeField(rec) ||
    hasAdultPromiseMetaInValue(rec) ||
    isRestrictedJsonRecord(rec, ADULT_RESTRICTED_OPTS) ||
    valueContainsAdultSignal(rec, adultCustomCategoryIds)
  );
}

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

export function resolveCreativeFieldAllowAdult(
  projectDir: string,
  readContext?: unknown,
  extra?: { targetChapterId?: string; targetEpisodeId?: string },
): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (isShowcaseSandboxTarget({ projectDir })) return false;
  try {
    return resolveProjectEffectiveRatingTrack(projectDir, {
      ...(readContext !== undefined ? { readContext } : {}),
      ...(extra?.targetChapterId ? { targetChapterId: extra.targetChapterId } : {}),
      ...(extra?.targetEpisodeId ? { targetEpisodeId: extra.targetEpisodeId } : {}),
    }).allowAdult;
  } catch {
    return false;
  }
}

export function collectAdultCustomCategoryIds(projectDir: string): Set<string> {
  const out = new Set<string>();
  const candidates = [
    path.resolve(projectDir, CARD_SCHEMA_RELATIVE_PATH),
    path.resolve(projectDir, 'settings', 'card-schema.yaml'),
  ];
  for (const schemaPath of candidates) {
    if (!existsSync(schemaPath)) continue;
    try {
      const parsed = yaml.parse(readFileSync(schemaPath, 'utf8').replace(/^\uFEFF/, '')) as Record<
        string,
        unknown
      > | null;
      for (const rawCat of Array.isArray(parsed?.customCategories) ? parsed.customCategories : []) {
        const cat = asRecord(rawCat);
        const id = cat?.adultOnly === true ? trimmedStr(cat.id) : '';
        if (id) out.add(id.toLowerCase());
      }
    } catch {
      // ignore malformed schema file
    }
  }
  return out;
}

export function collectProjectAdultIsolationScope(
  projectDir: string,
  doc: Record<string, unknown> | null | undefined,
): ProjectAdultIsolationScope {
  const adultCustomCategoryIds = collectAdultCustomCategoryIds(projectDir);
  const adultCardIds = new Set<string>();
  const adultEpisodeIds = new Set<string>();
  const adultChapterIds = new Set<string>();
  const adultSceneIds = new Set<string>();
  const adultPromiseIds = new Set<string>();
  const adultPhaseIds = new Set<string>();
  const adultDecisionIds = new Set<string>();

  try {
    const epIdsFromTrack = collectAdultProjectEpisodeIds(projectDir);
    for (const epId of epIdsFromTrack) adultEpisodeIds.add(epId);
  } catch {
    // fallback to document scan below
  }

  let cardSchemaSpec: CardSchemaSpec | null = null;
  try {
    cardSchemaSpec = readCardSchemaOptionalSync(projectDir);
  } catch {
    cardSchemaSpec = null;
  }

  try {
    const chapterMap = buildProjectChapterTrackMap(projectDir);
    for (const [chId, meta] of chapterMap.entries()) {
      if (shouldExcludeChapterFromTrack(meta, 'all_ages')) {
        adultChapterIds.add(chId);
      }
    }
  } catch {
    // ignore
  }

  if (doc && typeof doc === 'object') {
    for (const rawCard of Array.isArray(doc.asset_cards) ? doc.asset_cards : []) {
      const card = asRecord(rawCard) as (Partial<AssetCard> & Record<string, unknown>) | undefined;
      const id = card ? trimmedStr(card.id) : '';
      if (!card || !id) continue;
      if (
        isAdultOnlyAssetCard(card as AssetCard, cardSchemaSpec) ||
        isRestrictedJsonRecord(card, ADULT_RESTRICTED_OPTS) ||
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
    for (const rawCh of Array.isArray(novel?.chapters) ? novel.chapters : []) {
      const ch = asRecord(rawCh);
      if (!ch) continue;
      const chId = trimmedStr(ch.id);
      const epRefs = collectStrings(ch.episodeRefs);
      const isChAdult =
        (chId && adultChapterIds.has(chId)) || valueContainsAdultSignal(ch, adultCustomCategoryIds);
      if (isChAdult) {
        if (chId) adultChapterIds.add(chId);
        if (typeof ch.index === 'number' && Number.isInteger(ch.index) && ch.index >= 0) {
          adultEpisodeIndices.add(ch.index);
        }
        for (const epId of epRefs) adultEpisodeIds.add(epId);
      } else if (chId && epRefs.some((epId) => adultEpisodeIds.has(epId))) {
        adultChapterIds.add(chId);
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
      const cardRefs = collectStrings(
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
      const epRefs = collectStrings(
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
      const pCardRefs = collectStrings(p.related_asset_ids, p.assetRefs, p.characterIds);
      const pEpRefs = collectStrings(
        p.deadlineEpisodeId,
        p.resolvedChapter,
        p.episodeId,
        p.sourceRefs,
      );
      if (
        hasAdultPromiseRecordSignal(p, adultCustomCategoryIds) ||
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
      const parentIds = Array.from(new Set(collectStrings(item.promiseId, fallbackPromiseId)));
      for (const pid of parentIds) {
        if (!itemId) continue;
        const list = childIdsByPromiseId.get(pid) ?? [];
        list.push(itemId);
        childIdsByPromiseId.set(pid, list);
      }
      const gr = asRecord(item.groundingRef);
      const pl = asRecord(item.placement);
      const epRefs = collectStrings(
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
      const sceneRefs = collectStrings(item.sceneRef, item.sceneId, item.sceneIds);
      const cardRefs = collectStrings(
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
        hasAdultPromiseRecordSignal(item, adultCustomCategoryIds)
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
        if (uid && unit && valueContainsAdultSignal(unit, adultCustomCategoryIds))
          adultPhaseIds.add(uid);
      }
    };
    for (const rawPhase of Array.isArray(outline?.phases) ? outline.phases : []) {
      const phase = asRecord(rawPhase);
      if (!phase) continue;
      const { story_units: rawUnits, ...phaseOwnFields } = phase;
      const id = trimmedStr(phase.id);
      if (id && valueContainsAdultSignal(phaseOwnFields, adultCustomCategoryIds))
        adultPhaseIds.add(id);
      scanUnits(rawUnits);
    }
    scanUnits(outline?.story_units);

    for (const rawDec of Array.isArray(novel?.story_decisions) ? novel.story_decisions : []) {
      const dec = asRecord(rawDec);
      const id = dec ? trimmedStr(dec.id) : '';
      if (id && dec && valueContainsAdultSignal(dec, adultCustomCategoryIds))
        adultDecisionIds.add(id);
    }
  }

  const allHiddenIds = new Set<string>([
    ...adultCardIds,
    ...adultEpisodeIds,
    ...adultChapterIds,
    ...adultSceneIds,
    ...adultPromiseIds,
    ...adultPhaseIds,
    ...adultDecisionIds,
  ]);
  return {
    adultCustomCategoryIds,
    adultCardIds,
    adultEpisodeIds,
    adultChapterIds,
    adultSceneIds,
    adultPromiseIds,
    adultPhaseIds,
    adultDecisionIds,
    allHiddenIds,
  };
}

function hasAdultPromiseMetaInValue(value: unknown, depth = 0): boolean {
  if (depth > 10 || value === null || value === undefined) return false;
  if (typeof value === 'string') return hasAdultPromiseMetaComment(value);
  if (Array.isArray(value)) return value.some((v) => hasAdultPromiseMetaInValue(v, depth + 1));
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return (
      isAdultRatingScopeField(rec) ||
      Object.values(rec).some((v) => hasAdultPromiseMetaInValue(v, depth + 1))
    );
  }
  return false;
}

function collectReferencedStrings(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 10 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const s = value.trim();
    if (s) out.add(s);
  } else if (Array.isArray(value)) {
    for (const item of value) collectReferencedStrings(item, out, depth + 1);
  } else if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>))
      collectReferencedStrings(v, out, depth + 1);
  }
}

export interface CreativeFieldWriteGuardResult {
  readonly allowed: boolean;
  readonly allowAdult: boolean;
  readonly scope: ProjectAdultIsolationScope;
  readonly reason?: string;
  readonly message?: string;
}

/** Fail-Closed dual-track write guard: passes when allowAdult; rejects adult signals/hidden refs otherwise. */
export function checkCreativeFieldWriteAllowedForTrack(input: {
  projectDir: string;
  doc: Record<string, unknown> | null | undefined;
  payload: unknown;
  readContext?: unknown;
  targetIds?: readonly (string | undefined | null)[];
  allowAdultOverride?: boolean;
  checkPayloadReferencedIds?: boolean;
  fieldLabel?: string;
}): CreativeFieldWriteGuardResult {
  const allowAdult =
    typeof input.allowAdultOverride === 'boolean'
      ? input.allowAdultOverride
      : resolveCreativeFieldAllowAdult(input.projectDir, input.readContext);
  const scope = collectProjectAdultIsolationScope(input.projectDir, input.doc);
  if (allowAdult) return { allowed: true, allowAdult: true, scope };

  const reject = (detail: string): CreativeFieldWriteGuardResult => ({
    allowed: false,
    allowAdult: false,
    scope,
    reason: 'dual-track-isolated',
    message: `${input.fieldLabel ?? '设定写入'}被双轨安全策略拒绝：${detail}`,
  });

  if (
    valueContainsAdultSignal(input.payload, scope.adultCustomCategoryIds) ||
    hasAdultPromiseMetaInValue(input.payload)
  ) {
    return reject('当前处于全龄/公开轨，禁止写入成人向/R18受限标记或内容。');
  }
  for (const rawId of input.targetIds ?? []) {
    const id = trimmedStr(rawId);
    if (id && scope.allHiddenIds.has(id)) return reject('目标条目不在当前全龄/公开轨可见范围内。');
  }
  if (input.checkPayloadReferencedIds !== false && scope.allHiddenIds.size > 0) {
    const refs = new Set<string>();
    collectReferencedStrings(input.payload, refs);
    for (const ref of refs) {
      if (scope.allHiddenIds.has(ref)) return reject('包含当前全龄/公开轨不可见的受限目标引用。');
    }
  }
  return { allowed: true, allowAdult: false, scope };
}
