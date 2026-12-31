import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
/** story_sync_apply tool handler: dual-landing prose-to-setting applier with safety gates. */
import {
  applyAssetCardActionsWithGuard,
  applyGrowthCurveActions,
  assertScenePlanStateUnchanged,
  assetCardsSchema,
  creativeFieldKeys,
  creativeBriefSchema,
  emotionCurveSchema,
  growthCurveFieldSchema,
  growthCurveSchema,
  infoReleaseMapSchema,
  isAdultOnlyAssetCard,
  outlineV2Schema,
  pacingCurveSchema,
  relationshipGraphSchema,
  sceneGraphSchema,
  worldSettingSchema,
  type AssetCard,
  type CardSchemaSpec,
  type CreativeFieldKey,
  type FieldPatchEntry,
  type GrowthCurve,
  type GrowthCurveAction,
  type NameAuditCardSummary,
  type NameAuditWarning,
} from '@closure/shared-contracts';
import { auditCandidateCharacterName } from '@closure/shared-contracts/agent-tools';
import { storySyncApplyRequestSchema } from '@closure/shared-contracts/server';
import { getLogger } from '@closure/shell-core/logger';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  resolveCanonMemoryPolicyForTarget,
  resolveSessionTrackScope,
  sanitizeValueForFactsOnlyCanon,
} from '../dualTrackShellHelpers';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { scheduleBestEffortSdkNwmPostWriteRefresh } from '../../graphRag/applicationProduction';
import {
  collectProjectAdultIsolationScope,
  valueContainsAdultSignal,
  type ProjectAdultIsolationScope,
} from './creativeFieldDualTrackGuard';
import { effectApplied } from './effectEvidence';
import { isRestrictedJsonRecord } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  collectRawYamlHiddenAdultCardIds,
  isAdultCardOrPayload,
  isExistingAdultCard,
} from './storySyncDualTrackHelpers';
import { applyStorySyncSettingMdPatches } from './settingMdSurgicalGuardBridge';
import {
  getRecordedStorySyncProjectDocBaseline,
  prepareSettingMdPatchesWithAuthorPreserve,
  preserveCardPatchWithBaseline,
  preserveFieldObjectWithBaseline,
} from './storySyncAuthorPreserve';
import { hasStorySyncWatermarkBlocker } from './storySyncSurgicalBridge';
import type { ToolHandler } from './types';

export { hasStorySyncWatermarkBlocker };
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeChapterSourceTargetIdentity,
  nativeChapterSourceMutationSchema,
  observeNativeChapterCreativeSource,
  readNativeChapterProjectDocumentWithSha,
  type NativeChapterSourceTarget,
} from '../../runtime/nativeChapterSourceReceipt';

const DUAL_TRACK_SKIP_REASON =
  '[dual-track-adult-write-denied] 当前全龄/公开轨道禁止修改或写入受限资产卡内容';

export interface StorySyncTrackOptions {
  allowAdult?: boolean;
  cardSchema?: CardSchemaSpec | null;
  hiddenAdultCardIds?: ReadonlySet<string>;
  adultScope?: ProjectAdultIsolationScope;
  baselineDoc?: Record<string, unknown> | null;
}

function payloadReferencesHiddenId(
  value: unknown,
  hiddenIds: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (!hiddenIds.size || depth > 10 || value == null) return false;
  if (typeof value === 'string') return hiddenIds.has(value.trim());
  if (Array.isArray(value))
    return value.some((i) => payloadReferencesHiddenId(i, hiddenIds, depth + 1));
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) =>
      payloadReferencesHiddenId(v, hiddenIds, depth + 1),
    );
  }
  return false;
}

function preserveHiddenAdultArrayEntriesInSync(
  field: CreativeFieldKey,
  current: Record<string, unknown> | undefined,
  merged: Record<string, unknown>,
  hiddenIds: ReadonlySet<string>,
  adultCustomCategoryIds: ReadonlySet<string>,
): Record<string, unknown> {
  if (!current) return merged;
  const isAdultItem = (item: unknown): boolean => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, { stripAuthorOnly: false, stripAdultOnly: true })) return true;
    if (valueContainsAdultSignal(rec, adultCustomCategoryIds)) return true;
    for (const key of ['id', 'refId', 'assetCardId', 'episodeId', 'from', 'to', 'sceneRef']) {
      const v = rec[key];
      if (typeof v === 'string' && hiddenIds.has(v.trim())) return true;
    }
    if (Array.isArray(rec.characters)) {
      for (const ch of rec.characters) {
        if (ch && typeof ch === 'object') {
          const cid = (ch as { characterId?: unknown }).characterId;
          if (typeof cid === 'string' && hiddenIds.has(cid.trim())) return true;
        }
      }
    }
    return false;
  };
  const mergePreserveKey = (
    source: Record<string, unknown>,
    target: Record<string, unknown>,
    key: string,
    idField: 'id' | 'label' | 'refId' = 'id',
  ): void => {
    const curArr = source[key];
    const nextArr = target[key];
    if (!Array.isArray(curArr) || !Array.isArray(nextArr)) return;
    const hiddenItems = curArr.filter(isAdultItem);
    if (hiddenItems.length === 0) return;
    const nextIds = new Set(
      nextArr
        .map((x) =>
          x && typeof x === 'object' ? (x as Record<string, unknown>)[idField] : undefined,
        )
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0),
    );
    const preserved = hiddenItems.filter((item) => {
      const id = (item as Record<string, unknown>)[idField];
      return typeof id !== 'string' || !nextIds.has(id);
    });
    if (preserved.length > 0) target[key] = [...nextArr, ...preserved];
  };
  const next = { ...merged };
  if (field === 'outline') {
    if (Array.isArray(current.phases) && Array.isArray(next.phases)) {
      const byId = new Map<string, Record<string, unknown>>(
        current.phases
          .filter((p): p is Record<string, unknown> => isPlainObject(p) && typeof p.id === 'string')
          .map((p) => [String(p.id).trim(), p]),
      );
      next.phases = next.phases.map((rawPhase) => {
        if (!isPlainObject(rawPhase) || typeof rawPhase.id !== 'string') return rawPhase;
        const existingPhase = byId.get(rawPhase.id.trim());
        if (!existingPhase || !Array.isArray(existingPhase.story_units)) return rawPhase;
        const clonedPhase: Record<string, unknown> = {
          ...rawPhase,
          story_units: Array.isArray(rawPhase.story_units) ? [...rawPhase.story_units] : [],
        };
        mergePreserveKey(existingPhase, clonedPhase, 'story_units', 'id');
        return clonedPhase;
      });
    }
    mergePreserveKey(current, next, 'phases', 'id');
    mergePreserveKey(current, next, 'story_units', 'id');
    mergePreserveKey(current, next, 'major_turning_points', 'label');
  } else if (field === 'emotion_curve' || field === 'pacing_curve') {
    mergePreserveKey(current, next, 'points', 'refId');
  } else if (field === 'info_release_map') {
    mergePreserveKey(current, next, 'entries', 'id');
  } else if (field === 'scene_graph') {
    mergePreserveKey(current, next, 'nodes', 'id');
    mergePreserveKey(current, next, 'edges', 'id');
    mergePreserveKey(current, next, 'lines', 'id');
  } else if (field === 'relationship_graph') {
    const hiddenNodeIds = new Set<string>(hiddenIds);
    if (Array.isArray(current.nodes)) {
      for (const n of current.nodes) {
        if (
          isAdultItem(n) &&
          n &&
          typeof n === 'object' &&
          typeof (n as { id?: unknown }).id === 'string'
        ) {
          hiddenNodeIds.add(String((n as { id: string }).id));
        }
      }
    }
    mergePreserveKey(current, next, 'nodes', 'id');
    if (Array.isArray(current.edges) && Array.isArray(next.edges)) {
      const hiddenEdges = current.edges.filter((e) => {
        if (isAdultItem(e)) return true;
        if (e && typeof e === 'object') {
          const rec = e as Record<string, unknown>;
          return (
            (typeof rec.from === 'string' && hiddenNodeIds.has(rec.from)) ||
            (typeof rec.to === 'string' && hiddenNodeIds.has(rec.to))
          );
        }
        return false;
      });
      if (hiddenEdges.length > 0) {
        const nextEdgeIds = new Set(
          next.edges
            .map((e) => (e && typeof e === 'object' ? (e as { id?: unknown }).id : undefined))
            .filter((v): v is string => typeof v === 'string'),
        );
        const preservedEdges = hiddenEdges.filter((e) => {
          const id = (e as { id?: unknown })?.id;
          return typeof id !== 'string' || !nextEdgeIds.has(id);
        });
        if (preservedEdges.length > 0) next.edges = [...next.edges, ...preservedEdges];
      }
    }
  }
  return next;
}

export const STORY_SYNC_PATCH_CAP = 8;

const CREATIVE_SET = new Set<string>(creativeFieldKeys);

function isCreativeField(field: string): field is CreativeFieldKey {
  return CREATIVE_SET.has(field);
}

export type CreativeFieldPatch = Omit<FieldPatchEntry, 'field'> & { field: CreativeFieldKey };

export interface StorySyncEnvelope {
  type: 'field_patch';
  field: CreativeFieldKey;
  action: 'set';
  data: unknown;
  fieldVersion: number;
  note?: string;
}

export type StorySyncSkip = { field: string; reason: string };

export interface StorySyncNamingWarningEntry extends NameAuditWarning {
  cardId: string;
  cardName: string;
}

function isHiddenAdultCardForNaming(
  card: AssetCard,
  allowAdult: boolean,
  cardSchema: CardSchemaSpec | null,
  hiddenAdultCardIds?: ReadonlySet<string>,
): boolean {
  if (allowAdult) return false;
  if (hiddenAdultCardIds?.has(card.id)) return true;
  return isExistingAdultCard(card as unknown as Record<string, unknown>, cardSchema);
}

function toStorySyncCharacterNameAuditSummary(card: AssetCard): NameAuditCardSummary {
  if (card.type !== 'character') return { id: card.id, name: card.name };
  const aliasSet = new Set<string>();
  const pushAlias = (raw: unknown): void => {
    const t = typeof raw === 'string' ? raw.trim() : '';
    if (t && t !== card.name.trim()) aliasSet.add(t);
  };
  for (const a of card.basics?.aliases ?? []) pushAlias(a);
  const idAliases = (card as unknown as { identity?: { aliases?: unknown } }).identity?.aliases;
  if (Array.isArray(idAliases)) for (const a of idAliases) pushAlias(a);
  for (const m of card.masqueradeIdentities ?? []) {
    if (m && typeof m === 'object') {
      pushAlias((m as { name?: unknown }).name);
      pushAlias((m as { alias?: unknown }).alias);
    }
  }
  const aliases = [...aliasSet];
  const deprecatedNames = (card.namingProfile?.deprecatedNames ?? [])
    .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    .map((d) => d.trim());
  const tier = card.namingProfile?.tier ?? card.characterTier;
  const etymology = card.namingProfile?.etymology;
  return {
    id: card.id,
    name: card.name,
    ...(aliases.length ? { aliases } : {}),
    ...(deprecatedNames.length ? { deprecatedNames } : {}),
    ...(tier ? { tier } : {}),
    ...(etymology ? { etymology } : {}),
  };
}

function formatStorySyncNamingWarnings(warnings: readonly StorySyncNamingWarningEntry[]): string {
  if (warnings.length === 0) return '';
  const lines = warnings.map((w) => `- [${w.severity}/${w.code}] 「${w.cardName}」：${w.message}`);
  return `\n[命名体检提示]（非阻断软提醒，角色卡已保留）：\n${lines.join('\n')}`;
}
const FIELD_TO_DOC_KEY: Partial<Record<CreativeFieldKey, string>> = {
  creative_brief: 'creative_brief',
  world_setting: 'world_setting',
  outline: 'outline_v2',
  emotion_curve: 'emotion_curve',
  pacing_curve: 'pacing_curve',
  relationship_graph: 'relationship_graph',
  info_release_map: 'info_release_map',
  scene_graph: 'scene_graph',
};

type SafeParseFace = {
  safeParse: (data: unknown) => {
    success: boolean;
    data?: unknown;
    error?: { issues?: Array<{ message?: string }> };
  };
};

const FIELD_SCHEMA: Partial<Record<CreativeFieldKey, SafeParseFace>> = {
  creative_brief: creativeBriefSchema,
  world_setting: worldSettingSchema,
  outline: outlineV2Schema,
  emotion_curve: emotionCurveSchema,
  pacing_curve: pacingCurveSchema,
  relationship_graph: relationshipGraphSchema,
  info_release_map: infoReleaseMapSchema,
  scene_graph: sceneGraphSchema,
};

/** Mechanical gate: whitelist / merge-only / object data (growth_curve also accepts the canonical array, CR-Blind-F4) / promise_registry drop. Never throws. (No cap — CR-08-16-103: the review path stages everything; the cap gates the auto LANDING only.) */
function gateStorySyncPatches(patches: FieldPatchEntry[]): {
  kept: CreativeFieldPatch[];
  skipped: StorySyncSkip[];
} {
  const kept: CreativeFieldPatch[] = [];
  const skipped: StorySyncSkip[] = [];
  for (const patch of patches) {
    if (!isCreativeField(patch.field)) {
      skipped.push({ field: String(patch.field), reason: '非创作字段（不在创作字段白名单内）' });
      continue;
    }
    if (patch.field === 'promise_registry') {
      skipped.push({
        field: 'promise_registry',
        reason: 'promise_registry 不走 story-sync（CR-E7 防线，读者债归 promise-emergence-node）',
      });
      continue;
    }
    if (patch.action !== 'merge') {
      skipped.push({
        field: patch.field,
        reason: `action '${patch.action}' 非 merge（story-sync 只产 merge 补丁）`,
      });
      continue;
    }
    if (
      !patch.data ||
      typeof patch.data !== 'object' ||
      (Array.isArray(patch.data) && patch.field !== 'growth_curve')
    ) {
      skipped.push({ field: patch.field, reason: 'data 非对象（merge 补丁 data 须为对象）' });
      continue;
    }
    kept.push({ ...patch, field: patch.field });
  }
  return { kept, skipped };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Current field_metadata version (undefined when the field was never edited). */
function currentVersionOf(doc: Record<string, unknown>, field: string): number | undefined {
  const fm = doc.field_metadata as Record<string, { version?: unknown }> | undefined;
  const version = fm?.[field]?.version;
  return typeof version === 'number' && Number.isFinite(version) ? version : undefined;
}

export interface StorySyncChapterProvenance {
  sourceChapterRef?: string;
  sourceChapterDisplayNumber?: string;
}

/**
 * Extract chapter provenance (sourceChapterRef + sourceChapterDisplayNumber, supporting
 * decimals like "12.5") from explicit caller params or chapterNote fallback.
 */
export function extractStorySyncChapterProvenance(
  rawParams: unknown,
  chapterNote?: string,
  doc?: Record<string, unknown>,
): StorySyncChapterProvenance {
  const p = isPlainObject(rawParams) ? rawParams : {};
  let sourceChapterRef =
    typeof p.sourceChapterRef === 'string' && p.sourceChapterRef.trim()
      ? p.sourceChapterRef.trim()
      : typeof p.chapterId === 'string' && p.chapterId.trim()
        ? p.chapterId.trim()
        : undefined;
  let sourceChapterDisplayNumber =
    typeof p.sourceChapterDisplayNumber === 'string' && p.sourceChapterDisplayNumber.trim()
      ? p.sourceChapterDisplayNumber.trim()
      : undefined;

  if (typeof chapterNote === 'string' && chapterNote.trim()) {
    if (!sourceChapterDisplayNumber) {
      const mCn = /第\s*([0-9]+(?:\.[0-9]+)?)\s*[章话回节幕]/.exec(chapterNote);
      if (mCn) {
        sourceChapterDisplayNumber = mCn[1];
      } else {
        const mCh = /\bch-0*([0-9]+(?:\.[0-9]+)?)\b/i.exec(chapterNote);
        if (mCh) sourceChapterDisplayNumber = mCh[1];
      }
    }
    if (!sourceChapterRef) {
      const mId = /\b(ch-[0-9a-zA-Z_-]+)\b/.exec(chapterNote);
      if (mId) sourceChapterRef = mId[1];
    }
  }

  if (!sourceChapterDisplayNumber && sourceChapterRef) {
    const mOrd = /^ch-0*([0-9]+(?:\.[0-9]+)?)$/i.exec(sourceChapterRef);
    if (mOrd) sourceChapterDisplayNumber = mOrd[1];
  }

  if (!sourceChapterRef && sourceChapterDisplayNumber) {
    const chapters = (doc?.novel as { chapters?: Array<Record<string, unknown>> } | undefined)
      ?.chapters;
    const numericNum = Number(sourceChapterDisplayNumber);
    const list = Array.isArray(chapters) ? chapters : [];
    const byDisplay = list.find((ch) => {
      const rawDisp = ch?.display_number ?? ch?.displayNumber;
      if (typeof ch?.id !== 'string' || typeof rawDisp !== 'string' || !rawDisp.trim())
        return false;
      const disp = rawDisp.trim();
      return (
        disp === sourceChapterDisplayNumber ||
        (Number.isFinite(numericNum) && Number(disp) === numericNum)
      );
    });
    const expOrder = Number.isInteger(numericNum) && numericNum >= 1 ? numericNum - 1 : numericNum;
    const matched =
      byDisplay ??
      list.find(
        (ch) =>
          typeof ch?.id === 'string' && Number.isFinite(expOrder) && ch.sort_order === expOrder,
      );
    sourceChapterRef =
      typeof matched?.id === 'string' && matched.id
        ? matched.id
        : Number.isInteger(numericNum) && numericNum >= 0
          ? `ch-${String(numericNum).padStart(4, '0')}`
          : `ch-${sourceChapterDisplayNumber}`;
  }

  return {
    ...(sourceChapterRef ? { sourceChapterRef } : {}),
    ...(sourceChapterDisplayNumber ? { sourceChapterDisplayNumber } : {}),
  };
}

/**
 * Project the gated patches onto a working doc → per-field envelopes with FULL
 * replacement data (+ extended skipped list). Pure w.r.t. the passed doc (the
 * caller clones). Per-element drop-bad-keep-good (mirror CR-4.1-07).
 */
export function projectStorySyncPatches(
  doc: Record<string, unknown>,
  kept: CreativeFieldPatch[],
  chapterNote: string | undefined,
  provenance?: StorySyncChapterProvenance,
  trackOpts?: StorySyncTrackOptions,
): {
  envelopes: StorySyncEnvelope[];
  skipped: StorySyncSkip[];
  namingWarnings: StorySyncNamingWarningEntry[];
} {
  const envelopes: StorySyncEnvelope[] = [];
  const skipped: StorySyncSkip[] = [];
  const auditedCharacterCardIds = new Set<string>();
  const note = chapterNote;
  const allowAdult = trackOpts?.allowAdult === true;
  const cardSchema = trackOpts?.cardSchema ?? null;
  const effectiveHiddenAdultCardIds = new Set<string>(trackOpts?.hiddenAdultCardIds ?? []);
  const adultCustomCategoryIds = new Set<string>(
    trackOpts?.adultScope?.adultCustomCategoryIds ?? [],
  );
  if (Array.isArray(cardSchema?.customCategories)) {
    for (const cat of cardSchema.customCategories) {
      if (cat && typeof cat === 'object' && (cat as { adultOnly?: unknown }).adultOnly === true) {
        const cid =
          typeof (cat as { id?: unknown }).id === 'string'
            ? (cat as { id: string }).id.trim().toLowerCase()
            : '';
        if (cid) adultCustomCategoryIds.add(cid);
      }
    }
  }
  if (!allowAdult && Array.isArray(doc.asset_cards)) {
    for (const rawCard of doc.asset_cards) {
      if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) continue;
      const rec = rawCard as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (id && isExistingAdultCard(rec, cardSchema)) {
        effectiveHiddenAdultCardIds.add(id);
      }
    }
  }
  const effectiveHiddenAllIds = new Set<string>([
    ...effectiveHiddenAdultCardIds,
    ...(trackOpts?.adultScope?.allHiddenIds ?? []),
  ]);
  const resolvedProvenance =
    provenance ?? extractStorySyncChapterProvenance(undefined, chapterNote, doc);
  const envelopeIndexByField = new Map<string, number>();
  const upsertEnvelope = (
    field: CreativeFieldKey,
    data: unknown,
    diskVersion: number | undefined,
  ) => {
    const envelope: StorySyncEnvelope = {
      type: 'field_patch',
      field,
      action: 'set',
      data,
      fieldVersion: (diskVersion ?? 0) + 1,
      ...(note !== undefined ? { note } : {}),
    };
    const prev = envelopeIndexByField.get(field);
    if (prev !== undefined) envelopes[prev] = envelope;
    else {
      envelopeIndexByField.set(field, envelopes.length);
      envelopes.push(envelope);
    }
  };

  for (const patch of kept) {
    const diskVersion = currentVersionOf(doc, patch.field);
    const bDoc = trackOpts?.baselineDoc;
    const baseVer = bDoc ? (currentVersionOf(bDoc, patch.field) ?? 0) : undefined;
    const versionDrifted = typeof diskVersion === 'number' && patch.fieldVersion !== diskVersion;
    if (
      versionDrifted &&
      (!bDoc || baseVer !== patch.fieldVersion || patch.field === 'growth_curve')
    ) {
      skipped.push({
        field: patch.field,
        reason: `版本过期（提取时 v${patch.fieldVersion}，当前 v${diskVersion}——字段在提取后被编辑过）`,
      });
      continue;
    }

    if (patch.field === 'asset_cards') {
      const data = patch.data as Record<string, unknown>;
      const cardId = typeof data.id === 'string' ? data.id : '';
      if (!cardId) {
        skipped.push({
          field: 'asset_cards',
          reason: '补丁 data 缺 id（asset_cards merge 补丁须携带卡 id；新卡须给完整卡）',
        });
        continue;
      }
      const cards = Array.isArray(doc.asset_cards) ? (doc.asset_cards as AssetCard[]) : [];
      const existingCard = cards.find((c) => c && typeof c === 'object' && c.id === cardId);
      // Dual-track zero-oracle gate: reject existing hidden adult cards & adult payloads BEFORE lock checks.
      if (
        !allowAdult &&
        (effectiveHiddenAdultCardIds.has(cardId) ||
          (existingCard &&
            isExistingAdultCard(existingCard as Record<string, unknown>, cardSchema)) ||
          isAdultCardOrPayload(data, cardSchema))
      ) {
        skipped.push({ field: 'asset_cards', reason: DUAL_TRACK_SKIP_REASON });
        continue;
      }
      const cardMerge = preserveCardPatchWithBaseline(
        trackOpts?.baselineDoc,
        existingCard as Record<string, unknown> | undefined,
        cardId,
        data,
        versionDrifted,
      );
      if (!cardMerge.ok) {
        skipped.push({ field: 'asset_cards', reason: cardMerge.reason });
        continue;
      }
      const mergedPatchData = cardMerge.data;
      const action = existingCard
        ? { op: 'update_card' as const, cardId, patch: mergedPatchData }
        : { op: 'add_card' as const, card: data as unknown as AssetCard };
      const guardResult = applyAssetCardActionsWithGuard(cards, [action], {
        actor: 'story_sync',
        ...(resolvedProvenance.sourceChapterRef
          ? { sourceChapterRef: resolvedProvenance.sourceChapterRef }
          : {}),
        ...(resolvedProvenance.sourceChapterDisplayNumber
          ? { sourceChapterDisplayNumber: resolvedProvenance.sourceChapterDisplayNumber }
          : {}),
      });
      if (guardResult.hasBlocked) {
        for (const b of guardResult.blocked) {
          skipped.push({
            field: 'asset_cards',
            reason: `[LOCKED_CARD_PROTECTED] ${b.reason}（受保护字段：${b.blockedPaths.join(', ')}）`,
          });
        }
        continue;
      }
      for (const s of guardResult.stripped) {
        skipped.push({
          field: 'asset_cards',
          reason: `[LOCKED_CARD_PROTECTED:PARTIAL_STRIP] 卡片「${s.cardName}」（${s.cardId}）已自动剥离受保护锁定字段（${s.strippedPaths.join(', ')}），仅保留动态补充字段（${s.appliedPaths.join(', ')}）`,
        });
      }
      const projected =
        doc.narrative_domain != null
          ? guardResult.cards.map((card) =>
              Array.isArray(card.relationships) && card.relationships.length > 0
                ? { ...card, relationships: [] }
                : card,
            )
          : guardResult.cards;
      const validated = assetCardsSchema.safeParse(projected);
      if (!validated.success) {
        const issue = validated.error.issues[0]?.message ?? 'invalid';
        skipped.push({
          field: 'asset_cards',
          reason: `卡投影 schema 校验失败（${issue}——update 须可合并进既有卡 / add 须是完整卡 id+type+name）`,
        });
        continue;
      }
      const projectedCard = validated.data.find((c) => c.id === cardId);
      if (
        !allowAdult &&
        projectedCard &&
        isAdultCardOrPayload(projectedCard as Record<string, unknown>, cardSchema)
      ) {
        skipped.push({ field: 'asset_cards', reason: DUAL_TRACK_SKIP_REASON });
        continue;
      }
      if (
        projectedCard &&
        projectedCard.type === 'character' &&
        (!existingCard ||
          (typeof data.name === 'string' && existingCard.name.trim() !== projectedCard.name.trim()))
      ) {
        auditedCharacterCardIds.add(projectedCard.id);
      }
      doc.asset_cards = validated.data;
      upsertEnvelope('asset_cards', validated.data, diskVersion);
      continue;
    }

    if (patch.field === 'growth_curve') {
      const currentRaw = doc.growth_curve;
      if (currentRaw !== undefined && !Array.isArray(currentRaw) && !isPlainObject(currentRaw)) {
        skipped.push({
          field: 'growth_curve',
          reason: '目标字段当前值非数组/对象（merge 会破坏既有数据，拒绝）',
        });
        continue;
      }
      const currentParsed =
        currentRaw === undefined
          ? { success: true as const, data: [] as GrowthCurve[] }
          : growthCurveFieldSchema.safeParse(currentRaw);
      if (!currentParsed.success) {
        const issue = currentParsed.error.issues[0]?.message ?? 'invalid';
        skipped.push({
          field: 'growth_curve',
          reason: `既有 growth_curve 归一失败（${issue}——目标数据形态坏，拒绝合并防覆盖）`,
        });
        continue;
      }
      const currentCurves = currentParsed.data;
      const incoming: Array<{ characterId: string; fields: Record<string, unknown> }> = [];
      if (Array.isArray(patch.data)) {
        patch.data.forEach((item, idx) => {
          if (!isPlainObject(item)) {
            skipped.push({
              field: 'growth_curve',
              reason: `growth_curve 数组第 ${idx + 1} 项非对象，跳过该项`,
            });
            return;
          }
          const cid = item.character_id;
          if (typeof cid !== 'string' || cid.length === 0) {
            skipped.push({
              field: 'growth_curve',
              reason: `growth_curve 数组第 ${idx + 1} 项缺 character_id（数组条目无键兜底），跳过该项`,
            });
            return;
          }
          incoming.push({ characterId: cid, fields: item });
        });
        if (incoming.length === 0) {
          skipped.push({
            field: 'growth_curve',
            reason: '补丁 data 为数组但无可用条目（每条须为含 character_id 的曲线对象）',
          });
          continue;
        }
      } else {
        const dataObj = patch.data as Record<string, unknown>;
        if (typeof dataObj.character_id === 'string' && dataObj.character_id.length > 0) {
          incoming.push({ characterId: dataObj.character_id, fields: dataObj });
        } else {
          for (const [key, value] of Object.entries(dataObj)) {
            if (!isPlainObject(value)) {
              skipped.push({
                field: 'growth_curve',
                reason: `growth_curve Record 键 ${key} 的值非对象，跳过该条`,
              });
              continue;
            }
            const valueCharId = value.character_id;
            const characterId =
              typeof valueCharId === 'string' && valueCharId.length > 0 ? valueCharId : key;
            incoming.push({ characterId, fields: value });
          }
          if (incoming.length === 0) {
            skipped.push({
              field: 'growth_curve',
              reason:
                '补丁 data 非 growth_curve 可合并形态（须为含 character_id 的曲线对象或其 Record）',
            });
            continue;
          }
        }
      }
      const aggregated = new Map<string, Record<string, unknown>>();
      for (const { characterId, fields } of incoming) {
        aggregated.set(characterId, { ...(aggregated.get(characterId) ?? {}), ...fields });
      }
      const actions: GrowthCurveAction[] = [];
      for (const [characterId, fields] of aggregated) {
        if (
          !allowAdult &&
          (effectiveHiddenAdultCardIds.has(characterId) ||
            effectiveHiddenAllIds.has(characterId) ||
            valueContainsAdultSignal(fields, adultCustomCategoryIds) ||
            payloadReferencesHiddenId(fields, effectiveHiddenAllIds))
        ) {
          skipped.push({ field: 'growth_curve', reason: DUAL_TRACK_SKIP_REASON });
          continue;
        }
        const existing = currentCurves.find((c) => c.character_id === characterId);
        const { character_id: _identity, ...fragment } = fields;
        const mergedEntry = growthCurveSchema.safeParse({
          ...(existing ?? {}),
          ...fragment,
          character_id: characterId,
        });
        if (!mergedEntry.success) {
          const issue = mergedEntry.error.issues[0]?.message ?? 'invalid';
          skipped.push({
            field: 'growth_curve',
            reason: `角色 ${characterId} 补丁归一失败（${issue}——新角色弧补丁须带 character_id + start_state，fragment 仅对已有弧角色可合并）`,
          });
          continue;
        }
        actions.push({ op: 'add_curve' as const, curve: mergedEntry.data });
      }
      if (actions.length === 0) continue; // 全 entry 坏 → 已逐条 skip，无 envelope。

      let projected: GrowthCurve[];
      try {
        projected = applyGrowthCurveActions(currentCurves, actions);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        skipped.push({
          field: 'growth_curve',
          reason: `投影失败（${reason}——新角色弧补丁须带 character_id + start_state）`,
        });
        continue;
      }
      const validated = growthCurveFieldSchema.safeParse(projected);
      if (!validated.success) {
        const issue = validated.error.issues[0]?.message ?? 'invalid';
        skipped.push({ field: 'growth_curve', reason: `投影 schema 校验失败（${issue}）` });
        continue;
      }
      doc.growth_curve = validated.data;
      upsertEnvelope('growth_curve', validated.data, diskVersion);
      continue;
    }

    const docKey = FIELD_TO_DOC_KEY[patch.field];
    if (!docKey) {
      skipped.push({
        field: patch.field,
        reason: '该字段暂不支持 merge 投影（数组/条目字段需 per-entry 语义）',
      });
      continue;
    }
    const current = doc[docKey];
    if (current !== undefined && !isPlainObject(current)) {
      skipped.push({
        field: patch.field,
        reason: '目标字段当前值非对象（merge 会破坏既有数据，拒绝）',
      });
      continue;
    }
    if (
      !allowAdult &&
      (valueContainsAdultSignal(patch.data, adultCustomCategoryIds) ||
        payloadReferencesHiddenId(patch.data, effectiveHiddenAllIds))
    ) {
      skipped.push({ field: patch.field, reason: DUAL_TRACK_SKIP_REASON });
      continue;
    }
    const fieldMerge = preserveFieldObjectWithBaseline(
      trackOpts?.baselineDoc,
      patch.field,
      docKey,
      isPlainObject(current) ? current : undefined,
      patch.data as Record<string, unknown>,
      versionDrifted,
    );
    if (!fieldMerge.ok) {
      skipped.push({ field: patch.field, reason: fieldMerge.reason });
      continue;
    }
    let merged = fieldMerge.merged;
    if (!allowAdult && isPlainObject(current)) {
      merged = preserveHiddenAdultArrayEntriesInSync(
        patch.field,
        current,
        merged,
        effectiveHiddenAllIds,
        adultCustomCategoryIds,
      );
    }
    if (patch.field === 'scene_graph') {
      try {
        assertScenePlanStateUnchanged(current, merged);
      } catch (error) {
        skipped.push({
          field: patch.field,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }
    const schema = FIELD_SCHEMA[patch.field];
    if (schema) {
      const validated = schema.safeParse(merged);
      if (!validated.success) {
        const issue = validated.error?.issues?.[0]?.message ?? 'invalid';
        skipped.push({
          field: patch.field,
          reason: `合并结果 schema 校验失败（${issue}——merge 片段须与既有字段可合并）`,
        });
        continue;
      }
      if (patch.field === 'outline' && isPlainObject(patch.data)) {
        const parsedKeys = new Set(
          isPlainObject(validated.data) ? Object.keys(validated.data) : [],
        );
        const stripped = Object.keys(patch.data).filter((k) => !parsedKeys.has(k));
        if (stripped.length > 0) {
          skipped.push({
            field: 'outline',
            reason: `outline 补丁携带 schema 不认识的键（${stripped.join('、')}）——为免这些内容被静默丢弃，本条补丁整条跳过。旧草稿键已改名（growth_curve→arc_design_notes、pacing_curve_text→pacing_design_notes）；请改用 schema 内字段名重发`,
          });
          continue;
        }
      }
    }
    doc[docKey] = merged;
    upsertEnvelope(patch.field, merged, diskVersion);
  }

  const namingWarnings: StorySyncNamingWarningEntry[] = [];
  if (auditedCharacterCardIds.size > 0 && Array.isArray(doc.asset_cards)) {
    const finalCards = doc.asset_cards as AssetCard[];
    const visibleCharacterCards = finalCards.filter(
      (c) =>
        c &&
        typeof c === 'object' &&
        c.type === 'character' &&
        !isHiddenAdultCardForNaming(c, allowAdult, cardSchema, effectiveHiddenAdultCardIds),
    );
    const visibleById = new Map<string, AssetCard>(visibleCharacterCards.map((c) => [c.id, c]));
    const visibleSummaries = visibleCharacterCards.map(toStorySyncCharacterNameAuditSummary);

    for (const cardId of auditedCharacterCardIds) {
      const card = visibleById.get(cardId);
      if (!card || card.type !== 'character') continue;
      const audit = auditCandidateCharacterName(card.name, visibleSummaries, {
        selfCardId: card.id,
        etymology: card.namingProfile?.etymology,
        tier: card.namingProfile?.tier ?? card.characterTier,
      });
      for (const warning of audit.warnings) {
        namingWarnings.push({
          ...warning,
          cardId: card.id,
          cardName: card.name,
        });
      }
    }
  }

  return { envelopes, skipped, namingWarnings };
}

function describeSkipped(skipped: StorySyncSkip[]): string {
  if (skipped.length === 0) return '';
  return ` 已跳过：${skipped.map((s) => `${s.field}（${s.reason}）`).join('；')}。`;
}

export const storySyncApplyHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
  sessionId,
}) => {
  const parsed = storySyncApplyRequestSchema.safeParse(params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      title: 'story_sync_apply',
      output:
        `设定同步已中止：请求格式无效（${issue?.path.join('.') ?? '?'}：${issue?.message ?? '未知'}）。` +
        '请提供 runId + 非空 patches 数组（仅 merge 的 FieldPatchEntry[]）或 settingMdPatches + 可选 autoApply / chapterNote。',
    };
  }
  const { runId, autoApply, chapterNote } = parsed.data;
  const noEffect = { nativeLeafDisposition: { status: 'failed-no-effect' as const } };
  const rawChapterId =
    isPlainObject(params) && typeof params.chapterId === 'string' ? params.chapterId.trim() : '';
  const rawEpisodeId =
    isPlainObject(params) && typeof params.episodeId === 'string' ? params.episodeId.trim() : '';
  const canonPolicy = resolveCanonMemoryPolicyForTarget(projectDir, rawChapterId, rawEpisodeId);
  if (canonPolicy === 'isolated_if_branch') {
    const skipped = [{ field: 'canonMemoryPolicy', reason: 'isolated_if_branch' }];
    return {
      title: `story_sync_apply: ${runId}`,
      output: '设定同步已跳过：当前章节为独立 IF 支线（isolated_if_branch），禁止写入公共设定。',
      metadata: { ok: true, applied: false, patches: [], skipped, ...noEffect },
    };
  }
  const sanitize = canonPolicy === 'facts_only_sanitized';
  const effectivePatches = sanitize
    ? sanitizeValueForFactsOnlyCanon(parsed.data.patches)
    : parsed.data.patches;
  const settingMdPatches = sanitize
    ? sanitizeValueForFactsOnlyCanon(parsed.data.settingMdPatches ?? [])
    : (parsed.data.settingMdPatches ?? []);
  const sessionScope = resolveSessionTrackScope(projectDir, sessionId);
  const allowAdult =
    !sanitize &&
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, {
      readContext,
      ...(sessionScope.trackScope ? { sessionTrackScope: sessionScope.trackScope } : {}),
    }).allowAdult;
  let cardSchema: CardSchemaSpec | null = null;
  let hiddenAdultCardIds: ReadonlySet<string> | undefined;
  if (!allowAdult) {
    try {
      cardSchema = readCardSchemaOptionalSync(projectDir);
    } catch {}
    hiddenAdultCardIds = collectRawYamlHiddenAdultCardIds(projectDir, cardSchema);
  }
  const baselineDoc =
    isPlainObject(params) && isPlainObject(params.baselineDoc)
      ? params.baselineDoc
      : getRecordedStorySyncProjectDocBaseline(projectDir);
  const trackOpts: StorySyncTrackOptions = {
    allowAdult,
    cardSchema,
    hiddenAdultCardIds,
    ...(baselineDoc ? { baselineDoc } : {}),
  };
  const gated = gateStorySyncPatches(effectivePatches);
  if (gated.kept.length === 0 && settingMdPatches.length === 0) {
    return {
      title: 'story_sync_apply',
      output: `设定同步已跳过：没有可采纳的补丁。${describeSkipped(gated.skipped)}`,
      metadata: { ok: true, applied: false, patches: [], skipped: gated.skipped, ...noEffect },
    };
  }

  if (autoApply) {
    try {
      return await withProjectLock(projectDir, async () => {
        const skipped: StorySyncSkip[] = [...gated.skipped];
        const landed: string[] = [];
        const sourceTargets: NativeChapterSourceTarget[] = [];
        let namingWarnings: StorySyncNamingWarningEntry[] = [];
        let sourceMutationUncertain = false;
        if (gated.kept.length > 0) {
          const sync = await import('../../sync');
          const project = sync.loadProject(projectDir) as Record<string, unknown> | null;
          if (!project) {
            return {
              title: 'story_sync_apply',
              output:
                '设定同步已中止：项目设定文件无法读取（可能损坏或缺失）；为安全起见未做任何改动。',
              metadata: { ok: false, applied: false, reason: 'project-unreadable', ...noEffect },
            };
          }
          const work = structuredClone(project) as Record<string, unknown>;
          let kept = gated.kept;
          if (kept.length > STORY_SYNC_PATCH_CAP) {
            skipped.push(
              ...kept.slice(STORY_SYNC_PATCH_CAP).map((p) => ({
                field: p.field,
                reason: `超出单次自动落地上限 ${STORY_SYNC_PATCH_CAP} 条——本条未自动落盘（超限批次走缺省人审通道全量呈现）`,
              })),
            );
            kept = kept.slice(0, STORY_SYNC_PATCH_CAP);
          }
          const provenance = extractStorySyncChapterProvenance(params, chapterNote, work);
          const autoTrackOpts: StorySyncTrackOptions = allowAdult
            ? trackOpts
            : { ...trackOpts, adultScope: collectProjectAdultIsolationScope(projectDir, project) };
          const projected = projectStorySyncPatches(
            work,
            kept,
            chapterNote,
            provenance,
            autoTrackOpts,
          );
          skipped.push(...projected.skipped);
          namingWarnings = projected.namingWarnings;
          for (const envelope of projected.envelopes) {
            let writerStarted = false;
            try {
              const native = await assertNativeChapterSourceCurrent(projectDir);
              const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
              const fresh = beforeDocument.doc;
              if (observeNativeChapterCreativeSource(fresh, envelope.field).locked)
                throw new Error(`Field "${envelope.field}" is locked`);
              if (envelope.field === 'scene_graph')
                assertScenePlanStateUnchanged(fresh.scene_graph, envelope.data);
              const opts = {
                source: 'agent' as const,
                reason: chapterNote ?? 'story-sync 反哺（正文→设定回收）',
              };
              const prepared =
                'prepareOnFieldEdited' in sync && typeof sync.prepareOnFieldEdited === 'function'
                  ? sync.prepareOnFieldEdited(projectDir, envelope.field, envelope.data, opts)
                  : undefined;
              writerStarted = true;
              native?.markEffectStarted();
              if (prepared) prepared.commit();
              else sync.onFieldEdited(projectDir, envelope.field, envelope.data, opts);
              const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
              const mutation = nativeChapterCreativeMutations(
                envelope.field,
                fresh,
                afterDocument.doc,
                { before: beforeDocument, after: afterDocument },
              );
              await native?.recordSourceMutation(mutation);
              for (const target of mutation.targets) {
                const targetId = nativeChapterSourceTargetIdentity(target);
                const priorIdx = sourceTargets.findIndex(
                  (entry) => nativeChapterSourceTargetIdentity(entry) === targetId,
                );
                if (priorIdx >= 0) {
                  const prior = sourceTargets[priorIdx]!;
                  if (JSON.stringify(prior.after) !== JSON.stringify(target.before))
                    throw new Error('native-chapter-source-field-transition-unmatched');
                  sourceTargets[priorIdx] = nativeChapterSourceMutationSchema.parse({
                    version: 1,
                    targets: [{ ...target, before: prior.before }],
                  }).targets[0];
                } else sourceTargets.push(target);
              }
              landed.push(envelope.field);
            } catch (err) {
              if (writerStarted) sourceMutationUncertain = true;
              const reason = err instanceof Error ? err.message : String(err);
              getLogger().warn(
                { err: reason, field: envelope.field, projectDir },
                '[story_sync] autoApply landing failed for field',
              );
              skipped.push({ field: envelope.field, reason });
              if (!writerStarted) continue;
              const rest = projected.envelopes.slice(projected.envelopes.indexOf(envelope) + 1);
              for (const p of rest) {
                skipped.push({ field: p.field, reason: '前一字段落盘结果未确认，本字段未派发' });
              }
              break;
            }
          }
        }
        const rawMd =
          isPlainObject(params) && Array.isArray(params.settingMdPatches)
            ? params.settingMdPatches
            : null;
        const preMd =
          settingMdPatches.length > 0 && !sourceMutationUncertain
            ? prepareSettingMdPatchesWithAuthorPreserve(
                projectDir,
                settingMdPatches,
                params,
                allowAdult,
                rawMd,
              )
            : null;
        const mdOutcome = preMd
          ? await applyStorySyncSettingMdPatches({
              projectPath: projectDir,
              ...(rawChapterId ? { chapterId: rawChapterId } : {}),
              settingMdPatches: preMd.settingMdPatches,
              existingFailures: preMd.existingFailures,
              rawSettingMdPatches: preMd.rawSettingMdPatches,
              allowAdult,
              nativeReceiptTargets: sourceTargets,
            })
          : { appliedSettingIds: [], failedSettingMdPatches: [], uncertain: false };
        if (mdOutcome.uncertain) sourceMutationUncertain = true;
        const appliedSettingMdCount = mdOutcome.appliedSettingIds.length;
        const failedSettingMdPatches = mdOutcome.failedSettingMdPatches;
        const totalLanded = landed.length + appliedSettingMdCount;
        if (totalLanded > 0)
          try {
            scheduleBestEffortSdkNwmPostWriteRefresh({
              projectPath: projectDir,
              reason: 'story_sync_apply',
            });
          } catch {}
        const activeNamingWarnings = landed.includes('asset_cards') ? namingWarnings : [];
        const watermarkBlocked = hasStorySyncWatermarkBlocker({
          skipped,
          sourceMutationUncertain,
          failedSettingMdPatches,
        });
        const mdNote = !settingMdPatches.length
          ? ''
          : failedSettingMdPatches.length > 0
            ? ` 设定文档补丁已落地 ${appliedSettingMdCount} 份，${failedSettingMdPatches.length} 项被段锁/护栏拦截。`
            : ` 设定文档补丁已落地 ${appliedSettingMdCount} 份。`;
        const summaryFields =
          landed.join(', ') ||
          (appliedSettingMdCount > 0
            ? `settings:${mdOutcome.appliedSettingIds.join(',')}`
            : '无落地字段');
        const noEffectMeta = !sourceMutationUncertain && totalLanded === 0 ? noEffect : {};
        const mdMeta =
          settingMdPatches.length > 0
            ? {
                appliedSettingMdCount,
                appliedSettingMdIds: mdOutcome.appliedSettingIds,
                failedSettingMdPatches,
              }
            : {};
        return {
          title: `story_sync_apply: ${runId}`,
          output:
            (sourceMutationUncertain
              ? `设定反哺有 ${landed.length} 个字段完成记录；另一写入结果无法确认，需先核对本次操作。`
              : `设定反哺已生效（${landed.length} 个字段：${landed.join(', ') || '无'}，已写入项目设定）。`) +
            mdNote +
            describeSkipped(skipped) +
            formatStorySyncNamingWarnings(activeNamingWarnings),
          metadata: {
            ok:
              !sourceMutationUncertain && (totalLanded > 0 || failedSettingMdPatches.length === 0),
            applied: totalLanded > 0,
            appliedFields: landed,
            patchCount: landed.length,
            ...mdMeta,
            skipped,
            summary: `story-sync 反哺 · ${summaryFields}${chapterNote ? ` · ${chapterNote}` : ''}`,
            ...(activeNamingWarnings.length > 0 ? { namingWarnings: activeNamingWarnings } : {}),
            ...(sourceTargets.length > 0
              ? { nativeChapterSourceMutation: { version: 1, targets: sourceTargets } }
              : {}),
            ...(sourceMutationUncertain
              ? { nativeChapterSourceMutationUncertain: true }
              : noEffectMeta),
            ...(watermarkBlocked ? { watermarkBlocked: true } : {}),
          },
          ...(totalLanded > 0 ? effectApplied('story_sync_apply:autoApply') : {}),
        };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      getLogger().warn({ err: reason, projectDir }, '[story_sync] autoApply landing failed');
      return {
        title: 'story_sync_apply',
        output: `设定同步自动生效失败：${reason}。未做任何改动。`,
        metadata: { ok: false, applied: false, skipped: gated.skipped, ...noEffect },
      };
    }
  }
  if (gated.kept.length === 0) {
    return {
      title: `story_sync_apply: ${runId}`,
      output: `设定文档反哺补丁已备好（${settingMdPatches.length} 份），等待确认后写入。${describeSkipped(gated.skipped)}`,
      metadata: {
        ok: true,
        applied: false,
        patches: [],
        settingMdPatches,
        appliedSettingMdCount: 0,
        failedSettingMdPatches: [],
        skipped: gated.skipped,
      },
    };
  }
  const { loadProject } = await import('../../sync');
  let project: Record<string, unknown> | null = null;
  try {
    project = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectDir },
      '[story_sync] loadProject threw',
    );
  }
  if (!project)
    return {
      title: 'story_sync_apply',
      output:
        '设定同步已中止：项目设定文件无法读取（可能损坏或缺失）。为安全起见未做任何改动，请检查项目文件后再试。',
    };
  const work = structuredClone(project) as Record<string, unknown>;
  const provenance = extractStorySyncChapterProvenance(params, chapterNote, work);
  const suggestTrackOpts: StorySyncTrackOptions = allowAdult
    ? trackOpts
    : { ...trackOpts, adultScope: collectProjectAdultIsolationScope(projectDir, project) };
  const { envelopes, skipped, namingWarnings } = projectStorySyncPatches(
    work,
    gated.kept,
    chapterNote,
    provenance,
    suggestTrackOpts,
  );
  const allSkipped = [...gated.skipped, ...skipped];
  if (envelopes.length === 0 && settingMdPatches.length === 0)
    return {
      title: 'story_sync_apply',
      output: `设定同步已跳过：所有补丁在投影阶段被丢弃。${describeSkipped(allSkipped)}`,
      metadata: { ok: true, applied: false, patches: [], skipped: allSkipped },
    };
  const activeNamingWarnings = envelopes.some((e) => e.field === 'asset_cards')
    ? namingWarnings
    : [];
  return {
    title: `story_sync_apply: ${runId}`,
    output:
      `设定反哺更新已备好（${envelopes.length} 个字段：${envelopes.map((e) => e.field).join(', ')}）。` +
      `请在补丁面板审阅——确认后写入项目设定。${describeSkipped(allSkipped)}` +
      formatStorySyncNamingWarnings(activeNamingWarnings),
    metadata: {
      ok: true,
      applied: false,
      patches: envelopes,
      ...(settingMdPatches.length > 0 ? { settingMdPatches, appliedSettingMdCount: 0 } : {}),
      skipped: allSkipped,
      ...(activeNamingWarnings.length > 0 ? { namingWarnings: activeNamingWarnings } : {}),
      summary: `story-sync 反哺 · ${envelopes.map((e) => e.field).join(', ')}${chapterNote ? ` · ${chapterNote}` : ''}`,
    },
  };
};
