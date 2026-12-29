import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as electron from 'electron';
import type { BrowserWindow } from 'electron';
import * as desktopAgent from '@closure/desktop-agent';
import type {
  DerivedPatchManifestCandidate,
  ManifestedSimPatchRecord,
  RunWorldSimTickRequest,
  RunWorldSimTickResult,
  ScheduleWorldSimTickPayload,
  UndercurrentManifestationHookResult,
  UndercurrentManifestationReconciler,
  WorkflowRuntime,
  WorldClockEnginePorts,
  WorldSimCustomTableSnapshot,
  WorldSimEngineStateSnapshot,
  WorldSimLlmDriver,
  WorldSimTickScheduler,
} from '@closure/desktop-agent';
import * as desktopLocalBff from '../sync';
import { isProjectLocalOnly } from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import { assertLocalOnlyPrimary } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import {
  WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
  WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
  WORLD_SIM_V2_CHANGED_CHANNEL,
  WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS,
  WORLD_SIM_V2_IPC_CHANNELS,
  actorAgendaClockSchema,
  chapterSubtextPacketSchema,
  detectConservativeRatingScope,
  factionWorldClockSchema,
  foldPathForDenyOrKey,
  getWorldSimPresetPack,
  isAdultOnlyAssetCard,
  isAssetCardLocked,
  isSceneInEpisode,
  markStaleFields,
  promotionRecommendationSchema,
  resolveAssetCardLockScope,
  resolveEffectiveCharacterTier,
  resolveEffectiveWorldSimAutonomyMode,
  worldSimDashboardStateSchema,
  worldSimV2ApplyStarterPackInputSchema,
  worldSimV2GetChapterSubtextPacketInputSchema,
  worldSimV2GetDashboardStateInputSchema,
  worldSimV2OverrideItemInputSchema,
  worldSimV2PromoteCharacterInputSchema,
  worldSimV2RollbackLastTickInputSchema,
  worldSimV2RunManualTickInputSchema,
  worldSimV2SetAutonomyModeInputSchema,
  type ActorAgendaClock,
  type AssetCard,
  type CardSchemaSpec,
  type CausalRipple,
  type CharacterAssetCard,
  type ChapterSubtextPacket,
  type CreativeFieldKey,
  type EffectiveRatingTrack,
  type EnhancedPolicyTrack,
  type FactionWorldClock,
  type ModelConfig,
  type ModelRef,
  type PromotionRecommendation,
  type SceneAgendaSubtextItem,
  type SceneGraph,
  type UndercurrentCollisionItem,
  type WorldPatch,
  type WorldPatchInput,
  type WorldSimAtlasOverlay,
  type WorldSimAuditLog,
  type WorldSimAutonomyMode,
  type WorldSimDashboardState,
  type WorldSimEdge,
  type WorldSimPatch,
  type WorldSimTick,
  type WorldSimV2ApplyStarterPackResult,
  type WorldSimV2GetChapterSubtextPacketResult,
  type WorldSimV2GetDashboardStateResult,
  type WorldSimV2OverrideItemResult,
  type WorldSimV2PromoteCharacterResult,
  type WorldSimV2RollbackLastTickResult,
  type WorldSimV2RunManualTickResult,
  type WorldSimV2SetAutonomyModeResult,
} from '@closure/shared-contracts';
import { readAtlasDocument, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { getDb } from '@closure/storage-engine/db';
import { loadDashboardRecentPatches } from './worldSimV2DashboardOverlay';
import { projectWorldSimRippleInputs, type PublishedWorldSliceWrite } from './worldSimRippleInputs';
import { loadReadonlyTemporalFactsForWorldSim } from '../db/projectLedgerTemporalLag';
import {
  getProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import {
  getCustomWorldTable,
  listCustomWorldTables,
} from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  captureWorldSimPreTickSnapshot,
  commitSimTick,
  commitSimTickWithSafetyAnchor,
  getActorAgendaClockByActorId,
  getLatestCommittedSimTick,
  listActorAgendaClocks,
  listCausalRipples,
  listFactionWorldClocks,
  listWorldSimAtlasOverlays,
  listWorldSimAuditLogs,
  listWorldSimEdges,
  listWorldSimPatches,
  listWorldSimTicks,
  overrideWorldSimItem,
  reconcileUndercurrentManifestation as reconcileUndercurrentManifestationRepo,
  rollbackSimTick,
  syncUndercurrentSupersessionWithAmendments,
  type ReconcileDerivedPatchRef,
} from '../db/worldSimV2Repository';
import {
  collectAdultProjectEpisodeIds,
  listWorldSlices,
  parseEpisodeIdFromSliceId,
} from '../db/worldStateRepository';
import { getLogger } from '@closure/shell-core/logger';
import {
  createMilestoneCheckpoint,
  type MilestoneCheckpointResult,
} from './milestoneCheckpointService';
import { createDomainActionRegistrar, type DomainActionContext } from '../security/domainAction';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { sendWorldChanged } from '@closure/shell-core/core/worldNotify';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  isEnhancedSafetyRefusalSignal,
  resolveEnhancedSafetyFallbackModelRef,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite as assertNotShowcaseSandboxWritePolicy,
  assertSenderBoundToProject,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  guardWorldSimCommitPayload,
  resolveCanonMemoryPolicyForTarget,
} from './dualTrackShellHelpers';
import {
  hasAdultRestrictedTextContent,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
// ── 变更推送（按窗 watchedDir 定向推送，best-effort 绝不阻写路径）──

export interface WorldSimV2ChangedEvent {
  projectId: string;
  projectPath: string;
  kind:
    | 'autonomy-mode'
    | 'tick-committed'
    | 'tick-rolled-back'
    | 'item-overridden'
    | 'actor-promoted';
  tickId?: string;
}
const ADULT_ONLY_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
function normalizeWorldSimProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
}
export interface WorldSimTrackFilterScope {
  readonly adultActorIds?: ReadonlySet<string>;
  readonly adultEpisodeIds?: ReadonlySet<string>;
  readonly adultTickIds?: ReadonlySet<string>;
}
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
function readCardSchemaSafe(projectPath?: string): CardSchemaSpec | null {
  if (!projectPath) return null;
  try {
    return readCardSchemaOptionalSync(projectPath) ?? null;
  } catch {
    return null;
  }
}
export function collectWorldSimAdultTrackScope(
  projectId: string,
  projectPath: string,
  doc?: LoadedProjectDocument | null,
  committedTicks?: readonly WorldSimTick[],
): Required<WorldSimTrackFilterScope> {
  const resolvedPath = path.resolve(projectPath);
  const effectiveDoc = doc !== undefined ? doc : loadProjectDocOptional(resolvedPath);
  const cardSchema = readCardSchemaSafe(resolvedPath);
  const adultActorIds = new Set(
    (effectiveDoc?.asset_cards ?? [])
      .filter((c) => isAdultOnlyAssetCard(c, cardSchema))
      .map((c) => c.id),
  );
  const adultEpisodeIds = collectAdultProjectEpisodeIds(resolvedPath);
  let ticks: readonly WorldSimTick[];
  if (committedTicks) ticks = committedTicks;
  else {
    try {
      ticks = projectId ? listWorldSimTicks(projectId, { status: 'committed' }) : [];
    } catch {
      ticks = [];
    }
  }
  const adultTickIds = new Set(
    ticks
      .filter((t) => Boolean(t.asOfEpisodeId && adultEpisodeIds.has(t.asOfEpisodeId.trim())))
      .map((t) => t.tickId),
  );
  return { adultActorIds, adultEpisodeIds, adultTickIds };
}
function ne(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}
function neArr(v: unknown): string[] {
  return Array.isArray(v) ? v.map(ne).filter((s): s is string => s !== undefined) : [];
}
function cleanOptStrs<T extends Record<string, unknown>>(obj: T, keys: readonly (keyof T)[]): T {
  const out = { ...obj };
  for (const k of keys) {
    const v = ne(out[k]);
    if (v) (out as Record<string, unknown>)[k as string] = v;
    else delete out[k];
  }
  return out;
}
function setOptArr<T extends Record<string, unknown>, K extends keyof T>(
  obj: T,
  key: K,
  arr: unknown[],
): T {
  if (arr.length > 0) (obj as Record<string, unknown>)[key as string] = arr;
  else delete obj[key];
  return obj;
}

function normalizePrunedActorClocks(clocks: ActorAgendaClock[]): ActorAgendaClock[] {
  return clocks.flatMap((c) => {
    if (!c || typeof c !== 'object') return [];
    const steps = (Array.isArray(c.steps) ? c.steps : []).flatMap((s) => {
      if (!s || !ne(s.stepId) || !ne(s.title) || !ne(s.defaultUnmannedAction)) return [];
      const tc = cleanOptStrs({ ...(s.triggerCondition ?? {}) }, [
        'targetEpisodeId',
        'customTableAssertion',
        'requiredLocationId',
      ]);
      const deps = (Array.isArray(s.resourceDependencies) ? s.resourceDependencies : []).filter(
        (d) => d && ne(d.refId) && ne(d.requirement),
      );
      const base = cleanOptStrs(
        {
          ...s,
          stepId: ne(s.stepId)!,
          title: ne(s.title)!,
          defaultUnmannedAction: ne(s.defaultUnmannedAction)!,
          triggerCondition: tc,
        },
        ['detectableSlipCue', 'manifestedEpisodeId'],
      );
      return [setOptArr(base, 'resourceDependencies', deps)];
    });
    const ruleSummary = ne(c.flipThreshold?.ruleSummary);
    if (
      !ne(c.clockId) ||
      !ne(c.projectId) ||
      !ne(c.actorId) ||
      !ne(c.actorName) ||
      !ne(c.agendaTitle) ||
      !ne(c.publicStance) ||
      !ne(c.privateScheme) ||
      !ne(c.unmannedOutcome) ||
      !ne(c.updatedAt) ||
      !ruleSummary ||
      steps.length === 0
    )
      return [];
    const recentMoves = (Array.isArray(c.recentMoves) ? c.recentMoves : []).flatMap((m) => {
      if (!m || !ne(m.moveId) || !ne(m.simTickId) || !ne(m.summary) || !ne(m.createdAt)) return [];
      const mv = cleanOptStrs(
        {
          ...m,
          moveId: ne(m.moveId)!,
          simTickId: ne(m.simTickId)!,
          summary: ne(m.summary)!,
          createdAt: ne(m.createdAt)!,
        },
        ['asOfEpisodeId'],
      );
      return [setOptArr(mv, 'involvedActorIds', neArr(m.involvedActorIds))];
    });
    const next = cleanOptStrs(
      {
        ...c,
        clockId: ne(c.clockId)!,
        projectId: ne(c.projectId)!,
        actorId: ne(c.actorId)!,
        actorName: ne(c.actorName)!,
        agendaTitle: ne(c.agendaTitle)!,
        publicStance: ne(c.publicStance)!,
        privateScheme: ne(c.privateScheme)!,
        unmannedOutcome: ne(c.unmannedOutcome)!,
        updatedAt: ne(c.updatedAt)!,
        activeSuperiorityChips: neArr(c.activeSuperiorityChips).slice(0, 5),
        flipThreshold: cleanOptStrs({ ...c.flipThreshold, ruleSummary }, ['triggerReason']),
        steps,
      },
      ['nextCollisionEpisodeId', 'nextCollisionHint', 'deferredUntilEpisodeId', 'lastSimTickId'],
    );
    return [setOptArr(next, 'recentMoves', recentMoves)];
  });
}

function normalizePrunedFactionClocks(clocks: FactionWorldClock[]): FactionWorldClock[] {
  return clocks.flatMap((f) => {
    if (
      !f ||
      !ne(f.clockId) ||
      !ne(f.projectId) ||
      !ne(f.title) ||
      !ne(f.stageLabel) ||
      !ne(f.nextStageEffectSummary)
    )
      return [];
    const bindings = (Array.isArray(f.customTableBindings) ? f.customTableBindings : []).flatMap(
      (b) =>
        b && ne(b.tableId) && ne(b.rowKey) && ne(b.columnKey)
          ? [
              cleanOptStrs(
                {
                  ...b,
                  tableId: ne(b.tableId)!,
                  rowKey: ne(b.rowKey)!,
                  columnKey: ne(b.columnKey)!,
                },
                ['tickFormulaExpr', 'triggerAssertionExpr'],
              ),
            ]
          : [],
    );
    const next = cleanOptStrs(
      {
        ...f,
        clockId: ne(f.clockId)!,
        projectId: ne(f.projectId)!,
        title: ne(f.title)!,
        stageLabel: ne(f.stageLabel)!,
        nextStageEffectSummary: ne(f.nextStageEffectSummary)!,
      },
      [
        'ownerFactionId',
        'estimatedImpactEpisodeId',
        'deferredUntilEpisodeId',
        'lastSimTickId',
        'updatedAt',
      ],
    );
    return [
      setOptArr(
        setOptArr(next, 'customTableBindings', bindings),
        'affectedAtlasNodeIds',
        neArr(f.affectedAtlasNodeIds),
      ),
    ];
  });
}

function normalizePrunedRipples(ripples: CausalRipple[]): CausalRipple[] {
  return ripples.flatMap((r) => {
    if (
      !r ||
      !ne(r.rippleId) ||
      !ne(r.projectId) ||
      !ne(r.simTickId) ||
      !ne(r.originEventSummary) ||
      !ne(r.createdAt)
    )
      return [];
    const next = cleanOptStrs(
      {
        ...r,
        rippleId: ne(r.rippleId)!,
        projectId: ne(r.projectId)!,
        simTickId: ne(r.simTickId)!,
        originEventSummary: ne(r.originEventSummary)!,
        createdAt: ne(r.createdAt)!,
      },
      [
        'originNodeId',
        'targetNodeId',
        'estimatedArrivalEpisodeId',
        'consequenceSummary',
        'deferredUntilEpisodeId',
        'manifestedEpisodeId',
        'manifestedPatchId',
      ],
    );
    return [setOptArr(next, 'targetActorIds', neArr(r.targetActorIds))];
  });
}

function normalizePrunedPatches(patches: WorldSimPatch[]): WorldSimPatch[] {
  return patches.flatMap((p) =>
    p &&
    ne(p.simPatchId) &&
    ne(p.projectId) &&
    ne(p.simTickId) &&
    ne(p.subjectId) &&
    ne(p.fieldKey) &&
    ne(p.createdAt)
      ? [
          cleanOptStrs(
            {
              ...p,
              simPatchId: ne(p.simPatchId)!,
              projectId: ne(p.projectId)!,
              simTickId: ne(p.simTickId)!,
              subjectId: ne(p.subjectId)!,
              fieldKey: ne(p.fieldKey)!,
              createdAt: ne(p.createdAt)!,
            },
            ['asOfEpisodeId', 'manifestedPatchId', 'manifestedEpisodeId', 'supersededByPatchId'],
          ),
        ]
      : [],
  );
}
function normalizePrunedEdges(edges: WorldSimEdge[]): WorldSimEdge[] {
  return edges.flatMap((e) =>
    e &&
    ne(e.simEdgeId) &&
    ne(e.projectId) &&
    ne(e.simTickId) &&
    ne(e.fromActorId) &&
    ne(e.toActorId) &&
    ne(e.relationType) &&
    ne(e.summary) &&
    ne(e.createdAt) &&
    (e.track !== 'belief' || Boolean(ne(e.observerId)))
      ? [
          cleanOptStrs(
            {
              ...e,
              simEdgeId: ne(e.simEdgeId)!,
              projectId: ne(e.projectId)!,
              simTickId: ne(e.simTickId)!,
              fromActorId: ne(e.fromActorId)!,
              toActorId: ne(e.toActorId)!,
              relationType: ne(e.relationType)!,
              summary: ne(e.summary)!,
              createdAt: ne(e.createdAt)!,
            },
            ['observerId', 'asOfEpisodeId'],
          ),
        ]
      : [],
  );
}
function normalizePrunedOverlays(overlays: WorldSimAtlasOverlay[]): WorldSimAtlasOverlay[] {
  return overlays.flatMap((o) =>
    o && ne(o.overlayId) && ne(o.projectId) && ne(o.simTickId) && ne(o.updatedAt)
      ? [
          cleanOptStrs(
            {
              ...o,
              overlayId: ne(o.overlayId)!,
              projectId: ne(o.projectId)!,
              simTickId: ne(o.simTickId)!,
              updatedAt: ne(o.updatedAt)!,
            },
            ['atlasNodeId', 'atlasConnectionId', 'actorId', 'controlFactionId', 'label'],
          ),
        ]
      : [],
  );
}
function normalizePrunedAuditLogs(logs: WorldSimAuditLog[]): WorldSimAuditLog[] {
  return logs.flatMap((a) =>
    a &&
    ne(a.auditLogId) &&
    ne(a.projectId) &&
    ne(a.simTickId) &&
    ne(a.itemRefId) &&
    ne(a.ruleCode) &&
    ne(a.message) &&
    ne(a.createdAt)
      ? [
          {
            ...a,
            auditLogId: ne(a.auditLogId)!,
            projectId: ne(a.projectId)!,
            simTickId: ne(a.simTickId)!,
            itemRefId: ne(a.itemRefId)!,
            ruleCode: ne(a.ruleCode)!,
            message: ne(a.message)!,
            createdAt: ne(a.createdAt)!,
          },
        ]
      : [],
  );
}
function normalizePrunedLatestTick(tick: WorldSimTick | undefined): WorldSimTick | undefined {
  if (!tick) return undefined;
  const t = pruneRestrictedJsonValue([tick], ADULT_ONLY_PRUNE_OPTS)[0];
  if (!t || !ne(t.tickId) || !ne(t.projectId) || !ne(t.createdAt)) return undefined;
  const { prevSnapshotJson: _dropPrevSnapshot, ...withoutPrevSnapshot } = t;
  return cleanOptStrs(
    {
      ...withoutPrevSnapshot,
      tickId: ne(t.tickId)!,
      projectId: ne(t.projectId)!,
      createdAt: ne(t.createdAt)!,
      customDeltaIds: neArr(t.customDeltaIds),
      auditSummary: cleanOptStrs({ ...t.auditSummary }, ['note']),
    },
    ['asOfEpisodeId', 'gitAnchorSha'],
  );
}
function normalizePrunedPromotions(recs: PromotionRecommendation[]): PromotionRecommendation[] {
  return recs.flatMap((r) => {
    const eps = neArr(r?.evidenceEpisodes);
    return r && ne(r.characterId) && ne(r.characterName) && ne(r.reasonSummary) && eps.length > 0
      ? [
          {
            ...r,
            characterId: ne(r.characterId)!,
            characterName: ne(r.characterName)!,
            reasonSummary: ne(r.reasonSummary)!,
            evidenceEpisodes: eps,
          },
        ]
      : [];
  });
}
function matchesAdultActorId(id: string | undefined, adultActorIds: ReadonlySet<string>): boolean {
  if (!id || adultActorIds.size === 0) return false;
  if (adultActorIds.has(id)) return true;
  const colon = id.indexOf(':');
  return colon > 0 && adultActorIds.has(id.slice(colon + 1));
}

function isReadonlyIdSet(v: unknown): v is ReadonlySet<string> {
  return v instanceof Set;
}
function resolveWorldSimTrackScope(
  scope?: ReadonlySet<string> | WorldSimTrackFilterScope,
  latestTick?: WorldSimTick,
): Required<WorldSimTrackFilterScope> {
  const adultActorIds = isReadonlyIdSet(scope) ? scope : (scope?.adultActorIds ?? EMPTY_ID_SET);
  const adultEpisodeIds = isReadonlyIdSet(scope)
    ? EMPTY_ID_SET
    : (scope?.adultEpisodeIds ?? EMPTY_ID_SET);
  const baseTicks = isReadonlyIdSet(scope) ? EMPTY_ID_SET : (scope?.adultTickIds ?? EMPTY_ID_SET);
  const adultTickIds =
    latestTick?.asOfEpisodeId && adultEpisodeIds.has(latestTick.asOfEpisodeId.trim())
      ? new Set([...baseTicks, latestTick.tickId])
      : baseTicks;
  return { adultActorIds, adultEpisodeIds, adultTickIds };
}
function filterActorClocksForTrack(
  clocks: readonly ActorAgendaClock[],
  s: Required<WorldSimTrackFilterScope>,
): ActorAgendaClock[] {
  const filtered = clocks.flatMap((c) => {
    if (
      matchesAdultActorId(c.actorId, s.adultActorIds) ||
      (c.lastSimTickId && s.adultTickIds.has(c.lastSimTickId)) ||
      (c.nextCollisionEpisodeId && s.adultEpisodeIds.has(c.nextCollisionEpisodeId)) ||
      (c.deferredUntilEpisodeId && s.adultEpisodeIds.has(c.deferredUntilEpisodeId))
    )
      return [];
    const steps = c.steps
      .filter(
        (st) =>
          !(st.manifestedEpisodeId && s.adultEpisodeIds.has(st.manifestedEpisodeId)) &&
          !(
            st.triggerCondition?.targetEpisodeId &&
            s.adultEpisodeIds.has(st.triggerCondition.targetEpisodeId)
          ),
      )
      .map((st) =>
        st.resourceDependencies
          ? {
              ...st,
              resourceDependencies: st.resourceDependencies.filter(
                (d) => !matchesAdultActorId(d.refId, s.adultActorIds),
              ),
            }
          : st,
      );
    if (steps.length === 0) return [];
    const recentMoves = c.recentMoves?.flatMap((m) => {
      if (
        s.adultTickIds.has(m.simTickId) ||
        (m.asOfEpisodeId && s.adultEpisodeIds.has(m.asOfEpisodeId))
      )
        return [];
      if (!m.involvedActorIds?.length) return [m];
      const safe = m.involvedActorIds.filter((id) => !matchesAdultActorId(id, s.adultActorIds));
      return safe.length > 0 ? [{ ...m, involvedActorIds: safe }] : [];
    });
    return [{ ...c, steps, ...(c.recentMoves ? { recentMoves } : {}) }];
  });
  return normalizePrunedActorClocks(pruneRestrictedJsonValue(filtered, ADULT_ONLY_PRUNE_OPTS));
}
function filterFactionClocksForTrack(
  clocks: readonly FactionWorldClock[],
  s: Required<WorldSimTrackFilterScope>,
): FactionWorldClock[] {
  const filtered = clocks.flatMap((f) => {
    if (
      matchesAdultActorId(f.ownerFactionId, s.adultActorIds) ||
      (f.lastSimTickId && s.adultTickIds.has(f.lastSimTickId)) ||
      (f.estimatedImpactEpisodeId && s.adultEpisodeIds.has(f.estimatedImpactEpisodeId)) ||
      (f.deferredUntilEpisodeId && s.adultEpisodeIds.has(f.deferredUntilEpisodeId))
    )
      return [];
    if (!f.affectedAtlasNodeIds?.length) return [f];
    const safeNodes = f.affectedAtlasNodeIds.filter(
      (id) => !matchesAdultActorId(id, s.adultActorIds),
    );
    return safeNodes.length > 0 ? [{ ...f, affectedAtlasNodeIds: safeNodes }] : [];
  });
  return normalizePrunedFactionClocks(pruneRestrictedJsonValue(filtered, ADULT_ONLY_PRUNE_OPTS));
}
function filterRipplesForTrack(
  ripples: readonly CausalRipple[],
  s: Required<WorldSimTrackFilterScope>,
): CausalRipple[] {
  const filtered = ripples.flatMap((r) => {
    if (
      s.adultTickIds.has(r.simTickId) ||
      matchesAdultActorId(r.originNodeId, s.adultActorIds) ||
      matchesAdultActorId(r.targetNodeId, s.adultActorIds) ||
      (r.estimatedArrivalEpisodeId && s.adultEpisodeIds.has(r.estimatedArrivalEpisodeId)) ||
      (r.deferredUntilEpisodeId && s.adultEpisodeIds.has(r.deferredUntilEpisodeId)) ||
      (r.manifestedEpisodeId && s.adultEpisodeIds.has(r.manifestedEpisodeId))
    )
      return [];
    if (!r.targetActorIds?.length) return [r];
    const safeTargets = r.targetActorIds.filter((id) => !matchesAdultActorId(id, s.adultActorIds));
    return safeTargets.length > 0 ? [{ ...r, targetActorIds: safeTargets }] : [];
  });
  return normalizePrunedRipples(pruneRestrictedJsonValue(filtered, ADULT_ONLY_PRUNE_OPTS));
}
function filterPatchesForTrack(
  patches: readonly WorldSimPatch[],
  s: Required<WorldSimTrackFilterScope>,
): WorldSimPatch[] {
  return normalizePrunedPatches(
    pruneRestrictedJsonValue(
      patches.filter(
        (p) =>
          !s.adultTickIds.has(p.simTickId) &&
          !matchesAdultActorId(p.subjectId, s.adultActorIds) &&
          !(p.asOfEpisodeId && s.adultEpisodeIds.has(p.asOfEpisodeId)) &&
          !(p.manifestedEpisodeId && s.adultEpisodeIds.has(p.manifestedEpisodeId)),
      ),
      ADULT_ONLY_PRUNE_OPTS,
    ),
  );
}
function filterEdgesForTrack(
  edges: readonly WorldSimEdge[],
  s: Required<WorldSimTrackFilterScope>,
): WorldSimEdge[] {
  return normalizePrunedEdges(
    pruneRestrictedJsonValue(
      edges.filter(
        (e) =>
          !s.adultTickIds.has(e.simTickId) &&
          !matchesAdultActorId(e.fromActorId, s.adultActorIds) &&
          !matchesAdultActorId(e.toActorId, s.adultActorIds) &&
          !matchesAdultActorId(e.observerId, s.adultActorIds) &&
          !(e.asOfEpisodeId && s.adultEpisodeIds.has(e.asOfEpisodeId)),
      ),
      ADULT_ONLY_PRUNE_OPTS,
    ),
  );
}
function filterOverlaysForTrack(
  overlays: readonly WorldSimAtlasOverlay[],
  s: Required<WorldSimTrackFilterScope>,
): WorldSimAtlasOverlay[] {
  return normalizePrunedOverlays(
    pruneRestrictedJsonValue(
      overlays.filter(
        (o) =>
          !s.adultTickIds.has(o.simTickId) &&
          !matchesAdultActorId(o.actorId, s.adultActorIds) &&
          !matchesAdultActorId(o.controlFactionId, s.adultActorIds) &&
          !matchesAdultActorId(o.atlasNodeId, s.adultActorIds),
      ),
      ADULT_ONLY_PRUNE_OPTS,
    ),
  );
}

export function normalizeWorldSimDashboardStateForTrack(
  rawState: WorldSimDashboardState,
  allowAdult: boolean,
  adultScope?: ReadonlySet<string> | WorldSimTrackFilterScope,
): WorldSimDashboardState {
  if (allowAdult) return worldSimDashboardStateSchema.parse(rawState);
  const s = resolveWorldSimTrackScope(adultScope, rawState.latestTick);
  const activeActorClocks = filterActorClocksForTrack(rawState.activeActorClocks, s);
  const factionClocks = filterFactionClocksForTrack(rawState.factionClocks, s);
  const ripples = filterRipplesForTrack(rawState.ripples, s);
  const recentPatches = filterPatchesForTrack(rawState.recentPatches, s);
  const atlasOverlays = filterOverlaysForTrack(rawState.atlasOverlays, s);
  const keptRefIds = new Set<string>([
    ...activeActorClocks.map((c) => c.clockId),
    ...factionClocks.map((f) => f.clockId),
    ...ripples.map((r) => r.rippleId),
    ...recentPatches.map((p) => p.simPatchId),
    ...atlasOverlays.map((o) => o.overlayId),
  ]);
  const droppedRefIds = new Set<string>(
    [
      ...rawState.activeActorClocks.map((c) => c.clockId),
      ...rawState.factionClocks.map((f) => f.clockId),
      ...rawState.ripples.map((r) => r.rippleId),
      ...rawState.recentPatches.map((p) => p.simPatchId),
      ...rawState.atlasOverlays.map((o) => o.overlayId),
    ].filter((id) => !keptRefIds.has(id)),
  );
  const recentAuditLogs = normalizePrunedAuditLogs(
    pruneRestrictedJsonValue(
      rawState.recentAuditLogs.filter(
        (a) =>
          !s.adultTickIds.has(a.simTickId) &&
          !matchesAdultActorId(a.itemRefId, s.adultActorIds) &&
          !droppedRefIds.has(a.itemRefId),
      ),
      ADULT_ONLY_PRUNE_OPTS,
    ),
  );
  const promotionRecommendations = normalizePrunedPromotions(
    pruneRestrictedJsonValue(
      rawState.promotionRecommendations
        .filter((r) => !matchesAdultActorId(r.characterId, s.adultActorIds))
        .map((r) => ({
          ...r,
          evidenceEpisodes: r.evidenceEpisodes.filter((ep) => !s.adultEpisodeIds.has(ep)),
        })),
      ADULT_ONLY_PRUNE_OPTS,
    ),
  );
  const latestTick =
    rawState.latestTick &&
    !s.adultTickIds.has(rawState.latestTick.tickId) &&
    !(rawState.latestTick.asOfEpisodeId && s.adultEpisodeIds.has(rawState.latestTick.asOfEpisodeId))
      ? normalizePrunedLatestTick(rawState.latestTick)
      : undefined;
  return worldSimDashboardStateSchema.parse({
    ...rawState,
    activeActorClocks,
    factionClocks,
    ripples,
    recentPatches,
    atlasOverlays,
    recentAuditLogs,
    promotionRecommendations,
    ...(latestTick ? { latestTick } : { latestTick: undefined }),
    canRollbackLastTick: Boolean(latestTick && rawState.canRollbackLastTick),
  });
}

function sanitizeDocAndClocksForTrack(
  doc: LoadedProjectDocument,
  actorClocks: ActorAgendaClock[],
  allowAdult: boolean,
  projectPath?: string,
  adultScope?: Required<WorldSimTrackFilterScope>,
): { doc: LoadedProjectDocument; actorClocks: ActorAgendaClock[]; adultActorIds: Set<string> } {
  if (allowAdult) return { doc, actorClocks, adultActorIds: new Set() };
  const cardSchema = readCardSchemaSafe(projectPath);
  const adultActorIds = adultScope
    ? new Set(adultScope.adultActorIds)
    : new Set(
        (doc.asset_cards ?? []).filter((c) => isAdultOnlyAssetCard(c, cardSchema)).map((c) => c.id),
      );
  const filteredDoc: LoadedProjectDocument = {
    ...doc,
    ...(doc.asset_cards
      ? { asset_cards: doc.asset_cards.filter((c) => !adultActorIds.has(c.id)) }
      : {}),
  };
  const scope: Required<WorldSimTrackFilterScope> = adultScope ?? {
    adultActorIds,
    adultEpisodeIds: EMPTY_ID_SET,
    adultTickIds: EMPTY_ID_SET,
  };
  return {
    doc: pruneRestrictedJsonValue(filteredDoc, ADULT_ONLY_PRUNE_OPTS),
    actorClocks: filterActorClocksForTrack(actorClocks, scope),
    adultActorIds,
  };
}

function resolveWorldSimAllowAdult(
  projectPath: string,
  options?: { targetChapterId?: string; targetEpisodeId?: string; readContext?: unknown },
): boolean {
  const resolved = path.resolve(projectPath);
  return (
    !isShowcaseSandboxTarget({ projectPath: resolved }) &&
    resolveProjectEffectiveRatingTrack(resolved, options).allowAdult
  );
}

function rethrowIfWorldSimSecurityError(err: unknown): void {
  if (
    isShowcaseSandboxReadonlyError(err) ||
    (err instanceof Error && err.message.includes('cross-project access denied'))
  ) {
    throw err;
  }
}

export function sendWorldSimV2Changed(event: WorldSimV2ChangedEvent): void {
  let windows: BrowserWindow[];
  try {
    windows = electron.BrowserWindow?.getAllWindows?.() ?? [];
  } catch {
    return;
  }
  const targetKey = event.projectPath ? normalizeWorldSimProjectKey(event.projectPath) : '';
  for (const win of windows) {
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.())
      continue;
    if (typeof win.webContents.id === 'number') {
      const watchedDir = resolveSenderWatchedProjectDirSafe(win.webContents.id);
      if (!watchedDir || !targetKey || normalizeWorldSimProjectKey(watchedDir) !== targetKey)
        continue;
    }
    try {
      win.webContents.send(WORLD_SIM_V2_CHANGED_CHANNEL, event);
    } catch (err) {
      warnWorldSimSafe(
        { err: err instanceof Error ? err.message : String(err), event },
        'worldSimV2:changed broadcast failed (non-fatal)',
      );
    }
  }
}

// ── 内部读取辅助 ──

function resolveRegisteredProjectId(projectPath: string): string {
  const project = getProject(projectPath);
  if (!project) throw new Error(`项目未注册，无法访问世界模拟 V2：${projectPath}`);
  return project.projectId;
}

type LoadedProjectDocument = NonNullable<ReturnType<typeof desktopLocalBff.loadProject>>;

function loadProjectDocOptional(p: string, ro = false): LoadedProjectDocument | null {
  const fn = (ro && desktopLocalBff.loadProjectReadonly) || desktopLocalBff.loadProject;
  return typeof fn === 'function' ? ((fn(p) as LoadedProjectDocument) ?? null) : null;
}
function loadProjectDocStrict(projectPath: string, ro = false): LoadedProjectDocument {
  const doc = loadProjectDocOptional(projectPath, ro);
  if (!doc) throw new Error(`无法读取项目配置（project.yaml）：${projectPath}`);
  return doc;
}

function loadAtlasWorkspaceOptional(projectPath: string): AtlasWorkspace | null {
  try {
    const atlasFile = path.join(projectPath, 'maps', 'atlas.json');
    if (!existsSync(atlasFile)) return null;
    const raw = readFileSync(atlasFile, 'utf-8');
    const parsed = readAtlasDocument(raw);
    return parsed.status === 'ok' ? parsed.workspace : null;
  } catch {
    return null;
  }
}

function getCharacterCards(doc: LoadedProjectDocument): CharacterAssetCard[] {
  return (doc.asset_cards ?? []).filter(
    (card: AssetCard): card is CharacterAssetCard => card.type === 'character',
  );
}

function hasAnySeededNpcAutonomy(cards: readonly AssetCard[]): boolean {
  for (const card of cards) {
    if (card.type !== 'character' || !card.npcAutonomy) continue;
    const a = card.npcAutonomy;
    if (
      a.independentAgenda?.trim() ||
      a.localSuperiority?.trim() ||
      a.resourceCeiling?.trim() ||
      a.flipPrerequisites?.trim()
    ) {
      return true;
    }
  }
  return false;
}

function resolveProjectAutonomySnapshot(
  projectId: string,
  doc: LoadedProjectDocument,
): {
  configuredAutonomyMode?: WorldSimAutonomyMode;
  effectiveAutonomyMode: WorldSimAutonomyMode;
  isLegacySilentFallback: boolean;
  hasAnyNpcAutonomy: boolean;
  isNewOrEnabledProject: boolean;
} {
  const configuredAutonomyMode =
    doc.world_sim_v2?.autonomyMode ?? doc.creative_preferences?.worldSimAutonomyMode;
  const hasAnyNpcAutonomy =
    hasAnySeededNpcAutonomy(doc.asset_cards ?? []) || listActorAgendaClocks(projectId).length > 0;
  const hasCommittedTicks = listWorldSimTicks(projectId, { limit: 1 }).length > 0;
  const isNewOrEnabledProject =
    doc.world_sim_v2?.enabled === true || configuredAutonomyMode !== undefined || hasCommittedTicks;
  const effectiveAutonomyMode = resolveEffectiveWorldSimAutonomyMode(
    configuredAutonomyMode,
    hasAnyNpcAutonomy,
    isNewOrEnabledProject,
  );
  const isLegacySilentFallback =
    configuredAutonomyMode === undefined && !hasAnyNpcAutonomy && !isNewOrEnabledProject;

  return {
    ...(configuredAutonomyMode !== undefined ? { configuredAutonomyMode } : {}),
    effectiveAutonomyMode,
    isLegacySilentFallback,
    hasAnyNpcAutonomy,
    isNewOrEnabledProject,
  };
}

function hasAnyActiveSaNpcAutonomy(doc: LoadedProjectDocument): boolean {
  for (const card of getCharacterCards(doc)) {
    const tier = resolveEffectiveCharacterTier(card, doc.growth_curve);
    if (tier !== 'S' && tier !== 'A') continue;
    const a = card.npcAutonomy;
    if (!a) continue;
    if (
      a.independentAgenda?.trim() ||
      a.localSuperiority?.trim() ||
      a.resourceCeiling?.trim() ||
      a.flipPrerequisites?.trim()
    ) {
      return true;
    }
  }
  return false;
}

export function parseEpisodeOrdinalFallback(episodeId: string | undefined): number | undefined {
  if (!episodeId) return undefined;
  const trimmed = episodeId.trim();
  if (!trimmed) return undefined;
  const trailing = /(?:^|[-_:])(\d+)$/.exec(trimmed);
  if (trailing?.[1]) return Number(trailing[1]);
  const leading = /^(?:ep(?:isode)?|ch(?:apter)?)[-_]?(\d+)/i.exec(trimmed);
  if (leading?.[1]) return Number(leading[1]);
  const cn = /第\s*(\d+)\s*[章节回话]/.exec(trimmed);
  if (cn?.[1]) return Number(cn[1]);
  return undefined;
}

type WorldSliceWithPatches = ReturnType<typeof listWorldSlices>[number];

function resolveSliceEpisodeId(slice: { id: string; episodeId?: string }): string | undefined {
  const direct = slice.episodeId?.trim();
  if (direct) return direct;
  if (typeof parseEpisodeIdFromSliceId === 'function') {
    return parseEpisodeIdFromSliceId(slice.id)?.trim() || undefined;
  }
  const idx = slice.id.indexOf(':');
  return idx > 0 ? slice.id.slice(0, idx).trim() || undefined : undefined;
}

function buildEpisodeOrderIndex(
  doc: LoadedProjectDocument,
  slices?: readonly WorldSliceWithPatches[],
): { orderedEpisodeIds: string[]; episodeOrderById: Map<string, number> } {
  const orderedEpisodeIds: string[] = [];
  const episodeOrderById = new Map<string, number>();
  const pushCanonical = (id: string | undefined) => {
    const clean = id?.trim();
    if (!clean || episodeOrderById.has(clean)) return;
    episodeOrderById.set(clean, orderedEpisodeIds.length);
    orderedEpisodeIds.push(clean);
  };
  const sortedOutlines = [...(doc.episode_outlines ?? [])].sort(
    (a, b) => (a.index ?? 0) - (b.index ?? 0),
  );
  for (const ep of sortedOutlines) {
    pushCanonical(ep.id);
  }
  const chapters = (doc.novel?.chapters ?? []) as Array<{
    id?: string;
    sort_order?: number;
    episodeRefs?: string[];
  }>;
  const sortedChapters = [...chapters].sort(
    (a, b) => (a.sort_order ?? Number.MAX_SAFE_INTEGER) - (b.sort_order ?? Number.MAX_SAFE_INTEGER),
  );
  if (orderedEpisodeIds.length === 0) {
    for (const ch of sortedChapters) {
      pushCanonical(ch.id);
    }
  } else {
    // Map chapter IDs that reference known outlines to the same 0-based order without
    // appending chapter aliases after all outlines with inflated indices.
    for (const ch of sortedChapters) {
      const chId = ch.id?.trim();
      if (!chId || episodeOrderById.has(chId)) continue;
      const matchedOrders = (ch.episodeRefs ?? [])
        .map((ref) => episodeOrderById.get(ref.trim()))
        .filter((ord): ord is number => ord !== undefined);
      if (matchedOrders.length > 0) {
        episodeOrderById.set(chId, Math.max(...matchedOrders));
      }
    }
  }
  if (orderedEpisodeIds.length === 0 && slices && slices.length > 0) {
    const sortedSlices = [...slices].sort((a, b) => a.storyTime - b.storyTime);
    for (const slice of sortedSlices) {
      pushCanonical(resolveSliceEpisodeId(slice));
    }
  }
  return { orderedEpisodeIds, episodeOrderById };
}

interface WorldSimEpisodeHorizon {
  orderedEpisodeIds: string[];
  episodeOrderById: Map<string, number>;
  targetEpisodeId?: string;
  targetEpisodeOrder?: number;
  isEpisodeWithinHorizon: (candidateEpisodeId: string | undefined) => boolean;
  eligibleSlices: WorldSliceWithPatches[];
  worldPatches: WorldPatch[];
  maxStoryTime: number;
  asOfStoryTime?: number;
  eligibleTicks: WorldSimTick[];
  tickById: Map<string, WorldSimTick>;
  hasExcludedFutureTicks: boolean;
  accumulatedDays: number;
  currentStoryTimeDays: number;
}

/** Resolve episode horizon by canonical chapter/episode order, clamping slices, patches, and ticks to prevent spoilers. */
export function resolveWorldSimEpisodeHorizon(
  doc: LoadedProjectDocument,
  allSlices: readonly WorldSliceWithPatches[],
  committedTicks: readonly WorldSimTick[],
  explicitTargetEpisodeId?: string,
): WorldSimEpisodeHorizon {
  const { orderedEpisodeIds, episodeOrderById } = buildEpisodeOrderIndex(doc, allSlices);

  const cleanTargetEpisodeId = explicitTargetEpisodeId?.trim() || undefined;
  const targetKnownOrder =
    cleanTargetEpisodeId !== undefined ? episodeOrderById.get(cleanTargetEpisodeId) : undefined;
  // Normalize fallback ordinals to 1-based so 0-based `episodeOrderById` indices
  // never collide off-by-one with 1-based `parseEpisodeOrdinalFallback` numbers.
  const targetFallbackOrder =
    cleanTargetEpisodeId !== undefined
      ? (parseEpisodeOrdinalFallback(cleanTargetEpisodeId) ??
        (targetKnownOrder !== undefined ? targetKnownOrder + 1 : undefined))
      : undefined;
  const targetEpisodeOrder =
    targetKnownOrder ??
    (targetFallbackOrder !== undefined ? Math.max(0, targetFallbackOrder - 1) : undefined);

  const isEpisodeWithinHorizon = (candidateEpisodeId: string | undefined): boolean => {
    if (cleanTargetEpisodeId === undefined) return true;
    const cleanCandidate = candidateEpisodeId?.trim();
    if (!cleanCandidate) return true;
    if (cleanCandidate === cleanTargetEpisodeId) return true;
    const candidateKnownOrder = episodeOrderById.get(cleanCandidate);
    if (candidateKnownOrder !== undefined && targetKnownOrder !== undefined) {
      return candidateKnownOrder <= targetKnownOrder;
    }
    const candidateFallback =
      parseEpisodeOrdinalFallback(cleanCandidate) ??
      (candidateKnownOrder !== undefined ? candidateKnownOrder + 1 : undefined);
    if (candidateFallback !== undefined && targetFallbackOrder !== undefined) {
      return candidateFallback <= targetFallbackOrder;
    }
    // Fail-closed：显式指定截止章节时，无法确定早于截止章的未知章节绝不泄露进当前视界。
    return false;
  };

  let eligibleSlices: WorldSliceWithPatches[];
  let asOfStoryTime: number | undefined;
  let maxStoryTime = 0;

  if (cleanTargetEpisodeId === undefined) {
    eligibleSlices = [...allSlices];
    for (const slice of eligibleSlices) {
      if (slice.storyTime > maxStoryTime) maxStoryTime = slice.storyTime;
    }
    asOfStoryTime = eligibleSlices.length > 0 ? maxStoryTime : undefined;
  } else {
    const inHorizonAttributed: WorldSliceWithPatches[] = [];
    const futureAttributed: WorldSliceWithPatches[] = [];
    const unattributed: WorldSliceWithPatches[] = [];

    for (const slice of allSlices) {
      const sliceEpId = resolveSliceEpisodeId(slice);
      if (!sliceEpId) {
        unattributed.push(slice);
      } else if (isEpisodeWithinHorizon(sliceEpId)) {
        inHorizonAttributed.push(slice);
      } else {
        futureAttributed.push(slice);
      }
    }

    let maxInHorizonSceneTime: number | undefined;
    const sceneNodes = (doc.scene_graph as SceneGraph | undefined)?.nodes ?? [];
    for (const node of sceneNodes) {
      if (
        node &&
        typeof node.storyTime === 'number' &&
        Number.isFinite(node.storyTime) &&
        node.episodeId &&
        isEpisodeWithinHorizon(node.episodeId)
      ) {
        maxInHorizonSceneTime =
          maxInHorizonSceneTime === undefined
            ? node.storyTime
            : Math.max(maxInHorizonSceneTime, node.storyTime);
      }
    }

    let maxAttributedTime: number | undefined;
    for (const slice of inHorizonAttributed) {
      maxAttributedTime =
        maxAttributedTime === undefined
          ? slice.storyTime
          : Math.max(maxAttributedTime, slice.storyTime);
    }

    let minFutureTime: number | undefined;
    for (const slice of futureAttributed) {
      minFutureTime =
        minFutureTime === undefined ? slice.storyTime : Math.min(minFutureTime, slice.storyTime);
    }

    let ceilingStoryTime: number;
    if (maxAttributedTime !== undefined && maxInHorizonSceneTime !== undefined) {
      ceilingStoryTime = Math.max(maxAttributedTime, maxInHorizonSceneTime);
    } else if (maxAttributedTime !== undefined) {
      ceilingStoryTime = maxAttributedTime;
    } else if (maxInHorizonSceneTime !== undefined) {
      ceilingStoryTime = maxInHorizonSceneTime;
    } else if (minFutureTime !== undefined) {
      ceilingStoryTime = Math.min(0, minFutureTime - 1);
    } else {
      ceilingStoryTime = 0;
    }

    const eligibleUnattributed = unattributed.filter((slice) => {
      if (slice.storyTime > ceilingStoryTime) return false;
      if (
        minFutureTime !== undefined &&
        slice.storyTime >= minFutureTime &&
        (maxAttributedTime === undefined || slice.storyTime > maxAttributedTime)
      ) {
        return false;
      }
      return true;
    });

    const eligibleSet = new Set<WorldSliceWithPatches>([
      ...inHorizonAttributed,
      ...eligibleUnattributed,
    ]);
    eligibleSlices = allSlices.filter((s) => eligibleSet.has(s));
    maxStoryTime =
      eligibleSlices.length > 0
        ? eligibleSlices.reduce((m, s) => Math.max(m, s.storyTime), eligibleSlices[0]!.storyTime)
        : ceilingStoryTime;
    asOfStoryTime = ceilingStoryTime;
  }

  const worldPatches: WorldPatch[] = [];
  for (const slice of eligibleSlices) {
    for (const patch of slice.patches ?? []) {
      if (asOfStoryTime !== undefined && patch.storyTime > asOfStoryTime) continue;
      worldPatches.push(patch);
    }
  }

  const tickById = new Map<string, WorldSimTick>();
  for (const tick of committedTicks) {
    tickById.set(tick.tickId, tick);
  }

  const eligibleTicks =
    cleanTargetEpisodeId === undefined
      ? [...committedTicks]
      : committedTicks.filter((t) => !t.asOfEpisodeId || isEpisodeWithinHorizon(t.asOfEpisodeId));
  const hasExcludedFutureTicks = eligibleTicks.length < committedTicks.length;
  const accumulatedDays = eligibleTicks.reduce((sum, tick) => sum + tick.storyTimeDeltaDays, 0);
  const currentStoryTimeDays = accumulatedDays > 0 ? accumulatedDays : Math.max(0, maxStoryTime);

  return {
    orderedEpisodeIds,
    episodeOrderById,
    ...(cleanTargetEpisodeId !== undefined ? { targetEpisodeId: cleanTargetEpisodeId } : {}),
    ...(targetEpisodeOrder !== undefined ? { targetEpisodeOrder } : {}),
    isEpisodeWithinHorizon,
    eligibleSlices,
    worldPatches,
    maxStoryTime,
    ...(asOfStoryTime !== undefined ? { asOfStoryTime } : {}),
    eligibleTicks,
    tickById,
    hasExcludedFutureTicks,
    accumulatedDays,
    currentStoryTimeDays,
  };
}

interface FilteredHorizonRipples {
  /** 在目标章节地平线内合理可见的涟漪集合（含时间降级为 in_transit 的已触发未达涟漪）。 */
  visibleRipples: CausalRipple[];
  /** 在目标章节地平线内已抵达的涟漪（可参与碰撞简报与人物已知情报）。 */
  arrivedRipples: CausalRipple[];
  /** 在目标章节地平线内已触发但尚未抵达的涟漪（仅作人物认知盲区，绝不提前解锁知情）。 */
  inTransitRipples: CausalRipple[];
}

function filterRipplesForHorizon(
  ripples: readonly CausalRipple[],
  horizon: WorldSimEpisodeHorizon,
): FilteredHorizonRipples {
  const visibleRipples: CausalRipple[] = [];
  const arrivedRipples: CausalRipple[] = [];
  const inTransitRipples: CausalRipple[] = [];

  for (const ripple of ripples) {
    if (horizon.targetEpisodeId === undefined) {
      visibleRipples.push(ripple);
      if (ripple.status === 'arrived') arrivedRipples.push(ripple);
      else if (ripple.status === 'in_transit') inTransitRipples.push(ripple);
      continue;
    }

    const originTick = horizon.tickById.get(ripple.simTickId);
    // 1. 未来章节 tick 触发的涟漪：在目标章节时源事件尚未发生，严格剔除防剧透。
    if (originTick?.asOfEpisodeId && !horizon.isEpisodeWithinHorizon(originTick.asOfEpisodeId)) {
      continue;
    }
    // 2. 若已排除未来推演 tick，则出发时刻晚于当前累计天数的涟漪同样属于未来源事件，严格剔除。
    if (horizon.hasExcludedFutureTicks && ripple.departStoryTimeDays > horizon.accumulatedDays) {
      continue;
    }

    const arrivalIsFuture = Boolean(
      ripple.estimatedArrivalEpisodeId &&
        !horizon.isEpisodeWithinHorizon(ripple.estimatedArrivalEpisodeId),
    );
    const originProvenInHorizon = Boolean(
      originTick?.asOfEpisodeId && horizon.isEpisodeWithinHorizon(originTick.asOfEpisodeId),
    );

    if (arrivalIsFuture) {
      // 仅当源事件确已在本章或前序章节触发（originProvenInHorizon），才作为「已触发未达」在途盲区保留；
      // 未锚定前序源事件却指向未来章的预设涟漪按 fail-closed 剔除，绝不剧透未来章预设。
      if (!originProvenInHorizon) {
        continue;
      }
      if (ripple.status === 'arrived' || ripple.status === 'in_transit') {
        const downgraded: CausalRipple = { ...ripple, status: 'in_transit' };
        visibleRipples.push(downgraded);
        inTransitRipples.push(downgraded);
      } else {
        visibleRipples.push(ripple);
      }
      continue;
    }

    // 3. 源事件在当前地平线内，但按旧累计天数尚未抵达（后章 tick 才将其标为 arrived）→ 还原为 in_transit。
    if (
      horizon.hasExcludedFutureTicks &&
      ripple.status === 'arrived' &&
      ripple.etaStoryTimeDays > horizon.accumulatedDays
    ) {
      const downgraded: CausalRipple = { ...ripple, status: 'in_transit' };
      visibleRipples.push(downgraded);
      inTransitRipples.push(downgraded);
      continue;
    }

    visibleRipples.push(ripple);
    if (ripple.status === 'arrived') arrivedRipples.push(ripple);
    else if (ripple.status === 'in_transit') inTransitRipples.push(ripple);
  }

  return { visibleRipples, arrivedRipples, inTransitRipples };
}

function loadCustomTableSnapshots(
  projectId: string,
  allowAdult = true,
  adultSubjectIds?: ReadonlySet<string>,
): WorldSimCustomTableSnapshot[] {
  const opts = { allowAdult, ...(adultSubjectIds ? { adultSubjectIds } : {}) };
  const summaries = listCustomWorldTables(projectId, opts);
  const snapshots: WorldSimCustomTableSnapshot[] = [];
  for (const summary of summaries) {
    const detail = getCustomWorldTable(projectId, summary.tableId, opts);
    if (!detail) continue;
    snapshots.push({ tableId: detail.tableId, def: detail.def, rows: detail.rows });
  }
  return snapshots;
}

function computePromotionRecommendations(
  projectId: string,
  doc: LoadedProjectDocument,
): PromotionRecommendation[] {
  const charCards = getCharacterCards(doc);
  if (charCards.length === 0) return [];

  const sTierIds = new Set<string>();
  const bcCandidates: Array<{ card: CharacterAssetCard; tier: 'B' | 'C' }> = [];
  for (const card of charCards) {
    const tier = resolveEffectiveCharacterTier(card, doc.growth_curve);
    if (tier === 'S') {
      sTierIds.add(card.id);
    } else if (tier === 'B' || tier === 'C') {
      bcCandidates.push({ card, tier });
    }
  }
  if (bcCandidates.length === 0) return [];

  // 聚合 closure_mention 统计（只读容错）
  const mentionStatsByEntry = new Map<
    string,
    {
      presentEpisodes: Set<string>;
      totalCoarseMentions: number;
      stateChangedChapters: number;
    }
  >();
  try {
    const rows = getDb()
      .prepare(
        `SELECT entry_id, episode_id, presence, coarse_count, state_changed
         FROM closure_mention
         WHERE project_id = ?`,
      )
      .all(projectId) as Array<{
      entry_id: string;
      episode_id: string;
      presence: string;
      coarse_count: number;
      state_changed: number;
    }>;
    for (const row of rows) {
      let stat = mentionStatsByEntry.get(row.entry_id);
      if (!stat) {
        stat = {
          presentEpisodes: new Set<string>(),
          totalCoarseMentions: 0,
          stateChangedChapters: 0,
        };
        mentionStatsByEntry.set(row.entry_id, stat);
      }
      if (row.presence === 'present' || row.presence === 'on_stage') {
        stat.presentEpisodes.add(row.episode_id);
      }
      stat.totalCoarseMentions += Number(row.coarse_count ?? 0);
      if (Number(row.state_changed ?? 0) > 0) {
        stat.stateChangedChapters += 1;
      }
    }
  } catch {
    // 若 closure_mention 未初始化则静默降级为 0 统计。
  }

  // 统计每个候选人物与 S 级核心人物的有效关系因果边数（derived 蓝图关系图 + active 暗流边）
  const sTierEdgeCountByActor = new Map<string, number>();
  const bumpEdge = (actorId: string) => {
    sTierEdgeCountByActor.set(actorId, (sTierEdgeCountByActor.get(actorId) ?? 0) + 1);
  };
  for (const edge of doc.relationship_graph?.edges ?? []) {
    if (sTierIds.has(edge.from) && !sTierIds.has(edge.to)) bumpEdge(edge.to);
    if (sTierIds.has(edge.to) && !sTierIds.has(edge.from)) bumpEdge(edge.from);
  }
  for (const simEdge of listWorldSimEdges(projectId, { status: 'active' })) {
    if (sTierIds.has(simEdge.fromActorId) && !sTierIds.has(simEdge.toActorId)) {
      bumpEdge(simEdge.toActorId);
    }
    if (sTierIds.has(simEdge.toActorId) && !sTierIds.has(simEdge.fromActorId)) {
      bumpEdge(simEdge.fromActorId);
    }
  }

  const recommendations: PromotionRecommendation[] = [];
  for (const { card, tier } of bcCandidates) {
    const stat =
      mentionStatsByEntry.get(card.id) ?? mentionStatsByEntry.get(`character:${card.id}`);
    const presentChapters = stat?.presentEpisodes.size ?? 0;
    const totalCoarseMentions = stat?.totalCoarseMentions ?? 0;
    const stateChangedChapters = stat?.stateChangedChapters ?? 0;
    const sTierCausalEdgeCount = sTierEdgeCountByActor.get(card.id) ?? 0;

    const qualifiesByEdges = sTierCausalEdgeCount >= 2 && presentChapters >= 2;
    const qualifiesByArc = presentChapters >= 3 && stateChangedChapters >= 1;
    const qualifiesByFrequency = presentChapters >= 4 && totalCoarseMentions >= 8;
    if (!qualifiesByEdges && !qualifiesByArc && !qualifiesByFrequency) continue;

    const evidenceEpisodes = [...(stat?.presentEpisodes ?? [])].sort();
    if (evidenceEpisodes.length === 0) continue;

    const reasons: string[] = [];
    if (qualifiesByEdges) {
      reasons.push(`已与 S 级核心角色建立 ${sTierCausalEdgeCount} 条因果关系边`);
    }
    if (presentChapters > 0) {
      reasons.push(`累计出场 ${presentChapters} 章`);
    }
    if (stateChangedChapters > 0) {
      reasons.push(`发生 ${stateChangedChapters} 次状态变化`);
    }

    recommendations.push(
      promotionRecommendationSchema.parse({
        characterId: card.id,
        characterName: card.name,
        fromTier: tier,
        toTier: 'A',
        presentChapters,
        totalCoarseMentions,
        stateChangedChapters,
        sTierCausalEdgeCount,
        reasonSummary: `${card.name}（${tier} 级）${reasons.join('，')}，适合晋升为 A 级活棋手`,
        evidenceEpisodes,
        suggestedAgendaSeedReady: !isAssetCardLocked(card),
      }),
    );
  }

  return recommendations.sort(
    (a, b) =>
      b.sTierCausalEdgeCount * 3 +
      b.presentChapters * 2 +
      b.stateChangedChapters -
      (a.sTierCausalEdgeCount * 3 + a.presentChapters * 2 + a.stateChangedChapters),
  );
}

// ── 驾驶舱状态装配 ──
export function buildWorldSimDashboardState(
  projectId: string,
  projectPath: string,
  options?: { targetChapterId?: string; targetEpisodeId?: string; syncAmendments?: boolean },
): WorldSimDashboardState {
  if (options?.syncAmendments) syncUndercurrentSupersessionWithAmendments(projectId);
  const doc = loadProjectDocStrict(projectPath, true);
  const allowAdult = resolveWorldSimAllowAdult(projectPath, options);
  const adultScope = allowAdult
    ? undefined
    : collectWorldSimAdultTrackScope(projectId, projectPath, doc);
  const effectiveDoc = sanitizeDocAndClocksForTrack(
    doc,
    [],
    allowAdult,
    projectPath,
    adultScope,
  ).doc;
  const autonomy = resolveProjectAutonomySnapshot(projectId, doc);
  const latestTick = getLatestCommittedSimTick(projectId) ?? undefined;
  return normalizeWorldSimDashboardStateForTrack(
    {
      projectId,
      ...(autonomy.configuredAutonomyMode !== undefined
        ? { configuredAutonomyMode: autonomy.configuredAutonomyMode }
        : {}),
      effectiveAutonomyMode: autonomy.effectiveAutonomyMode,
      isLegacySilentFallback: autonomy.isLegacySilentFallback,
      activeActorClocks: listActorAgendaClocks(projectId),
      factionClocks: listFactionWorldClocks(projectId),
      ripples: listCausalRipples(projectId, {
        status: [
          'in_transit',
          'arrived',
          'deferred_by_author',
          'ignored_by_author',
          'manifested_in_prose',
        ],
      }),
      recentPatches: loadDashboardRecentPatches(projectId, Boolean(options?.syncAmendments)),
      atlasOverlays: listWorldSimAtlasOverlays(projectId, { status: 'active' }),
      recentAuditLogs: listWorldSimAuditLogs(projectId, { limit: 100 }),
      promotionRecommendations: computePromotionRecommendations(projectId, effectiveDoc),
      ...(latestTick ? { latestTick } : {}),
      canRollbackLastTick: Boolean(latestTick),
      updatedAt: new Date().toISOString(),
    },
    allowAdult,
    adultScope,
  );
}

// ── WorldClockEngine Shell 端口装配 ──

export interface CreateShellWorldClockEnginePortsOptions {
  llm?: WorldSimLlmDriver;
  /** Primary ModelRef used by `llm`, preventing fallback from retrying the same refusing model. */
  currentModelRef?: ModelRef | (() => ModelRef | undefined);
  /** Optional fallback LLM factory invoked only on safety refusal when enhancedGeneration.safetyRefusalFallback is enabled. */
  createFallbackLlm?: (fallbackRef: ModelRef) => WorldSimLlmDriver;
  readModelConfig?: () => Pick<ModelConfig, 'keys' | 'enhancedGeneration' | 'taskModels'>;
  createCheckpoint?: typeof createMilestoneCheckpoint;
  asOfEpisodeId?: string;
  targetChapterId?: string;
  recentPublishedWrites?: readonly PublishedWorldSliceWrite[];
}

/** Wraps a WorldSim LLM driver so safety refusals retry once on a different configured fallback model when enabled. */
export function wrapWorldSimLlmWithEnhancedFallback(
  llm: WorldSimLlmDriver,
  options?: {
    readonly currentRef?: ModelRef | (() => ModelRef | undefined);
    readonly createFallbackLlm?: (fallbackRef: ModelRef) => WorldSimLlmDriver;
    readonly readModelConfig?: () => Pick<
      ModelConfig,
      'keys' | 'enhancedGeneration' | 'taskModels'
    >;
    readonly track?:
      | EnhancedPolicyTrack
      | EffectiveRatingTrack
      | (() => EnhancedPolicyTrack | EffectiveRatingTrack);
    readonly projectPath?: string;
  },
): WorldSimLlmDriver {
  const localOnly = isProjectLocalOnly(options?.projectPath);
  if (!options || (!options.createFallbackLlm && !localOnly)) return llm;
  const resolveCurrentRef = (
    cfg?: Pick<ModelConfig, 'keys' | 'enhancedGeneration' | 'taskModels'>,
  ): ModelRef | undefined => {
    if (typeof options.currentRef === 'function') return options.currentRef();
    if (options.currentRef) return options.currentRef;
    const attached = (llm as { modelRef?: ModelRef }).modelRef;
    if (attached?.keyId && attached?.modelId) return attached;
    const slot = cfg?.taskModels?.extraction ?? cfg?.taskModels?.dialogue;
    if (slot?.keyId && slot?.modelId) return { keyId: slot.keyId, modelId: slot.modelId };
    return undefined;
  };
  const readCfg = () => {
    if (options.readModelConfig) return options.readModelConfig();
    try {
      return readModelConfigFromDisk();
    } catch {
      return undefined;
    }
  };
  const assertPrimaryLocal = (cfg = readCfg() as ModelConfig | undefined) =>
    assertLocalOnlyPrimary(options.projectPath, resolveCurrentRef(cfg), 'worldsim', cfg);
  const resolveFallbackDriver = (): WorldSimLlmDriver | undefined => {
    const cfg = readCfg();
    const currentRef = resolveCurrentRef(cfg);
    const resolvedTrack = typeof options.track === 'function' ? options.track() : options.track;
    const fallbackRef = resolveEnhancedSafetyFallbackModelRef(currentRef, cfg, resolvedTrack, {
      localOnly,
    });
    return fallbackRef ? options.createFallbackLlm?.(fallbackRef) : undefined;
  };
  const wrapWithFallback = <TInput, TResult>(
    fn: (input: TInput) => Promise<TResult>,
    pickFallback: (driver: WorldSimLlmDriver) => ((input: TInput) => Promise<TResult>) | undefined,
  ) => {
    return async (input: TInput): Promise<TResult> => {
      if (localOnly) assertPrimaryLocal();
      try {
        return await fn(input);
      } catch (err) {
        if (!isEnhancedSafetyRefusalSignal(err)) throw err;
        const fallback = resolveFallbackDriver();
        const fallbackFn = fallback ? pickFallback(fallback) : undefined;
        if (!fallbackFn) throw err;
        return fallbackFn(input);
      }
    };
  };
  return {
    ...(llm.proposeActorMoves
      ? {
          proposeActorMoves: wrapWithFallback(llm.proposeActorMoves, (d) => d.proposeActorMoves),
        }
      : {}),
    ...(llm.auditProposal
      ? { auditProposal: wrapWithFallback(llm.auditProposal, (d) => d.auditProposal) }
      : {}),
  };
}

export function createShellWorldClockEnginePorts(
  projectPath: string,
  options?: CreateShellWorldClockEnginePortsOptions,
): WorldClockEnginePorts {
  const createCheckpointFn = options?.createCheckpoint ?? createMilestoneCheckpoint;

  return {
    loadState(projectId: string, asOfEpisodeId?: string): WorldSimEngineStateSnapshot {
      const doc = loadProjectDocStrict(projectPath);
      const autonomy = resolveProjectAutonomySnapshot(projectId, doc);
      const allSlices = listWorldSlices(projectId, { withPatches: true });
      const committedTicks = listWorldSimTicks(projectId, { status: 'committed', limit: 200 });
      const explicitCutoffEpisodeId = asOfEpisodeId ?? options?.asOfEpisodeId;
      const horizon = resolveWorldSimEpisodeHorizon(
        doc,
        allSlices,
        committedTicks,
        explicitCutoffEpisodeId,
      );
      const resolvedEpisodeId =
        explicitCutoffEpisodeId ?? horizon.orderedEpisodeIds[horizon.orderedEpisodeIds.length - 1];

      const allNonRolledBackRipples = listCausalRipples(projectId, {
        status: [
          'in_transit',
          'arrived',
          'manifested_in_prose',
          'deferred_by_author',
          'ignored_by_author',
        ],
      });
      const horizonRipples = filterRipplesForHorizon(
        allNonRolledBackRipples.filter((r) => r.status !== 'manifested_in_prose'),
        horizon,
      );

      const rawAtlasOverlays = listWorldSimAtlasOverlays(projectId, { status: 'active' });
      const eligibleAtlasOverlays =
        explicitCutoffEpisodeId === undefined
          ? rawAtlasOverlays
          : rawAtlasOverlays.filter((ov) => {
              const tick = horizon.tickById.get(ov.simTickId);
              return !tick?.asOfEpisodeId || horizon.isEpisodeWithinHorizon(tick.asOfEpisodeId);
            });

      const allowAdult = resolveWorldSimAllowAdult(projectPath, {
        ...(options?.targetChapterId ? { targetChapterId: options.targetChapterId } : {}),
        ...(resolvedEpisodeId ? { targetEpisodeId: resolvedEpisodeId } : {}),
      });
      const adultScope = allowAdult
        ? undefined
        : collectWorldSimAdultTrackScope(projectId, projectPath, doc, committedTicks);
      const prune = <T>(val: T): T =>
        allowAdult ? val : pruneRestrictedJsonValue(val, ADULT_ONLY_PRUNE_OPTS);
      const {
        doc: effectiveDoc,
        actorClocks: effectiveActorClocks,
        adultActorIds,
      } = sanitizeDocAndClocksForTrack(
        doc,
        listActorAgendaClocks(projectId),
        allowAdult,
        projectPath,
        adultScope,
      );
      const atlasWorkspace = loadAtlasWorkspaceOptional(projectPath);
      const prunedAtlasWorkspace = atlasWorkspace ? prune(atlasWorkspace) : null;
      const worldGuardrails = effectiveDoc.world_setting?.world_guardrails ?? null;
      const { temporalFacts, targetOrdinal } = loadReadonlyTemporalFactsForWorldSim({
        projectPath,
        projectId,
        doc: effectiveDoc,
        allowAdult,
        targetChapterId: options?.targetChapterId,
        targetEpisodeId: resolvedEpisodeId,
        fallbackOrderedEpisodeIds: horizon.orderedEpisodeIds,
      });
      const rippleInputs = projectWorldSimRippleInputs({
        assetCards: effectiveDoc.asset_cards ?? [],
        growthCurves: effectiveDoc.growth_curve,
        sceneGraph: doc.scene_graph as SceneGraph | undefined,
        atlasWorkspace,
        actorClocks: effectiveActorClocks,
        eligibleSlices: horizon.eligibleSlices,
        worldPatches: horizon.worldPatches,
        existingRipples: allNonRolledBackRipples,
        recentPublishedWrites: options?.recentPublishedWrites,
        asOfEpisodeId: resolvedEpisodeId,
        asOfStoryTime: horizon.asOfStoryTime ?? horizon.maxStoryTime,
        isEpisodeWithinHorizon: horizon.isEpisodeWithinHorizon,
        resolveSliceEpisodeId,
        allowAdult,
        adultScope,
      });
      return {
        projectId,
        configuredAutonomyMode: autonomy.configuredAutonomyMode ?? null,
        isNewOrEnabledProject: autonomy.isNewOrEnabledProject,
        assetCards: effectiveDoc.asset_cards ?? [],
        growthCurves: effectiveDoc.growth_curve,
        cardSchema: readCardSchemaOptionalSync(projectPath) ?? null,
        actorClocks: effectiveActorClocks,
        factionClocks: allowAdult
          ? listFactionWorldClocks(projectId)
          : filterFactionClocksForTrack(listFactionWorldClocks(projectId), adultScope!),
        ripples: allowAdult
          ? horizonRipples.visibleRipples
          : filterRipplesForTrack(horizonRipples.visibleRipples, adultScope!),
        atlasOverlays: allowAdult
          ? eligibleAtlasOverlays
          : filterOverlaysForTrack(eligibleAtlasOverlays, adultScope!),
        atlasWorkspace: prunedAtlasWorkspace,
        customTables: prune(loadCustomTableSnapshots(projectId, allowAdult, adultActorIds)),
        worldGuardrails: worldGuardrails ? prune(worldGuardrails) : null,
        currentStoryTimeDays: horizon.currentStoryTimeDays,
        currentStoryTime: horizon.maxStoryTime,
        allowAdult,
        ...rippleInputs,
        ...(targetOrdinal !== undefined ? { targetOrdinal } : {}),
        ...(resolvedEpisodeId ? { asOfEpisodeId: resolvedEpisodeId } : {}),
        ...(horizon.orderedEpisodeIds.length > 0
          ? { episodeOrderIds: horizon.orderedEpisodeIds }
          : {}),
        ...(temporalFacts.length > 0 ? { temporalFacts } : {}),
      };
    },

    async createSafetyAnchor(input) {
      const dbPrevSnapshotJson = JSON.stringify(captureWorldSimPreTickSnapshot(input.projectId));
      const cp: MilestoneCheckpointResult = await createCheckpointFn({
        projectPath,
        category: 'safety-anchor',
        label: input.label || `world-sim-v2:tick-${input.tickId}`,
        ...(options?.asOfEpisodeId ? { episodeId: options.asOfEpisodeId } : {}),
      });
      const gitAnchorSha = cp.oid ?? cp.headOid ?? undefined;
      return {
        saved: true,
        ...(gitAnchorSha ? { gitAnchorSha } : {}),
        prevSnapshotJson: dbPrevSnapshotJson,
        ...(cp.reason === 'not-git-repo'
          ? { warning: '当前项目未初始化 Git，已保存 SQLite 事务前像安全锚点' }
          : {}),
      };
    },

    commitTick(payload) {
      try {
        const guarded = guardWorldSimCommitPayload(
          projectPath,
          options?.targetChapterId,
          payload.tick.asOfEpisodeId ?? options?.asOfEpisodeId,
          payload,
        );
        if (guarded.blocked)
          return { committed: false, customDeltaIds: [], error: 'canon-memory-policy-isolated' };
        const p = guarded.payload;
        const res = commitSimTick({
          projectId: p.tick.projectId,
          tickId: p.tick.tickId,
          triggerKind: p.tick.triggerKind,
          autonomyMode: p.tick.autonomyMode,
          asOfEpisodeId: p.tick.asOfEpisodeId,
          storyTimeDeltaDays: p.tick.storyTimeDeltaDays,
          gitAnchorSha: p.tick.gitAnchorSha,
          auditSummary: p.tick.auditSummary,
          actorClocks: p.actorClocks,
          factionClocks: p.factionClocks,
          patches: p.patches,
          ripples: p.ripples,
          edges: p.edges,
          atlasOverlays: p.atlasOverlays,
          auditLogs: p.auditLogs,
          customTableMutations: p.customTableMutations.map((m) => ({
            tableId: m.tableId,
            ops: m.ops,
            storyTime: m.storyTime,
            episodeId: m.episodeId,
          })),
          createdAt: p.tick.createdAt,
        });
        return { committed: true, customDeltaIds: res.customDeltaIds };
      } catch (err) {
        return {
          committed: false,
          customDeltaIds: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    ...(options?.llm
      ? {
          llm: wrapWorldSimLlmWithEnhancedFallback(options.llm, {
            ...(options.currentModelRef !== undefined
              ? { currentRef: options.currentModelRef }
              : {}),
            ...(options.createFallbackLlm ? { createFallbackLlm: options.createFallbackLlm } : {}),
            ...(options.readModelConfig ? { readModelConfig: options.readModelConfig } : {}),
            projectPath,
            track: () =>
              resolveProjectEffectiveRatingTrack(projectPath, {
                ...(options.targetChapterId ? { targetChapterId: options.targetChapterId } : {}),
                ...(options.asOfEpisodeId ? { targetEpisodeId: options.asOfEpisodeId } : {}),
              }).track,
          }),
        }
      : {}),
  };
}

async function runShellWorldSimTick(
  projectPath: string,
  portsOptions: CreateShellWorldClockEnginePortsOptions,
  request: RunWorldSimTickRequest,
): Promise<RunWorldSimTickResult> {
  const basePorts = createShellWorldClockEnginePorts(projectPath, portsOptions);
  const snapshot = await basePorts.loadState(request.projectId, request.asOfEpisodeId);
  const triggerEvents = request.triggerEvents ?? snapshot.triggerEvents;
  const { triggerEvents: _liftedTriggers, ...stateWithoutTriggers } = snapshot;
  return desktopAgent
    .createWorldClockEngine({ ...basePorts, loadState: () => stateWithoutTriggers })
    .runTick({
      ...request,
      ...(triggerEvents && triggerEvents.length > 0 ? { triggerEvents } : {}),
    });
}

// ── 写前潜台词与暗流碰撞包 ──

function estimateCollisionChars(item: UndercurrentCollisionItem): number {
  return (
    item.sourceLabel.length +
    item.whatIsHappeningOffstage.length +
    item.howItMayCollideWithScene.length
  );
}

function estimateSubtextChars(item: SceneAgendaSubtextItem): number {
  return (
    item.actorName.length +
    item.publicStance.length +
    item.privateScheme.length +
    (item.localSuperiorityCards?.reduce((s, v) => s + v.length, 0) ?? 0) +
    (item.cognitiveBlindSpots?.reduce((s, v) => s + v.length, 0) ?? 0) +
    (item.dramaticMisalignmentCue?.length ?? 0)
  );
}

export function buildChapterSubtextPacket(
  projectId: string,
  projectPath: string,
  input: {
    episodeId: string;
    targetChapterId?: string;
    onStageCharacterIds?: readonly string[];
    sceneSummary?: string;
    locationIds?: readonly string[];
  },
): ChapterSubtextPacket {
  const doc = loadProjectDocStrict(projectPath);
  const autonomy = resolveProjectAutonomySnapshot(projectId, doc);
  const episodeId = input.episodeId;
  const allowAdult = resolveWorldSimAllowAdult(projectPath, {
    ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
    targetEpisodeId: episodeId,
  });
  const prune = <T>(val: T): T =>
    allowAdult ? val : pruneRestrictedJsonValue(val, ADULT_ONLY_PRUNE_OPTS);
  const rawActorClocks = listActorAgendaClocks(projectId).filter(
    (c) => c.authorOverride !== 'deferred' && c.authorOverride !== 'ignored',
  );
  const allSlices = listWorldSlices(projectId, { withPatches: true });
  const committedTicks = listWorldSimTicks(projectId, { status: 'committed', limit: 200 });
  const adultScope = allowAdult
    ? undefined
    : collectWorldSimAdultTrackScope(projectId, projectPath, doc, committedTicks);
  const { doc: effectiveDoc, actorClocks } = sanitizeDocAndClocksForTrack(
    doc,
    rawActorClocks,
    allowAdult,
    projectPath,
    adultScope,
  );
  const locationSet = new Set(input.locationIds ?? []);
  const sceneSummaryLower = (
    allowAdult ? (input.sceneSummary ?? '') : prune(input.sceneSummary ?? '')
  ).toLowerCase();
  const horizon = resolveWorldSimEpisodeHorizon(doc, allSlices, committedTicks, episodeId);
  const rawFactionClocks = listFactionWorldClocks(projectId).filter(
    (c) =>
      c.status !== 'archived' &&
      c.status !== 'manifested_in_prose' &&
      c.authorOverride !== 'deferred' &&
      c.authorOverride !== 'ignored' &&
      c.authorOverride !== 'paused',
  );
  const factionClocks = allowAdult
    ? rawFactionClocks
    : filterFactionClocksForTrack(rawFactionClocks, adultScope!);
  const rawActiveRipples = listCausalRipples(projectId, { status: ['arrived', 'in_transit'] });
  const rawHorizonRipples = filterRipplesForHorizon(rawActiveRipples, horizon);
  const horizonRipples = allowAdult
    ? rawHorizonRipples
    : {
        visibleRipples: filterRipplesForTrack(rawHorizonRipples.visibleRipples, adultScope!),
        arrivedRipples: filterRipplesForTrack(rawHorizonRipples.arrivedRipples, adultScope!),
        inTransitRipples: filterRipplesForTrack(rawHorizonRipples.inTransitRipples, adultScope!),
      };

  // 1. 筛选 Top 4 暗流碰撞（总字符预算 <= 900；passive_ledger 严格省略）
  const collisionCandidates: Array<{ score: number; item: UndercurrentCollisionItem }> = [];

  if (autonomy.effectiveAutonomyMode !== 'passive_ledger') {
    for (const ripple of horizonRipples.visibleRipples) {
      // 预计抵达章节在目标章节之后的涟漪不进入本章暗流碰撞（仅作为已触发在途盲区供人物认知隔离使用）。
      if (
        ripple.estimatedArrivalEpisodeId &&
        !horizon.isEpisodeWithinHorizon(ripple.estimatedArrivalEpisodeId)
      ) {
        continue;
      }
      const hitEpisode = ripple.estimatedArrivalEpisodeId === episodeId;
      const hitLocation = Boolean(ripple.targetNodeId && locationSet.has(ripple.targetNodeId));
      if (ripple.status !== 'arrived' && !hitEpisode && !hitLocation) continue;
      const score =
        (ripple.status === 'arrived' ? 50 : 25) + (hitEpisode ? 30 : 0) + (hitLocation ? 20 : 0);
      const offstage = ripple.originEventSummary?.trim();
      const collision = (
        ripple.consequenceSummary ?? `预计引发 ${ripple.expectedConsequenceKind}`
      ).trim();
      if (!offstage || !collision) continue;
      collisionCandidates.push({
        score,
        item: {
          itemId: ripple.rippleId,
          kind: 'causal_ripple',
          sourceLabel: `因果涟漪 · ${ripple.channelKind}`,
          whatIsHappeningOffstage: offstage,
          howItMayCollideWithScene: collision,
          isOptionalHook: true,
          ...(ripple.estimatedArrivalEpisodeId
            ? { targetEpisodeId: ripple.estimatedArrivalEpisodeId }
            : {}),
        },
      });
    }

    for (const clock of actorClocks) {
      if (
        clock.nextCollisionEpisodeId &&
        !horizon.isEpisodeWithinHorizon(clock.nextCollisionEpisodeId)
      ) {
        continue;
      }
      const hitEpisode = clock.nextCollisionEpisodeId === episodeId;
      const highPressure = clock.flipThreshold.currentPressure >= 80;
      const pinned = clock.authorOverride === 'pinned';
      if (!hitEpisode && !highPressure && !pinned) continue;
      const activeStep = clock.steps.find(
        (s) => s.status === 'in_progress' || s.status === 'pending',
      );
      const score = (pinned ? 60 : 0) + (hitEpisode ? 40 : 0) + (highPressure ? 35 : 0);
      const offstage = (activeStep?.defaultUnmannedAction ?? clock.privateScheme ?? '').trim();
      const collision = (
        clock.nextCollisionHint ??
        (highPressure
          ? `倒戈压力已达 ${clock.flipThreshold.currentPressure}/100，临近底线翻脸`
          : clock.unmannedOutcome) ??
        ''
      ).trim();
      if (!offstage || !collision) continue;
      collisionCandidates.push({
        score,
        item: {
          itemId: clock.clockId,
          kind: 'actor_agenda',
          sourceLabel: `${clock.actorName}（${clock.tier} 级）· ${clock.agendaTitle}`,
          whatIsHappeningOffstage: offstage,
          howItMayCollideWithScene: collision,
          isOptionalHook: !pinned,
          ...(clock.nextCollisionEpisodeId
            ? { targetEpisodeId: clock.nextCollisionEpisodeId }
            : {}),
        },
      });
    }

    for (const fClock of factionClocks) {
      if (
        fClock.estimatedImpactEpisodeId &&
        !horizon.isEpisodeWithinHorizon(fClock.estimatedImpactEpisodeId)
      ) {
        continue;
      }
      const hitEpisode = fClock.estimatedImpactEpisodeId === episodeId;
      const hitLocation = Boolean(
        fClock.affectedAtlasNodeIds?.some((nodeId) => locationSet.has(nodeId)),
      );
      const nearTrigger = fClock.segmentsFilled >= fClock.segmentsTotal - 1;
      if (!hitEpisode && !hitLocation && !nearTrigger) continue;
      const fTitle = ne(fClock.title);
      const fStage = ne(fClock.stageLabel);
      const fNext = ne(fClock.nextStageEffectSummary);
      if (!fTitle || !fStage || !fNext) continue;
      const score = (nearTrigger ? 45 : 20) + (hitEpisode ? 30 : 0) + (hitLocation ? 20 : 0);
      collisionCandidates.push({
        score,
        item: {
          itemId: fClock.clockId,
          kind: 'faction_clock',
          sourceLabel: `${fTitle}（${fClock.segmentsFilled}/${fClock.segmentsTotal}）`,
          whatIsHappeningOffstage: `当前阶段：${fStage}`,
          howItMayCollideWithScene: fNext,
          isOptionalHook: true,
          ...(fClock.estimatedImpactEpisodeId
            ? { targetEpisodeId: fClock.estimatedImpactEpisodeId }
            : {}),
        },
      });
    }
  }

  collisionCandidates.sort((a, b) => b.score - a.score);
  const undercurrentCollisions: UndercurrentCollisionItem[] = [];
  let collisionChars = 0;
  for (const cand of collisionCandidates) {
    if (undercurrentCollisions.length >= 4) break;
    const chars = estimateCollisionChars(cand.item);
    if (
      undercurrentCollisions.length > 0 &&
      collisionChars + chars > WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS
    ) {
      continue;
    }
    undercurrentCollisions.push(cand.item);
    collisionChars += chars;
  }

  // 2. 在场 S/A 活棋手潜台词卡（总字符预算 <= 1200）
  const onStageSet = new Set(input.onStageCharacterIds ?? []);
  const clockByActorId = new Map(actorClocks.map((c) => [c.actorId, c]));
  const charById = new Map(getCharacterCards(effectiveDoc).map((c) => [c.id, c]));
  const worldPatches: WorldPatch[] = prune(horizon.worldPatches);

  const sceneAgendaSubtexts: SceneAgendaSubtextItem[] = [];
  let subtextChars = 0;

  // Wave 19B-2 Hook #4: Author-locked `craftBlueprint.staging.subtext` is authoritative for this episode.
  const lockedSubtextsByActor = new Map<string, string[]>();
  const globalLockedSubtexts: string[] = [];
  const sceneGraph = effectiveDoc.scene_graph;
  if (sceneGraph?.nodes?.length) {
    const epCtx = effectiveDoc.episode_outlines?.length
      ? { episodes: effectiveDoc.episode_outlines }
      : undefined;
    for (const sc of sceneGraph.nodes) {
      if (!isSceneInEpisode(sc, episodeId, epCtx)) continue;
      const bp = sc.craftBlueprint;
      const lockedText = bp?.staging?.subtext?.trim();
      if (!lockedText) continue;
      const isAuthorLocked =
        bp?.authoredBy === 'author_discussion' ||
        bp?.authoredBy === 'manual_ui' ||
        bp?.authoredBy !== 'director_auto';
      if (!isAuthorLocked) continue;
      if (!globalLockedSubtexts.includes(lockedText)) globalLockedSubtexts.push(lockedText);
      for (const ref of sc.assetRefs ?? []) {
        const list = lockedSubtextsByActor.get(ref) ?? [];
        if (!list.includes(lockedText)) list.push(lockedText);
        lockedSubtextsByActor.set(ref, list);
      }
    }
  }

  for (const actorId of onStageSet) {
    const card = charById.get(actorId);
    if (!card) continue;
    const tier = resolveEffectiveCharacterTier(card, doc.growth_curve);
    if (tier !== 'S' && tier !== 'A') continue;

    const clock = clockByActorId.get(actorId);
    const dramaticBone = card.dramaticBone;
    const publicStance =
      clock?.publicStance?.trim() ||
      card.npcAutonomy?.independentAgenda?.trim() ||
      dramaticBone?.sociology?.trim() ||
      card.basics?.functionalRole?.trim() ||
      card.basics?.occupation?.trim() ||
      `${card.name} 的明面立场`;
    const basePrivateScheme =
      clock?.privateScheme?.trim() ||
      card.npcAutonomy?.independentAgenda?.trim() ||
      dramaticBone?.coreNeed?.trim() ||
      dramaticBone?.psychology?.trim() ||
      card.desireAndBottomline?.coreDesire?.trim() ||
      `${card.name} 保留自身筹码与独立利益`;
    const authoritativeLockedSubtext =
      lockedSubtextsByActor.get(card.id)?.[0] ?? globalLockedSubtexts[0];
    const privateScheme = authoritativeLockedSubtext
      ? basePrivateScheme.includes(authoritativeLockedSubtext)
        ? basePrivateScheme
        : `【作者锁定场潜台词（权威约束）】${authoritativeLockedSubtext}｜背景动机补充：${basePrivateScheme}`
      : basePrivateScheme;
    const superiorityCards = (
      clock && clock.activeSuperiorityChips.length > 0
        ? clock.activeSuperiorityChips.slice(0, 5)
        : card.npcAutonomy?.localSuperiority?.trim()
          ? [card.npcAutonomy.localSuperiority.trim()]
          : []
    )
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    // 基于物理认知隔离视图提取盲区/误判（显式传入目标章节 asOfStoryTime，严防后章事实倒灌）
    const inTransitForActor = horizonRipples.inTransitRipples.filter(
      (r) => !r.targetActorIds || r.targetActorIds.includes(card.id),
    );
    const isolatedView = desktopAgent.buildActorIsolatedWorldView({
      actorId: card.id,
      actorName: card.name,
      asOfEpisodeId: episodeId,
      ...(horizon.asOfStoryTime !== undefined ? { asOfStoryTime: horizon.asOfStoryTime } : {}),
      currentStoryTimeDays: horizon.currentStoryTimeDays,
      worldFacts: [],
      worldPatches,
      arrivedRipples: horizonRipples.arrivedRipples,
      inTransitRipples: inTransitForActor,
    });
    const blindSpots = [
      ...isolatedView.primaryMisbeliefs
        .map((m) => ne(m.perceivedSummary))
        .filter((s): s is string => Boolean(s))
        .map((s) => `误信：${s}`),
      ...inTransitForActor
        .map((r) => ne(r.originEventSummary))
        .filter((s): s is string => Boolean(s))
        .map((s) => `在途未达：${s}`),
    ].slice(0, 6);

    // 纯代码匹配戏剧错位 triggerSceneCues
    let dramaticMisalignmentCue: string | undefined;
    const misalignment = card.dramaticMisalignment;
    if (
      misalignment &&
      misalignment.triggerSceneCues.length > 0 &&
      ne(misalignment.innerTraitOrSkill) &&
      ne(misalignment.outerRoleOrContext) &&
      ne(misalignment.expectedIronyPayoff)
    ) {
      const matchedCue =
        sceneSummaryLower.length > 0
          ? misalignment.triggerSceneCues.find(
              (cue) => ne(cue) && sceneSummaryLower.includes(cue.toLowerCase()),
            )
          : undefined;
      if (matchedCue) {
        dramaticMisalignmentCue = `触发「${matchedCue}」：内在${ne(misalignment.innerTraitOrSkill)} × 外在${ne(misalignment.outerRoleOrContext)} → ${ne(misalignment.expectedIronyPayoff)}`;
      }
    }

    const item: SceneAgendaSubtextItem = {
      actorId: card.id,
      actorName: card.name,
      tier,
      publicStance,
      privateScheme,
      ...(superiorityCards && superiorityCards.length > 0
        ? { localSuperiorityCards: superiorityCards }
        : {}),
      ...(blindSpots.length > 0 ? { cognitiveBlindSpots: blindSpots } : {}),
      ...(dramaticMisalignmentCue ? { dramaticMisalignmentCue } : {}),
      ...(clock ? { flipPressure: clock.flipThreshold.currentPressure } : {}),
    };

    const chars = estimateSubtextChars(item);
    if (
      sceneAgendaSubtexts.length > 0 &&
      subtextChars + chars > WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS
    ) {
      break;
    }
    sceneAgendaSubtexts.push(item);
    subtextChars += chars;
  }

  return chapterSubtextPacketSchema.parse({
    projectId,
    episodeId,
    autonomyMode: autonomy.effectiveAutonomyMode,
    ...(undercurrentCollisions.length > 0 ? { undercurrentCollisions } : {}),
    ...(sceneAgendaSubtexts.length > 0 ? { sceneAgendaSubtexts } : {}),
    totalCharsEstimated: collisionChars + subtextChars,
  });
}

// ── 写后对账、异步推演调度与写前 initialArtifacts 生产接线 ──

const POST_PUBLISH_HANDOFF_TTL_MS = 10_000;
const recentPublishReconcileReceipts = new Map<
  string,
  { atMs: number; result: UndercurrentManifestationHookResult }
>();
const recentAutoScheduledGenerations = new Map<string, { generation: number; atMs: number }>();
const recentPublishTriggerWrites = new Map<
  string,
  { atMs: number; writes: readonly PublishedWorldSliceWrite[] }
>();
const inFlightAutoTicksByProject = new Map<string, Promise<void>>();
const wrappedChainRuntimes = new WeakSet<object>();

function notifyWorldSimTickCommitted(
  projectId: string,
  projectPath: string,
  result: Pick<RunWorldSimTickResult, 'tick' | 'customTableMutations'>,
): void {
  if (!result.tick) return;
  sendWorldSimV2Changed({
    projectId,
    projectPath,
    kind: 'tick-committed',
    tickId: result.tick.tickId,
  });
  if (result.customTableMutations.length > 0) sendWorldChanged({ projectId, kind: 'backfill' });
}

function warnWorldSimSafe(meta: Record<string, unknown>, message: string): void {
  try {
    getLogger().warn(meta, message);
  } catch {
    // Ignore logger unavailability in unit test environments.
  }
}

function makeProjectEpisodeKey(projectId: string, episodeId: string): string {
  return `${projectId}\u0000${episodeId}`;
}

function pruneExpiredHandoffEntries(nowMs: number): void {
  for (const map of [
    recentPublishReconcileReceipts,
    recentAutoScheduledGenerations,
    recentPublishTriggerWrites,
  ] as const) {
    for (const [key, entry] of map.entries()) {
      if (nowMs - entry.atMs > POST_PUBLISH_HANDOFF_TTL_MS) map.delete(key);
    }
  }
}

export function _resetWorldSimV2WiringStateForTest(): void {
  recentPublishReconcileReceipts.clear();
  recentAutoScheduledGenerations.clear();
  recentPublishTriggerWrites.clear();
  inFlightAutoTicksByProject.clear();
}

/**
 * 在 SQLite 层执行写后正文显化对账（将命中的活跃暗流补丁/涟漪/活棋手步骤标为 `manifested_in_prose`）。
 * 无暗流数据的老书直接快速返回零结果（零 DB 写副作用）。
 */
export function reconcileProjectUndercurrentManifestation(input: {
  projectId: string;
  projectPath?: string;
  episodeId: string;
  derivedPatches: readonly DerivedPatchManifestCandidate[];
}): UndercurrentManifestationHookResult {
  const { projectId, projectPath, episodeId, derivedPatches } = input;
  if (derivedPatches.length === 0) {
    return {
      manifestedPatchCount: 0,
      manifestedRippleCount: 0,
      manifestedStepCount: 0,
      manifestedPatches: [],
    };
  }

  const activeSimPatches = listWorldSimPatches(projectId, { status: 'active' });
  const activeRipples = listCausalRipples(projectId, { status: ['arrived', 'in_transit'] });
  const activeActorClocks = listActorAgendaClocks(projectId);
  if (
    activeSimPatches.length === 0 &&
    activeRipples.length === 0 &&
    activeActorClocks.length === 0
  ) {
    return {
      manifestedPatchCount: 0,
      manifestedRippleCount: 0,
      manifestedStepCount: 0,
      manifestedPatches: [],
    };
  }

  const matched =
    typeof desktopAgent.reconcileUndercurrentManifestation === 'function'
      ? desktopAgent.reconcileUndercurrentManifestation({
          episodeId,
          derivedPatches,
          activeSimPatches,
          activeRipples,
          activeActorClocks,
        })
      : undefined;

  const patchRefs: ReconcileDerivedPatchRef[] = derivedPatches.map((dp) => ({
    id: dp.patchId,
    subjectId: dp.subjectId,
    axis: dp.axis,
    path: dp.targetRef,
    episodeId: dp.episodeId || episodeId,
  }));

  const persisted = reconcileUndercurrentManifestationRepo(projectId, patchRefs, {
    ...(matched && matched.manifestedRipples.length > 0
      ? { manifestedRippleIds: matched.manifestedRipples.map((r) => r.rippleId) }
      : {}),
    ...(matched && matched.manifestedSteps.length > 0
      ? {
          manifestedActorClockSteps: matched.manifestedSteps.map((s) => ({
            clockId: s.clockId,
            stepId: s.stepId,
            episodeId,
          })),
        }
      : {}),
  });

  const persistedPatchIdSet = new Set(persisted.manifestedSimPatchIds);
  const persistedRippleIdSet = new Set(persisted.manifestedRippleIds);

  const manifestedPatches: ManifestedSimPatchRecord[] = matched
    ? matched.manifestedPatches.filter((m) => persistedPatchIdSet.has(m.simPatchId))
    : activeSimPatches
        .filter((sp) => persistedPatchIdSet.has(sp.simPatchId))
        .map((sp) => ({
          simPatchId: sp.simPatchId,
          manifestedPatchId:
            patchRefs.find((ref) => ref.subjectId === sp.subjectId && ref.axis === sp.axis)?.id ??
            `${episodeId}:${sp.simPatchId}`,
          subjectId: sp.subjectId,
          axis: sp.axis,
          targetRef: sp.fieldKey,
        }));

  const manifestedRipples = matched
    ? matched.manifestedRipples.filter((r) => persistedRippleIdSet.has(r.rippleId))
    : persisted.manifestedRippleIds.map((rippleId) => ({
        rippleId,
        manifestedPatchId: patchRefs[0]?.id ?? `${episodeId}:${rippleId}`,
      }));

  const manifestedSteps =
    matched && persisted.manifestedStepCount > 0 ? matched.manifestedSteps : [];

  if (
    projectPath &&
    (persisted.manifestedSimPatchIds.length > 0 ||
      persisted.manifestedRippleIds.length > 0 ||
      persisted.manifestedStepCount > 0)
  ) {
    sendWorldSimV2Changed({
      projectId,
      projectPath,
      kind: 'item-overridden',
    });
  }

  return {
    manifestedPatchCount: persisted.manifestedSimPatchIds.length,
    manifestedRippleCount: persisted.manifestedRippleIds.length,
    manifestedStepCount: persisted.manifestedStepCount,
    manifestedPatches,
    ...(manifestedRipples.length > 0 ? { manifestedRipples } : {}),
    ...(manifestedSteps.length > 0 ? { manifestedSteps } : {}),
  };
}

/**
 * 构造挂载到 `@closure/desktop-agent` `setPostWorldMergeUndercurrentReconciler` 的 Shell 对账回调。
 */
export function createShellPostWorldMergeUndercurrentReconciler(): UndercurrentManifestationReconciler {
  return (input) => {
    try {
      const resolvedPath = path.resolve(input.projectPath);
      const project = getProject(resolvedPath);
      if (!project) return undefined;

      const result = reconcileProjectUndercurrentManifestation({
        projectId: project.projectId,
        projectPath: resolvedPath,
        episodeId: input.episodeId,
        derivedPatches: input.derivedPatches,
      });

      const key = makeProjectEpisodeKey(project.projectId, input.episodeId);
      const totalManifested =
        result.manifestedPatchCount + result.manifestedRippleCount + result.manifestedStepCount;
      if (totalManifested === 0) {
        const nowMs = Date.now();
        pruneExpiredHandoffEntries(nowMs);
        const receipt = recentPublishReconcileReceipts.get(key);
        if (receipt && nowMs - receipt.atMs <= POST_PUBLISH_HANDOFF_TTL_MS) {
          recentPublishReconcileReceipts.delete(key);
          return receipt.result;
        }
      } else {
        recentPublishReconcileReceipts.delete(key);
      }

      return result;
    } catch (err) {
      warnWorldSimSafe(
        {
          projectPath: input.projectPath,
          episodeId: input.episodeId,
          err: err instanceof Error ? err.message : String(err),
        },
        'worldSimV2: post-world-merge undercurrent reconciliation failed (non-blocking)',
      );
      return undefined;
    }
  };
}

/** 构造非阻断异步推演调度器（按项目串行、尊重 passive_ledger 与老书静音策略）。 */
export function createShellWorldSimTickScheduler(
  options?: RegisterWorldSimV2IpcOptions,
): WorldSimTickScheduler {
  const createCheckpointFn = options?.createCheckpoint ?? createMilestoneCheckpoint;

  return (payload: ScheduleWorldSimTickPayload): Promise<void> => {
    const resolvedPath = path.resolve(payload.projectPath);
    let project: ReturnType<typeof getProject>;
    try {
      project = getProject(resolvedPath);
    } catch {
      return Promise.resolve();
    }
    if (!project) return Promise.resolve();

    const projectId = project.projectId;
    if (projectId === SHOWCASE_SANDBOX_PROJECT_ID) return Promise.resolve();
    const dedupeKey = makeProjectEpisodeKey(projectId, payload.episodeId);
    const nowMs = Date.now();
    pruneExpiredHandoffEntries(nowMs);
    const alreadyScheduled = recentAutoScheduledGenerations.get(dedupeKey);
    if (alreadyScheduled && nowMs - alreadyScheduled.atMs <= POST_PUBLISH_HANDOFF_TTL_MS) {
      // 同一次 publishWorldGeneration 刚已排入后台推演，消费去重令牌避免双跑。
      recentAutoScheduledGenerations.delete(dedupeKey);
      return inFlightAutoTicksByProject.get(projectId) ?? Promise.resolve();
    }

    const publishedWritesEntry = recentPublishTriggerWrites.get(dedupeKey);
    const recentPublishedWrites =
      publishedWritesEntry && nowMs - publishedWritesEntry.atMs <= POST_PUBLISH_HANDOFF_TTL_MS
        ? publishedWritesEntry.writes
        : undefined;
    if (publishedWritesEntry) recentPublishTriggerWrites.delete(dedupeKey);

    const execute = async (): Promise<void> => {
      try {
        const doc = loadProjectDocOptional(resolvedPath);
        if (
          !doc ||
          resolveCanonMemoryPolicyForTarget(resolvedPath, undefined, payload.episodeId) ===
            'isolated_if_branch'
        )
          return;
        const autonomy = resolveProjectAutonomySnapshot(projectId, doc);
        if (autonomy.effectiveAutonomyMode === 'passive_ledger' || autonomy.isLegacySilentFallback)
          return;
        if (typeof desktopAgent.createWorldClockEngine !== 'function') return;

        const result = await runShellWorldSimTick(
          resolvedPath,
          {
            ...options,
            createCheckpoint: createCheckpointFn,
            asOfEpisodeId: payload.episodeId,
            ...(recentPublishedWrites ? { recentPublishedWrites } : {}),
          },
          {
            projectId,
            triggerKind: payload.triggerKind,
            asOfEpisodeId: payload.episodeId,
            storyTimeDeltaDays:
              payload.storyTimeDeltaDays > 0
                ? payload.storyTimeDeltaDays
                : WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS,
            reason: `auto:${payload.triggerKind}:${payload.episodeId}`,
          },
        );

        if (!result.ok) {
          warnWorldSimSafe(
            {
              projectId,
              projectPath: resolvedPath,
              episodeId: payload.episodeId,
              triggerKind: payload.triggerKind,
              error: result.error,
            },
            'worldSimV2: scheduled WorldClockEngine.runTick returned not-ok (non-blocking)',
          );
          return;
        }

        notifyWorldSimTickCommitted(projectId, resolvedPath, result);
      } catch (err) {
        warnWorldSimSafe(
          {
            projectId,
            projectPath: resolvedPath,
            episodeId: payload.episodeId,
            triggerKind: payload.triggerKind,
            err: err instanceof Error ? err.message : String(err),
          },
          'worldSimV2: scheduled WorldClockEngine.runTick failed (non-blocking)',
        );
      }
    };

    const previous = inFlightAutoTicksByProject.get(projectId) ?? Promise.resolve();
    const chained = previous.then(execute, execute);
    const tracked = chained.finally(() => {
      if (inFlightAutoTicksByProject.get(projectId) === tracked) {
        inFlightAutoTicksByProject.delete(projectId);
      }
    });
    inFlightAutoTicksByProject.set(projectId, tracked);
    return tracked;
  };
}

let activeShellTickScheduler: WorldSimTickScheduler | undefined;

/** 供 `publishWorldGeneration` 落盘后调用的写后对账与异步推演触发钩子（绝不阻断写章流）。 */
export function handlePostWorldGenerationPublishWorldSimV2(input: {
  projectId: string;
  projectDir: string;
  episodeId: string;
  generation: number;
  writes: ReadonlyArray<{
    slice: { id: string; episodeId?: string; storyTime: number };
    patches: readonly WorldPatchInput[];
  }>;
}): {
  reconciled: UndercurrentManifestationHookResult;
  tickScheduled: boolean;
  tickPromise?: Promise<void>;
} {
  const emptyReconcile: UndercurrentManifestationHookResult = {
    manifestedPatchCount: 0,
    manifestedRippleCount: 0,
    manifestedStepCount: 0,
    manifestedPatches: [],
  };

  try {
    const resolvedDir = path.resolve(input.projectDir);
    if (
      resolveCanonMemoryPolicyForTarget(resolvedDir, undefined, input.episodeId) ===
      'isolated_if_branch'
    )
      return { reconciled: emptyReconcile, tickScheduled: false };
    const persistedPatchIdByTuple = new Map<string, string>();
    try {
      const sliceIds = new Set(input.writes.map((w) => w.slice.id));
      const committedSlices = listWorldSlices(input.projectId, { withPatches: true });
      for (const slice of committedSlices) {
        if (!sliceIds.has(slice.id)) continue;
        for (const p of slice.patches ?? []) {
          if (p.source !== 'derived') continue;
          const tupleKey = `${slice.id}\u0000${p.subjectId}\u0000${p.axis}\u0000${p.path}`;
          if (!persistedPatchIdByTuple.has(tupleKey)) {
            persistedPatchIdByTuple.set(tupleKey, p.id);
          }
        }
      }
    } catch {
      // Fallback to synthetic sliceId#idx IDs in mocked-DB unit tests.
    }

    const derivedPatches: DerivedPatchManifestCandidate[] = [];
    for (const write of input.writes) {
      const epId = write.slice.episodeId || input.episodeId;
      for (let idx = 0; idx < write.patches.length; idx += 1) {
        const p = write.patches[idx]!;
        const tupleKey = `${write.slice.id}\u0000${p.subjectId}\u0000${p.axis}\u0000${p.path}`;
        derivedPatches.push({
          patchId: persistedPatchIdByTuple.get(tupleKey) ?? `${write.slice.id}#${idx}`,
          sliceId: write.slice.id,
          episodeId: epId,
          storyTime: write.slice.storyTime,
          subjectId: p.subjectId,
          axis: p.axis,
          targetRef: p.path,
          op: p.op,
          ...(p.value !== undefined ? { value: p.value } : {}),
          ...(p.summary !== undefined ? { summary: p.summary } : {}),
        });
      }
    }

    const reconciled = reconcileProjectUndercurrentManifestation({
      projectId: input.projectId,
      projectPath: resolvedDir,
      episodeId: input.episodeId,
      derivedPatches,
    });

    const totalManifested =
      reconciled.manifestedPatchCount +
      reconciled.manifestedRippleCount +
      reconciled.manifestedStepCount;
    const key = makeProjectEpisodeKey(input.projectId, input.episodeId);
    if (totalManifested > 0) {
      recentPublishReconcileReceipts.set(key, { atMs: Date.now(), result: reconciled });
    }

    const doc = loadProjectDocOptional(resolvedDir);
    if (!doc) return { reconciled, tickScheduled: false };
    const autonomy = resolveProjectAutonomySnapshot(input.projectId, doc);
    if (
      autonomy.effectiveAutonomyMode === 'passive_ledger' ||
      autonomy.isLegacySilentFallback ||
      typeof desktopAgent.evaluateWorldSimTickTrigger !== 'function'
    ) {
      return { reconciled, tickScheduled: false };
    }

    type UnitRef = { id?: string; start_episode_index?: number; end_episode_index?: number };
    type OutlineLike = {
      phases?: ReadonlyArray<{ id?: string; story_units?: ReadonlyArray<UnitRef> }>;
      story_units?: ReadonlyArray<UnitRef>;
    };
    const outlineV2 = doc.outline_v2 as OutlineLike | undefined;
    const legacyOutline = (doc as Record<string, unknown>).outline as OutlineLike | undefined;

    const triggerDecision = desktopAgent.evaluateWorldSimTickTrigger({
      episodeId: input.episodeId,
      configuredAutonomyMode: autonomy.configuredAutonomyMode,
      hasAnyNpcAutonomy: autonomy.hasAnyNpcAutonomy,
      isNewOrEnabledProject: autonomy.isNewOrEnabledProject,
      ...(typeof doc.world_sim_v2?.triggerOnStoryUnitBoundary === 'boolean'
        ? { triggerOnStoryUnitBoundary: doc.world_sim_v2.triggerOnStoryUnitBoundary }
        : {}),
      ...(typeof doc.world_sim_v2?.storyTimeTriggerDeltaDays === 'number'
        ? { storyTimeTriggerDeltaDays: doc.world_sim_v2.storyTimeTriggerDeltaDays }
        : {}),
      ...(doc.episode_outlines ? { episodeOutlines: doc.episode_outlines } : {}),
      ...(outlineV2?.story_units ? { storyUnits: outlineV2.story_units } : {}),
      ...((outlineV2?.phases ?? legacyOutline?.phases)
        ? { outlinePhases: outlineV2?.phases ?? legacyOutline?.phases }
        : {}),
      ...(doc.scene_graph ? { sceneGraph: doc.scene_graph as SceneGraph } : {}),
    });

    if (
      !triggerDecision.shouldTrigger ||
      !triggerDecision.triggerKind ||
      triggerDecision.autonomyMode === 'passive_ledger'
    ) {
      return { reconciled, tickScheduled: false };
    }

    const scheduler =
      desktopAgent.getWorldSimTickScheduler?.() ??
      activeShellTickScheduler ??
      createShellWorldSimTickScheduler();

    const tickPayload: ScheduleWorldSimTickPayload = {
      projectPath: resolvedDir,
      episodeId: input.episodeId,
      autonomyMode: triggerDecision.autonomyMode,
      triggerKind: triggerDecision.triggerKind,
      storyTimeDeltaDays: triggerDecision.storyTimeDeltaDays,
      isStoryUnitBoundary: triggerDecision.isStoryUnitBoundary,
      derivedPatchCount: derivedPatches.length,
      manifestedCount: totalManifested,
    };

    // 清除此前同一章节旧代未消费的去重令牌，注入本章新落盘 writes 供涟漪投影使用。
    recentAutoScheduledGenerations.delete(key);
    recentPublishTriggerWrites.delete(key);
    if (input.writes.length > 0)
      recentPublishTriggerWrites.set(key, { atMs: Date.now(), writes: input.writes });
    const tickPromise = Promise.resolve(scheduler(tickPayload)).catch((err) => {
      warnWorldSimSafe(
        {
          projectId: input.projectId,
          episodeId: input.episodeId,
          err: err instanceof Error ? err.message : String(err),
        },
        'worldSimV2: post-publish scheduled tick rejected cleanly',
      );
    });
    // 在调用 scheduler 之后记录去重令牌，防止紧随其后的 world-merge-node 对同一 generation 重复排程。
    recentAutoScheduledGenerations.set(key, {
      generation: input.generation,
      atMs: Date.now(),
    });
    void tickPromise;

    return { reconciled, tickScheduled: true, tickPromise };
  } catch (err) {
    warnWorldSimSafe(
      {
        projectId: input.projectId,
        episodeId: input.episodeId,
        err: err instanceof Error ? err.message : String(err),
      },
      'worldSimV2: post-publish world generation hook failed cleanly (non-blocking)',
    );
    return { reconciled: emptyReconcile, tickScheduled: false };
  }
}

export interface WorldSimV2InjectedChainArtifacts {
  world_sim_v2_state?: WorldSimDashboardState & { edges: WorldSimEdge[] };
  chapter_subtext_packet?: ChapterSubtextPacket;
  world_sim_story_time_days?: number;
}

/** 计算章节写前装配的 `world_sim_story_time_days`（纯读零写副作用）。 */
function computeWorldSimStoryTimeDaysForChapter(
  projectId: string,
  doc: LoadedProjectDocument,
  initialArtifacts: Record<string, unknown>,
  episodeId?: string,
): number {
  const artifactSceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
  const docWithSceneGraph: LoadedProjectDocument = artifactSceneGraph
    ? { ...doc, scene_graph: artifactSceneGraph }
    : doc;
  const allSlices = listWorldSlices(projectId);
  const committedTicks = listWorldSimTicks(projectId, { status: 'committed' });
  const horizon = resolveWorldSimEpisodeHorizon(
    docWithSceneGraph,
    allSlices,
    committedTicks,
    episodeId,
  );

  // 若目标视界内 scene_graph 显式标注了 storyTime（含合法的 0），取与累计天数中的较大值，
  // 避免历史小 delta tick 遮蔽 scene_graph 显式推进的时间线。
  const sceneNodes = (docWithSceneGraph.scene_graph as SceneGraph | undefined)?.nodes ?? [];
  let maxExplicitSceneTime: number | undefined;
  for (const node of sceneNodes) {
    if (
      node &&
      typeof node.storyTime === 'number' &&
      Number.isFinite(node.storyTime) &&
      (!node.episodeId || horizon.isEpisodeWithinHorizon(node.episodeId))
    ) {
      maxExplicitSceneTime =
        maxExplicitSceneTime === undefined
          ? node.storyTime
          : Math.max(maxExplicitSceneTime, node.storyTime);
    }
  }
  if (maxExplicitSceneTime !== undefined) {
    return Math.max(0, horizon.currentStoryTimeDays, maxExplicitSceneTime);
  }

  if (horizon.currentStoryTimeDays > 0) {
    return horizon.currentStoryTimeDays;
  }

  if (horizon.targetEpisodeOrder !== undefined && horizon.targetEpisodeOrder > 0) {
    return horizon.targetEpisodeOrder * WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS;
  }

  return Math.max(0, horizon.currentStoryTimeDays);
}

export interface WorldSimAgentReadSnapshot {
  ok: true;
  projectId: string;
  effectiveAutonomyMode: WorldSimAutonomyMode;
  configuredAutonomyMode?: WorldSimAutonomyMode;
  targetEpisodeId?: string;
  storyTimeDays: number;
  actorClocks: ActorAgendaClock[];
  factionClocks: FactionWorldClock[];
  ripples: CausalRipple[];
  patches: WorldSimPatch[];
  edges: WorldSimEdge[];
  latestTick?: WorldSimTick;
}

/**
 * Pure read-only World Sim V2 snapshot for internal `world_sim_read` handler (`inspect_world(mode: 'world_sim')`).
 * Clips ticks/ripples/patches/clocks/edges strictly to the caller's episode horizon when bounded,
 * and enforces Fail-Closed `EffectiveRatingTrack` ADULT_ONLY filtering.
 */
export function readWorldSimSnapshotForAgent(
  projectPath: string,
  options?: { episodeId?: string; limit?: number; readContext?: unknown },
): WorldSimAgentReadSnapshot | { ok: false; reason: string } {
  if (!projectPath || !projectPath.trim()) return { ok: false, reason: 'project-path-required' };
  const resolvedPath = path.resolve(projectPath);
  const project = getProject(resolvedPath);
  if (!project?.projectId) return { ok: false, reason: 'project-not-registered' };
  const doc = loadProjectDocOptional(resolvedPath);
  if (!doc) return { ok: false, reason: 'project-doc-unavailable' };

  const projectId = project.projectId;
  const autonomy = resolveProjectAutonomySnapshot(projectId, doc);
  const allSlices = listWorldSlices(projectId);
  const committedTicks = listWorldSimTicks(projectId, { status: 'committed' });
  const horizon = resolveWorldSimEpisodeHorizon(doc, allSlices, committedTicks, options?.episodeId);
  const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 30)));

  const eligibleTickIds = new Set(horizon.eligibleTicks.map((t) => t.tickId));
  const withinHorizonTick = (simTickId?: string): boolean => {
    if (!horizon.hasExcludedFutureTicks || !simTickId) return true;
    return eligibleTickIds.has(simTickId);
  };
  const withinHorizonEpisode = (epId?: string): boolean => {
    if (!horizon.targetEpisodeId || !epId) return true;
    return horizon.isEpisodeWithinHorizon(epId);
  };

  // BLOCKER-4 + Round 17 P1-3: Fail-Closed EffectiveRatingTrack filtering — strip adult-bound
  // actor clocks, edges, patches, adult-episode items and restricted spans before limit slicing.
  const ratingTrack = resolveProjectEffectiveRatingTrack(resolvedPath, {
    targetEpisodeId: horizon.targetEpisodeId ?? options?.episodeId,
    readContext: options?.readContext,
  });
  const allowAdult =
    !isShowcaseSandboxTarget({ projectId, projectPath: resolvedPath }) && ratingTrack.allowAdult;
  const adultScope = allowAdult
    ? undefined
    : collectWorldSimAdultTrackScope(projectId, resolvedPath, doc, committedTicks);
  const adultEpisodeIds = adultScope?.adultEpisodeIds ?? EMPTY_ID_SET;
  const adultTickIds = adultScope?.adultTickIds ?? EMPTY_ID_SET;

  let actorClocks = listActorAgendaClocks(projectId).filter(
    (c) => withinHorizonTick(c.lastSimTickId) && withinHorizonEpisode(c.nextCollisionEpisodeId),
  );
  let factionClocks = listFactionWorldClocks(projectId).filter(
    (f) => withinHorizonTick(f.lastSimTickId) && withinHorizonEpisode(f.estimatedImpactEpisodeId),
  );
  let ripples = listCausalRipples(projectId, {
    status: [
      'in_transit',
      'arrived',
      'deferred_by_author',
      'ignored_by_author',
      'manifested_in_prose',
    ],
  }).filter((r) => withinHorizonTick(r.simTickId));
  let patches = listWorldSimPatches(projectId, {
    status: ['active', 'manifested_in_prose', 'superseded_by_amendment'],
    ...(allowAdult ? { limit } : {}),
  }).filter((p) => withinHorizonTick(p.simTickId) && withinHorizonEpisode(p.asOfEpisodeId));
  let edges = listWorldSimEdges(projectId, { status: 'active' }).filter(
    (e) => withinHorizonTick(e.simTickId) && withinHorizonEpisode(e.asOfEpisodeId),
  );
  const latestTick =
    (allowAdult
      ? horizon.eligibleTicks[0]
      : horizon.eligibleTicks.find((t) => !adultTickIds.has(t.tickId))) ??
    (allowAdult
      ? getLatestCommittedSimTick(projectId)
      : committedTicks.find((t) => !adultTickIds.has(t.tickId))) ??
    undefined;
  let boundedLatestTick =
    latestTick && withinHorizonTick(latestTick.tickId) ? latestTick : undefined;

  if (!allowAdult && adultScope) {
    actorClocks = filterActorClocksForTrack(actorClocks, adultScope);
    factionClocks = filterFactionClocksForTrack(factionClocks, adultScope);
    ripples = filterRipplesForTrack(ripples, adultScope);
    patches = filterPatchesForTrack(patches, adultScope);
    edges = filterEdgesForTrack(edges, adultScope);
    if (boundedLatestTick) {
      boundedLatestTick =
        adultTickIds.has(boundedLatestTick.tickId) ||
        (boundedLatestTick.asOfEpisodeId && adultEpisodeIds.has(boundedLatestTick.asOfEpisodeId))
          ? undefined
          : normalizePrunedLatestTick(boundedLatestTick);
    }
  }

  actorClocks = actorClocks.slice(0, limit);
  factionClocks = factionClocks.slice(0, limit);
  ripples = ripples.slice(0, limit);
  patches = patches.slice(0, limit);
  edges = edges.slice(0, limit);

  return {
    ok: true,
    projectId,
    effectiveAutonomyMode: autonomy.effectiveAutonomyMode,
    ...(autonomy.configuredAutonomyMode !== undefined
      ? { configuredAutonomyMode: autonomy.configuredAutonomyMode }
      : {}),
    ...(horizon.targetEpisodeId !== undefined ? { targetEpisodeId: horizon.targetEpisodeId } : {}),
    storyTimeDays: computeWorldSimStoryTimeDaysForChapter(projectId, doc, {}, options?.episodeId),
    actorClocks,
    factionClocks,
    ripples,
    patches,
    edges,
    ...(boundedLatestTick ? { latestTick: boundedLatestTick } : {}),
  };
}

/** Source Updates `world-sim` 阶段执行入口（00000/passive_ledger 跳过，已启用时补齐 tick）。 */
export async function runWorldSimTickForSourceUpdate(input: {
  projectPath: string;
  projectId: string;
  episodeId: string;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; skipped?: boolean; tickId?: string; detail?: string; error?: string }> {
  const resolvedPath = path.resolve(input.projectPath);
  if (input.projectId === SHOWCASE_SANDBOX_PROJECT_ID)
    return { ok: true, skipped: true, detail: 'showcase-sandbox-readonly: world-sim skipped' };
  if (
    resolveCanonMemoryPolicyForTarget(resolvedPath, undefined, input.episodeId) ===
    'isolated_if_branch'
  )
    return { ok: true, skipped: true, detail: 'canon-memory-policy: isolated_if_branch' };
  const doc = loadProjectDocOptional(resolvedPath);
  if (!doc)
    return { ok: true, skipped: true, detail: 'project document unavailable; world-sim skipped' };
  const autonomy = resolveProjectAutonomySnapshot(input.projectId, doc);
  if (autonomy.effectiveAutonomyMode === 'passive_ledger' || autonomy.isLegacySilentFallback) {
    return {
      ok: true,
      skipped: true,
      detail: 'world-sim-disabled (passive_ledger / legacy silent fallback)',
    };
  }
  const existingTick = listWorldSimTicks(input.projectId, { status: 'committed' }).find(
    (t) => t.asOfEpisodeId === input.episodeId,
  );
  if (existingTick) {
    return {
      ok: true,
      tickId: existingTick.tickId,
      detail: `world-sim tick already current (${existingTick.tickId})`,
    };
  }
  if (typeof desktopAgent.createWorldClockEngine !== 'function') {
    return { ok: true, skipped: true, detail: 'world-sim engine unavailable in current runtime' };
  }
  const result = await runShellWorldSimTick(
    resolvedPath,
    { asOfEpisodeId: input.episodeId },
    {
      projectId: input.projectId,
      triggerKind: 'manual',
      asOfEpisodeId: input.episodeId,
      storyTimeDeltaDays: WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS,
      reason: `source-update:${input.episodeId}`,
    },
  );
  if (!result.ok) {
    return { ok: false, error: result.error ?? 'world-sim tick execution failed' };
  }
  if (result.tick) {
    notifyWorldSimTickCommitted(input.projectId, resolvedPath, result);
    return {
      ok: true,
      tickId: result.tick.tickId,
      detail: `world-sim tick committed (${result.tick.tickId})`,
    };
  }
  return {
    ok: true,
    skipped: true,
    detail: `world-sim tick skipped (${result.skipReason ?? 'no_changes'})`,
  };
}

function extractChapterSceneContextForSubtext(
  doc: LoadedProjectDocument,
  initialArtifacts: Record<string, unknown>,
  episodeId: string,
): {
  onStageCharacterIds: string[];
  locationIds: string[];
  sceneSummary: string;
} {
  const charCardIds = new Set(getCharacterCards(doc).map((c) => c.id));
  const locCardIds = new Set(
    (doc.asset_cards ?? [])
      .filter((c: AssetCard) => c.type === 'location')
      .map((c: AssetCard) => c.id),
  );
  const briefInput = initialArtifacts['chapter_brief_input'] as
    | {
        episodeId?: string;
        episodeIds?: string[];
        brief?: { summary?: string; title?: string };
      }
    | undefined;
  const targetEpSet = new Set<string>([episodeId]);
  if (Array.isArray(briefInput?.episodeIds)) {
    for (const id of briefInput.episodeIds) {
      if (typeof id === 'string' && id.trim()) targetEpSet.add(id.trim());
    }
  }

  const sceneGraph = (initialArtifacts['scene_graph'] ?? doc.scene_graph) as SceneGraph | undefined;
  const onStageCharacterIds = new Set<string>();
  const locationIds = new Set<string>();
  const summaryParts: string[] = [];

  for (const node of sceneGraph?.nodes ?? []) {
    if (!node || !node.episodeId || !targetEpSet.has(node.episodeId)) continue;
    const rec = node as unknown as Record<string, unknown>;
    for (const locKey of ['locationRef', 'location']) {
      const val = rec[locKey];
      if (typeof val === 'string' && val.trim()) locationIds.add(val.trim());
    }
    for (const ref of node.assetRefs ?? []) {
      const trimmed = ref.trim();
      if (!trimmed) continue;
      if (charCardIds.has(trimmed)) onStageCharacterIds.add(trimmed);
      if (locCardIds.has(trimmed)) locationIds.add(trimmed);
    }
    for (const textKey of ['title', 'summary', 'goal', 'conflict']) {
      const val = rec[textKey];
      if (typeof val === 'string' && val.trim()) summaryParts.push(val.trim());
    }
  }

  const epOutline = (doc.episode_outlines ?? []).find((ep) => ep.id === episodeId);
  if (epOutline?.title?.trim()) summaryParts.push(epOutline.title.trim());
  if (epOutline?.summary?.trim()) summaryParts.push(epOutline.summary.trim());
  if (briefInput?.brief?.title?.trim()) summaryParts.push(briefInput.brief.title.trim());
  if (briefInput?.brief?.summary?.trim()) summaryParts.push(briefInput.brief.summary.trim());

  return {
    onStageCharacterIds: [...onStageCharacterIds],
    locationIds: [...locationIds],
    sceneSummary: summaryParts.join('\n'),
  };
}

/**
 * 写前装配点：为写章链 / Brief 编译入口构造并注入 `'world_sim_v2_state'` 与 `'chapter_subtext_packet'`。
 * - 纯读零写副作用；
 * - 仅当项目启用非 `passive_ledger` 或存在 S/A `npcAutonomy` / 已有暗流时注入；
 * - 无历史状态的老书静默返回空对象（零副作用、不新增任何 artifact key）。
 */
export function buildWorldSimV2InitialArtifactsForChapter(
  projectPath: string,
  initialArtifacts: Record<string, unknown>,
  requirement?: string,
): WorldSimV2InjectedChainArtifacts {
  try {
    if (!projectPath || !projectPath.trim()) return {};
    const resolvedPath = path.resolve(projectPath);
    const project = getProject(resolvedPath);
    if (!project) return {};
    const doc = loadProjectDocOptional(resolvedPath);
    if (!doc) return {};

    const projectId = project.projectId;
    const autonomy = resolveProjectAutonomySnapshot(projectId, doc);
    const activeActorClocks = listActorAgendaClocks(projectId);
    const factionClocks = listFactionWorldClocks(projectId);
    const ripples = listCausalRipples(projectId, {
      status: [
        'in_transit',
        'arrived',
        'deferred_by_author',
        'ignored_by_author',
        'manifested_in_prose',
      ],
    });
    const recentPatches = listWorldSimPatches(projectId, {
      status: ['active', 'manifested_in_prose', 'superseded_by_amendment'],
      limit: 100,
    });
    const activeEdges = listWorldSimEdges(projectId, { status: 'active' });
    const atlasOverlays = listWorldSimAtlasOverlays(projectId, { status: 'active' });
    const hasExistingUndercurrent =
      activeActorClocks.length > 0 ||
      factionClocks.length > 0 ||
      ripples.length > 0 ||
      recentPatches.length > 0 ||
      activeEdges.length > 0 ||
      atlasOverlays.length > 0;
    const hasSaNpcAutonomy = hasAnyActiveSaNpcAutonomy(doc);

    // 严格门控：未启用非 passive_ledger 且无 S/A npcAutonomy 且无既有暗流的老书静默零副作用。
    if (
      autonomy.effectiveAutonomyMode === 'passive_ledger' &&
      !hasSaNpcAutonomy &&
      !hasExistingUndercurrent
    ) {
      return {};
    }

    const out: WorldSimV2InjectedChainArtifacts = {};
    const briefInput = initialArtifacts['chapter_brief_input'] as
      | { episodeId?: unknown; chapterId?: unknown; targetChapterId?: unknown }
      | undefined;
    const rawEpFromBrief =
      typeof briefInput?.episodeId === 'string' ? briefInput.episodeId.trim() : '';
    const rawEpFromReq = typeof requirement === 'string' ? requirement.trim() : '';
    const episodeId = rawEpFromBrief || rawEpFromReq;
    const targetChapterId =
      (typeof briefInput?.targetChapterId === 'string' && briefInput.targetChapterId.trim()) ||
      (typeof briefInput?.chapterId === 'string' && briefInput.chapterId.trim()) ||
      (typeof initialArtifacts['targetChapterId'] === 'string' &&
        initialArtifacts['targetChapterId'].trim()) ||
      (typeof initialArtifacts['chapterId'] === 'string' && initialArtifacts['chapterId'].trim()) ||
      undefined;
    const allowAdult = resolveWorldSimAllowAdult(resolvedPath, {
      ...(targetChapterId ? { targetChapterId } : {}),
      ...(episodeId ? { targetEpisodeId: episodeId } : {}),
      ...(initialArtifacts['readContext'] !== undefined
        ? { readContext: initialArtifacts['readContext'] }
        : {}),
    });
    const adultScope = allowAdult
      ? undefined
      : collectWorldSimAdultTrackScope(projectId, resolvedPath, doc);
    const { doc: effectiveDoc } = sanitizeDocAndClocksForTrack(
      doc,
      [],
      allowAdult,
      resolvedPath,
      adultScope,
    );

    if (initialArtifacts['world_sim_v2_state'] === undefined) {
      const latestTick = getLatestCommittedSimTick(projectId) ?? undefined;
      const sanitizedState = normalizeWorldSimDashboardStateForTrack(
        {
          projectId,
          ...(autonomy.configuredAutonomyMode !== undefined
            ? { configuredAutonomyMode: autonomy.configuredAutonomyMode }
            : {}),
          effectiveAutonomyMode: autonomy.effectiveAutonomyMode,
          isLegacySilentFallback: autonomy.isLegacySilentFallback,
          activeActorClocks,
          factionClocks,
          ripples,
          recentPatches,
          atlasOverlays,
          recentAuditLogs: listWorldSimAuditLogs(projectId, { limit: 100 }),
          promotionRecommendations: computePromotionRecommendations(projectId, effectiveDoc),
          ...(latestTick ? { latestTick } : {}),
          canRollbackLastTick: Boolean(latestTick),
          updatedAt: new Date().toISOString(),
        },
        allowAdult,
        adultScope,
      );
      const sanitizedEdges = allowAdult
        ? activeEdges
        : filterEdgesForTrack(activeEdges, adultScope!);
      out.world_sim_v2_state = { ...sanitizedState, edges: sanitizedEdges };
    }

    if (initialArtifacts['world_sim_story_time_days'] === undefined) {
      out.world_sim_story_time_days = computeWorldSimStoryTimeDaysForChapter(
        projectId,
        doc,
        initialArtifacts,
        episodeId || undefined,
      );
    }

    if (initialArtifacts['chapter_subtext_packet'] === undefined && episodeId) {
      const sceneCtx = extractChapterSceneContextForSubtext(
        effectiveDoc,
        initialArtifacts,
        episodeId,
      );
      out.chapter_subtext_packet = buildChapterSubtextPacket(projectId, resolvedPath, {
        episodeId,
        ...(targetChapterId ? { targetChapterId } : {}),
        ...(sceneCtx.onStageCharacterIds.length > 0
          ? { onStageCharacterIds: sceneCtx.onStageCharacterIds }
          : {}),
        ...(sceneCtx.locationIds.length > 0 ? { locationIds: sceneCtx.locationIds } : {}),
        ...(sceneCtx.sceneSummary ? { sceneSummary: sceneCtx.sceneSummary } : {}),
      });
    }

    return out;
  } catch {
    // Best-effort pre-write injection: missing DB/tables/project in isolated unit tests degrades silently.
    return {};
  }
}

/**
 * 在 `WorkflowRuntime.runChapterChain` 入口安装幂等的世界模拟 V2 `initialArtifacts` 注入包装。
 * 供 `agentIpc.ts`（runtime 创建点）与 `closureChainIpc.ts`（手动写章链入口）共用单源。
 */
export function installWorldSimV2ChainArtifactInjector(
  runtime: Pick<WorkflowRuntime, 'runChapterChain' | 'getSession'> | null | undefined,
): void {
  if (!runtime || typeof runtime !== 'object') return;
  if (typeof runtime.runChapterChain !== 'function') return;
  if (wrappedChainRuntimes.has(runtime)) return;

  const originalRunChapterChain = runtime.runChapterChain.bind(runtime);
  const wrappedRunChapterChain: WorkflowRuntime['runChapterChain'] = async (
    parentSessionId,
    initialArtifacts,
    options,
  ) => {
    const isResumeWithEmptyArtifacts =
      Boolean(options?.resume?.fromSnapshot || options?.redo) &&
      (!initialArtifacts || Object.keys(initialArtifacts).length === 0);

    let enrichedArtifacts = initialArtifacts;
    if (!isResumeWithEmptyArtifacts && initialArtifacts && typeof initialArtifacts === 'object') {
      try {
        const session =
          typeof runtime.getSession === 'function'
            ? runtime.getSession(parentSessionId)
            : undefined;
        const projectPath = session?.projectPath;
        if (projectPath) {
          const injected = buildWorldSimV2InitialArtifactsForChapter(
            projectPath,
            initialArtifacts,
            options?.requirement,
          );
          if (
            injected.world_sim_v2_state !== undefined ||
            injected.chapter_subtext_packet !== undefined ||
            injected.world_sim_story_time_days !== undefined
          ) {
            enrichedArtifacts = {
              ...initialArtifacts,
              ...injected,
            };
          }
        }
      } catch {
        // Non-blocking: never fail chapter chain startup on best-effort V2 pre-write enrichment.
      }
    }

    return originalRunChapterChain(parentSessionId, enrichedArtifacts, options);
  };

  try {
    (runtime as { runChapterChain: WorkflowRuntime['runChapterChain'] }).runChapterChain =
      wrappedRunChapterChain;
    wrappedChainRuntimes.add(runtime);
  } catch {
    // Ignore frozen/stub runtime objects in unit tests.
  }
}

// ── IPC 生命周期注册（全部 7 条 worldSimV2:* 通道 + Agent 写后对账/调度生产钩子）──

export interface RegisterWorldSimV2IpcOptions {
  llm?: WorldSimLlmDriver;
  currentModelRef?: ModelRef | (() => ModelRef | undefined);
  createFallbackLlm?: (fallbackRef: ModelRef) => WorldSimLlmDriver;
  readModelConfig?: () => Pick<ModelConfig, 'keys' | 'enhancedGeneration' | 'taskModels'>;
  createCheckpoint?: typeof createMilestoneCheckpoint;
  saveProject?: typeof desktopLocalBff.saveProject;
}

const WORLD_SIM_V2_OWNED_CHANNELS = [
  WORLD_SIM_V2_IPC_CHANNELS.getDashboardState,
  WORLD_SIM_V2_IPC_CHANNELS.setAutonomyMode,
  WORLD_SIM_V2_IPC_CHANNELS.runManualTick,
  WORLD_SIM_V2_IPC_CHANNELS.rollbackLastTick,
  WORLD_SIM_V2_IPC_CHANNELS.overrideItem,
  WORLD_SIM_V2_IPC_CHANNELS.getChapterSubtextPacket,
  WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
  WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack,
] as const;

export function registerWorldSimV2Ipc(options?: RegisterWorldSimV2IpcOptions): () => void {
  const createCheckpointFn = options?.createCheckpoint ?? createMilestoneCheckpoint;
  const saveProjectFn = options?.saveProject ?? desktopLocalBff.saveProject;
  const ipcMainRef = electron.ipcMain;

  // 正式挂载 @closure/desktop-agent 写后对账与非阻塞世界时钟推演调度生产钩子。
  const postWorldMergeReconciler = createShellPostWorldMergeUndercurrentReconciler();
  const worldSimTickScheduler = createShellWorldSimTickScheduler(options);
  activeShellTickScheduler = worldSimTickScheduler;
  if (typeof desktopAgent.setPostWorldMergeUndercurrentReconciler === 'function')
    desktopAgent.setPostWorldMergeUndercurrentReconciler(postWorldMergeReconciler);
  if (typeof desktopAgent.setWorldSimTickScheduler === 'function')
    desktopAgent.setWorldSimTickScheduler(worldSimTickScheduler);

  const registrar = createDomainActionRegistrar({ frame: 'main', ipc: ipcMainRef });
  const simAction = <
    TInput extends { projectPath: string },
    TResult extends { ok: boolean; error?: string },
  >(cfg: {
    channel: string;
    schema: { parse(input: unknown): TInput };
    mode: 'read' | 'write' | 'billing';
    locked?: boolean;
    dualTrack?: boolean;
    handler: (
      ctx: DomainActionContext & { projectPath: string; projectId: string },
      parsed: TInput,
    ) => Promise<TResult> | TResult;
  }) => {
    registrar.action<[unknown], TResult>({
      channel: cfg.channel,
      sandboxWrite: cfg.mode === 'read' ? 'allow' : cfg.mode,
      pathScope: cfg.mode === 'read' ? 'read' : 'write',
      dualTrack: cfg.dualTrack ? 'resolve' : false,
      projectLock: cfg.locked === true,
      handler: async (ctx, rawInput): Promise<TResult> => {
        try {
          const parsed = cfg.schema.parse(rawInput);
          const projectPath = ctx.projectPath ?? path.resolve(parsed.projectPath);
          const projectId = resolveRegisteredProjectId(parsed.projectPath);
          if (cfg.mode === 'billing')
            assertNotShowcaseSandboxBilling({ projectId, projectPath, event: ctx.event });
          else if (cfg.mode === 'write')
            assertNotShowcaseSandboxWritePolicy({ projectId, projectPath, event: ctx.event });
          assertSenderBoundToProject(ctx.event, {
            projectId,
            projectDir: projectPath,
            channel: cfg.channel,
          });
          return await cfg.handler({ ...ctx, projectPath, projectId }, parsed);
        } catch (err) {
          rethrowIfWorldSimSecurityError(err);
          return { ok: false, error: err instanceof Error ? err.message : String(err) } as TResult;
        }
      },
    });
  };

  // 1. worldSimV2:getDashboardState
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.getDashboardState,
    schema: worldSimV2GetDashboardStateInputSchema,
    mode: 'read',
    handler: ({ projectId }, parsed): WorldSimV2GetDashboardStateResult => ({
      ok: true,
      state: buildWorldSimDashboardState(projectId, parsed.projectPath, {
        ...(parsed.asOfEpisodeId ? { targetEpisodeId: parsed.asOfEpisodeId } : {}),
      }),
    }),
  });

  // 2. worldSimV2:setAutonomyMode
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.setAutonomyMode,
    schema: worldSimV2SetAutonomyModeInputSchema,
    mode: 'write',
    locked: true,
    handler: ({ projectId }, parsed): WorldSimV2SetAutonomyModeResult => {
      const doc = loadProjectDocStrict(parsed.projectPath);
      const nowIso = new Date().toISOString();
      saveProjectFn(parsed.projectPath, {
        ...doc,
        meta: { ...doc.meta, version: (doc.meta?.version ?? 0) + 1, updated_at: nowIso },
        world_sim_v2: {
          ...doc.world_sim_v2,
          autonomyMode: parsed.mode,
          enabled: parsed.mode !== 'passive_ledger',
        },
      });
      sendWorldSimV2Changed({ projectId, projectPath: parsed.projectPath, kind: 'autonomy-mode' });
      return { ok: true, configuredMode: parsed.mode, effectiveMode: parsed.mode };
    },
  });

  // 3. worldSimV2:runManualTick
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.runManualTick,
    schema: worldSimV2RunManualTickInputSchema,
    mode: 'billing',
    handler: async ({ projectId }, parsed): Promise<WorldSimV2RunManualTickResult> => {
      const result = await runShellWorldSimTick(
        parsed.projectPath,
        { ...options, createCheckpoint: createCheckpointFn, asOfEpisodeId: parsed.asOfEpisodeId },
        {
          projectId,
          triggerKind: 'manual',
          ...(parsed.asOfEpisodeId ? { asOfEpisodeId: parsed.asOfEpisodeId } : {}),
          storyTimeDeltaDays:
            parsed.storyTimeDeltaDays ?? WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS,
          ...(parsed.reason ? { reason: parsed.reason } : {}),
        },
      );
      const blocked = result.blockedAuditLogs.length
        ? { blockedAuditLogs: result.blockedAuditLogs }
        : {};
      if (!result.ok) return { ok: false, ...blocked, error: result.error ?? '手动世界推演失败' };
      const dashboard = buildWorldSimDashboardState(projectId, parsed.projectPath, {
        ...(parsed.asOfEpisodeId ? { targetEpisodeId: parsed.asOfEpisodeId } : {}),
        syncAmendments: true,
      });
      notifyWorldSimTickCommitted(projectId, parsed.projectPath, result);
      return { ok: true, ...(result.tick ? { tick: result.tick } : {}), dashboard, ...blocked };
    },
  });

  function isTickBlockedForAllAges(
    projectId: string,
    tick: WorldSimTick,
    adultScope: Required<WorldSimTrackFilterScope>,
  ): boolean {
    if (adultScope.adultTickIds.has(tick.tickId)) return true;
    if (tick.asOfEpisodeId && adultScope.adultEpisodeIds.has(tick.asOfEpisodeId.trim()))
      return true;
    const note = tick.auditSummary?.note;
    if (
      note &&
      (hasAdultRestrictedTextContent(note) ||
        detectConservativeRatingScope({ text: note }) === 'adult_only')
    ) {
      return true;
    }
    const actorClocks = listActorAgendaClocks(projectId, { includeInactive: true }).filter(
      (c) => c.lastSimTickId === tick.tickId,
    );
    if (
      actorClocks.length > 0 &&
      filterActorClocksForTrack(actorClocks, adultScope).length < actorClocks.length
    ) {
      return true;
    }
    const factionClocks = listFactionWorldClocks(projectId, { includeArchived: true }).filter(
      (f) => f.lastSimTickId === tick.tickId,
    );
    if (
      factionClocks.length > 0 &&
      filterFactionClocksForTrack(factionClocks, adultScope).length < factionClocks.length
    ) {
      return true;
    }
    const ripples = listCausalRipples(projectId, { simTickId: tick.tickId });
    if (ripples.length > 0 && filterRipplesForTrack(ripples, adultScope).length < ripples.length) {
      return true;
    }
    return false;
  }

  function isOverrideItemBlockedForAllAges(
    projectId: string,
    itemKind: 'actor_agenda' | 'faction_clock' | 'causal_ripple',
    itemId: string,
    adultScope: Required<WorldSimTrackFilterScope>,
  ): boolean {
    if (itemKind === 'actor_agenda') {
      const raw = listActorAgendaClocks(projectId, { includeInactive: true }).find(
        (c) => c.clockId === itemId,
      );
      if (!raw) return false;
      return filterActorClocksForTrack([raw], adultScope).length === 0;
    }
    if (itemKind === 'faction_clock') {
      const raw = listFactionWorldClocks(projectId, { includeArchived: true }).find(
        (f) => f.clockId === itemId,
      );
      if (!raw) return false;
      return filterFactionClocksForTrack([raw], adultScope).length === 0;
    }
    const raw = listCausalRipples(projectId).find((r) => r.rippleId === itemId);
    if (!raw) return false;
    return filterRipplesForTrack([raw], adultScope).length === 0;
  }

  function bumpFieldMetadataAndPropagateStale(
    doc: LoadedProjectDocument,
    field: CreativeFieldKey,
    source: 'user' | 'agent' = 'user',
  ): LoadedProjectDocument['field_metadata'] {
    const nextMeta: Record<string, any> = structuredClone(doc.field_metadata ?? {});
    const cur = nextMeta[field] ?? {
      version: 0,
      source,
      locked: false,
      dependsOn: [],
      stale: false,
    };
    nextMeta[field] = {
      ...cur,
      version: (typeof cur.version === 'number' ? cur.version : 0) + 1,
      source,
      stale: false,
    };
    delete nextMeta[field].diagnosticBasis;
    for (const staleField of markStaleFields([], field)) {
      if (!nextMeta[staleField]) {
        nextMeta[staleField] = {
          version: 0,
          source: 'agent',
          locked: false,
          dependsOn: [],
          stale: true,
        };
      } else {
        nextMeta[staleField] = { ...nextMeta[staleField], stale: true };
      }
    }
    return nextMeta;
  }

  function triggerWorldSimSdkNwmPostWriteRefresh(
    projectPath: string,
    reason = 'world_sim_v2',
  ): void {
    if (isShowcaseSandboxTarget(projectPath)) return;
    void import('../graphRag/applicationProduction')
      .then((mod) => mod.scheduleBestEffortSdkNwmPostWriteRefresh({ projectPath, reason }))
      .catch(() => {
        /* best-effort SDK-NWM post-write refresh */
      });
  }

  // 4. worldSimV2:rollbackLastTick
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.rollbackLastTick,
    schema: worldSimV2RollbackLastTickInputSchema,
    mode: 'write',
    locked: true,
    dualTrack: true,
    handler: ({ projectId, allowAdult }, parsed): WorldSimV2RollbackLastTickResult => {
      if (!allowAdult) {
        const committedTicks = listWorldSimTicks(projectId, { status: 'committed' });
        const adultScope = collectWorldSimAdultTrackScope(
          projectId,
          parsed.projectPath,
          undefined,
          committedTicks,
        );
        const targetTick = parsed.simTickId
          ? committedTicks.find((t) => t.tickId === parsed.simTickId)
          : getLatestCommittedSimTick(projectId);
        if (targetTick && isTickBlockedForAllAges(projectId, targetTick, adultScope)) {
          return { ok: false, error: '无可回滚的暗流推演记录' };
        }
      }
      const res = rollbackSimTick(projectId, parsed.simTickId);
      if (!res.rolledBack) return { ok: false, error: res.error ?? '无可回滚的暗流推演记录' };
      const dashboard = buildWorldSimDashboardState(projectId, parsed.projectPath, {
        syncAmendments: true,
      });
      sendWorldSimV2Changed({
        projectId,
        projectPath: parsed.projectPath,
        kind: 'tick-rolled-back',
        tickId: res.tickId,
      });
      if (res.restoredCustomDeltaCount > 0) sendWorldChanged({ projectId, kind: 'backfill' });
      triggerWorldSimSdkNwmPostWriteRefresh(parsed.projectPath);
      return {
        ok: true,
        rolledBackTickId: res.tickId,
        restoredCustomDeltaCount: res.restoredCustomDeltaCount,
        dashboard,
      };
    },
  });

  // 5. worldSimV2:overrideItem
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.overrideItem,
    schema: worldSimV2OverrideItemInputSchema,
    mode: 'write',
    locked: true,
    dualTrack: true,
    handler: ({ projectId, allowAdult }, parsed): WorldSimV2OverrideItemResult => {
      if (!allowAdult) {
        const adultScope = collectWorldSimAdultTrackScope(projectId, parsed.projectPath);
        if (
          parsed.deferredUntilEpisodeId &&
          adultScope.adultEpisodeIds.has(parsed.deferredUntilEpisodeId.trim())
        ) {
          return { ok: false, error: '目标集纲当前轨道不可用，已拦截暗流项覆写' };
        }
        if (
          parsed.note &&
          (hasAdultRestrictedTextContent(parsed.note) ||
            detectConservativeRatingScope({ text: parsed.note }) === 'adult_only')
        ) {
          return { ok: false, error: '当前全龄轨禁止写入成人受限备注' };
        }
        if (
          isOverrideItemBlockedForAllAges(projectId, parsed.itemKind, parsed.itemId, adultScope)
        ) {
          return { ok: false, error: '暗流项不存在或当前轨道无权修改' };
        }
      }
      const res = overrideWorldSimItem({
        projectId,
        itemKind: parsed.itemKind,
        itemId: parsed.itemId,
        action: parsed.action,
        deferredUntilEpisodeId: parsed.deferredUntilEpisodeId,
        note: parsed.note,
      });
      if (!res.updated) return { ok: false, error: res.error ?? '暗流项覆写失败' };
      const dashboard = buildWorldSimDashboardState(projectId, parsed.projectPath);
      sendWorldSimV2Changed({
        projectId,
        projectPath: parsed.projectPath,
        kind: 'item-overridden',
      });
      triggerWorldSimSdkNwmPostWriteRefresh(parsed.projectPath);
      return { ok: true, itemKind: parsed.itemKind, itemId: parsed.itemId, dashboard };
    },
  });

  // 6. worldSimV2:getChapterSubtextPacket
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.getChapterSubtextPacket,
    schema: worldSimV2GetChapterSubtextPacketInputSchema,
    mode: 'read',
    handler: ({ projectId }, parsed): WorldSimV2GetChapterSubtextPacketResult => ({
      ok: true,
      packet: buildChapterSubtextPacket(projectId, parsed.projectPath, {
        episodeId: parsed.episodeId,
        onStageCharacterIds: parsed.onStageCharacterIds,
        sceneSummary: parsed.sceneSummary,
        locationIds: parsed.locationIds,
      }),
    }),
  });

  // 7. worldSimV2:promoteCharacterToActiveActor（严守双轨隔离、字段锁与 AuthorLock / full_card / core_identity；写盘失败原子回滚零残留）
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
    schema: worldSimV2PromoteCharacterInputSchema,
    mode: 'write',
    locked: true,
    dualTrack: true,
    handler: async (
      { projectId, allowAdult },
      parsed,
    ): Promise<WorldSimV2PromoteCharacterResult> => {
      if (!parsed.confirmedByAuthor) {
        return {
          ok: false,
          characterId: parsed.characterId,
          error: '晋升角色为 A 级活棋手需作者明确确认（confirmedByAuthor=true）',
        };
      }
      const doc = loadProjectDocStrict(parsed.projectPath);
      const cardSchema = readCardSchemaSafe(parsed.projectPath);
      const cards = doc.asset_cards ?? [];
      const idx = cards.findIndex(
        (card: AssetCard) => card.id === parsed.characterId && card.type === 'character',
      );
      if (idx < 0)
        return {
          ok: false,
          characterId: parsed.characterId,
          error: `未找到角色设定卡：${parsed.characterId}`,
        };
      const targetCard = cards[idx] as CharacterAssetCard;
      if (!allowAdult && isAdultOnlyAssetCard(targetCard, cardSchema)) {
        return {
          ok: false,
          characterId: parsed.characterId,
          error: `未找到角色设定卡：${parsed.characterId}`,
        };
      }
      if (!allowAdult) {
        const incomingText = [
          parsed.initialAgendaTitle,
          parsed.initialPublicStance,
          parsed.initialPrivateScheme,
        ]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .join('\n');
        if (
          incomingText &&
          (hasAdultRestrictedTextContent(incomingText) ||
            detectConservativeRatingScope({ text: incomingText }) === 'adult_only')
        ) {
          return {
            ok: false,
            characterId: parsed.characterId,
            error: '当前全龄轨禁止写入成人受限议程内容',
          };
        }
      }
      if (doc.field_metadata?.asset_cards?.locked === true) {
        return {
          ok: false,
          characterId: targetCard.id,
          blockedByLock: true,
          error: '设定卡字段（asset_cards）已启用字段锁，已拦截晋升修改；请先解除字段锁后再操作',
        };
      }
      if (isAssetCardLocked(targetCard) && resolveAssetCardLockScope(targetCard) === 'full_card') {
        return {
          ok: false,
          characterId: targetCard.id,
          blockedByLock: true,
          error: `角色「${targetCard.name}」已启用整卡锁定（full_card），已拦截晋升修改；请先切换为核心锁定或解除锁定后再操作`,
        };
      }
      const nowIso = new Date().toISOString();
      const updatedCard: CharacterAssetCard = {
        ...targetCard,
        characterTier: 'A',
        npcAutonomy: {
          ...targetCard.npcAutonomy,
          ...(parsed.initialAgendaTitle && !targetCard.npcAutonomy?.independentAgenda
            ? { independentAgenda: parsed.initialAgendaTitle }
            : {}),
        },
      };
      const existingClock = getActorAgendaClockByActorId(projectId, targetCard.id);
      const seededBase = desktopAgent.seedActorAgendaClockFromCard({
        projectId,
        card: updatedCard,
        tier: 'A',
        nowIso: () => nowIso,
      });
      const promotedClock: ActorAgendaClock = {
        ...(existingClock ?? seededBase),
        tier: 'A',
        origin: 'promotion_seeded',
        ...(parsed.initialAgendaTitle ? { agendaTitle: parsed.initialAgendaTitle } : {}),
        ...(parsed.initialPublicStance ? { publicStance: parsed.initialPublicStance } : {}),
        ...(parsed.initialPrivateScheme ? { privateScheme: parsed.initialPrivateScheme } : {}),
        updatedAt: nowIso,
      };
      const autonomy = resolveProjectAutonomySnapshot(projectId, doc);
      const commitRes = await commitSimTickWithSafetyAnchor({
        projectId,
        projectPath: parsed.projectPath,
        triggerKind: 'promotion_seeded',
        autonomyMode:
          autonomy.effectiveAutonomyMode === 'passive_ledger'
            ? 'undercurrent_auto'
            : autonomy.effectiveAutonomyMode,
        storyTimeDeltaDays: 0,
        safetyAnchorLabel: `world-sim-v2:promote-${targetCard.id}`,
        auditSummary: {
          passedCount: 1,
          blockedCount: 0,
          warningCount: 0,
          safetyAnchorSaved: true,
          note: `作者确认将「${targetCard.name}」晋升为 A 级活棋手`,
        },
        actorClocks: [promotedClock],
        createCheckpoint: createCheckpointFn,
      });
      const nextCards = [...cards];
      nextCards[idx] = updatedCard;
      const nextFieldMetadata = bumpFieldMetadataAndPropagateStale(doc, 'asset_cards', 'user');
      try {
        saveProjectFn(parsed.projectPath, {
          ...doc,
          meta: { ...doc.meta, version: (doc.meta?.version ?? 0) + 1, updated_at: nowIso },
          asset_cards: nextCards,
          field_metadata: nextFieldMetadata,
        });
      } catch (saveErr) {
        try {
          rollbackSimTick(projectId, commitRes.tick.tickId);
        } catch (rbErr) {
          try {
            getLogger().warn(
              {
                projectId,
                tickId: commitRes.tick.tickId,
                characterId: targetCard.id,
                err: rbErr instanceof Error ? rbErr.message : String(rbErr),
              },
              'worldSimV2: failed to rollback promoted actor clock after saveProject failure',
            );
          } catch {
            /* ignore */
          }
        }
        return {
          ok: false,
          characterId: targetCard.id,
          error: `角色晋升保存项目失败（已回滚新建的 A 级时钟）：${saveErr instanceof Error ? saveErr.message : String(saveErr)}`,
        };
      }
      sendWorldSimV2Changed({
        projectId,
        projectPath: parsed.projectPath,
        kind: 'actor-promoted',
        tickId: commitRes.tick.tickId,
      });
      triggerWorldSimSdkNwmPostWriteRefresh(parsed.projectPath);
      return {
        ok: true,
        characterId: targetCard.id,
        newTier: 'A',
        clock: { ...promotedClock, lastSimTickId: commitRes.tick.tickId },
      };
    },
  });

  // 8. world-sim-v2:apply-starter-pack
  simAction({
    channel: WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack,
    schema: worldSimV2ApplyStarterPackInputSchema,
    mode: 'write',
    locked: true,
    dualTrack: true,
    handler: ({ projectId, allowAdult }, parsed): WorldSimV2ApplyStarterPackResult => {
      const pack = getWorldSimPresetPack(parsed.packId);
      if (!pack) return { ok: false, error: `未找到世界模拟题材启动包：${parsed.packId}` };
      const targetAutonomyMode: WorldSimAutonomyMode =
        parsed.autonomyMode ?? pack.recommendedAutonomyMode;
      const doc = loadProjectDocStrict(parsed.projectPath);
      const nowIso = new Date().toISOString();
      const existingFactions = listFactionWorldClocks(projectId);
      const existingActors = listActorAgendaClocks(projectId);
      const existingFactionIds = new Set(existingFactions.map((c) => c.clockId));
      const existingFactionTitles = new Set(existingFactions.map((c) => c.title.trim()));
      const existingActorClockIds = new Set(existingActors.map((c) => c.clockId));
      const existingActorIds = new Set(existingActors.map((c) => c.actorId));
      let skippedDuplicateCount = 0;

      const newFactionClocks: FactionWorldClock[] = [];
      for (const tpl of pack.factionClockTemplates) {
        const clockId = `starter:${pack.presetId}:faction:${tpl.templateId}`;
        if (existingFactionIds.has(clockId) || existingFactionTitles.has(tpl.title.trim())) {
          skippedDuplicateCount += 1;
          continue;
        }
        newFactionClocks.push(
          factionWorldClockSchema.parse({
            clockId,
            projectId,
            category: tpl.category,
            title: tpl.title,
            segmentsTotal: tpl.segmentsTotal,
            segmentsFilled: 0,
            stageLabel: tpl.initialStageLabel,
            ...(tpl.suggestedTableId && tpl.suggestedColumnKey
              ? {
                  customTableBindings: [
                    {
                      tableId: tpl.suggestedTableId,
                      rowKey: tpl.templateId,
                      columnKey: tpl.suggestedColumnKey,
                      tickFormulaExpr: tpl.tickFormulaExpr,
                      triggerAssertionExpr: tpl.triggerAssertionExpr,
                    },
                  ],
                }
              : {}),
            nextStageEffectSummary: tpl.nextStageEffectSummary,
            authorOverride: 'none',
            status: 'active',
            updatedAt: nowIso,
          }),
        );
        existingFactionIds.add(clockId);
        existingFactionTitles.add(tpl.title.trim());
      }

      const cardSchema = readCardSchemaSafe(parsed.projectPath);
      const eligibleCharCards = getCharacterCards(doc).filter((card) => {
        if (!allowAdult && isAdultOnlyAssetCard(card, cardSchema)) return false;
        const tier = resolveEffectiveCharacterTier(card, doc.growth_curve);
        return (tier === 'S' || tier === 'A') && !existingActorIds.has(card.id);
      });
      let charCursor = 0;
      const newActorClocks: ActorAgendaClock[] = [];
      for (const tpl of pack.actorAgendaTemplates) {
        const clockId = `starter:${pack.presetId}:actor:${tpl.templateId}`;
        if (existingActorClockIds.has(clockId)) {
          skippedDuplicateCount += 1;
          continue;
        }
        const matchedCard = eligibleCharCards[charCursor];
        if (matchedCard) charCursor += 1;
        const actorId = matchedCard?.id ?? `starter-actor:${pack.presetId}:${tpl.templateId}`;
        const actorName = matchedCard?.name ?? tpl.actorRoleLabel;
        if (existingActorIds.has(actorId)) {
          skippedDuplicateCount += 1;
          continue;
        }
        newActorClocks.push(
          actorAgendaClockSchema.parse({
            clockId,
            projectId,
            actorId,
            actorName,
            tier: tpl.recommendedTier,
            agendaTitle: tpl.agendaTitle,
            publicStance: tpl.publicStance,
            privateScheme: tpl.privateScheme,
            activeSuperiorityChips: [...tpl.superiorityChips],
            flipThreshold: {
              ruleSummary: tpl.flipRuleSummary,
              currentPressure: 0,
              triggered: false,
            },
            steps: tpl.steps.map((step, idx) => ({
              stepId: `starter:${pack.presetId}:${tpl.templateId}:step-${step.order}`,
              order: step.order,
              title: step.title,
              defaultUnmannedAction: step.defaultUnmannedAction,
              triggerCondition: { targetStoryTimeDays: step.delayDays },
              detectableSlipCue: step.detectableSlipCue,
              status: idx === 0 ? 'in_progress' : 'pending',
            })),
            unmannedOutcome: tpl.unmannedOutcome,
            authorOverride: 'none',
            origin: 'seed_from_card',
            updatedAt: nowIso,
          }),
        );
        existingActorClockIds.add(clockId);
        existingActorIds.add(actorId);
      }

      let committedTickId: string | undefined;
      if (newFactionClocks.length > 0 || newActorClocks.length > 0) {
        const commitRes = commitSimTick({
          projectId,
          triggerKind: 'manual',
          autonomyMode: targetAutonomyMode,
          storyTimeDeltaDays: 0,
          auditSummary: {
            passedCount: newFactionClocks.length + newActorClocks.length,
            blockedCount: 0,
            warningCount: 0,
            safetyAnchorSaved: false,
            note: `应用题材启动包「${pack.name}」（新增 ${newFactionClocks.length} 条势力时钟、${newActorClocks.length} 位活棋手种子）`,
          },
          factionClocks: newFactionClocks,
          actorClocks: newActorClocks,
          createdAt: nowIso,
        });
        committedTickId = commitRes.tick.tickId;
      }

      const nextDoc: LoadedProjectDocument = {
        ...doc,
        meta: { ...doc.meta, version: (doc.meta?.version ?? 0) + 1, updated_at: nowIso },
        world_sim_v2: {
          ...doc.world_sim_v2,
          autonomyMode: targetAutonomyMode,
          enabled: targetAutonomyMode !== 'passive_ledger',
          storyTimeTriggerDeltaDays:
            doc.world_sim_v2?.storyTimeTriggerDeltaDays ??
            pack.recommendedStoryTimeTriggerDeltaDays,
        },
      };
      try {
        saveProjectFn(parsed.projectPath, nextDoc);
      } catch (saveErr) {
        if (committedTickId) {
          try {
            rollbackSimTick(projectId, committedTickId);
          } catch {
            /* best-effort */
          }
        }
        return {
          ok: false,
          packId: pack.presetId,
          error: `保存题材启动包配置失败：${saveErr instanceof Error ? saveErr.message : String(saveErr)}`,
        };
      }
      const dashboard = buildWorldSimDashboardState(projectId, parsed.projectPath);
      sendWorldSimV2Changed({
        projectId,
        projectPath: parsed.projectPath,
        kind: committedTickId ? 'tick-committed' : 'autonomy-mode',
        ...(committedTickId ? { tickId: committedTickId } : {}),
      });
      triggerWorldSimSdkNwmPostWriteRefresh(parsed.projectPath);
      return {
        ok: true,
        packId: pack.presetId,
        autonomyMode: targetAutonomyMode,
        createdFactionClockCount: newFactionClocks.length,
        createdActorClockCount: newActorClocks.length,
        skippedDuplicateCount,
        dashboard,
      };
    },
  });

  return () => {
    registrar.dispose();
    for (const channel of WORLD_SIM_V2_OWNED_CHANNELS) ipcMainRef.removeHandler(channel);
    if (
      typeof desktopAgent.getPostWorldMergeUndercurrentReconciler === 'function' &&
      typeof desktopAgent.setPostWorldMergeUndercurrentReconciler === 'function' &&
      desktopAgent.getPostWorldMergeUndercurrentReconciler() === postWorldMergeReconciler
    )
      desktopAgent.setPostWorldMergeUndercurrentReconciler(undefined);
    if (
      typeof desktopAgent.getWorldSimTickScheduler === 'function' &&
      typeof desktopAgent.setWorldSimTickScheduler === 'function' &&
      desktopAgent.getWorldSimTickScheduler() === worldSimTickScheduler
    )
      desktopAgent.setWorldSimTickScheduler(undefined);
    if (activeShellTickScheduler === worldSimTickScheduler) activeShellTickScheduler = undefined;
  };
}
