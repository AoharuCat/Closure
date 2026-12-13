/**
 * Single-source Fail-Closed dual-track write guard & hidden-adult scope collector
 * shared across creative-field tool handlers (`outlineHandlers`, `episodeOutlinesHandlers`,
 * `sceneGraphHandlers`, `promiseLedgerHandlers`, `storyDecisionHandlers`,
 * `genreContractHandlers`, `creativeBriefHandlers`, `curveHandlers`, `infoReleaseHandlers`,
 * `arcLedgerHandlers`, `storySyncHandlers`, `deepInquiryHandlers`, `worldStateHandlers`,
 * and `projectHandlers`).
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  detectConservativeRatingScope,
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
} from '../showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from './cardSchemaAndGraphHandlers';
import { hasAdultRestrictedTextContent, isRestrictedJsonRecord } from './restrictedBlockSanitizer';

const ADULT_RESTRICTED_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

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
      const cats = Array.isArray(parsed?.customCategories) ? parsed.customCategories : [];
      for (const cat of cats) {
        if (cat && typeof cat === 'object' && (cat as Record<string, unknown>).adultOnly === true) {
          const id =
            typeof (cat as Record<string, unknown>).id === 'string'
              ? ((cat as Record<string, unknown>).id as string)
              : '';
          if (id.trim()) out.add(id.trim().toLowerCase());
        }
      }
    } catch {
      // ignore malformed schema file
    }
  }
  return out;
}

export function valueContainsAdultSignal(
  value: unknown,
  adultCustomCategoryIds?: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > 10 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (!value.trim()) return false;
    return (
      hasAdultRestrictedTextContent(value) ||
      detectConservativeRatingScope({ text: value }) === 'adult_only'
    );
  }
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsAdultSignal(item, adultCustomCategoryIds, depth + 1));
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, ADULT_RESTRICTED_OPTS)) return true;
    const cat =
      typeof rec.customCategory === 'string'
        ? rec.customCategory.trim().toLowerCase()
        : typeof rec.custom_category === 'string'
          ? rec.custom_category.trim().toLowerCase()
          : '';
    if (cat && adultCustomCategoryIds?.has(cat)) return true;
    for (const v of Object.values(rec)) {
      if (valueContainsAdultSignal(v, adultCustomCategoryIds, depth + 1)) return true;
    }
  }
  return false;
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
    const cards = Array.isArray(doc.asset_cards) ? doc.asset_cards : [];
    for (const rawCard of cards) {
      if (!rawCard || typeof rawCard !== 'object') continue;
      const card = rawCard as Partial<AssetCard> & Record<string, unknown>;
      const id = typeof card.id === 'string' ? card.id.trim() : '';
      if (!id) continue;
      if (
        isAdultOnlyAssetCard(card as AssetCard, cardSchemaSpec) ||
        isRestrictedJsonRecord(card, ADULT_RESTRICTED_OPTS) ||
        valueContainsAdultSignal(card, adultCustomCategoryIds)
      ) {
        adultCardIds.add(id);
      }
    }

    const episodes = Array.isArray(doc.episode_outlines) ? doc.episode_outlines : [];
    for (const rawEp of episodes) {
      if (!rawEp || typeof rawEp !== 'object') continue;
      const ep = rawEp as Record<string, unknown>;
      const id = typeof ep.id === 'string' ? ep.id.trim() : '';
      if (!id) continue;
      if (valueContainsAdultSignal(ep, adultCustomCategoryIds)) {
        adultEpisodeIds.add(id);
      }
    }

    const novel =
      doc.novel && typeof doc.novel === 'object'
        ? (doc.novel as Record<string, unknown>)
        : undefined;
    const chapters = Array.isArray(novel?.chapters) ? novel.chapters : [];
    for (const rawCh of chapters) {
      if (!rawCh || typeof rawCh !== 'object') continue;
      const ch = rawCh as Record<string, unknown>;
      const chId = typeof ch.id === 'string' ? ch.id.trim() : '';
      const epRefs = Array.isArray(ch.episodeRefs)
        ? ch.episodeRefs.filter((r): r is string => typeof r === 'string')
        : [];
      const isChAdult =
        (chId && adultChapterIds.has(chId)) || valueContainsAdultSignal(ch, adultCustomCategoryIds);
      if (isChAdult) {
        if (chId) adultChapterIds.add(chId);
        for (const epId of epRefs) adultEpisodeIds.add(epId);
      } else if (chId && epRefs.some((epId) => adultEpisodeIds.has(epId))) {
        adultChapterIds.add(chId);
      }
    }

    const sceneGraph =
      doc.scene_graph && typeof doc.scene_graph === 'object'
        ? (doc.scene_graph as Record<string, unknown>)
        : undefined;
    const nodes = Array.isArray(sceneGraph?.nodes) ? sceneGraph.nodes : [];
    for (const rawNode of nodes) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const node = rawNode as Record<string, unknown>;
      const id = typeof node.id === 'string' ? node.id.trim() : '';
      if (!id) continue;
      const epId = typeof node.episodeId === 'string' ? node.episodeId.trim() : '';
      const charIds = Array.isArray(node.characterIds)
        ? node.characterIds.filter((c): c is string => typeof c === 'string')
        : [];
      if (
        (epId && adultEpisodeIds.has(epId)) ||
        charIds.some((c) => adultCardIds.has(c)) ||
        valueContainsAdultSignal(node, adultCustomCategoryIds)
      ) {
        adultSceneIds.add(id);
      }
    }

    const promiseReg =
      doc.promise_registry && typeof doc.promise_registry === 'object'
        ? (doc.promise_registry as Record<string, unknown>)
        : undefined;
    const promises = Array.isArray(promiseReg?.promises) ? promiseReg.promises : [];
    const beats = Array.isArray(promiseReg?.beats) ? promiseReg.beats : [];
    for (const rawP of promises) {
      if (!rawP || typeof rawP !== 'object') continue;
      const p = rawP as Record<string, unknown>;
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      if (!id) continue;
      if (valueContainsAdultSignal(p, adultCustomCategoryIds)) {
        adultPromiseIds.add(id);
      }
    }
    for (const rawBeat of beats) {
      if (!rawBeat || typeof rawBeat !== 'object') continue;
      const beat = rawBeat as Record<string, unknown>;
      const pId = typeof beat.promiseId === 'string' ? beat.promiseId.trim() : '';
      const epId = typeof beat.episodeId === 'string' ? beat.episodeId.trim() : '';
      const sceneRef = typeof beat.sceneRef === 'string' ? beat.sceneRef.trim() : '';
      if (
        pId &&
        ((epId && adultEpisodeIds.has(epId)) ||
          (sceneRef && adultSceneIds.has(sceneRef)) ||
          valueContainsAdultSignal(beat, adultCustomCategoryIds))
      ) {
        adultPromiseIds.add(pId);
      }
    }

    const outline =
      doc.outline_v2 && typeof doc.outline_v2 === 'object'
        ? (doc.outline_v2 as Record<string, unknown>)
        : undefined;
    const phases = Array.isArray(outline?.phases) ? outline.phases : [];
    for (const rawPhase of phases) {
      if (!rawPhase || typeof rawPhase !== 'object') continue;
      const phase = rawPhase as Record<string, unknown>;
      const id = typeof phase.id === 'string' ? phase.id.trim() : '';
      const { story_units: rawUnits, ...phaseOwnFields } = phase;
      if (id && valueContainsAdultSignal(phaseOwnFields, adultCustomCategoryIds)) {
        adultPhaseIds.add(id);
      }
      if (Array.isArray(rawUnits)) {
        for (const rawUnit of rawUnits) {
          if (!rawUnit || typeof rawUnit !== 'object') continue;
          const unit = rawUnit as Record<string, unknown>;
          const uid = typeof unit.id === 'string' ? unit.id.trim() : '';
          if (uid && valueContainsAdultSignal(unit, adultCustomCategoryIds)) {
            adultPhaseIds.add(uid);
          }
        }
      }
    }
    const topUnits = Array.isArray(outline?.story_units) ? outline.story_units : [];
    for (const rawUnit of topUnits) {
      if (!rawUnit || typeof rawUnit !== 'object') continue;
      const unit = rawUnit as Record<string, unknown>;
      const uid = typeof unit.id === 'string' ? unit.id.trim() : '';
      if (uid && valueContainsAdultSignal(unit, adultCustomCategoryIds)) {
        adultPhaseIds.add(uid);
      }
    }

    const decisions = Array.isArray(novel?.story_decisions) ? novel.story_decisions : [];
    for (const rawDec of decisions) {
      if (!rawDec || typeof rawDec !== 'object') continue;
      const dec = rawDec as Record<string, unknown>;
      const id = typeof dec.id === 'string' ? dec.id.trim() : '';
      if (!id) continue;
      if (valueContainsAdultSignal(dec, adultCustomCategoryIds)) {
        adultDecisionIds.add(id);
      }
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

function collectReferencedStrings(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 10 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectReferencedStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectReferencedStrings(v, out, depth + 1);
    }
  }
}

export interface CreativeFieldWriteGuardResult {
  readonly allowed: boolean;
  readonly allowAdult: boolean;
  readonly scope: ProjectAdultIsolationScope;
  readonly reason?: string;
  readonly message?: string;
}

/**
 * Fail-Closed dual-track write guard for all creative fields and structured domain payloads.
 * - When `allowAdult === true`: passes through.
 * - When `allowAdult === false`:
 *   1. Rejects any payload containing adult-only markers, R18 tags/text, or adult customCategory;
 *   2. Rejects any explicit target ID or referenced ID matching hidden adult cards/episodes/chapters/scenes/promises/phases/decisions
 *      with a generic non-oracle error message (never echoes hidden adult names).
 */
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
  if (allowAdult) {
    return { allowed: true, allowAdult: true, scope };
  }

  if (valueContainsAdultSignal(input.payload, scope.adultCustomCategoryIds)) {
    return {
      allowed: false,
      allowAdult: false,
      scope,
      reason: 'dual-track-isolated',
      message: `${input.fieldLabel ?? '设定写入'}被双轨安全策略拒绝：当前处于全龄/公开轨，禁止写入成人向/R18受限标记或内容。`,
    };
  }

  if (input.targetIds) {
    for (const rawId of input.targetIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (id && scope.allHiddenIds.has(id)) {
        return {
          allowed: false,
          allowAdult: false,
          scope,
          reason: 'dual-track-isolated',
          message: `${input.fieldLabel ?? '设定写入'}被双轨安全策略拒绝：目标条目不在当前全龄/公开轨可见范围内。`,
        };
      }
    }
  }

  if (input.checkPayloadReferencedIds !== false && scope.allHiddenIds.size > 0) {
    const refs = new Set<string>();
    collectReferencedStrings(input.payload, refs);
    for (const ref of refs) {
      if (scope.allHiddenIds.has(ref)) {
        return {
          allowed: false,
          allowAdult: false,
          scope,
          reason: 'dual-track-isolated',
          message: `${input.fieldLabel ?? '设定写入'}被双轨安全策略拒绝：包含当前全龄/公开轨不可见的受限目标引用。`,
        };
      }
    }
  }

  return { allowed: true, allowAdult: false, scope };
}
