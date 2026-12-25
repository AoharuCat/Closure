import { randomUUID } from 'node:crypto';
import {
  actorAgendaClockSchema,
  applyCustomTableMutation,
  causalRippleSchema,
  customTableOpSchema,
  customTableRowSchema,
  customWorldTableDefSchema,
  factionWorldClockSchema,
  worldSimAtlasOverlaySchema,
  worldSimAuditLogSchema,
  worldSimEdgeSchema,
  worldSimPatchSchema,
  worldSimTickAuditSummarySchema,
  worldSimTickSchema,
  type ActorAgendaClock,
  type CausalRipple,
  type CausalRippleStatus,
  type CustomTableOp,
  type CustomTableOpInput,
  type CustomTableRow,
  type CustomWorldTableDef,
  type FactionWorldClock,
  type WorldPatch,
  type WorldPatchAxis,
  type WorldSimAtlasOverlay,
  type WorldSimAuditLog,
  type WorldSimAutonomyMode,
  type WorldSimEdge,
  type WorldSimEdgeStatus,
  type WorldSimEdgeTrack,
  type WorldSimPatch,
  type WorldSimPatchStatus,
  type WorldSimTick,
  type WorldSimTickAuditSummary,
  type WorldSimTickTriggerKind,
  type WorldSimV2OverrideAction,
  type WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { mutateCustomWorldTable } from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  WORLD_SIM_V2_TABLES,
  deleteWorldSimV2ByProjectId,
} from '@closure/storage-engine/db/worldSimV2Purge';
import { createMilestoneCheckpointViaPort } from '@closure/shell-core/core/checkpointPort';
import type {
  CreateMilestoneCheckpointInput,
  MilestoneCheckpointResult,
} from '../ipc/milestoneCheckpointService';
// ── 常量与表清单（单源落点 worldSimV2Purge.ts，零 IPC 依赖供 projectRepository 共用）──

export { WORLD_SIM_V2_TABLES, deleteWorldSimV2ByProjectId };

export const WORLD_SIM_V2_CUSTOM_DELTA_SOURCE = 'world_sim_v2' as const;

// ── 类型定义 ──

export interface WorldSimPreTickSnapshot {
  version: 1;
  actorClocks: ActorAgendaClock[];
  factionClocks: FactionWorldClock[];
  ripples: CausalRipple[];
  patches: WorldSimPatch[];
  edges: WorldSimEdge[];
  atlasOverlays: WorldSimAtlasOverlay[];
}

export interface CommitSimTickCustomTableMutation {
  tableId: string;
  ops: readonly CustomTableOpInput[];
  storyTime?: number;
  chapterId?: string;
  episodeId?: string;
  allowDebt?: boolean;
  allowHistoricalEdit?: boolean;
}

export interface CommitSimTickInput {
  projectId: string;
  tickId?: string;
  triggerKind: WorldSimTickTriggerKind;
  autonomyMode: WorldSimAutonomyMode;
  asOfEpisodeId?: string;
  storyTimeDeltaDays: number;
  gitAnchorSha?: string;
  auditSummary: WorldSimTickAuditSummary;
  actorClocks?: readonly ActorAgendaClock[];
  factionClocks?: readonly FactionWorldClock[];
  patches?: readonly WorldSimPatch[];
  ripples?: readonly CausalRipple[];
  edges?: readonly WorldSimEdge[];
  atlasOverlays?: readonly WorldSimAtlasOverlay[];
  auditLogs?: readonly WorldSimAuditLog[];
  /** 在同一 SQLite 事务内以 `source = 'world_sim_v2'` 执行并记录的系统表变更。 */
  customTableMutations?: readonly CommitSimTickCustomTableMutation[];
  /** 外部已以 `source = 'world_sim_v2'` 落库的 deltaId 列表（将与本次 tick 绑定供原子回滚）。 */
  customDeltaIds?: readonly string[];
  createdAt?: string;
}

export interface CommitSimTickResult {
  tick: WorldSimTick;
  customDeltaIds: string[];
  writtenActorClockIds: string[];
  writtenFactionClockIds: string[];
  writtenPatchIds: string[];
  writtenRippleIds: string[];
  writtenEdgeIds: string[];
  writtenOverlayIds: string[];
  writtenAuditLogIds: string[];
}

export interface CommitSimTickWithSafetyAnchorInput extends CommitSimTickInput {
  projectPath: string;
  safetyAnchorLabel?: string;
  /** 测试可注入替代 Git safety-anchor 实现。 */
  createCheckpoint?: (input: CreateMilestoneCheckpointInput) => Promise<MilestoneCheckpointResult>;
}

export interface CommitSimTickWithSafetyAnchorResult extends CommitSimTickResult {
  checkpointResult: MilestoneCheckpointResult;
}

export interface RollbackSimTickResult {
  rolledBack: boolean;
  tickId: string;
  restoredCustomDeltaCount: number;
  restoredClockCount: number;
  rolledBackPatchCount: number;
  rolledBackRippleCount: number;
  rolledBackEdgeCount: number;
  rolledBackOverlayCount: number;
  deletedAuditLogCount: number;
  error?: string;
}

export interface ReconcileDerivedPatchRef {
  id: string;
  subjectId: string;
  axis: WorldPatchAxis;
  path: string;
  episodeId?: string;
}

export interface ReconcileUndercurrentManifestationOptions {
  manifestedRippleIds?: readonly string[];
  manifestedActorClockSteps?: ReadonlyArray<{
    clockId: string;
    stepId: string;
    episodeId?: string;
  }>;
}

export interface ReconcileUndercurrentManifestationResult {
  manifestedSimPatchIds: string[];
  manifestedRippleIds: string[];
  manifestedStepCount: number;
}

export interface OverrideWorldSimItemInput {
  projectId: string;
  itemKind: WorldSimV2OverrideItemKind;
  itemId: string;
  action: WorldSimV2OverrideAction;
  deferredUntilEpisodeId?: string;
  note?: string;
}

// ── 内部工具 ──

type AnyRow = Record<string, unknown>;

function requireNonEmptyId(value: string, fieldName: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error(`${fieldName} 不能为空`);
  }
  return trimmed;
}

export function normalizeWorldSimFieldKey(fieldKey: string): string {
  const trimmed = fieldKey.trim();
  if (!trimmed) return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toStatusArray<T extends string>(status: T | readonly T[] | undefined): T[] | undefined {
  if (status === undefined) return undefined;
  return Array.isArray(status) ? [...status] : [status as T];
}

// ── Row 映射器 ──

function tickRowToRecord(row: AnyRow): WorldSimTick {
  const customDeltaIds = parseJsonSafe<string[]>(row.custom_delta_ids_json as string | null, []);
  const auditSummary = worldSimTickAuditSummarySchema.parse(
    parseJsonSafe(row.audit_summary_json as string | null, {
      passedCount: 0,
      blockedCount: 0,
      warningCount: 0,
      safetyAnchorSaved: false,
    }),
  );
  return worldSimTickSchema.parse({
    tickId: row.tick_id,
    projectId: row.project_id,
    triggerKind: row.trigger_kind,
    autonomyMode: row.autonomy_mode,
    ...(row.as_of_episode_id ? { asOfEpisodeId: row.as_of_episode_id } : {}),
    storyTimeDeltaDays: Number(row.story_time_delta_days ?? 0),
    ...(row.git_anchor_sha ? { gitAnchorSha: row.git_anchor_sha } : {}),
    ...(row.prev_snapshot_json ? { prevSnapshotJson: row.prev_snapshot_json } : {}),
    customDeltaIds,
    auditSummary,
    status: row.status,
    createdAt: row.created_at,
  });
}

function patchRowToRecord(row: AnyRow): WorldSimPatch {
  const rawValue = row.value_json as string | null;
  let value: unknown;
  if (rawValue !== null && rawValue !== undefined) {
    value = parseJsonSafe(rawValue, undefined);
  }
  return worldSimPatchSchema.parse({
    simPatchId: row.sim_patch_id,
    projectId: row.project_id,
    simTickId: row.sim_tick_id,
    subjectId: row.subject_id,
    axis: row.axis,
    fieldKey: row.field_key,
    ...(value !== undefined ? { value } : {}),
    ...(row.summary != null ? { summary: row.summary } : {}),
    ...(row.story_time_days != null ? { storyTimeDays: Number(row.story_time_days) } : {}),
    ...(row.story_time != null ? { storyTime: Number(row.story_time) } : {}),
    ...(row.as_of_episode_id ? { asOfEpisodeId: row.as_of_episode_id } : {}),
    status: row.status,
    ...(row.manifested_patch_id ? { manifestedPatchId: row.manifested_patch_id } : {}),
    ...(row.manifested_episode_id ? { manifestedEpisodeId: row.manifested_episode_id } : {}),
    ...(row.superseded_by_patch_id ? { supersededByPatchId: row.superseded_by_patch_id } : {}),
    createdAt: row.created_at,
  });
}

function rippleRowToRecord(row: AnyRow): CausalRipple {
  const targetActorIds = parseJsonSafe<string[] | undefined>(
    row.target_actor_ids_json as string | null,
    undefined,
  );
  return causalRippleSchema.parse({
    rippleId: row.ripple_id,
    projectId: row.project_id,
    simTickId: row.sim_tick_id,
    ...(row.origin_node_id ? { originNodeId: row.origin_node_id } : {}),
    ...(row.target_node_id ? { targetNodeId: row.target_node_id } : {}),
    originEventSummary: row.origin_event_summary,
    ...(row.magnitude ? { magnitude: row.magnitude } : {}),
    channelKind: row.channel_kind,
    departStoryTimeDays: Number(row.depart_story_time_days),
    etaStoryTimeDays: Number(row.eta_story_time_days),
    ...(row.estimated_arrival_episode_id
      ? { estimatedArrivalEpisodeId: row.estimated_arrival_episode_id }
      : {}),
    ...(targetActorIds && targetActorIds.length > 0 ? { targetActorIds } : {}),
    expectedConsequenceKind: row.expected_consequence_kind,
    ...(row.consequence_summary ? { consequenceSummary: row.consequence_summary } : {}),
    ...(row.deferred_until_episode_id
      ? { deferredUntilEpisodeId: row.deferred_until_episode_id }
      : {}),
    ...(row.manifested_episode_id ? { manifestedEpisodeId: row.manifested_episode_id } : {}),
    ...(row.manifested_patch_id ? { manifestedPatchId: row.manifested_patch_id } : {}),
    status: row.status,
    createdAt: row.created_at,
  });
}

function edgeRowToRecord(row: AnyRow): WorldSimEdge {
  return worldSimEdgeSchema.parse({
    simEdgeId: row.sim_edge_id,
    projectId: row.project_id,
    simTickId: row.sim_tick_id,
    track: row.track,
    ...(row.observer_id ? { observerId: row.observer_id } : {}),
    fromActorId: row.from_actor_id,
    toActorId: row.to_actor_id,
    relationType: row.relation_type,
    ...(row.sentiment ? { sentiment: row.sentiment } : {}),
    summary: row.summary,
    ...(row.as_of_episode_id ? { asOfEpisodeId: row.as_of_episode_id } : {}),
    status: row.status,
    createdAt: row.created_at,
  });
}

function overlayRowToRecord(row: AnyRow): WorldSimAtlasOverlay {
  return worldSimAtlasOverlaySchema.parse({
    overlayId: row.overlay_id,
    projectId: row.project_id,
    simTickId: row.sim_tick_id,
    kind: row.kind,
    ...(row.atlas_node_id ? { atlasNodeId: row.atlas_node_id } : {}),
    ...(row.atlas_connection_id ? { atlasConnectionId: row.atlas_connection_id } : {}),
    ...(row.actor_id ? { actorId: row.actor_id } : {}),
    ...(row.control_faction_id ? { controlFactionId: row.control_faction_id } : {}),
    ...(row.route_condition ? { routeCondition: row.route_condition } : {}),
    ...(row.duration_multiplier != null
      ? { durationMultiplier: Number(row.duration_multiplier) }
      : {}),
    ...(row.pressure_level != null ? { pressureLevel: Number(row.pressure_level) } : {}),
    ...(row.label ? { label: row.label } : {}),
    status: row.status,
    updatedAt: row.updated_at,
  });
}

function auditLogRowToRecord(row: AnyRow): WorldSimAuditLog {
  return worldSimAuditLogSchema.parse({
    auditLogId: row.audit_log_id,
    projectId: row.project_id,
    simTickId: row.sim_tick_id,
    itemKind: row.item_kind,
    itemRefId: row.item_ref_id,
    verdict: row.verdict,
    ruleCode: row.rule_code,
    message: row.message,
    createdAt: row.created_at,
  });
}

// ── 内部写入辅助（运行在调用方事务内）──

function upsertActorClockInTx(clock: ActorAgendaClock): void {
  const parsed = actorAgendaClockSchema.parse(clock);
  const db = getDb();
  db.prepare(
    `INSERT INTO closure_world_sim_clock (
       clock_id, project_id, clock_kind, actor_id, owner_faction_id, tier, category,
       title, status, author_override, deferred_until_episode_id, origin,
       last_sim_tick_id, payload_json, updated_at
     ) VALUES (?, ?, 'actor', ?, NULL, ?, NULL, ?, 'active', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, clock_id) DO UPDATE SET
       actor_id = excluded.actor_id,
       tier = excluded.tier,
       title = excluded.title,
       status = excluded.status,
       author_override = excluded.author_override,
       deferred_until_episode_id = excluded.deferred_until_episode_id,
       origin = excluded.origin,
       last_sim_tick_id = excluded.last_sim_tick_id,
       payload_json = excluded.payload_json,
       updated_at = excluded.updated_at`,
  ).run(
    parsed.clockId,
    parsed.projectId,
    parsed.actorId,
    parsed.tier,
    parsed.agendaTitle,
    parsed.authorOverride,
    parsed.deferredUntilEpisodeId ?? null,
    parsed.origin,
    parsed.lastSimTickId ?? null,
    JSON.stringify(parsed),
    parsed.updatedAt,
  );
}

function upsertFactionClockInTx(clock: FactionWorldClock): void {
  const parsed = factionWorldClockSchema.parse(clock);
  const nowIso = parsed.updatedAt ?? new Date().toISOString();
  const normalized: FactionWorldClock = { ...parsed, updatedAt: nowIso };
  const db = getDb();
  db.prepare(
    `INSERT INTO closure_world_sim_clock (
       clock_id, project_id, clock_kind, actor_id, owner_faction_id, tier, category,
       title, status, author_override, deferred_until_episode_id, origin,
       last_sim_tick_id, payload_json, updated_at
     ) VALUES (?, ?, 'faction', NULL, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
     ON CONFLICT(project_id, clock_id) DO UPDATE SET
       owner_faction_id = excluded.owner_faction_id,
       category = excluded.category,
       title = excluded.title,
       status = excluded.status,
       author_override = excluded.author_override,
       deferred_until_episode_id = excluded.deferred_until_episode_id,
       last_sim_tick_id = excluded.last_sim_tick_id,
       payload_json = excluded.payload_json,
       updated_at = excluded.updated_at`,
  ).run(
    normalized.clockId,
    normalized.projectId,
    normalized.ownerFactionId ?? null,
    normalized.category,
    normalized.title,
    normalized.status,
    normalized.authorOverride,
    normalized.deferredUntilEpisodeId ?? null,
    normalized.lastSimTickId ?? null,
    JSON.stringify(normalized),
    nowIso,
  );
}

function upsertSimPatchInTx(patch: WorldSimPatch): void {
  const parsed = worldSimPatchSchema.parse(patch);
  const db = getDb();
  db.prepare(
    `INSERT INTO closure_world_sim_patch (
       sim_patch_id, project_id, sim_tick_id, subject_id, axis, field_key,
       value_json, summary, story_time_days, story_time, as_of_episode_id,
       status, manifested_patch_id, manifested_episode_id, superseded_by_patch_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, sim_patch_id) DO UPDATE SET
       subject_id = excluded.subject_id,
       axis = excluded.axis,
       field_key = excluded.field_key,
       value_json = excluded.value_json,
       summary = excluded.summary,
       story_time_days = excluded.story_time_days,
       story_time = excluded.story_time,
       as_of_episode_id = excluded.as_of_episode_id,
       status = excluded.status,
       manifested_patch_id = excluded.manifested_patch_id,
       manifested_episode_id = excluded.manifested_episode_id,
       superseded_by_patch_id = excluded.superseded_by_patch_id`,
  ).run(
    parsed.simPatchId,
    parsed.projectId,
    parsed.simTickId,
    parsed.subjectId,
    parsed.axis,
    parsed.fieldKey,
    parsed.value !== undefined ? JSON.stringify(parsed.value) : null,
    parsed.summary ?? null,
    parsed.storyTimeDays ?? null,
    parsed.storyTime ?? null,
    parsed.asOfEpisodeId ?? null,
    parsed.status,
    parsed.manifestedPatchId ?? null,
    parsed.manifestedEpisodeId ?? null,
    parsed.supersededByPatchId ?? null,
    parsed.createdAt,
  );
}

function upsertRippleInTx(ripple: CausalRipple): void {
  const parsed = causalRippleSchema.parse(ripple);
  const db = getDb();
  db.prepare(
    `INSERT INTO closure_world_sim_ripple (
       ripple_id, project_id, sim_tick_id, origin_node_id, target_node_id,
       origin_event_summary, magnitude, channel_kind, depart_story_time_days,
       eta_story_time_days, estimated_arrival_episode_id, target_actor_ids_json,
       expected_consequence_kind, consequence_summary, deferred_until_episode_id,
       manifested_episode_id, manifested_patch_id, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, ripple_id) DO UPDATE SET
       origin_node_id = excluded.origin_node_id,
       target_node_id = excluded.target_node_id,
       origin_event_summary = excluded.origin_event_summary,
       magnitude = excluded.magnitude,
       channel_kind = excluded.channel_kind,
       depart_story_time_days = excluded.depart_story_time_days,
       eta_story_time_days = excluded.eta_story_time_days,
       estimated_arrival_episode_id = excluded.estimated_arrival_episode_id,
       target_actor_ids_json = excluded.target_actor_ids_json,
       expected_consequence_kind = excluded.expected_consequence_kind,
       consequence_summary = excluded.consequence_summary,
       deferred_until_episode_id = excluded.deferred_until_episode_id,
       manifested_episode_id = excluded.manifested_episode_id,
       manifested_patch_id = excluded.manifested_patch_id,
       status = excluded.status`,
  ).run(
    parsed.rippleId,
    parsed.projectId,
    parsed.simTickId,
    parsed.originNodeId ?? null,
    parsed.targetNodeId ?? null,
    parsed.originEventSummary,
    parsed.magnitude ?? null,
    parsed.channelKind,
    parsed.departStoryTimeDays,
    parsed.etaStoryTimeDays,
    parsed.estimatedArrivalEpisodeId ?? null,
    parsed.targetActorIds ? JSON.stringify(parsed.targetActorIds) : null,
    parsed.expectedConsequenceKind,
    parsed.consequenceSummary ?? null,
    parsed.deferredUntilEpisodeId ?? null,
    parsed.manifestedEpisodeId ?? null,
    parsed.manifestedPatchId ?? null,
    parsed.status,
    parsed.createdAt,
  );
}

function upsertSimEdgeInTx(edge: WorldSimEdge): void {
  const parsed = worldSimEdgeSchema.parse(edge);
  const db = getDb();
  db.prepare(
    `INSERT INTO closure_world_sim_edge (
       sim_edge_id, project_id, sim_tick_id, track, observer_id,
       from_actor_id, to_actor_id, relation_type, sentiment, summary,
       as_of_episode_id, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, sim_edge_id) DO UPDATE SET
       track = excluded.track,
       observer_id = excluded.observer_id,
       from_actor_id = excluded.from_actor_id,
       to_actor_id = excluded.to_actor_id,
       relation_type = excluded.relation_type,
       sentiment = excluded.sentiment,
       summary = excluded.summary,
       as_of_episode_id = excluded.as_of_episode_id,
       status = excluded.status`,
  ).run(
    parsed.simEdgeId,
    parsed.projectId,
    parsed.simTickId,
    parsed.track,
    parsed.observerId ?? null,
    parsed.fromActorId,
    parsed.toActorId,
    parsed.relationType,
    parsed.sentiment ?? null,
    parsed.summary,
    parsed.asOfEpisodeId ?? null,
    parsed.status,
    parsed.createdAt,
  );
}

function upsertAtlasOverlayInTx(overlay: WorldSimAtlasOverlay): void {
  const parsed = worldSimAtlasOverlaySchema.parse(overlay);
  const db = getDb();
  db.prepare(
    `INSERT INTO closure_world_sim_atlas_overlay (
       overlay_id, project_id, sim_tick_id, kind, atlas_node_id,
       atlas_connection_id, actor_id, control_faction_id, route_condition,
       duration_multiplier, pressure_level, label, status, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, overlay_id) DO UPDATE SET
       kind = excluded.kind,
       atlas_node_id = excluded.atlas_node_id,
       atlas_connection_id = excluded.atlas_connection_id,
       actor_id = excluded.actor_id,
       control_faction_id = excluded.control_faction_id,
       route_condition = excluded.route_condition,
       duration_multiplier = excluded.duration_multiplier,
       pressure_level = excluded.pressure_level,
       label = excluded.label,
       status = excluded.status,
       updated_at = excluded.updated_at`,
  ).run(
    parsed.overlayId,
    parsed.projectId,
    parsed.simTickId,
    parsed.kind,
    parsed.atlasNodeId ?? null,
    parsed.atlasConnectionId ?? null,
    parsed.actorId ?? null,
    parsed.controlFactionId ?? null,
    parsed.routeCondition ?? null,
    parsed.durationMultiplier ?? null,
    parsed.pressureLevel ?? null,
    parsed.label ?? null,
    parsed.status,
    parsed.updatedAt,
  );
}

function insertAuditLogInTx(log: WorldSimAuditLog): void {
  const parsed = worldSimAuditLogSchema.parse(log);
  const db = getDb();
  db.prepare(
    `INSERT INTO closure_world_sim_audit_log (
       audit_log_id, project_id, sim_tick_id, item_kind, item_ref_id,
       verdict, rule_code, message, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, audit_log_id) DO UPDATE SET
       verdict = excluded.verdict,
       rule_code = excluded.rule_code,
       message = excluded.message`,
  ).run(
    parsed.auditLogId,
    parsed.projectId,
    parsed.simTickId,
    parsed.itemKind,
    parsed.itemRefId,
    parsed.verdict,
    parsed.ruleCode,
    parsed.message,
    parsed.createdAt,
  );
}

// ── 读接口 ──

export function listActorAgendaClocks(
  projectId: string,
  opts?: { includeInactive?: boolean; actorIds?: readonly string[] },
): ActorAgendaClock[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const db = getDb();
  const clauses = ['project_id = ?', "clock_kind = 'actor'"];
  const bindings: Array<string | number> = [pid];
  if (!opts?.includeInactive) {
    clauses.push("status = 'active'");
  }
  if (opts?.actorIds && opts.actorIds.length > 0) {
    clauses.push('actor_id IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(opts.actorIds));
  }
  const rows = db
    .prepare(
      `SELECT payload_json FROM closure_world_sim_clock
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC, clock_id ASC`,
    )
    .all(...bindings) as Array<{ payload_json: string }>;
  return rows.map((row) => actorAgendaClockSchema.parse(JSON.parse(row.payload_json)));
}

export function getActorAgendaClock(projectId: string, clockId: string): ActorAgendaClock | null {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const cid = requireNonEmptyId(clockId, 'clockId');
  const row = getDb()
    .prepare(
      `SELECT payload_json FROM closure_world_sim_clock
       WHERE project_id = ? AND clock_id = ? AND clock_kind = 'actor'`,
    )
    .get(pid, cid) as { payload_json: string } | undefined;
  return row ? actorAgendaClockSchema.parse(JSON.parse(row.payload_json)) : null;
}

export function getActorAgendaClockByActorId(
  projectId: string,
  actorId: string,
): ActorAgendaClock | null {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const aid = requireNonEmptyId(actorId, 'actorId');
  const row = getDb()
    .prepare(
      `SELECT payload_json FROM closure_world_sim_clock
       WHERE project_id = ? AND actor_id = ? AND clock_kind = 'actor' AND status = 'active'
       ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    )
    .get(pid, aid) as { payload_json: string } | undefined;
  return row ? actorAgendaClockSchema.parse(JSON.parse(row.payload_json)) : null;
}

export function listFactionWorldClocks(
  projectId: string,
  opts?: { includeArchived?: boolean },
): FactionWorldClock[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const clauses = ['project_id = ?', "clock_kind = 'faction'"];
  if (!opts?.includeArchived) {
    clauses.push("status <> 'archived'");
  }
  const rows = getDb()
    .prepare(
      `SELECT payload_json FROM closure_world_sim_clock
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC, clock_id ASC`,
    )
    .all(pid) as Array<{ payload_json: string }>;
  return rows.map((row) => factionWorldClockSchema.parse(JSON.parse(row.payload_json)));
}

export function getFactionWorldClock(projectId: string, clockId: string): FactionWorldClock | null {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const cid = requireNonEmptyId(clockId, 'clockId');
  const row = getDb()
    .prepare(
      `SELECT payload_json FROM closure_world_sim_clock
       WHERE project_id = ? AND clock_id = ? AND clock_kind = 'faction'`,
    )
    .get(pid, cid) as { payload_json: string } | undefined;
  return row ? factionWorldClockSchema.parse(JSON.parse(row.payload_json)) : null;
}

export function listWorldSimPatches(
  projectId: string,
  opts?: {
    status?: WorldSimPatchStatus | readonly WorldSimPatchStatus[];
    subjectId?: string;
    subjectIds?: readonly string[];
    axis?: WorldPatchAxis;
    storyTime?: number;
    maxStoryTime?: number;
    simTickId?: string;
    limit?: number;
  },
): WorldSimPatch[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const clauses = ['project_id = ?'];
  const bindings: Array<string | number> = [pid];

  const statuses = toStatusArray(opts?.status);
  if (statuses && statuses.length > 0) {
    clauses.push('status IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(statuses));
  }
  if (opts?.subjectId) {
    clauses.push('subject_id = ?');
    bindings.push(opts.subjectId);
  }
  if (opts?.subjectIds && opts.subjectIds.length > 0) {
    clauses.push('subject_id IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(opts.subjectIds));
  }
  if (opts?.axis) {
    clauses.push('axis = ?');
    bindings.push(opts.axis);
  }
  if (opts?.storyTime !== undefined) {
    clauses.push('story_time = ?');
    bindings.push(opts.storyTime);
  }
  if (opts?.maxStoryTime !== undefined) {
    clauses.push('(story_time IS NULL OR story_time <= ?)');
    bindings.push(opts.maxStoryTime);
  }
  if (opts?.simTickId) {
    clauses.push('sim_tick_id = ?');
    bindings.push(opts.simTickId);
  }

  const limitClause = opts?.limit !== undefined && opts.limit > 0 ? ' LIMIT ?' : '';
  if (opts?.limit !== undefined && opts.limit > 0) {
    bindings.push(Math.floor(opts.limit));
  }

  const rows = getDb()
    .prepare(
      `SELECT sim_patch_id, project_id, sim_tick_id, subject_id, axis, field_key,
              value_json, summary, story_time_days, story_time, as_of_episode_id,
              status, manifested_patch_id, manifested_episode_id, superseded_by_patch_id, created_at
       FROM closure_world_sim_patch
       WHERE ${clauses.join(' AND ')}
       ORDER BY COALESCE(story_time, 0) ASC, rowid ASC${limitClause}`,
    )
    .all(...bindings) as AnyRow[];
  return rows.map(patchRowToRecord);
}

export function listCausalRipples(
  projectId: string,
  opts?: {
    status?: CausalRippleStatus | readonly CausalRippleStatus[];
    simTickId?: string;
    maxEtaStoryTimeDays?: number;
  },
): CausalRipple[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const clauses = ['project_id = ?'];
  const bindings: Array<string | number> = [pid];

  const statuses = toStatusArray(opts?.status);
  if (statuses && statuses.length > 0) {
    clauses.push('status IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(statuses));
  }
  if (opts?.simTickId) {
    clauses.push('sim_tick_id = ?');
    bindings.push(opts.simTickId);
  }
  if (opts?.maxEtaStoryTimeDays !== undefined) {
    clauses.push('eta_story_time_days <= ?');
    bindings.push(opts.maxEtaStoryTimeDays);
  }

  const rows = getDb()
    .prepare(
      `SELECT ripple_id, project_id, sim_tick_id, origin_node_id, target_node_id,
              origin_event_summary, magnitude, channel_kind, depart_story_time_days,
              eta_story_time_days, estimated_arrival_episode_id, target_actor_ids_json,
              expected_consequence_kind, consequence_summary, deferred_until_episode_id,
              manifested_episode_id, manifested_patch_id, status, created_at
       FROM closure_world_sim_ripple
       WHERE ${clauses.join(' AND ')}
       ORDER BY eta_story_time_days ASC, rowid ASC`,
    )
    .all(...bindings) as AnyRow[];
  return rows.map(rippleRowToRecord);
}

export function listWorldSimEdges(
  projectId: string,
  opts?: {
    status?: WorldSimEdgeStatus | readonly WorldSimEdgeStatus[];
    track?: WorldSimEdgeTrack;
    observerId?: string;
    asOfEpisodeId?: string;
    allowedEpisodeIds?: readonly string[];
    simTickId?: string;
  },
): WorldSimEdge[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const clauses = ['project_id = ?'];
  const bindings: Array<string | number> = [pid];

  const statuses = toStatusArray(opts?.status);
  if (statuses && statuses.length > 0) {
    clauses.push('status IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(statuses));
  }
  if (opts?.track) {
    clauses.push('track = ?');
    bindings.push(opts.track);
  }
  if (opts?.observerId) {
    clauses.push('observer_id = ?');
    bindings.push(opts.observerId);
  }
  if (opts?.asOfEpisodeId) {
    clauses.push('(as_of_episode_id IS NULL OR as_of_episode_id = ?)');
    bindings.push(opts.asOfEpisodeId);
  }
  if (opts?.allowedEpisodeIds) {
    clauses.push(
      '(as_of_episode_id IS NULL OR as_of_episode_id IN (SELECT value FROM json_each(?)))',
    );
    bindings.push(JSON.stringify(opts.allowedEpisodeIds));
  }
  if (opts?.simTickId) {
    clauses.push('sim_tick_id = ?');
    bindings.push(opts.simTickId);
  }

  const rows = getDb()
    .prepare(
      `SELECT sim_edge_id, project_id, sim_tick_id, track, observer_id,
              from_actor_id, to_actor_id, relation_type, sentiment, summary,
              as_of_episode_id, status, created_at
       FROM closure_world_sim_edge
       WHERE ${clauses.join(' AND ')}
       ORDER BY rowid ASC`,
    )
    .all(...bindings) as AnyRow[];
  return rows.map(edgeRowToRecord);
}

export function listWorldSimAtlasOverlays(
  projectId: string,
  opts?: {
    status?: WorldSimAtlasOverlay['status'] | readonly WorldSimAtlasOverlay['status'][];
    kind?: WorldSimAtlasOverlay['kind'];
    simTickId?: string;
  },
): WorldSimAtlasOverlay[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const clauses = ['project_id = ?'];
  const bindings: Array<string | number> = [pid];

  const statuses = toStatusArray(opts?.status);
  if (statuses && statuses.length > 0) {
    clauses.push('status IN (SELECT value FROM json_each(?))');
    bindings.push(JSON.stringify(statuses));
  }
  if (opts?.kind) {
    clauses.push('kind = ?');
    bindings.push(opts.kind);
  }
  if (opts?.simTickId) {
    clauses.push('sim_tick_id = ?');
    bindings.push(opts.simTickId);
  }

  const rows = getDb()
    .prepare(
      `SELECT overlay_id, project_id, sim_tick_id, kind, atlas_node_id,
              atlas_connection_id, actor_id, control_faction_id, route_condition,
              duration_multiplier, pressure_level, label, status, updated_at
       FROM closure_world_sim_atlas_overlay
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC, rowid ASC`,
    )
    .all(...bindings) as AnyRow[];
  return rows.map(overlayRowToRecord);
}

export function listWorldSimAuditLogs(
  projectId: string,
  opts?: { simTickId?: string; limit?: number },
): WorldSimAuditLog[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const clauses = ['project_id = ?'];
  const bindings: Array<string | number> = [pid];
  if (opts?.simTickId) {
    clauses.push('sim_tick_id = ?');
    bindings.push(opts.simTickId);
  }
  const limit = opts?.limit && opts.limit > 0 ? Math.floor(opts.limit) : 100;
  bindings.push(limit);

  const rows = getDb()
    .prepare(
      `SELECT audit_log_id, project_id, sim_tick_id, item_kind, item_ref_id,
              verdict, rule_code, message, created_at
       FROM closure_world_sim_audit_log
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(...bindings) as AnyRow[];
  return rows.map(auditLogRowToRecord);
}

export function listWorldSimTicks(
  projectId: string,
  opts?: { status?: WorldSimTick['status']; limit?: number },
): WorldSimTick[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const clauses = ['project_id = ?'];
  const bindings: Array<string | number> = [pid];
  if (opts?.status) {
    clauses.push('status = ?');
    bindings.push(opts.status);
  }
  const limit = opts?.limit && opts.limit > 0 ? Math.floor(opts.limit) : 50;
  bindings.push(limit);

  const rows = getDb()
    .prepare(
      `SELECT tick_id, project_id, trigger_kind, autonomy_mode, as_of_episode_id,
              story_time_delta_days, git_anchor_sha, prev_snapshot_json,
              custom_delta_ids_json, audit_summary_json, status, created_at
       FROM closure_world_sim_tick
       WHERE ${clauses.join(' AND ')}
       ORDER BY rowid DESC
       LIMIT ?`,
    )
    .all(...bindings) as AnyRow[];
  return rows.map(tickRowToRecord);
}

export function getWorldSimTick(projectId: string, tickId: string): WorldSimTick | null {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const tid = requireNonEmptyId(tickId, 'tickId');
  const row = getDb()
    .prepare(
      `SELECT tick_id, project_id, trigger_kind, autonomy_mode, as_of_episode_id,
              story_time_delta_days, git_anchor_sha, prev_snapshot_json,
              custom_delta_ids_json, audit_summary_json, status, created_at
       FROM closure_world_sim_tick
       WHERE project_id = ? AND tick_id = ?`,
    )
    .get(pid, tid) as AnyRow | undefined;
  return row ? tickRowToRecord(row) : null;
}

export function getLatestCommittedSimTick(projectId: string): WorldSimTick | null {
  const ticks = listWorldSimTicks(projectId, { status: 'committed', limit: 1 });
  return ticks[0] ?? null;
}

// ── 单项写接口 ──

export function upsertActorAgendaClock(clock: ActorAgendaClock): ActorAgendaClock {
  const parsed = actorAgendaClockSchema.parse(clock);
  getDb().transaction(() => {
    upsertActorClockInTx(parsed);
  })();
  return parsed;
}

export function upsertFactionWorldClock(clock: FactionWorldClock): FactionWorldClock {
  const parsed = factionWorldClockSchema.parse(clock);
  const nowIso = parsed.updatedAt ?? new Date().toISOString();
  const normalized: FactionWorldClock = { ...parsed, updatedAt: nowIso };
  getDb().transaction(() => {
    upsertFactionClockInTx(normalized);
  })();
  return normalized;
}

// ── 前像快照与原子提交（双层安全锚点）──

export function captureWorldSimPreTickSnapshot(projectId: string): WorldSimPreTickSnapshot {
  const pid = requireNonEmptyId(projectId, 'projectId');
  return {
    version: 1,
    actorClocks: listActorAgendaClocks(pid, { includeInactive: true }),
    factionClocks: listFactionWorldClocks(pid, { includeArchived: true }),
    ripples: listCausalRipples(pid),
    patches: listWorldSimPatches(pid),
    edges: listWorldSimEdges(pid),
    atlasOverlays: listWorldSimAtlasOverlays(pid),
  };
}

/**
 * 在单一 SQLite 事务内原子提交一次世界模拟 V2 推演：
 * - 先抓取全量前像快照存入 `closure_world_sim_tick.prev_snapshot_json`；
 * - 若附带 `customTableMutations`，在同事务内以 `source = 'world_sim_v2'` 落盘并记入 `custom_delta_ids_json`；
 * - 写入全部 6+1 张 `closure_world_sim_*` 独立表，严禁触碰 `closure_world_patch`（derived/amendment）。
 */
export function commitSimTick(input: CommitSimTickInput): CommitSimTickResult {
  const pid = requireNonEmptyId(input.projectId, 'projectId');
  const tickId = input.tickId?.trim() || `sim-tick-${randomUUID()}`;
  const createdAt = input.createdAt?.trim() || new Date().toISOString();
  const auditSummary = worldSimTickAuditSummarySchema.parse(input.auditSummary);
  const db = getDb();

  return db.transaction((): CommitSimTickResult => {
    const prevSnapshot = captureWorldSimPreTickSnapshot(pid);
    const prevSnapshotJson = JSON.stringify(prevSnapshot);

    const recordedCustomDeltaIds: string[] = [...(input.customDeltaIds ?? [])];
    for (const mut of input.customTableMutations ?? []) {
      const mutResult = mutateCustomWorldTable({
        projectId: pid,
        tableId: mut.tableId,
        ops: mut.ops,
        storyTime: mut.storyTime,
        chapterId: mut.chapterId,
        episodeId: mut.episodeId,
        allowDebt: mut.allowDebt,
        allowHistoricalEdit: mut.allowHistoricalEdit,
        source: WORLD_SIM_V2_CUSTOM_DELTA_SOURCE,
        dryRun: false,
      });
      if (!mutResult.ok || !mutResult.committed || !mutResult.storedDelta) {
        throw new Error(
          `world_sim_v2 自定义系统表 '${mut.tableId}' 写入失败: ${mutResult.error ?? 'unknown error'}`,
        );
      }
      recordedCustomDeltaIds.push(mutResult.storedDelta.id);
    }

    const dedupedCustomDeltaIds = [...new Set(recordedCustomDeltaIds)];
    const tick: WorldSimTick = worldSimTickSchema.parse({
      tickId,
      projectId: pid,
      triggerKind: input.triggerKind,
      autonomyMode: input.autonomyMode,
      ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
      storyTimeDeltaDays: input.storyTimeDeltaDays,
      ...(input.gitAnchorSha ? { gitAnchorSha: input.gitAnchorSha } : {}),
      prevSnapshotJson,
      customDeltaIds: dedupedCustomDeltaIds,
      auditSummary,
      status: 'committed',
      createdAt,
    });

    db.prepare(
      `INSERT INTO closure_world_sim_tick (
         tick_id, project_id, trigger_kind, autonomy_mode, as_of_episode_id,
         story_time_delta_days, git_anchor_sha, prev_snapshot_json,
         custom_delta_ids_json, audit_summary_json, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?)`,
    ).run(
      tick.tickId,
      tick.projectId,
      tick.triggerKind,
      tick.autonomyMode,
      tick.asOfEpisodeId ?? null,
      tick.storyTimeDeltaDays,
      tick.gitAnchorSha ?? null,
      prevSnapshotJson,
      JSON.stringify(dedupedCustomDeltaIds),
      JSON.stringify(auditSummary),
      tick.createdAt,
    );

    const writtenActorClockIds: string[] = [];
    for (const clock of input.actorClocks ?? []) {
      const normalized: ActorAgendaClock = {
        ...clock,
        projectId: pid,
        lastSimTickId: tick.tickId,
        updatedAt: clock.updatedAt || createdAt,
      };
      upsertActorClockInTx(normalized);
      writtenActorClockIds.push(normalized.clockId);
    }

    const writtenFactionClockIds: string[] = [];
    for (const clock of input.factionClocks ?? []) {
      const normalized: FactionWorldClock = {
        ...clock,
        projectId: pid,
        lastSimTickId: tick.tickId,
        updatedAt: clock.updatedAt || createdAt,
      };
      upsertFactionClockInTx(normalized);
      writtenFactionClockIds.push(normalized.clockId);
    }

    const writtenPatchIds: string[] = [];
    for (const patch of input.patches ?? []) {
      const normalized: WorldSimPatch = {
        ...patch,
        projectId: pid,
        simTickId: tick.tickId,
        createdAt: patch.createdAt || createdAt,
      };
      upsertSimPatchInTx(normalized);
      writtenPatchIds.push(normalized.simPatchId);
    }

    const writtenRippleIds: string[] = [];
    for (const ripple of input.ripples ?? []) {
      const normalized: CausalRipple = {
        ...ripple,
        projectId: pid,
        simTickId: ripple.simTickId || tick.tickId,
        createdAt: ripple.createdAt || createdAt,
      };
      upsertRippleInTx(normalized);
      writtenRippleIds.push(normalized.rippleId);
    }

    const writtenEdgeIds: string[] = [];
    for (const edge of input.edges ?? []) {
      const normalized: WorldSimEdge = {
        ...edge,
        projectId: pid,
        simTickId: tick.tickId,
        createdAt: edge.createdAt || createdAt,
      };
      upsertSimEdgeInTx(normalized);
      writtenEdgeIds.push(normalized.simEdgeId);
    }

    const writtenOverlayIds: string[] = [];
    for (const overlay of input.atlasOverlays ?? []) {
      const normalized: WorldSimAtlasOverlay = {
        ...overlay,
        projectId: pid,
        simTickId: tick.tickId,
        updatedAt: overlay.updatedAt || createdAt,
      };
      upsertAtlasOverlayInTx(normalized);
      writtenOverlayIds.push(normalized.overlayId);
    }

    const writtenAuditLogIds: string[] = [];
    for (const log of input.auditLogs ?? []) {
      const normalized: WorldSimAuditLog = {
        ...log,
        projectId: pid,
        simTickId: tick.tickId,
        createdAt: log.createdAt || createdAt,
      };
      insertAuditLogInTx(normalized);
      writtenAuditLogIds.push(normalized.auditLogId);
    }

    return {
      tick,
      customDeltaIds: dedupedCustomDeltaIds,
      writtenActorClockIds,
      writtenFactionClockIds,
      writtenPatchIds,
      writtenRippleIds,
      writtenEdgeIds,
      writtenOverlayIds,
      writtenAuditLogIds,
    };
  })();
}

/**
 * 双层安全锚点提交入口（文件层 Git `safety-anchor` + 数据库事务层 SQLite 前像快照）：
 * 1. 先调用 `createMilestoneCheckpoint({ category: 'safety-anchor', label: 'world-sim-v2:tick-<id>' })`；
 * 2. 在同一 SQLite 事务内落盘 `closure_world_sim_*` 与 `closure_world_custom_delta(source='world_sim_v2')`。
 */
export async function commitSimTickWithSafetyAnchor(
  input: CommitSimTickWithSafetyAnchorInput,
): Promise<CommitSimTickWithSafetyAnchorResult> {
  const tickId = input.tickId?.trim() || `sim-tick-${randomUUID()}`;
  const createCheckpointFn = input.createCheckpoint ?? createMilestoneCheckpointViaPort;
  const label = input.safetyAnchorLabel?.trim() || `world-sim-v2:tick-${tickId}`;

  const checkpointResult = await createCheckpointFn({
    projectPath: input.projectPath,
    category: 'safety-anchor',
    label,
    ...(input.asOfEpisodeId ? { episodeId: input.asOfEpisodeId } : {}),
  });

  const gitAnchorSha: string | undefined =
    (checkpointResult.oid ?? checkpointResult.headOid ?? input.gitAnchorSha) || undefined;
  const safetyAnchorSaved = Boolean(
    input.auditSummary.safetyAnchorSaved ||
      checkpointResult.committed ||
      checkpointResult.headOid ||
      checkpointResult.reason === 'clean-worktree',
  );

  const committed = commitSimTick({
    ...input,
    tickId,
    gitAnchorSha,
    auditSummary: {
      ...input.auditSummary,
      safetyAnchorSaved,
    },
  });

  return {
    ...committed,
    checkpointResult: checkpointResult as MilestoneCheckpointResult,
  };
}

// ── 一键原子回滚（6+1 暗流表 + 精确匹配的 world_sim_v2 系统表增量）──

interface CustomDeltaRollbackRow {
  rowid: number;
  id: string;
  table_id: string;
  op_json: string;
  before_json: string | null;
  after_json: string | null;
  story_time: number;
  episode_id: string | null;
  created_at: string;
}

interface StoredDeltaEnvelope {
  ops?: CustomTableOp[];
  schemaVersion?: number;
  changes?: unknown[];
  generation?: number;
  beforeDef?: CustomWorldTableDef;
  afterDef?: CustomWorldTableDef;
}

function replaceCustomTableRowsInTx(
  projectId: string,
  tableId: string,
  rows: readonly CustomTableRow[],
  updatedAt: string,
): void {
  const db = getDb();
  db.prepare('DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ?').run(
    projectId,
    tableId,
  );
  const insertRow = db.prepare(
    `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < rows.length; i += 1) {
    const row = customTableRowSchema.parse(rows[i]);
    insertRow.run(projectId, tableId, row.rowKey, JSON.stringify(row.values), i, updatedAt);
  }
}

function rollbackCustomTableDeltasInTx(
  projectId: string,
  deltaIds: readonly string[],
  nowIso: string,
): number {
  if (deltaIds.length === 0) return 0;
  const db = getDb();

  // 铁律：仅匹配 `source = 'world_sim_v2'` 且精确位于 `custom_delta_ids_json` 的增量，绝不触碰作者手改/正文提取增量。
  const matched = db
    .prepare(
      `SELECT rowid, id, table_id, op_json, before_json, after_json, story_time, episode_id, created_at
       FROM closure_world_custom_delta
       WHERE project_id = ?
         AND source = ?
         AND id IN (SELECT value FROM json_each(?))
       ORDER BY rowid ASC`,
    )
    .all(
      projectId,
      WORLD_SIM_V2_CUSTOM_DELTA_SOURCE,
      JSON.stringify(deltaIds),
    ) as CustomDeltaRollbackRow[];

  if (matched.length === 0) return 0;

  const byTable = new Map<string, CustomDeltaRollbackRow[]>();
  for (const row of matched) {
    const group = byTable.get(row.table_id);
    if (group) group.push(row);
    else byTable.set(row.table_id, [row]);
  }

  let deletedCount = 0;
  for (const [tableId, tableDeltas] of byTable.entries()) {
    const earliest = tableDeltas[0]!;
    const tableDeltaIds = tableDeltas.map((d) => d.id);

    const delRes = db
      .prepare(
        `DELETE FROM closure_world_custom_delta
         WHERE project_id = ?
           AND table_id = ?
           AND source = ?
           AND id IN (SELECT value FROM json_each(?))`,
      )
      .run(projectId, tableId, WORLD_SIM_V2_CUSTOM_DELTA_SOURCE, JSON.stringify(tableDeltaIds));
    deletedCount += delRes.changes;

    const tableMeta = db
      .prepare(
        'SELECT schema_json FROM closure_world_custom_table WHERE project_id = ? AND table_id = ?',
      )
      .get(projectId, tableId) as { schema_json: string } | undefined;
    if (!tableMeta) {
      continue;
    }

    const earliestEnvelope = parseJsonSafe<StoredDeltaEnvelope | null>(earliest.op_json, null);
    let workingDef: CustomWorldTableDef = earliestEnvelope?.beforeDef
      ? customWorldTableDefSchema.parse(earliestEnvelope.beforeDef)
      : customWorldTableDefSchema.parse(JSON.parse(tableMeta.schema_json));
    let workingRows: CustomTableRow[] = parseJsonSafe<CustomTableRow[]>(
      earliest.before_json,
      [],
    ).map((r) => customTableRowSchema.parse(r));

    const remainingLater = db
      .prepare(
        `SELECT rowid, id, table_id, op_json, before_json, after_json, story_time, episode_id, created_at
         FROM closure_world_custom_delta
         WHERE project_id = ? AND table_id = ? AND rowid > ?
         ORDER BY rowid ASC`,
      )
      .all(projectId, tableId, earliest.rowid) as CustomDeltaRollbackRow[];

    for (const later of remainingLater) {
      const envelope = parseJsonSafe<StoredDeltaEnvelope | CustomTableOp[]>(later.op_json, {});
      const rawOps = Array.isArray(envelope) ? envelope : (envelope.ops ?? []);
      const parsedOps = rawOps.map((op) => customTableOpSchema.parse(op));
      if (parsedOps.length === 0) continue;

      const replayed = applyCustomTableMutation(workingDef, workingRows, parsedOps, {
        dryRun: false,
        allowDebt: true,
        allowHistoricalEdit: true,
        storyTime: later.story_time,
        episodeId: later.episode_id ?? undefined,
        deltaId: later.id,
        createdAt: later.created_at,
      });
      if (!replayed.ok) {
        continue;
      }

      const nextEnvelope: StoredDeltaEnvelope = Array.isArray(envelope)
        ? {
            ops: parsedOps,
            schemaVersion: replayed.def.schemaVersion,
            changes: replayed.changes,
            beforeDef: workingDef,
            afterDef: replayed.def,
          }
        : {
            ...envelope,
            ops: parsedOps,
            schemaVersion: replayed.def.schemaVersion,
            changes: replayed.changes,
            beforeDef: workingDef,
            afterDef: replayed.def,
          };

      db.prepare(
        `UPDATE closure_world_custom_delta
         SET op_json = ?, before_json = ?, after_json = ?
         WHERE project_id = ? AND id = ?`,
      ).run(
        JSON.stringify(nextEnvelope),
        JSON.stringify(replayed.previousRows),
        JSON.stringify(replayed.rows),
        projectId,
        later.id,
      );

      workingDef = replayed.def;
      workingRows = replayed.rows;
    }

    db.prepare(
      `UPDATE closure_world_custom_table
       SET schema_json = ?, updated_at = ?
       WHERE project_id = ? AND table_id = ?`,
    ).run(JSON.stringify({ ...workingDef, updatedAt: nowIso }), nowIso, projectId, tableId);

    replaceCustomTableRowsInTx(projectId, tableId, workingRows, nowIso);
  }

  return deletedCount;
}

/**
 * 原子回滚指定（或最近一次已提交）的暗流推演 tick：
 * - 撤回本次推演的全部 6+1 张 `closure_world_sim_*` 记录并还原前像时钟；
 * - 精确撤回 `custom_delta_ids_json` 中 `source = 'world_sim_v2'` 的自定义系统表增量并还原行快照；
 * - 100% 零触碰正文文件、`closure_world_patch`（`derived` / `amendment`）与非模拟系统表增量。
 */
export function rollbackSimTick(projectId: string, simTickId?: string): RollbackSimTickResult {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const db = getDb();
  const nowIso = new Date().toISOString();

  return db.transaction((): RollbackSimTickResult => {
    const targetRow = simTickId
      ? (db
          .prepare(
            `SELECT rowid, tick_id, project_id, trigger_kind, autonomy_mode, as_of_episode_id,
                    story_time_delta_days, git_anchor_sha, prev_snapshot_json,
                    custom_delta_ids_json, audit_summary_json, status, created_at
             FROM closure_world_sim_tick
             WHERE project_id = ? AND tick_id = ?`,
          )
          .get(pid, simTickId) as (AnyRow & { rowid: number }) | undefined)
      : (db
          .prepare(
            `SELECT rowid, tick_id, project_id, trigger_kind, autonomy_mode, as_of_episode_id,
                    story_time_delta_days, git_anchor_sha, prev_snapshot_json,
                    custom_delta_ids_json, audit_summary_json, status, created_at
             FROM closure_world_sim_tick
             WHERE project_id = ? AND status = 'committed'
             ORDER BY rowid DESC
             LIMIT 1`,
          )
          .get(pid) as (AnyRow & { rowid: number }) | undefined);

    if (!targetRow) {
      return {
        rolledBack: false,
        tickId: simTickId ?? '',
        restoredCustomDeltaCount: 0,
        restoredClockCount: 0,
        rolledBackPatchCount: 0,
        rolledBackRippleCount: 0,
        rolledBackEdgeCount: 0,
        rolledBackOverlayCount: 0,
        deletedAuditLogCount: 0,
        error: simTickId
          ? `未找到可回滚的推演记录：${simTickId}`
          : '当前没有可回滚的已提交推演记录',
      };
    }

    const tick = tickRowToRecord(targetRow);
    if (tick.status !== 'committed') {
      return {
        rolledBack: false,
        tickId: tick.tickId,
        restoredCustomDeltaCount: 0,
        restoredClockCount: 0,
        rolledBackPatchCount: 0,
        rolledBackRippleCount: 0,
        rolledBackEdgeCount: 0,
        rolledBackOverlayCount: 0,
        deletedAuditLogCount: 0,
        error: `推演记录 ${tick.tickId} 已处于 ${tick.status} 状态，不可重复回滚`,
      };
    }

    const newerCommitted = db
      .prepare(
        `SELECT 1 AS hit FROM closure_world_sim_tick
         WHERE project_id = ? AND status = 'committed' AND rowid > ?
         LIMIT 1`,
      )
      .get(pid, targetRow.rowid) as { hit: number } | undefined;
    const isLatestCommitted = !newerCommitted;

    // 1. 标记 tick 本身为 rolled_back
    db.prepare(
      `UPDATE closure_world_sim_tick
       SET status = 'rolled_back'
       WHERE project_id = ? AND tick_id = ?`,
    ).run(pid, tick.tickId);

    const prevSnapshot = parseJsonSafe<WorldSimPreTickSnapshot | null>(tick.prevSnapshotJson, null);

    // 2. 还原时钟前像（closure_world_sim_clock）
    let restoredClockCount = 0;
    if (isLatestCommitted && prevSnapshot && prevSnapshot.version === 1) {
      db.prepare('DELETE FROM closure_world_sim_clock WHERE project_id = ?').run(pid);
      for (const actorClock of prevSnapshot.actorClocks ?? []) {
        upsertActorClockInTx(actorClock);
        restoredClockCount += 1;
      }
      for (const factionClock of prevSnapshot.factionClocks ?? []) {
        upsertFactionClockInTx(factionClock);
        restoredClockCount += 1;
      }
    } else if (prevSnapshot && prevSnapshot.version === 1) {
      // 非最新 tick 的定向回滚：仅还原属于本次 tick 触碰的时钟，不动后续 tick 的新时钟
      db.prepare(
        'DELETE FROM closure_world_sim_clock WHERE project_id = ? AND last_sim_tick_id = ?',
      ).run(pid, tick.tickId);
      const prevActorById = new Map(prevSnapshot.actorClocks.map((c) => [c.clockId, c]));
      const prevFactionById = new Map(prevSnapshot.factionClocks.map((c) => [c.clockId, c]));
      const existingClockIds = new Set(
        (
          db
            .prepare('SELECT clock_id FROM closure_world_sim_clock WHERE project_id = ?')
            .all(pid) as Array<{ clock_id: string }>
        ).map((r) => r.clock_id),
      );
      for (const [cid, clock] of prevActorById.entries()) {
        if (!existingClockIds.has(cid)) {
          upsertActorClockInTx(clock);
          restoredClockCount += 1;
        }
      }
      for (const [cid, clock] of prevFactionById.entries()) {
        if (!existingClockIds.has(cid)) {
          upsertFactionClockInTx(clock);
          restoredClockCount += 1;
        }
      }
    } else {
      db.prepare(
        'DELETE FROM closure_world_sim_clock WHERE project_id = ? AND last_sim_tick_id = ?',
      ).run(pid, tick.tickId);
    }

    // 3. 撤回本次推演产生的暗流补丁、涟漪、双轨边、图册叠层与审核日志
    const rolledBackPatchCount = db
      .prepare(
        `UPDATE closure_world_sim_patch
         SET status = 'rolled_back'
         WHERE project_id = ? AND sim_tick_id = ? AND status <> 'rolled_back'`,
      )
      .run(pid, tick.tickId).changes;

    const rolledBackRippleCount = db
      .prepare(
        `UPDATE closure_world_sim_ripple
         SET status = 'rolled_back'
         WHERE project_id = ? AND sim_tick_id = ? AND status <> 'rolled_back'`,
      )
      .run(pid, tick.tickId).changes;

    const rolledBackEdgeCount = db
      .prepare(
        `UPDATE closure_world_sim_edge
         SET status = 'rolled_back'
         WHERE project_id = ? AND sim_tick_id = ? AND status <> 'rolled_back'`,
      )
      .run(pid, tick.tickId).changes;

    const rolledBackOverlayCount = db
      .prepare(
        `UPDATE closure_world_sim_atlas_overlay
         SET status = 'rolled_back', updated_at = ?
         WHERE project_id = ? AND sim_tick_id = ? AND status <> 'rolled_back'`,
      )
      .run(nowIso, pid, tick.tickId).changes;

    const deletedAuditLogCount = db
      .prepare('DELETE FROM closure_world_sim_audit_log WHERE project_id = ? AND sim_tick_id = ?')
      .run(pid, tick.tickId).changes;

    // 若回滚的是最新已提交 tick，还原前像中可能在本轮被更新状态的早期涟漪/图册叠层/补丁/边
    if (isLatestCommitted && prevSnapshot && prevSnapshot.version === 1) {
      for (const prevRipple of prevSnapshot.ripples ?? []) {
        if (prevRipple.simTickId !== tick.tickId) {
          upsertRippleInTx(prevRipple);
        }
      }
      for (const prevOverlay of prevSnapshot.atlasOverlays ?? []) {
        if (prevOverlay.simTickId !== tick.tickId) {
          upsertAtlasOverlayInTx(prevOverlay);
        }
      }
      for (const prevPatch of prevSnapshot.patches ?? []) {
        if (prevPatch.simTickId !== tick.tickId) {
          upsertSimPatchInTx(prevPatch);
        }
      }
      for (const prevEdge of prevSnapshot.edges ?? []) {
        if (prevEdge.simTickId !== tick.tickId) {
          upsertSimEdgeInTx(prevEdge);
        }
      }
    }

    // 4. 精确回滚绑定到本 tick 且 `source = 'world_sim_v2'` 的自定义系统表增量
    const restoredCustomDeltaCount = rollbackCustomTableDeltasInTx(
      pid,
      tick.customDeltaIds,
      nowIso,
    );

    return {
      rolledBack: true,
      tickId: tick.tickId,
      restoredCustomDeltaCount,
      restoredClockCount,
      rolledBackPatchCount,
      rolledBackRippleCount,
      rolledBackEdgeCount,
      rolledBackOverlayCount,
      deletedAuditLogCount,
    };
  })();
}

// ── 防重与作者裁决覆盖（amendment 覆写 / 正文显化去重）──

/**
 * 若新 `amendment` 覆写同一 `(subject_id, axis, field_key)`，自动将对应的 `active` 暗流补丁
 * 标记为 `superseded_by_amendment` 并记录 `superseded_by_patch_id`。
 */
export function supersedeUndercurrentByAmendments(
  projectId: string,
  amendments: readonly Pick<WorldPatch, 'id' | 'subjectId' | 'axis' | 'path'>[],
  opts?: { restrictToSimPatchIds?: readonly string[] },
): { supersededSimPatchIds: string[] } {
  const pid = requireNonEmptyId(projectId, 'projectId');
  if (amendments.length === 0) return { supersededSimPatchIds: [] };

  const db = getDb();
  const restrictSet = opts?.restrictToSimPatchIds ? new Set(opts.restrictToSimPatchIds) : undefined;

  const amendmentByKey = new Map<string, string>();
  for (const patch of amendments) {
    const key = `${patch.subjectId}\u0000${patch.axis}\u0000${normalizeWorldSimFieldKey(patch.path)}`;
    amendmentByKey.set(key, patch.id);
  }

  return db.transaction(() => {
    const activeRows = db
      .prepare(
        `SELECT sim_patch_id, subject_id, axis, field_key
         FROM closure_world_sim_patch
         WHERE project_id = ? AND status = 'active'`,
      )
      .all(pid) as Array<{
      sim_patch_id: string;
      subject_id: string;
      axis: string;
      field_key: string;
    }>;

    const updateStmt = db.prepare(
      `UPDATE closure_world_sim_patch
       SET status = 'superseded_by_amendment', superseded_by_patch_id = ?
       WHERE project_id = ? AND sim_patch_id = ? AND status = 'active'`,
    );

    const supersededSimPatchIds: string[] = [];
    for (const row of activeRows) {
      if (restrictSet && !restrictSet.has(row.sim_patch_id)) continue;
      const key = `${row.subject_id}\u0000${row.axis}\u0000${normalizeWorldSimFieldKey(row.field_key)}`;
      const amendmentPatchId = amendmentByKey.get(key);
      if (!amendmentPatchId) continue;
      const res = updateStmt.run(amendmentPatchId, pid, row.sim_patch_id);
      if (res.changes > 0) {
        supersededSimPatchIds.push(row.sim_patch_id);
      }
    }

    return { supersededSimPatchIds };
  })();
}

/**
 * 扫描项目内全部 `closure_world_patch(source='amendment')`，将同键 `(subject_id, axis, field_key)`
 * 的活跃暗流自动标为 `superseded_by_amendment`。
 */
export function syncUndercurrentSupersessionWithAmendments(projectId: string): {
  supersededSimPatchIds: string[];
} {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const db = getDb();
  const amendmentRows = db
    .prepare(
      `SELECT id, subject_id AS subjectId, axis, path
       FROM closure_world_patch
       WHERE project_id = ? AND source = 'amendment'
       ORDER BY rowid ASC`,
    )
    .all(pid) as Array<Pick<WorldPatch, 'id' | 'subjectId' | 'axis' | 'path'>>;
  if (amendmentRows.length === 0) return { supersededSimPatchIds: [] };
  return supersedeUndercurrentByAmendments(pid, amendmentRows);
}

/**
 * 写后正文显化对账（E1-E2 正文提取落库后调用）：
 * 比对刚落库的 `derived` 补丁 `(subjectId, axis, path)`，命中活跃暗流时自动标为
 * `manifested_in_prose` 并绑定 `manifested_patch_id` / `manifested_episode_id`，杜绝双重叠加。
 */
export function reconcileUndercurrentManifestation(
  projectId: string,
  derivedPatches: readonly ReconcileDerivedPatchRef[],
  opts?: ReconcileUndercurrentManifestationOptions,
): ReconcileUndercurrentManifestationResult {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const db = getDb();

  const derivedByKey = new Map<string, ReconcileDerivedPatchRef>();
  for (const patch of derivedPatches) {
    const key = `${patch.subjectId}\u0000${patch.axis}\u0000${normalizeWorldSimFieldKey(patch.path)}`;
    derivedByKey.set(key, patch);
  }

  return db.transaction((): ReconcileUndercurrentManifestationResult => {
    const manifestedSimPatchIds: string[] = [];
    if (derivedByKey.size > 0) {
      const activeRows = db
        .prepare(
          `SELECT sim_patch_id, subject_id, axis, field_key
           FROM closure_world_sim_patch
           WHERE project_id = ? AND status = 'active'`,
        )
        .all(pid) as Array<{
        sim_patch_id: string;
        subject_id: string;
        axis: string;
        field_key: string;
      }>;

      const updatePatch = db.prepare(
        `UPDATE closure_world_sim_patch
         SET status = 'manifested_in_prose',
             manifested_patch_id = ?,
             manifested_episode_id = COALESCE(?, manifested_episode_id)
         WHERE project_id = ? AND sim_patch_id = ? AND status = 'active'`,
      );

      for (const row of activeRows) {
        const key = `${row.subject_id}\u0000${row.axis}\u0000${normalizeWorldSimFieldKey(row.field_key)}`;
        const hit = derivedByKey.get(key);
        if (!hit) continue;
        const res = updatePatch.run(hit.id, hit.episodeId ?? null, pid, row.sim_patch_id);
        if (res.changes > 0) {
          manifestedSimPatchIds.push(row.sim_patch_id);
        }
      }
    }

    const manifestedRippleIds: string[] = [];
    if (opts?.manifestedRippleIds && opts.manifestedRippleIds.length > 0) {
      const fallbackEpisodeId = derivedPatches.find((p) => p.episodeId)?.episodeId ?? null;
      const fallbackPatchId = derivedPatches[0]?.id ?? null;
      const updateRipple = db.prepare(
        `UPDATE closure_world_sim_ripple
         SET status = 'manifested_in_prose',
             manifested_episode_id = COALESCE(?, manifested_episode_id),
             manifested_patch_id = COALESCE(?, manifested_patch_id)
         WHERE project_id = ? AND ripple_id = ? AND status IN ('in_transit', 'arrived')`,
      );
      for (const rippleId of opts.manifestedRippleIds) {
        const res = updateRipple.run(fallbackEpisodeId, fallbackPatchId, pid, rippleId);
        if (res.changes > 0) {
          manifestedRippleIds.push(rippleId);
        }
      }
    }

    let manifestedStepCount = 0;
    if (opts?.manifestedActorClockSteps && opts.manifestedActorClockSteps.length > 0) {
      const stepsByClock = new Map<string, Array<{ stepId: string; episodeId?: string }>>();
      for (const item of opts.manifestedActorClockSteps) {
        const list = stepsByClock.get(item.clockId);
        if (list) list.push(item);
        else stepsByClock.set(item.clockId, [item]);
      }

      const nowIso = new Date().toISOString();
      for (const [clockId, items] of stepsByClock.entries()) {
        const clock = getActorAgendaClock(pid, clockId);
        if (!clock) continue;
        const targetMap = new Map(items.map((item) => [item.stepId, item.episodeId]));
        let changed = false;
        const nextSteps = clock.steps.map((step) => {
          if (!targetMap.has(step.stepId) || step.status === 'manifested_in_prose') {
            return step;
          }
          changed = true;
          manifestedStepCount += 1;
          const epId = targetMap.get(step.stepId);
          return {
            ...step,
            status: 'manifested_in_prose' as const,
            ...(epId ? { manifestedEpisodeId: epId } : {}),
          };
        });
        if (changed) {
          upsertActorClockInTx({
            ...clock,
            steps: nextSteps,
            updatedAt: nowIso,
          });
        }
      }
    }

    return {
      manifestedSimPatchIds,
      manifestedRippleIds,
      manifestedStepCount,
    };
  })();
}

// ── 作者延后 / 忽略 / 恢复 / 钉选覆盖 ──

export function overrideWorldSimItem(input: OverrideWorldSimItemInput): {
  updated: boolean;
  error?: string;
} {
  const pid = requireNonEmptyId(input.projectId, 'projectId');
  const itemId = requireNonEmptyId(input.itemId, 'itemId');
  const nowIso = new Date().toISOString();
  const db = getDb();

  return db.transaction(() => {
    if (input.itemKind === 'actor_agenda') {
      const clock = getActorAgendaClock(pid, itemId);
      if (!clock) {
        return { updated: false, error: `未找到活棋手时钟：${itemId}` };
      }
      const nextOverride: ActorAgendaClock['authorOverride'] =
        input.action === 'defer'
          ? 'deferred'
          : input.action === 'ignore'
            ? 'ignored'
            : input.action === 'pin'
              ? 'pinned'
              : 'none';
      const nextClock: ActorAgendaClock = {
        ...clock,
        authorOverride: nextOverride,
        ...(nextOverride === 'deferred' && input.deferredUntilEpisodeId
          ? { deferredUntilEpisodeId: input.deferredUntilEpisodeId }
          : { deferredUntilEpisodeId: undefined }),
        updatedAt: nowIso,
      };
      upsertActorClockInTx(nextClock);
      return { updated: true };
    }

    if (input.itemKind === 'faction_clock') {
      const clock = getFactionWorldClock(pid, itemId);
      if (!clock) {
        return { updated: false, error: `未找到势力宏观时钟：${itemId}` };
      }
      const nextOverride: FactionWorldClock['authorOverride'] =
        input.action === 'defer' ? 'deferred' : input.action === 'ignore' ? 'ignored' : 'none';
      const nextClock: FactionWorldClock = {
        ...clock,
        authorOverride: nextOverride,
        ...(nextOverride === 'deferred' && input.deferredUntilEpisodeId
          ? { deferredUntilEpisodeId: input.deferredUntilEpisodeId }
          : { deferredUntilEpisodeId: undefined }),
        updatedAt: nowIso,
      };
      upsertFactionClockInTx(nextClock);
      return { updated: true };
    }

    // causal_ripple
    const row = db
      .prepare(
        `SELECT ripple_id, status FROM closure_world_sim_ripple
         WHERE project_id = ? AND ripple_id = ?`,
      )
      .get(pid, itemId) as { ripple_id: string; status: CausalRippleStatus } | undefined;
    if (!row) {
      return { updated: false, error: `未找到因果涟漪：${itemId}` };
    }
    const nextStatus: CausalRippleStatus =
      input.action === 'defer'
        ? 'deferred_by_author'
        : input.action === 'ignore'
          ? 'ignored_by_author'
          : input.action === 'pin'
            ? 'arrived'
            : 'in_transit';
    db.prepare(
      `UPDATE closure_world_sim_ripple
       SET status = ?,
           deferred_until_episode_id = ?
       WHERE project_id = ? AND ripple_id = ?`,
    ).run(
      nextStatus,
      nextStatus === 'deferred_by_author' ? (input.deferredUntilEpisodeId ?? null) : null,
      pid,
      itemId,
    );
    return { updated: true };
  })();
}
