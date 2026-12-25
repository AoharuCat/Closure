import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  existsAsync,
  readBufferOrNullAsync,
  readTextOrNullAsync,
  removeIfExistsAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import path from 'node:path';
import { z } from 'zod';
import { formatDeepInquiryReadOutput } from './deepInquiryReadFormatter';
import {
  WORKSPACE_DIRECTORY_NAME,
  applyAssetCardActionsWithGuard,
  applyDecisionActions,
  applyEpisodeActions,
  applyPromiseActions,
  applySceneGraphActions,
  applySettingMdActions,
  assetCardActionSchema,
  assetCardSchema,
  assetCardsSchema,
  branchMergeSelectionSchema,
  chapterSchema,
  creativeBriefSchema,
  deepInquiryApplyToolInputSchema,
  deepInquiryControlToolInputSchema,
  deepInquiryDecideToolInputSchema,
  deepInquiryPlanChangeToolInputSchema,
  deepInquiryReadToolInputSchema,
  deepInquiryStartToolInputSchema,
  deepInquirySteerToolInputSchema,
  episodeActionSchema,
  episodeOutlinesSchema,
  foldPathForDenyOrKey,
  markStaleFields,
  normalizeSettingMdContent,
  outlineV2Schema,
  requireProjectDocumentLenient,
  promiseActionSchema,
  promiseRegistrySchema,
  relationshipEdgeSchema,
  relationshipGraphSchema,
  resolveChapterIdForEpisode,
  sceneGraphActionSchema,
  sceneGraphSchema,
  settingMdActionSchema,
  storyDecisionActionSchema,
  storyDecisionDraftSchema,
  worldGuardrailsSchema,
  worldSettingSchema,
  type AssetCard,
  type AssetCardAction,
  type BranchDryRunMergeReport,
  type ChapterBrief,
  type CreativeFieldKey,
  type DeepInquiryApplyResult,
  type DeepInquiryBranchMetadata,
  type DeepInquiryDirectLandingPayload,
  type EpisodeAction,
  type EpisodeOutline,
  type LandingExecutionAppliedDomain,
  type LandingExecutionReport,
  type LandingLockPolicy,
  type LandingSkippedLockedItem,
  type PlanChangeOp,
  type PromiseAction,
  type PromiseRegistry,
  type RelationshipGraph,
  type RuntimeLimitsPatch,
  type SceneGraph,
  type SceneGraphAction,
  type SettingMdAction,
  type StoryDecisionAction,
} from '@closure/shared-contracts';
import { chapterBriefSchema } from '@closure/shared-contracts/agent-tools';

type ProjectDocument = NonNullable<ReturnType<typeof loadProject>>;
type RelationshipNode = RelationshipGraph['nodes'][number];
type RelationshipEdge = RelationshipGraph['edges'][number];
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import { currentChainNodeScope, getAgentSession } from '@closure/desktop-agent';
import { invalidateParsedProjectDocumentCache, loadProject, saveProject } from '../../sync';
import { reindexAssetCards } from '../../db/assetCardsIndexer';
import { reindexForeshadowRegistry } from '../../db/foreshadowIndexer';
import { resolveAuthoritativeProjectId } from '@closure/storage-engine/db/projectDatabase';
import { reindexSettingMd } from '../../db/settingMdIndexer';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { scheduleBestEffortSdkNwmPostWriteRefresh } from '../../graphRag/applicationProduction';
import { getLogger } from '@closure/shell-core/logger';
import {
  applyInquiryPlanChange,
  collectDeepInquiryAdultScope,
  controlInquiryRun,
  createInquiryRun,
  getInquiryRunDetail,
  getLivingGapTreeSnapshot,
  isDeepInquiryRunAdultRestricted,
  listInquiryRuns,
  payloadHasAdultOnlyContent,
  promoteConsultationToGraphBranch,
  rebindInquiryRunOwnerSession,
  submitLeaderDecision,
} from '../../runtime/deepInquiry/inquiryGraphV20';
import {
  consultCompletedSisterCard,
  sendSteerMessageToSister,
} from '../../runtime/deepInquiry/sisterNetwork';
import {
  formatLandingExecutionReportMarkdown,
  projectLandingExecutionReportArtifacts,
} from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  isDeepInquiryStoreOpen,
  type StoredApplyPlanCandidate,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import {
  discardDeepInquiryBranch,
  dryRunDeepInquiryBranchMergeForTrack,
  executeDeepInquiryBranchMerge,
  hasAdultRestrictedBranchReportContent,
  hasBranchAdultRestrictedValue,
  redactBranchReportForDualTrack,
} from '../../runtime/deepInquiry/branchMergeCoordinator';
import { formatConflictLineWithWindow } from '@closure/creative-domains/runtime/deepInquiry/branchTextMergeAdapter';
import { emitDeepInquiryEvent } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import { assertWithinProject, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { publishDerivedSourceFileBestEffort } from '../projectFileIpc';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { createMilestoneCheckpoint } from '../milestoneCheckpointService';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import {
  checkCreativeFieldWriteAllowedForTrack,
  collectProjectAdultIsolationScope,
  resolveCreativeFieldAllowAdult,
  valueContainsAdultSignal,
} from './creativeFieldDualTrackGuard';
import { mergeWorldGuardrails } from './genreContractHandlers';
import {
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { slugifySettingDoc } from '@closure/shell-core/core/settingSlug';
import { effectApplied } from './effectEvidence';
import type { ToolHandler } from './types';

let beforeProjectSaveFaultHookForTest: (() => void) | null = null;

/** Test-only hook to simulate a mid-commit write failure after settings files are written. */
export function setDeepInquiryApplyFaultForTests(hook: (() => void) | null): void {
  beforeProjectSaveFaultHookForTest = hook;
}

function assertNotInChapterChain(): void {
  if (currentChainNodeScope() != null) {
    throw new Error('deep-inquiry-tools-forbidden-in-chapter-chain');
  }
}

async function resolveSnapshotIdAsync(projectRoot: string, runSlice: string): Promise<string> {
  const histDir = path.join(projectRoot, WORKSPACE_DIRECTORY_NAME, 'history', 'project.yaml');
  try {
    const files = (await fsPromises.readdir(histDir)).sort();
    if (files.length > 0) return `snap-${files[files.length - 1]!.replace(/\.(yaml|yml)$/i, '')}`;
  } catch {
    /* No history directory yet. */
  }
  return `snap-${new Date().toISOString().replace(/[:.]/g, '-')}-${runSlice}`;
}

function isFieldLocked(doc: Record<string, unknown>, ...keys: string[]): boolean {
  const meta = doc.field_metadata;
  if (!meta || typeof meta !== 'object') return false;
  return keys.some((k) => {
    const entry = (meta as Record<string, unknown>)[k];
    return Boolean(
      entry && typeof entry === 'object' && (entry as { locked?: unknown }).locked === true,
    );
  });
}

function bumpFieldMetaVersion(
  doc: Record<string, unknown>,
  fieldKey: string,
  nowIso: string,
): void {
  const existingMeta =
    doc.field_metadata && typeof doc.field_metadata === 'object'
      ? ({ ...(doc.field_metadata as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const prev =
    existingMeta[fieldKey] && typeof existingMeta[fieldKey] === 'object'
      ? (existingMeta[fieldKey] as { version?: number; locked?: boolean })
      : {};
  existingMeta[fieldKey] = {
    ...prev,
    version:
      typeof prev.version === 'number' && Number.isFinite(prev.version) ? prev.version + 1 : 1,
    locked: prev.locked === true,
    stale: false,
    lastSyncedAt: nowIso,
    source: 'agent',
  };
  doc.field_metadata = existingMeta;
}

function mergeOutlineV2(
  currentValue: unknown,
  patch: Record<string, unknown>,
  fallbackNotes: string,
): unknown {
  const baseOutline =
    currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)
      ? ({ ...(currentValue as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  const existingNotes =
    typeof baseOutline.arc_design_notes === 'string' ? baseOutline.arc_design_notes.trim() : '';
  const incomingNotes =
    typeof patch.arc_design_notes === 'string'
      ? patch.arc_design_notes.trim()
      : fallbackNotes.trim();
  const mergedNotes =
    existingNotes && incomingNotes && !existingNotes.includes(incomingNotes)
      ? `${existingNotes}\n\n${incomingNotes}`
      : incomingNotes || existingNotes || undefined;

  const existingConstraints = Array.isArray(baseOutline.constraints)
    ? baseOutline.constraints.filter((c): c is string => typeof c === 'string')
    : [];
  const incomingConstraints = Array.isArray(patch.constraints)
    ? patch.constraints.filter((c): c is string => typeof c === 'string')
    : [];
  const mergedConstraints = [...new Set([...existingConstraints, ...incomingConstraints])];

  const existingPhases = Array.isArray(baseOutline.phases) ? [...baseOutline.phases] : [];
  const mergedPhases = (() => {
    if (!Array.isArray(patch.phases)) {
      return patch.phases !== undefined ? patch.phases : existingPhases;
    }
    const byId = new Map<string, Record<string, unknown>>();
    const out: unknown[] = [];
    for (const item of existingPhases) {
      if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
        const copy = { ...(item as Record<string, unknown>) };
        byId.set(String(copy.id), copy);
        out.push(copy);
      } else {
        out.push(item);
      }
    }
    for (const item of patch.phases) {
      if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
        const rec = item as Record<string, unknown>;
        const id = String(rec.id);
        const existing = byId.get(id);
        if (existing) {
          Object.assign(existing, rec);
        } else {
          const copy = { ...rec };
          byId.set(id, copy);
          out.push(copy);
        }
      } else {
        out.push(item);
      }
    }
    return out;
  })();

  const existingTurning = Array.isArray(baseOutline.major_turning_points)
    ? [...baseOutline.major_turning_points]
    : [];
  const mergedTurning = (() => {
    if (!Array.isArray(patch.major_turning_points)) {
      return patch.major_turning_points !== undefined
        ? patch.major_turning_points
        : existingTurning;
    }
    const seen = new Set(
      existingTurning
        .map((tp) =>
          tp && typeof tp === 'object' ? String((tp as { label?: unknown }).label ?? '') : '',
        )
        .filter(Boolean),
    );
    const out = [...existingTurning];
    for (const tp of patch.major_turning_points) {
      const label =
        tp && typeof tp === 'object' ? String((tp as { label?: unknown }).label ?? '') : '';
      if (label && seen.has(label)) continue;
      if (label) seen.add(label);
      out.push(tp);
    }
    return out;
  })();

  const { main_goal_fallback, central_conflict_fallback, ...restPatch } = patch;
  const resolvedMainGoal =
    typeof restPatch.main_goal === 'string' && restPatch.main_goal.trim()
      ? restPatch.main_goal
      : typeof baseOutline.main_goal === 'string' && baseOutline.main_goal.trim()
        ? baseOutline.main_goal
        : typeof main_goal_fallback === 'string' && main_goal_fallback.trim()
          ? main_goal_fallback
          : baseOutline.main_goal;
  const resolvedCentralConflict =
    typeof restPatch.central_conflict === 'string' && restPatch.central_conflict.trim()
      ? restPatch.central_conflict
      : typeof baseOutline.central_conflict === 'string' && baseOutline.central_conflict.trim()
        ? baseOutline.central_conflict
        : typeof central_conflict_fallback === 'string' && central_conflict_fallback.trim()
          ? central_conflict_fallback
          : baseOutline.central_conflict;

  return outlineV2Schema.parse({
    ...baseOutline,
    ...restPatch,
    ...(resolvedMainGoal !== undefined ? { main_goal: resolvedMainGoal } : {}),
    ...(resolvedCentralConflict !== undefined ? { central_conflict: resolvedCentralConflict } : {}),
    ...(mergedPhases !== undefined ? { phases: mergedPhases } : {}),
    ...(mergedTurning !== undefined ? { major_turning_points: mergedTurning } : {}),
    ...(mergedNotes !== undefined ? { arc_design_notes: mergedNotes } : {}),
    constraints: mergedConstraints,
  });
}

function safeSettingRelativePath(
  projectRoot: string,
  rawPathOrId: string,
): {
  absPath: string;
  relPath: string;
} {
  const normalizedInput = rawPathOrId.replace(/\\/g, '/').replace(/^\/+/, '');
  let relPath: string;
  if (normalizedInput.toLowerCase().startsWith('settings/')) {
    const sub = normalizedInput.slice('settings/'.length);
    const parts = sub
      .split('/')
      .filter((seg) => seg && seg !== '.' && seg !== '..')
      .map((seg, idx, arr) => {
        const stem = idx === arr.length - 1 ? seg.replace(/\.md$/i, '') : seg;
        return idx === arr.length - 1 ? slugifySettingDoc(stem) : sanitizeDiskName(stem) || 'group';
      });
    relPath = `settings/${parts.join('/') || 'inquiry-setting'}.md`;
  } else {
    const slug = slugifySettingDoc(normalizedInput.replace(/\.md$/i, ''));
    relPath = `settings/${slug}.md`;
  }
  const absPath = path.resolve(projectRoot, relPath);
  assertWithinProject(projectRoot, absPath);
  return { absPath, relPath: path.relative(projectRoot, absPath).replace(/\\/g, '/') };
}

function buildInquiryReportSettingRelPath(
  title: string,
  runId: string,
  appliedAtMs: number,
): string {
  const d = new Date(appliedAtMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const safeSlug = slugifySettingDoc(title).slice(0, 40) || 'inquiry-report';
  const runSlice = sanitizeDiskName(runId.slice(0, 8)) || 'run';
  return `settings/inquiry-reports/${y}-${m}-${day}-${safeSlug}-${runSlice}.md`;
}

function buildAssetCardOpsFromStructured(
  currentCards: readonly AssetCard[],
  payload: unknown,
): { ops: AssetCardAction[]; relGraphActions: unknown[]; rawRelGraph?: unknown } {
  const ops: AssetCardAction[] = [];
  const relGraphActions: unknown[] = [];
  let rawRelGraph: unknown;

  const pushCard = (raw: unknown) => {
    const card = assetCardSchema.parse(raw);
    ops.push(
      currentCards.some((c) => c.id === card.id)
        ? { op: 'update_card', cardId: card.id, patch: { ...card } }
        : { op: 'add_card', card },
    );
  };

  if (Array.isArray(payload)) {
    for (const item of payload) pushCard(item);
  } else if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.ops)) {
      for (const rawOp of rec.ops) ops.push(assetCardActionSchema.parse(rawOp));
    }
    if (Array.isArray(rec.actions)) {
      for (const rawOp of rec.actions) ops.push(assetCardActionSchema.parse(rawOp));
    }
    if (Array.isArray(rec.cards)) {
      for (const item of rec.cards) pushCard(item);
    }
    if ('card' in rec && rec.card !== undefined) {
      pushCard(rec.card);
    } else if (
      !Array.isArray(rec.ops) &&
      !Array.isArray(rec.actions) &&
      !Array.isArray(rec.cards) &&
      typeof rec.id === 'string' &&
      typeof rec.name === 'string'
    ) {
      pushCard(rec);
    }
    if (Array.isArray(rec.relationshipGraphActions)) {
      relGraphActions.push(...rec.relationshipGraphActions);
    }
    if (rec.relationship_graph !== undefined) {
      rawRelGraph = rec.relationship_graph;
    }
  }
  return { ops, relGraphActions, rawRelGraph };
}

function applyRelationshipChangesInMemory(input: {
  graph: ReturnType<typeof relationshipGraphSchema.parse>;
  cards: readonly AssetCard[];
  actions: readonly unknown[];
  rawGraphs: readonly unknown[];
  lockPolicy: LandingLockPolicy;
  skipped: LandingSkippedLockedItem[];
}): {
  graph: ReturnType<typeof relationshipGraphSchema.parse>;
  affectedEdgeIds: string[];
} {
  const nextNodes: RelationshipNode[] = [...input.graph.nodes];
  const nextEdges: RelationshipEdge[] = [...input.graph.edges];
  const affectedEdgeIds: string[] = [];
  const cardById = new Map(input.cards.map((c) => [c.id, c]));

  const ensureNodeForCard = (cardId: string): RelationshipNode => {
    const existing = nextNodes.find((n) => n.assetCardId === cardId || n.id === cardId);
    if (existing) return existing;
    const card = cardById.get(cardId);
    if (!card) {
      throw new Error(`relationship_graph 端点资产卡不存在：${cardId}`);
    }
    const created: RelationshipNode = {
      id: `relnode-${card.id}`,
      assetCardId: card.id,
      label: card.name,
      type: card.type,
      locked: false,
    };
    nextNodes.push(created);
    return created;
  };

  for (const rawAction of input.actions) {
    if (!rawAction || typeof rawAction !== 'object') {
      throw new Error('relationship_graph action 必须是对象');
    }
    const act = rawAction as Record<string, unknown>;
    if (
      act.op !== 'upsert_edge' ||
      !act.edge ||
      typeof act.edge !== 'object' ||
      Array.isArray(act.edge)
    ) {
      throw new Error(
        `不支持的 relationship_graph action：op=${String(act.op ?? '(missing)')}（仅支持 op="upsert_edge" 且 edge 为对象）`,
      );
    }
    const edgeRec = act.edge as Record<string, unknown>;
    const fromCardId =
      typeof edgeRec.fromCardId === 'string' ? edgeRec.fromCardId : String(edgeRec.from ?? '');
    const toCardId =
      typeof edgeRec.toCardId === 'string' ? edgeRec.toCardId : String(edgeRec.to ?? '');
    const fromNode = ensureNodeForCard(fromCardId);
    const toNode = ensureNodeForCard(toCardId);
    const parsedEdge = relationshipEdgeSchema.parse({
      ...edgeRec,
      from: fromNode.id,
      to: toNode.id,
    });
    const existingIdx = nextEdges.findIndex((e) => e.id === parsedEdge.id);
    if (existingIdx >= 0) {
      if (nextEdges[existingIdx]!.locked && input.lockPolicy === 'skip_locked') {
        input.skipped.push({
          domain: 'relationship_graph',
          itemId: parsedEdge.id,
          reason: 'locked',
          label: parsedEdge.label ?? parsedEdge.id,
        });
        continue;
      }
      nextEdges[existingIdx] = parsedEdge;
    } else {
      nextEdges.push(parsedEdge);
    }
    affectedEdgeIds.push(parsedEdge.id);
  }

  for (const rawGraph of input.rawGraphs) {
    if (!rawGraph || typeof rawGraph !== 'object') continue;
    const rec = rawGraph as { nodes?: unknown[]; edges?: unknown[] };
    if (Array.isArray(rec.nodes)) {
      for (const n of rec.nodes) {
        if (!n || typeof n !== 'object') continue;
        const nodeRec = n as RelationshipNode;
        if (!cardById.has(nodeRec.assetCardId)) {
          throw new Error(`relationship_graph node 引用的资产卡不存在：${nodeRec.assetCardId}`);
        }
        if (!nextNodes.some((x) => x.id === nodeRec.id)) nextNodes.push(nodeRec);
      }
    }
    if (Array.isArray(rec.edges)) {
      for (const e of rec.edges) {
        const edge = relationshipEdgeSchema.parse(e);
        const fromExists = nextNodes.some((n) => n.id === edge.from);
        const toExists = nextNodes.some((n) => n.id === edge.to);
        if (!fromExists || !toExists) {
          throw new Error(`relationship_graph edge 端点不存在：${edge.id}`);
        }
        const idx = nextEdges.findIndex((x) => x.id === edge.id);
        if (idx >= 0) {
          if (nextEdges[idx]!.locked && input.lockPolicy === 'skip_locked') {
            input.skipped.push({
              domain: 'relationship_graph',
              itemId: edge.id,
              reason: 'locked',
              label: edge.label ?? edge.id,
            });
            continue;
          }
          nextEdges[idx] = edge;
        } else {
          nextEdges.push(edge);
        }
        affectedEdgeIds.push(edge.id);
      }
    }
  }

  return {
    graph: relationshipGraphSchema.parse({
      ...input.graph,
      nodes: nextNodes,
      edges: nextEdges,
      version: input.graph.version + (affectedEdgeIds.length > 0 ? 1 : 0),
      updatedBy: 'agent',
    }),
    affectedEdgeIds,
  };
}

const DEEP_INQUIRY_HANDLER_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function isAuthoritativeSessionReadonly(sessionId: string, projectDir: string): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  try {
    const session = getAgentSession(trimmed);
    if (!session) return false;
    if (session.projectPath) {
      const a = foldPathForDenyOrKey(path.resolve(session.projectPath));
      const b = foldPathForDenyOrKey(path.resolve(projectDir));
      if (a !== b) return true;
    }
    if ((session as { capabilityMode?: unknown }).capabilityMode === 'readonly') return true;
    return session.permissionMode === 'readonly';
  } catch {
    return false;
  }
}

export const deepInquiryStartHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChain();
  assertNotShowcaseSandboxWrite({ projectDir });
  assertNotShowcaseSandboxBilling({ projectDir });
  assertWritableSafePath(projectDir);
  if (isAuthoritativeSessionReadonly(sessionId, projectDir)) {
    return failToolResult(
      'deep_inquiry_start',
      '当前会话处于只读模式，禁止发起会写盘与计费的深度推演任务。',
      'readonly-session-forbidden',
    );
  }
  const parsed = deepInquiryStartToolInputSchema.safeParse(params);
  if (!parsed.success) {
    return failToolResult(
      'deep_inquiry_start',
      `启动深度推演参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      parsed.error.message,
    );
  }
  const allowAdult = resolveCreativeFieldAllowAdult(projectDir, readContext, {
    ...(parsed.data.asOfEpisodeId ? { targetEpisodeId: parsed.data.asOfEpisodeId } : {}),
  });
  if (
    !allowAdult &&
    (payloadHasAdultOnlyContent(parsed.data) || valueContainsAdultSignal(parsed.data))
  ) {
    return failToolResult(
      'deep_inquiry_start',
      '当前处于全龄/公开轨，禁止在深度推演入参中注入成人受限内容或引用受限轨道。',
      'dual-track-isolated',
    );
  }
  const resolvedWorkspaceMode =
    parsed.data.workspaceMode ??
    (isShowcaseSandboxTarget({ projectDir }) ||
    isAuthoritativeSessionReadonly(sessionId, projectDir)
      ? 'readonly_research'
      : 'branch_workspace');
  const res = await createInquiryRun({
    ...parsed.data,
    workspaceMode: resolvedWorkspaceMode,
    projectPath: projectDir,
    ...(sessionId.trim() ? { sourceSessionId: sessionId.trim() } : {}),
    ...(readContext ? { readContext } : {}),
  });
  const started = Boolean(res.ok && res.run);
  const effectiveWorkspaceMode = res.run?.branchMetadata?.workspaceMode ?? resolvedWorkspaceMode;
  const branchName = res.run?.branchMetadata?.branchName;
  return {
    title:
      started && res.run ? `deep_inquiry_start: ${res.run.runId}` : 'deep_inquiry_start (failed)',
    output:
      started && res.run
        ? [
            `已启动 DeepInquiry v2 深度推演任务：runId=${res.run.runId}`,
            `- 标题：${res.run.title}`,
            `- 来源会话：${sessionId || '(none)'}`,
            `- 工作区模式：${effectiveWorkspaceMode}${branchName ? `（影子分支 ${branchName}）` : ''}`,
            `- 状态：${res.run.status} (${res.run.currentPhase})`,
            effectiveWorkspaceMode === 'branch_workspace'
              ? '推演完成后将自动通过 bg_completed_event 唤醒主会话；届时请调 deep_inquiry_read 查看分支差异与合并预览，无冲突可引导作者直合或调 deep_inquiry_merge，有冲突先与作者逐项定夺，放弃则调 deep_inquiry_discard_branch。'
              : '推演完成后将自动通过 bg_completed_event 唤醒主会话；届时请调 deep_inquiry_read 审查再调 deep_inquiry_apply 落盘。',
          ].join('\n')
        : `启动深度推演失败：${res.error ?? 'unknown error'}`,
    metadata: {
      ok: res.ok,
      runId: res.run?.runId,
      run: res.run,
      workspaceMode: effectiveWorkspaceMode,
      ...(branchName ? { branchName } : {}),
      sourceSessionId: sessionId.trim() || undefined,
      ...(res.error ? { error: res.error } : {}),
    },
    ...(started ? effectApplied('deep_inquiry_start') : {}),
  };
};

function rebindRunOwnerIfCrossSession(
  projectDir: string,
  runId: string,
  sessionId: string | undefined,
): void {
  const trimmed = sessionId?.trim() ?? '';
  if (!trimmed || !runId.trim() || isAuthoritativeSessionReadonly(trimmed, projectDir)) return;
  try {
    if (getAgentSession(trimmed)?.sessionRole === 'child') return;
    rebindInquiryRunOwnerSession(projectDir, runId, trimmed);
  } catch {
    /* non-fatal owner rebind */
  }
}

export const deepInquiryReadHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  assertNotInChapterChain();
  const effectiveReadContext =
    readContext && readContext.h?.kind !== 'unavailable' ? readContext : undefined;
  if (effectiveReadContext?.pov?.kind !== undefined && effectiveReadContext.pov.kind !== 'author') {
    return {
      title: 'deep_inquiry_read',
      output: '深度推演报告仅支持作者视角（author POV）读取。',
      metadata: {
        ok: false,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      },
    };
  }
  const rawRunId =
    params && typeof params === 'object' ? (params as { runId?: unknown }).runId : undefined;
  if (rawRunId === undefined || (typeof rawRunId === 'string' && rawRunId.trim() === '')) {
    const listed = listInquiryRuns({ projectPath: projectDir, readContext: effectiveReadContext });
    const runs = listed.runs.slice(0, 20).map((r) => ({
      runId: r.runId,
      title: r.title,
      mode: r.mode,
      status: r.status,
      mergeStatus: r.branchMetadata?.mergeStatus ?? 'none',
      ...(r.sourceSessionId ? { sourceSessionId: r.sourceSessionId } : {}),
      unreadResults: r.unreadResults,
      updatedAt: new Date(r.updatedAtMs).toISOString(),
    }));
    const lines =
      runs.length === 0
        ? ['当前项目暂无可读深度推演记录。']
        : [
            `当前项目深度推演列表（共 ${listed.runs.length} 条，展示最近 ${runs.length} 条）：`,
            ...runs.map(
              (r) =>
                `- ${r.runId}｜《${r.title}》｜mode=${r.mode}｜status=${r.status}｜merge=${r.mergeStatus}｜unread=${r.unreadResults}${r.sourceSessionId ? `｜src=${r.sourceSessionId.slice(0, 8)}` : ''}｜updated=${r.updatedAt}`,
            ),
          ];
    return {
      title: `deep_inquiry_read: list (${runs.length})`,
      output: lines.join('\n'),
      metadata: { ok: true, mode: 'list', totalCount: listed.runs.length, runs },
    };
  }
  const parsed = deepInquiryReadToolInputSchema.safeParse(params);
  if (!parsed.success) {
    return {
      title: 'deep_inquiry_read',
      output: `读取深度推演结果参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      metadata: { ok: false, error: parsed.error.message },
    };
  }
  const readRatingDecision = resolveProjectEffectiveRatingTrack(projectDir, {
    readContext: effectiveReadContext,
  });
  const allowAdult = !isShowcaseSandboxTarget({ projectDir }) && readRatingDecision.allowAdult;
  const detail = getInquiryRunDetail({
    projectPath: projectDir,
    runId: parsed.data.runId,
    includeApplyPlanCandidates: parsed.data.includeApplyPlanCandidates ?? true,
    readContext: effectiveReadContext,
  });
  if (!detail.ok || !detail.run || (!allowAdult && payloadHasAdultOnlyContent(detail))) {
    const notFoundMsg = `未找到深度推演运行：${parsed.data.runId}`;
    return failToolResult(
      `deep_inquiry_read: ${parsed.data.runId} (not found)`,
      notFoundMsg,
      notFoundMsg,
    );
  }

  let branchMetadata: DeepInquiryBranchMetadata | undefined =
    detail.branchMetadata ?? detail.run.branchMetadata;
  let liveBranchReport: BranchDryRunMergeReport | undefined = branchMetadata?.mergeReport;
  if (
    branchMetadata?.branchName &&
    branchMetadata.mergeStatus !== 'merged' &&
    branchMetadata.mergeStatus !== 'discarded'
  ) {
    try {
      const { report: refreshedReport, restrictedFiles } =
        await dryRunDeepInquiryBranchMergeForTrack({
          mainProjectPath: projectDir,
          runId: detail.run.runId,
          effectiveRatingTrack: allowAdult ? readRatingDecision.track : 'all_ages',
          branchName: branchMetadata.branchName,
          ...(branchMetadata.baseCommitOid ? { baseCommitOid: branchMetadata.baseCommitOid } : {}),
          ...(branchMetadata.headCommitOid ? { branchHeadOid: branchMetadata.headCommitOid } : {}),
        });
      if (
        !allowAdult &&
        (restrictedFiles.length > 0 ||
          payloadHasAdultOnlyContent(refreshedReport) ||
          hasAdultRestrictedBranchReportContent(refreshedReport))
      ) {
        const notFoundMsg = `未找到深度推演运行：${parsed.data.runId}`;
        return failToolResult(
          `deep_inquiry_read: ${parsed.data.runId} (not found)`,
          notFoundMsg,
          notFoundMsg,
        );
      }
      liveBranchReport = refreshedReport;
      branchMetadata = {
        ...branchMetadata,
        mergeStatus:
          refreshedReport.status === 'empty'
            ? 'none'
            : refreshedReport.canDirectMerge
              ? 'ready_clean'
              : 'ready_conflict',
        lastDryRunAt: refreshedReport.generatedAt,
        mergeReport: refreshedReport,
      };
    } catch {
      // Keep stored branchMetadata / mergeReport if branch ref is unavailable or not yet committed.
    }
  }
  if (
    !allowAdult &&
    liveBranchReport &&
    (payloadHasAdultOnlyContent(liveBranchReport) ||
      hasAdultRestrictedBranchReportContent(liveBranchReport))
  ) {
    const notFoundMsg = `未找到深度推演运行：${parsed.data.runId}`;
    return failToolResult(
      `deep_inquiry_read: ${parsed.data.runId} (not found)`,
      notFoundMsg,
      notFoundMsg,
    );
  }

  const readableTitle = detail.run.title?.trim() || '深度推演报告';
  const inquiryRef = /^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/.test(detail.run.runId)
    ? `closure-ref://inquiry/${detail.run.runId}`
    : undefined;
  const formatted = formatDeepInquiryReadOutput({
    projectDir,
    detail,
    branchMetadata,
    liveBranchReport,
    includeApplyPlanCandidates: parsed.data.includeApplyPlanCandidates ?? true,
    allowAdult,
    section: parsed.data.section,
    offsetChar: parsed.data.offsetChar,
    maxChars: parsed.data.maxChars,
    branchId: parsed.data.branchId,
    formatConflictLine: formatConflictLineWithWindow,
  });
  const enrichedDetail = branchMetadata ? { ...detail, branchMetadata } : detail;

  return {
    title: `deep_inquiry_read: ${detail.run.runId}`,
    output: formatted.output,
    metadata: {
      ok: true,
      displayTitle: readableTitle,
      reportKind: 'report' as const,
      inquiryRunId: detail.run.runId,
      ...formatted.paginationMeta,
      ...(inquiryRef ? { closureRef: inquiryRef } : {}),
      ...(branchMetadata ? { branchMetadata } : {}),
      ...(liveBranchReport ? { branchMergeReport: liveBranchReport } : {}),
      detail: enrichedDetail,
    },
  };
};

export async function executeDeepInquiryDirectApply(input: {
  projectDir: string;
  params: Record<string, unknown>;
  actor?: 'agent_tool' | 'author_ui';
  readContext?: unknown;
}): Promise<DeepInquiryApplyResult> {
  assertNotInChapterChain();
  assertNotShowcaseSandboxWrite({ projectDir: input.projectDir });
  const projectRoot = path.resolve(input.projectDir);
  assertWritableSafePath(projectRoot);
  const parsed = deepInquiryApplyToolInputSchema.safeParse(input.params);
  if (!parsed.success) {
    return {
      ok: false,
      runId: String(input.params.runId ?? ''),
      error: `deep_inquiry_apply 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
    };
  }

  const actor: 'agent_tool' | 'author_ui' = input.actor ?? 'agent_tool';
  const { runId, selectedCandidateIds, auditOverrideReason, domainOverrides } = parsed.data;
  const lockPolicy: LandingLockPolicy =
    actor === 'author_ui' ? (parsed.data.lockPolicy ?? 'skip_locked') : 'skip_locked';
  const allowAdult = resolveCreativeFieldAllowAdult(projectRoot, input.readContext);

  const runUnderLock = <T>(fn: () => Promise<T>): Promise<T> =>
    isProjectLockHeld(projectRoot) ? fn() : withProjectLock(projectRoot, fn);

  return runUnderLock(async (): Promise<DeepInquiryApplyResult> => {
    const store = getDeepInquiryStore(projectRoot);
    const summary = store.getRunSummary(runId);
    if (!summary) {
      return { ok: false, runId, error: `未找到推演运行：${runId}` };
    }
    const reports = store.getRunReports(runId);
    if (!allowAdult && payloadHasAdultOnlyContent({ summary, reports })) {
      return { ok: false, runId, error: `未找到推演运行：${runId}` };
    }
    const previousLandingReport = reports.landingExecutionReport ?? null;
    const selectedSet =
      selectedCandidateIds && selectedCandidateIds.length > 0
        ? new Set(selectedCandidateIds)
        : null;
    const chosenCandidates: StoredApplyPlanCandidate[] = reports.applyPlanCandidates.filter(
      (c) => !selectedSet || selectedSet.has(c.candidateId),
    );
    if (chosenCandidates.length === 0 && !domainOverrides) {
      return { ok: false, runId, error: '没有可落盘的提案候选或 domainOverrides 载荷' };
    }

    const projectYamlPath = path.join(projectRoot, 'project.yaml');
    const originalProjectBytes = await readBufferOrNullAsync(projectYamlPath);
    if (originalProjectBytes === null) {
      return { ok: false, runId, error: `缺少项目主档案：${projectYamlPath}` };
    }

    let currentProject: ProjectDocument | null = null;
    try {
      currentProject = loadProject(projectRoot);
    } catch (err) {
      return {
        ok: false,
        runId,
        error: `读取 project.yaml 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!currentProject) {
      return { ok: false, runId, error: 'project.yaml 解析为空或已损坏' };
    }

    const adultScope = collectProjectAdultIsolationScope(
      projectRoot,
      currentProject as unknown as Record<string, unknown>,
    );
    if (!allowAdult) {
      const guard = checkCreativeFieldWriteAllowedForTrack({
        projectDir: projectRoot,
        doc: currentProject as unknown as Record<string, unknown>,
        payload: {
          domainOverrides: input.params.domainOverrides,
          candidates: chosenCandidates.map((c) => ({
            targetRelPath: c.targetRelPath,
            structuredPayload: c.structuredPayload,
            markdownBody: c.markdownBody,
          })),
        },
        allowAdultOverride: false,
        fieldLabel: 'deep_inquiry_apply',
      });
      if (!guard.allowed) {
        return { ok: false, runId, error: guard.message ?? 'dual-track-isolated' };
      }
    }

    // Snapshot pre-write .closure/history entry
    snapshotToLocalHistory(projectRoot, projectYamlPath);
    const appliedAtMs = Date.now();
    const nowIso = new Date(appliedAtMs).toISOString();
    const runSlice = sanitizeDiskName(runId.slice(0, 8)) || 'run';
    const snapshotId = await resolveSnapshotIdAsync(projectRoot, runSlice);

    const nextDoc = structuredClone(currentProject) as Record<string, any>;
    const skippedLockedItems: LandingSkippedLockedItem[] = [];
    const appliedDomains: LandingExecutionAppliedDomain[] = [];
    const diffSummaries: string[] = [];
    const pendingSettingWrites = new Map<
      string,
      { absPath: string; relPath: string; content: string }
    >();
    const preWriteSettingBytes = new Map<string, Buffer | null>();
    let staleFields: CreativeFieldKey[] = [];

    // Helper: capture raw bytes of an existing setting markdown file before mutating
    const captureSettingOriginal = async (absPath: string): Promise<string | null> => {
      if (!preWriteSettingBytes.has(absPath)) {
        const buf = await readBufferOrNullAsync(absPath);
        preWriteSettingBytes.set(absPath, buf);
        if (buf !== null) {
          snapshotToLocalHistory(projectRoot, absPath);
          return decodeFileToUtf8(buf);
        }
        return null;
      }
      const cached = preWriteSettingBytes.get(absPath);
      return cached ? decodeFileToUtf8(cached) : null;
    };

    try {
      // ── In-memory Dry-Check + 8-Domain Projection (ZERO disk writes until validated) ──

      // Collect candidate payloads by domain
      const outlinePatches: Array<{ patch: Record<string, unknown>; fallbackNotes: string }> = [];
      const episodePayloads: unknown[] = [];
      const sceneGraphPayloads: unknown[] = [];
      const assetPayloads: unknown[] = [];
      const promisePayloads: unknown[] = [];
      const decisionPayloads: Array<{
        actions?: StoryDecisionAction[];
        decisions?: unknown[];
        force?: boolean;
      }> = [];
      const chapterBriefPayloads: Array<{
        episodeId?: string;
        chapterId?: string;
        summary?: string;
        note?: string;
        chapterBriefPatch?: unknown;
        userConstraints?: string[];
        rawRequirement?: string;
        fallbackMarkdown?: string;
      }> = [];
      const settingPayloads: Array<{
        settingId?: string;
        filePath?: string;
        title?: string;
        markdown?: string;
        actions?: unknown[];
      }> = [];
      const worldSettingPayloads: Array<Record<string, unknown>> = [];
      const skippedUnsupportedCandidates: Array<{
        candidateId: string;
        targetKind: string;
        reason: string;
      }> = [];

      for (const cand of chosenCandidates) {
        if (cand.targetKind === 'setting-md') {
          const rec =
            cand.structuredPayload && typeof cand.structuredPayload === 'object'
              ? (cand.structuredPayload as Record<string, unknown>)
              : {};
          settingPayloads.push({
            ...(typeof rec.settingId === 'string' ? { settingId: rec.settingId } : {}),
            ...(typeof rec.filePath === 'string'
              ? { filePath: rec.filePath }
              : cand.targetRelPath
                ? { filePath: cand.targetRelPath }
                : {}),
            title: typeof rec.title === 'string' ? rec.title : cand.title,
            markdown: typeof rec.markdown === 'string' ? rec.markdown : cand.markdownBody,
            ...(Array.isArray(rec.actions) ? { actions: rec.actions } : {}),
          });
        } else if (cand.targetKind === 'asset-cards') {
          if (cand.structuredPayload !== undefined) assetPayloads.push(cand.structuredPayload);
        } else if (cand.targetKind === 'story-decision') {
          const rec =
            cand.structuredPayload && typeof cand.structuredPayload === 'object'
              ? (cand.structuredPayload as Record<string, unknown>)
              : {};
          decisionPayloads.push({
            ...(Array.isArray(rec.actions)
              ? { actions: rec.actions as StoryDecisionAction[] }
              : {}),
            ...(Array.isArray(rec.decisions) ? { decisions: rec.decisions } : {}),
          });
        } else if (cand.targetKind === 'overview') {
          const rec =
            cand.structuredPayload && typeof cand.structuredPayload === 'object'
              ? (cand.structuredPayload as Record<string, unknown>)
              : {};
          const hasOutlineKeys =
            rec.main_goal !== undefined ||
            rec.central_conflict !== undefined ||
            rec.ending_direction !== undefined ||
            rec.phases !== undefined ||
            rec.major_turning_points !== undefined ||
            rec.arc_design_notes !== undefined ||
            rec.pacing_design_notes !== undefined ||
            rec.constraints !== undefined;
          if (hasOutlineKeys) {
            outlinePatches.push({ patch: rec, fallbackNotes: cand.markdownBody });
          }
          if (
            rec.world_setting &&
            typeof rec.world_setting === 'object' &&
            !Array.isArray(rec.world_setting)
          ) {
            worldSettingPayloads.push(rec.world_setting as Record<string, unknown>);
          }
          if (!hasOutlineKeys && !rec.world_setting) {
            chapterBriefPayloads.push({
              ...(typeof rec.summary === 'string' ? { summary: rec.summary } : {}),
              ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
              ...(rec.chapterBriefPatch !== undefined
                ? { chapterBriefPatch: rec.chapterBriefPatch }
                : {}),
              ...(Array.isArray(rec.userConstraints)
                ? {
                    userConstraints: rec.userConstraints.filter(
                      (x): x is string => typeof x === 'string',
                    ),
                  }
                : {}),
              ...(typeof rec.rawRequirement === 'string'
                ? { rawRequirement: rec.rawRequirement }
                : {}),
              fallbackMarkdown: cand.markdownBody || cand.summary,
            });
          }
        } else if (cand.targetKind === 'creative-field') {
          const fieldName = cand.creativeField as string | undefined;
          switch (fieldName) {
            case 'outline':
            case 'outline_v2':
              outlinePatches.push({
                patch:
                  cand.structuredPayload && typeof cand.structuredPayload === 'object'
                    ? (cand.structuredPayload as Record<string, unknown>)
                    : {},
                fallbackNotes: cand.markdownBody,
              });
              break;
            case 'world_setting':
              if (
                cand.structuredPayload &&
                typeof cand.structuredPayload === 'object' &&
                !Array.isArray(cand.structuredPayload)
              ) {
                worldSettingPayloads.push(cand.structuredPayload as Record<string, unknown>);
              }
              break;
            case 'episode_outlines':
              if (cand.structuredPayload !== undefined)
                episodePayloads.push(cand.structuredPayload);
              break;
            case 'scene_graph':
              if (cand.structuredPayload !== undefined)
                sceneGraphPayloads.push(cand.structuredPayload);
              break;
            case 'promise_registry':
              if (cand.structuredPayload !== undefined)
                promisePayloads.push(cand.structuredPayload);
              break;
            case 'relationship_graph':
              if (cand.structuredPayload !== undefined) {
                assetPayloads.push({ relationship_graph: cand.structuredPayload });
              }
              break;
            case 'creative_brief': {
              const rec =
                cand.structuredPayload && typeof cand.structuredPayload === 'object'
                  ? (cand.structuredPayload as Record<string, unknown>)
                  : {};
              chapterBriefPayloads.push({
                ...(typeof rec.episodeId === 'string' ? { episodeId: rec.episodeId } : {}),
                ...(typeof rec.chapterId === 'string' ? { chapterId: rec.chapterId } : {}),
                ...(typeof rec.summary === 'string' ? { summary: rec.summary } : {}),
                ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
                ...(rec.chapterBriefPatch !== undefined
                  ? { chapterBriefPatch: rec.chapterBriefPatch }
                  : {}),
                ...(Array.isArray(rec.userConstraints)
                  ? {
                      userConstraints: rec.userConstraints.filter(
                        (x): x is string => typeof x === 'string',
                      ),
                    }
                  : {}),
                ...(typeof rec.rawRequirement === 'string'
                  ? { rawRequirement: rec.rawRequirement }
                  : {}),
                fallbackMarkdown: cand.markdownBody,
              });
              break;
            }
            default:
              skippedUnsupportedCandidates.push({
                candidateId: cand.candidateId,
                targetKind: `${cand.targetKind}:${String(fieldName ?? '(unspecified)')}`,
                reason: 'creativeField 暂不支持直落批处理，已记入诊断跳过回执',
              });
              break;
          }
        } else {
          skippedUnsupportedCandidates.push({
            candidateId: cand.candidateId,
            targetKind: cand.targetKind,
            reason:
              cand.targetKind === 'chapter-candidate'
                ? '章节正文候选需经写章审定流程落稿，direct apply 跳过并保留诊断回执'
                : cand.targetKind === 'author-profile-note'
                  ? '作者档案备注需经 author_profile_update 专用入口落盘，direct apply 跳过并保留诊断回执'
                  : `不支持的 targetKind=${cand.targetKind}，已跳过并保留诊断回执`,
          });
        }
      }

      // Overlay explicit domainOverrides from Leader (including un-modeled world_setting / overview keys)
      const rawOv =
        input.params.domainOverrides &&
        typeof input.params.domainOverrides === 'object' &&
        !Array.isArray(input.params.domainOverrides)
          ? (input.params.domainOverrides as Record<string, unknown>)
          : undefined;
      const ov: Partial<DeepInquiryDirectLandingPayload> = domainOverrides ?? {};
      const wsOverride = rawOv?.world_setting;
      if (wsOverride && typeof wsOverride === 'object' && !Array.isArray(wsOverride)) {
        worldSettingPayloads.push(wsOverride as Record<string, unknown>);
      }
      const overviewOverride = rawOv?.overview;
      if (
        overviewOverride &&
        typeof overviewOverride === 'object' &&
        !Array.isArray(overviewOverride)
      ) {
        const ovRec = overviewOverride as Record<string, unknown>;
        const hasOutline =
          ovRec.main_goal !== undefined ||
          ovRec.central_conflict !== undefined ||
          ovRec.phases !== undefined;
        if (hasOutline) outlinePatches.push({ patch: ovRec, fallbackNotes: '' });
        else
          chapterBriefPayloads.push({
            summary: typeof ovRec.synopsis === 'string' ? ovRec.synopsis : undefined,
            rawRequirement: typeof ovRec.logline === 'string' ? ovRec.logline : undefined,
          });
      }
      if (ov.outline_v2) {
        outlinePatches.push({ patch: ov.outline_v2 as Record<string, unknown>, fallbackNotes: '' });
      }
      if (ov.episode_outlines && ov.episode_outlines.length > 0) {
        episodePayloads.push({ episodes: ov.episode_outlines });
      }
      if (ov.scene_graph) {
        sceneGraphPayloads.push(ov.scene_graph);
      }
      if (ov.asset_cards) {
        assetPayloads.push(ov.asset_cards);
      }
      if (ov.promise_registry) {
        promisePayloads.push(ov.promise_registry);
      }
      if (ov.story_decisions) {
        decisionPayloads.push({
          actions: ov.story_decisions.actions as StoryDecisionAction[] | undefined,
          decisions: ov.story_decisions.decisions,
          force: ov.story_decisions.force,
        });
      }
      if (ov.chapterBrief) {
        chapterBriefPayloads.push(ov.chapterBrief);
      }
      if (ov.setting_md) {
        for (const item of ov.setting_md) settingPayloads.push(item);
      }

      // 1. outline_v2
      if (outlinePatches.length > 0) {
        if (isFieldLocked(nextDoc, 'outline', 'outline_v2') && lockPolicy === 'skip_locked') {
          skippedLockedItems.push({
            domain: 'outline_v2',
            itemId: 'outline_v2',
            reason: 'field_locked',
            label: '总大纲（outline_v2）',
          });
        } else {
          let workingOutline = nextDoc.outline_v2;
          for (const item of outlinePatches) {
            workingOutline = mergeOutlineV2(workingOutline, item.patch, item.fallbackNotes);
          }
          nextDoc.outline_v2 = workingOutline;
          bumpFieldMetaVersion(nextDoc, 'outline', nowIso);
          staleFields = markStaleFields(staleFields, 'outline');
          const parsedOutline = outlineV2Schema.parse(workingOutline);
          const phaseIds = parsedOutline.phases.map((p) => p.id);
          appliedDomains.push({
            domain: 'outline_v2',
            summary: `更新总大纲（${parsedOutline.phases.length} 个分卷阶段，${parsedOutline.major_turning_points.length} 个转折点）`,
            affectedIds: phaseIds.length > 0 ? phaseIds : ['outline_v2'],
            itemCount: Math.max(1, phaseIds.length),
          });
          diffSummaries.push(
            `- **outline_v2**：更新总大纲阶段与转折约束（${parsedOutline.phases.length} 卷）`,
          );
        }
      }

      // 1b. world_setting
      if (worldSettingPayloads.length > 0) {
        if (isFieldLocked(nextDoc, 'world_setting') && lockPolicy === 'skip_locked') {
          skippedLockedItems.push({
            domain: 'world_setting',
            itemId: 'world_setting',
            reason: 'field_locked',
            label: '世界观设定（world_setting）',
          });
        } else {
          const baseWorld =
            nextDoc.world_setting &&
            typeof nextDoc.world_setting === 'object' &&
            !Array.isArray(nextDoc.world_setting)
              ? ({ ...(nextDoc.world_setting as Record<string, unknown>) } as Record<
                  string,
                  unknown
                >)
              : {};
          const mergedConstitution = new Set<string>(
            Array.isArray(baseWorld.world_constitution)
              ? baseWorld.world_constitution.filter((x): x is string => typeof x === 'string')
              : [],
          );
          for (const wsPatch of worldSettingPayloads) {
            if (typeof wsPatch.premise === 'string' && wsPatch.premise.trim()) {
              baseWorld.premise = wsPatch.premise.trim();
            }
            if (typeof wsPatch.era === 'string' && wsPatch.era.trim()) {
              baseWorld.era = wsPatch.era.trim();
            }
            if (Array.isArray(wsPatch.world_constitution)) {
              for (const item of wsPatch.world_constitution) {
                if (typeof item === 'string' && item.trim()) mergedConstitution.add(item.trim());
              }
            }
            if (wsPatch.world_guardrails !== undefined) {
              const parsedGuardrails = worldGuardrailsSchema.parse(wsPatch.world_guardrails);
              baseWorld.world_guardrails = mergeWorldGuardrails(
                baseWorld.world_guardrails,
                parsedGuardrails,
              );
            }
          }
          nextDoc.world_setting = worldSettingSchema.parse({
            ...baseWorld,
            ...(mergedConstitution.size > 0 ? { world_constitution: [...mergedConstitution] } : {}),
          });
          bumpFieldMetaVersion(nextDoc, 'world_setting', nowIso);
          staleFields = markStaleFields(staleFields, 'world_setting');
          appliedDomains.push({
            domain: 'world_setting',
            summary: '更新世界观设定（world_setting）',
            affectedIds: ['world_setting'],
            itemCount: 1,
          });
          diffSummaries.push('- **world_setting**：更新世界观底线与时代前提');
        }
      }

      // 2. episode_outlines
      if (episodePayloads.length > 0) {
        if (isFieldLocked(nextDoc, 'episode_outlines') && lockPolicy === 'skip_locked') {
          skippedLockedItems.push({
            domain: 'episode_outlines',
            itemId: 'episode_outlines',
            reason: 'field_locked',
            label: '分集细纲（episode_outlines）',
          });
        } else {
          let workingEpisodes: EpisodeOutline[] = episodeOutlinesSchema.parse(
            nextDoc.episode_outlines ?? [],
          );
          const affectedEpIds: string[] = [];
          for (const payload of episodePayloads) {
            if (Array.isArray(payload)) {
              const incoming = episodeOutlinesSchema.parse(payload);
              const acts: EpisodeAction[] = incoming.map((ep) =>
                workingEpisodes.some((x) => x.id === ep.id)
                  ? { op: 'update_episode', episodeId: ep.id, patch: ep }
                  : { op: 'add_episode', episode: ep },
              );
              workingEpisodes = applyEpisodeActions(workingEpisodes, acts);
              affectedEpIds.push(...incoming.map((e) => e.id));
            } else if (payload && typeof payload === 'object') {
              const rec = payload as Record<string, unknown>;
              if (Array.isArray(rec.actions)) {
                const acts = rec.actions.map((a) => episodeActionSchema.parse(a));
                workingEpisodes = applyEpisodeActions(workingEpisodes, acts);
                for (const a of acts) {
                  if (a.op === 'add_episode') affectedEpIds.push(a.episode.id);
                  else affectedEpIds.push(a.episodeId);
                }
              } else if (Array.isArray(rec.episodes)) {
                const acts: EpisodeAction[] = [];
                let nextIdx = workingEpisodes.length;
                const knownIds = new Set(workingEpisodes.map((e) => e.id));
                for (const rawEp of rec.episodes) {
                  const ep = (rawEp && typeof rawEp === 'object' ? rawEp : {}) as Record<
                    string,
                    unknown
                  >;
                  const epId =
                    typeof ep.episodeId === 'string' && ep.episodeId.trim()
                      ? ep.episodeId.trim()
                      : typeof ep.id === 'string' && ep.id.trim()
                        ? ep.id.trim()
                        : `ep-inq-${runSlice}-${nextIdx + 1}`;
                  const { episodeId: _epId, id: _id, sort_order, episodeRefs, ...patchFields } = ep;
                  const resolvedIndex =
                    typeof ep.index === 'number'
                      ? ep.index
                      : typeof sort_order === 'number'
                        ? sort_order
                        : nextIdx;
                  if (knownIds.has(epId)) {
                    acts.push(
                      episodeActionSchema.parse({
                        op: 'update_episode',
                        episodeId: epId,
                        patch: {
                          ...patchFields,
                          ...(typeof sort_order === 'number' ? { index: sort_order } : {}),
                        },
                      }),
                    );
                  } else {
                    knownIds.add(epId);
                    acts.push(
                      episodeActionSchema.parse({
                        op: 'add_episode',
                        episode: {
                          id: epId,
                          index: resolvedIndex,
                          title:
                            typeof ep.title === 'string' && ep.title.trim()
                              ? ep.title
                              : `推演集纲 ${nextIdx + 1}`,
                          ...patchFields,
                        },
                      }),
                    );
                    nextIdx += 1;
                  }
                  affectedEpIds.push(epId);
                  // Sync episodeRefs onto matching novel chapter if chapterId/sort_order provided
                  if (
                    Array.isArray(episodeRefs) &&
                    episodeRefs.length > 0 &&
                    Array.isArray(nextDoc.novel?.chapters)
                  ) {
                    const ch = nextDoc.novel.chapters.find(
                      (c: Record<string, unknown>) =>
                        c.sort_order === resolvedIndex ||
                        (Array.isArray(c.episodeRefs) && c.episodeRefs.includes(epId)),
                    );
                    if (ch) {
                      if (
                        !allowAdult &&
                        typeof ch.id === 'string' &&
                        adultScope.adultChapterIds.has(ch.id)
                      ) {
                        throw new Error(
                          'dual-track-isolated: 全龄/公开轨禁止修改成人受限章节的集纲映射',
                        );
                      }
                      const prevRefs = Array.isArray(ch.episodeRefs)
                        ? ch.episodeRefs.filter((r: unknown): r is string => typeof r === 'string')
                        : [];
                      ch.episodeRefs = [...new Set([...prevRefs, ...episodeRefs.map(String)])];
                    }
                  }
                }
                workingEpisodes = applyEpisodeActions(workingEpisodes, acts);
              } else {
                const targetEpId =
                  typeof rec.episodeId === 'string' && rec.episodeId.trim()
                    ? rec.episodeId.trim()
                    : `ep-inq-${runSlice}`;
                const patchObj =
                  rec.patch && typeof rec.patch === 'object'
                    ? (rec.patch as Record<string, unknown>)
                    : rec;
                const act = workingEpisodes.some((e) => e.id === targetEpId)
                  ? episodeActionSchema.parse({
                      op: 'update_episode',
                      episodeId: targetEpId,
                      patch: patchObj,
                    })
                  : episodeActionSchema.parse({
                      op: 'add_episode',
                      episode: {
                        id: targetEpId,
                        index: workingEpisodes.length,
                        title:
                          typeof patchObj.title === 'string' && patchObj.title.trim()
                            ? patchObj.title
                            : summary.title,
                        ...patchObj,
                      },
                    });
                workingEpisodes = applyEpisodeActions(workingEpisodes, [act]);
                affectedEpIds.push(targetEpId);
              }
            }
          }
          nextDoc.episode_outlines = episodeOutlinesSchema.parse(workingEpisodes);
          bumpFieldMetaVersion(nextDoc, 'episode_outlines', nowIso);
          staleFields = markStaleFields(staleFields, 'episode_outlines');
          const uniqEps = [...new Set(affectedEpIds)];
          appliedDomains.push({
            domain: 'episode_outlines',
            summary: `批量新增/更新 ${uniqEps.length} 集分集细纲`,
            affectedIds: uniqEps,
            itemCount: uniqEps.length,
          });
          diffSummaries.push(`- **episode_outlines**：批量写入集纲（${uniqEps.join(', ')}）`);
        }
      }

      // 3. scene_graph
      if (sceneGraphPayloads.length > 0) {
        if (isFieldLocked(nextDoc, 'scene_graph') && lockPolicy === 'skip_locked') {
          skippedLockedItems.push({
            domain: 'scene_graph',
            itemId: 'scene_graph',
            reason: 'field_locked',
            label: '场景图（scene_graph）',
          });
        } else {
          let workingGraph: SceneGraph = sceneGraphSchema.parse(nextDoc.scene_graph ?? {});
          const affectedSceneIds: string[] = [];
          for (const payload of sceneGraphPayloads) {
            if (!payload || typeof payload !== 'object') continue;
            const rec = payload as Record<string, unknown>;
            const acts: SceneGraphAction[] = [];
            if (Array.isArray(rec.lines)) {
              for (const rawLine of rec.lines) {
                if (!rawLine || typeof rawLine !== 'object') continue;
                const lineRec = rawLine as Record<string, unknown>;
                const lineId = String(lineRec.id ?? '');
                const existsLine = workingGraph.lines.some((l) => l.id === lineId);
                acts.push(
                  sceneGraphActionSchema.parse({
                    op: existsLine ? 'update_line' : 'add_line',
                    line: lineRec,
                  }),
                );
                if (lineId) affectedSceneIds.push(lineId);
              }
            }
            if (Array.isArray(rec.scenes)) {
              for (const rawScene of rec.scenes) {
                if (!rawScene || typeof rawScene !== 'object') continue;
                const sceneRec = rawScene as Record<string, unknown>;
                const sceneId = String(sceneRec.id ?? '');
                const existsScene = workingGraph.nodes.some((n) => n.id === sceneId);
                acts.push(
                  sceneGraphActionSchema.parse({
                    op: existsScene ? 'update_scene' : 'add_scene',
                    scene: sceneRec,
                  }),
                );
                if (sceneId) affectedSceneIds.push(sceneId);
              }
            }
            if (Array.isArray(rec.actions)) {
              for (const rawAct of rec.actions) {
                const act = sceneGraphActionSchema.parse(rawAct);
                if (act.op === 'add_scene') {
                  if (workingGraph.nodes.some((n) => n.id === act.scene.id)) {
                    acts.push({ op: 'update_scene', scene: act.scene });
                  } else {
                    acts.push(act);
                  }
                  affectedSceneIds.push(act.scene.id);
                } else if (act.op === 'add_line') {
                  if (workingGraph.lines.some((l) => l.id === act.line.id)) {
                    acts.push({ op: 'update_line', line: act.line });
                  } else {
                    acts.push(act);
                  }
                  affectedSceneIds.push(act.line.id);
                } else {
                  acts.push(act);
                  if ('scene' in act) affectedSceneIds.push(act.scene.id);
                  else if ('line' in act) affectedSceneIds.push(act.line.id);
                  else if ('sceneId' in act && typeof act.sceneId === 'string') {
                    affectedSceneIds.push(act.sceneId);
                  } else if ('lineId' in act && typeof act.lineId === 'string') {
                    affectedSceneIds.push(act.lineId);
                  }
                }
              }
            }
            if (acts.length > 0) {
              workingGraph = applySceneGraphActions(workingGraph, acts);
            }
          }
          nextDoc.scene_graph = sceneGraphSchema.parse(workingGraph);
          bumpFieldMetaVersion(nextDoc, 'scene_graph', nowIso);
          staleFields = markStaleFields(staleFields, 'scene_graph');
          const uniqScenes = [...new Set(affectedSceneIds)];
          if (uniqScenes.length > 0) {
            appliedDomains.push({
              domain: 'scene_graph',
              summary: `更新场景图节点与故事线（${uniqScenes.length} 项）`,
              affectedIds: uniqScenes,
              itemCount: uniqScenes.length,
            });
            diffSummaries.push(`- **scene_graph**：更新节点/故事线（${uniqScenes.join(', ')}）`);
          }
        }
      }

      // 4. asset_cards + relationship_graph
      if (assetPayloads.length > 0) {
        if (isFieldLocked(nextDoc, 'asset_cards') && lockPolicy === 'skip_locked') {
          skippedLockedItems.push({
            domain: 'asset_cards',
            itemId: 'asset_cards',
            reason: 'field_locked',
            label: '资产卡与关系图（asset_cards）',
          });
        } else {
          let workingCards: AssetCard[] = assetCardsSchema.parse(nextDoc.asset_cards ?? []);
          const allRelActions: unknown[] = [];
          const mergedRawRelGraphs: unknown[] = [];
          const affectedCardIds: string[] = [];

          for (const payload of assetPayloads) {
            const { ops, relGraphActions, rawRelGraph } = buildAssetCardOpsFromStructured(
              workingCards,
              payload,
            );
            allRelActions.push(...relGraphActions);
            if (rawRelGraph !== undefined) mergedRawRelGraphs.push(rawRelGraph);

            for (const op of ops) {
              const targetId = op.op === 'add_card' ? op.card.id : op.cardId;
              if (!allowAdult && adultScope.adultCardIds.has(targetId)) {
                throw new Error('dual-track-isolated: 目标资产卡不在当前全龄/公开轨可见范围内');
              }
              const existingCard = workingCards.find((c) => c.id === targetId);
              if (lockPolicy === 'skip_locked' || actor !== 'author_ui') {
                const guardRes = applyAssetCardActionsWithGuard(workingCards, [op], {
                  actor: 'agent_tool',
                  now: nowIso,
                });
                if (guardRes.hasBlocked) {
                  const first = guardRes.blocked[0]!;
                  skippedLockedItems.push({
                    domain: 'asset_cards',
                    itemId: first.cardId,
                    reason: first.lockScope === 'full_card' ? 'full_card' : 'locked',
                    label: first.cardName,
                  });
                  continue;
                }
                workingCards = guardRes.cards;
                affectedCardIds.push(targetId);
              } else {
                // override_with_audit: record original { locked, lockScope, status }, apply via author_ui, then restore lock & non-downgraded status with audit note
                const prevLocked = existingCard?.locked;
                const prevLockScope = existingCard?.lockScope;
                const prevStatus = existingCard?.status;
                const preUnlocked = existingCard
                  ? workingCards.map((c) =>
                      c.id === targetId ? { ...c, locked: false, status: 'draft' as const } : c,
                    )
                  : workingCards;
                const guardRes = applyAssetCardActionsWithGuard(preUnlocked, [op], {
                  actor: 'author_ui',
                  now: nowIso,
                });
                workingCards =
                  existingCard && op.op !== 'set_card_lock' && op.op !== 'remove_card'
                    ? guardRes.cards.map((c) => {
                        if (c.id !== targetId) return c;
                        const restoredStatus =
                          prevStatus && prevStatus !== 'draft' && c.status === 'draft'
                            ? prevStatus
                            : c.status;
                        return {
                          ...c,
                          ...(prevLocked !== undefined ? { locked: prevLocked } : {}),
                          ...(prevLockScope !== undefined ? { lockScope: prevLockScope } : {}),
                          status: restoredStatus,
                          details: {
                            ...(c.details && typeof c.details === 'object' ? c.details : {}),
                            lastAuditOverride: {
                              runId,
                              reason: auditOverrideReason || 'leader-audit-override',
                              appliedAt: nowIso,
                            },
                          },
                        };
                      })
                    : guardRes.cards;
                affectedCardIds.push(targetId);
              }
            }
          }

          // Enforce narrative_domain invariant (`project.ts`): keep card.relationships empty when narrative_domain active
          if (nextDoc.narrative_domain) {
            workingCards = workingCards.map((card) =>
              card.relationships.length > 0 ? { ...card, relationships: [] } : card,
            );
          }

          nextDoc.asset_cards = assetCardsSchema.parse(workingCards);
          bumpFieldMetaVersion(nextDoc, 'asset_cards', nowIso);
          staleFields = markStaleFields(staleFields, 'asset_cards');

          const uniqCardIds = [...new Set(affectedCardIds)];
          if (uniqCardIds.length > 0) {
            appliedDomains.push({
              domain: 'asset_cards',
              summary: `写入/更新 ${uniqCardIds.length} 张资产卡`,
              affectedIds: uniqCardIds,
              itemCount: uniqCardIds.length,
            });
            diffSummaries.push(`- **asset_cards**：新增/更新资产卡（${uniqCardIds.join(', ')}）`);
          }

          if (allRelActions.length > 0 || mergedRawRelGraphs.length > 0) {
            if (isFieldLocked(nextDoc, 'relationship_graph') && lockPolicy === 'skip_locked') {
              skippedLockedItems.push({
                domain: 'relationship_graph',
                itemId: 'relationship_graph',
                reason: 'field_locked',
                label: '人物关系图（relationship_graph）',
              });
            } else {
              const baseRelGraph = relationshipGraphSchema.parse(nextDoc.relationship_graph ?? {});
              const relOutcome = applyRelationshipChangesInMemory({
                graph: baseRelGraph,
                cards: workingCards,
                actions: allRelActions,
                rawGraphs: mergedRawRelGraphs,
                lockPolicy,
                skipped: skippedLockedItems,
              });
              nextDoc.relationship_graph = relOutcome.graph;
              bumpFieldMetaVersion(nextDoc, 'relationship_graph', nowIso);
              staleFields = markStaleFields(staleFields, 'relationship_graph');
              if (relOutcome.affectedEdgeIds.length > 0) {
                appliedDomains.push({
                  domain: 'relationship_graph',
                  summary: `更新 ${relOutcome.affectedEdgeIds.length} 条人物/设定关系边`,
                  affectedIds: relOutcome.affectedEdgeIds,
                  itemCount: relOutcome.affectedEdgeIds.length,
                });
                diffSummaries.push(
                  `- **relationship_graph**：更新关系边（${relOutcome.affectedEdgeIds.join(', ')}）`,
                );
              }
            }
          }
        }
      }

      // 5. promise_registry
      if (promisePayloads.length > 0) {
        if (isFieldLocked(nextDoc, 'promise_registry') && lockPolicy === 'skip_locked') {
          skippedLockedItems.push({
            domain: 'promise_registry',
            itemId: 'promise_registry',
            reason: 'field_locked',
            label: '伏笔账本（promise_registry）',
          });
        } else {
          let workingPromises: PromiseRegistry = promiseRegistrySchema.parse(
            nextDoc.promise_registry ?? {},
          );
          const currentSceneIds = new Set(
            sceneGraphSchema.parse(nextDoc.scene_graph ?? {}).nodes.map((n) => n.id),
          );
          const affectedPromiseIds: string[] = [];
          for (const payload of promisePayloads) {
            if (!payload || typeof payload !== 'object') continue;
            const rawActs = Array.isArray((payload as { actions?: unknown }).actions)
              ? (payload as { actions: unknown[] }).actions
              : [];
            const actions: PromiseAction[] = [];
            for (const rawAct of rawActs) {
              const act = promiseActionSchema.parse(rawAct);
              if (
                act.type === 'add_promise' &&
                act.firstBeat &&
                !currentSceneIds.has(act.firstBeat.sceneRef)
              ) {
                throw new Error(
                  `promise_registry firstBeat 引用的 sceneRef 不存在于 scene_graph：${act.firstBeat.sceneRef}`,
                );
              }
              if (act.type === 'add_beat' && !currentSceneIds.has(act.beat.sceneRef)) {
                throw new Error(
                  `promise_registry beat 引用的 sceneRef 不存在于 scene_graph：${act.beat.sceneRef}`,
                );
              }
              actions.push(act);
              if (act.type === 'add_promise') affectedPromiseIds.push(act.promise.id);
              else if (act.type === 'add_beat') affectedPromiseIds.push(act.beat.promiseId);
              else if (act.type === 'remove_promise') affectedPromiseIds.push(act.promiseId);
              else affectedPromiseIds.push(act.beatId);
            }
            if (actions.length > 0) {
              workingPromises = applyPromiseActions(workingPromises, actions);
            }
          }
          nextDoc.promise_registry = promiseRegistrySchema.parse(workingPromises);
          bumpFieldMetaVersion(nextDoc, 'promise_registry', nowIso);
          staleFields = markStaleFields(staleFields, 'promise_registry');
          const uniqProm = [...new Set(affectedPromiseIds)];
          if (uniqProm.length > 0) {
            appliedDomains.push({
              domain: 'promise_registry',
              summary: `登记/推进 ${uniqProm.length} 条伏笔账本`,
              affectedIds: uniqProm,
              itemCount: uniqProm.length,
            });
            diffSummaries.push(`- **promise_registry**：伏笔账本增改（${uniqProm.join(', ')}）`);
          }
        }
      }

      // 6. chapterBrief (updates creative_brief + matching novel.chapters metadata)
      if (chapterBriefPayloads.length > 0) {
        if (isFieldLocked(nextDoc, 'creative_brief') && lockPolicy === 'skip_locked') {
          skippedLockedItems.push({
            domain: 'chapterBrief',
            itemId: 'creative_brief',
            reason: 'field_locked',
            label: '章节简报与创作备注（chapterBrief）',
          });
        } else {
          const baseBrief =
            nextDoc.creative_brief && typeof nextDoc.creative_brief === 'object'
              ? ({ ...(nextDoc.creative_brief as Record<string, unknown>) } as Record<
                  string,
                  unknown
                >)
              : {};
          const mergedTaboos = new Set<string>(
            Array.isArray(baseBrief.taboos)
              ? baseBrief.taboos.filter((x): x is string => typeof x === 'string')
              : [],
          );
          const mergedConstraints = new Set<string>(
            Array.isArray(baseBrief.userConstraints)
              ? baseBrief.userConstraints.filter((x): x is string => typeof x === 'string')
              : [],
          );
          const briefTargets: string[] = [];

          for (const item of chapterBriefPayloads) {
            const epTag = item.episodeId?.trim() ? `[${item.episodeId.trim()}] ` : '';
            if (item.chapterBriefPatch) {
              const patch: ChapterBrief = chapterBriefSchema.parse(item.chapterBriefPatch);
              if (patch.goal?.trim())
                mergedConstraints.add(`${epTag}章节目标：${patch.goal.trim()}`);
              if (patch.nextHook?.trim())
                mergedConstraints.add(`${epTag}章节钩子：${patch.nextHook.trim()}`);
              if (patch.mustHide?.trim())
                mergedConstraints.add(`${epTag}隐瞒边界：${patch.mustHide.trim()}`);
              if (patch.hintOnly?.trim())
                mergedConstraints.add(`${epTag}仅暗示边界：${patch.hintOnly.trim()}`);
              if (patch.doNotWrite?.trim()) mergedTaboos.add(`${epTag}${patch.doNotWrite.trim()}`);
            }
            if (item.userConstraints) {
              for (const c of item.userConstraints) mergedConstraints.add(c);
            }
            const noteText = item.note?.trim() || item.fallbackMarkdown?.trim() || '';
            if (noteText) mergedConstraints.add(`${epTag}${noteText}`);

            // If target chapterId or episodeId maps to a chapter in novel.chapters, apply brief/summary override
            if (Array.isArray(nextDoc.novel?.chapters) && (item.chapterId || item.episodeId)) {
              const resolvedChId = resolveChapterIdForEpisode(
                Array.isArray(nextDoc.episode_outlines) ? nextDoc.episode_outlines : [],
                nextDoc.novel.chapters,
                item.episodeId?.trim() ?? '',
                item.chapterId?.trim(),
              );
              if (resolvedChId) {
                if (!allowAdult && adultScope.adultChapterIds.has(resolvedChId)) {
                  throw new Error('dual-track-isolated: 全龄/公开轨禁止修改成人受限章节简报');
                }
                const ch = nextDoc.novel.chapters.find(
                  (c: Record<string, unknown>) => c.id === resolvedChId,
                );
                if (ch) {
                  const summaryOverride =
                    item.summary?.trim() ||
                    (item.chapterBriefPatch &&
                    typeof (item.chapterBriefPatch as { goal?: unknown }).goal === 'string'
                      ? String((item.chapterBriefPatch as { goal?: unknown }).goal).trim()
                      : '') ||
                    noteText;
                  if (summaryOverride) {
                    ch.summary = summaryOverride;
                    ch.summary_source = 'ai';
                  }
                  chapterSchema.parse(ch);
                  briefTargets.push(resolvedChId);
                }
              }
            }
            if (item.episodeId?.trim()) briefTargets.push(item.episodeId.trim());
          }

          nextDoc.creative_brief = creativeBriefSchema.parse({
            ...baseBrief,
            rawRequirement:
              typeof baseBrief.rawRequirement === 'string' && baseBrief.rawRequirement.trim()
                ? baseBrief.rawRequirement
                : summary.rootQuestion,
            ...(mergedTaboos.size > 0 ? { taboos: [...mergedTaboos] } : {}),
            userConstraints: [...mergedConstraints],
          });
          bumpFieldMetaVersion(nextDoc, 'creative_brief', nowIso);
          staleFields = markStaleFields(staleFields, 'creative_brief');
          const uniqTargets = [...new Set(briefTargets)];
          appliedDomains.push({
            domain: 'chapterBrief',
            summary: '写入 chapterBrief 与章节简报/备注覆写',
            affectedIds: uniqTargets.length > 0 ? uniqTargets : ['creative_brief'],
            itemCount: Math.max(1, uniqTargets.length),
          });
          diffSummaries.push(
            `- **chapterBrief**：写入创作简报与章节备注（${uniqTargets.join(', ') || 'creative_brief'}）`,
          );
        }
      }

      // 7. setting-md (+ Archival Place 2 indexed report file)
      const settingRelPaths: string[] = [];
      for (const item of settingPayloads) {
        const rawTarget = item.filePath || item.settingId || item.title || `inquiry-${runSlice}`;
        const { absPath, relPath } = safeSettingRelativePath(projectRoot, rawTarget);
        if (!allowAdult) {
          const isRestrictedRel =
            isRestrictedAdultRelativePath(rawTarget) || isRestrictedAdultRelativePath(relPath);
          const existingText = isRestrictedRel ? null : await readTextOrNullAsync(absPath);
          if (
            isRestrictedRel ||
            (existingText !== null && hasRestrictedFrontmatterDocument(existingText))
          ) {
            throw new Error('dual-track-isolated: 全龄/公开轨禁止写入或修改成人受限设定文档');
          }
        }
        const currentMd = await captureSettingOriginal(absPath);
        let nextMd: string;
        if (item.actions && item.actions.length > 0) {
          const acts: SettingMdAction[] = item.actions.map((a) => settingMdActionSchema.parse(a));
          const projected = applySettingMdActions(currentMd ?? '', acts, {
            settingId: path.basename(relPath, '.md'),
          });
          if (!projected.ok) {
            throw new Error(`setting-md(${relPath}) action 失败：${projected.reason}`);
          }
          nextMd = projected.content;
        } else {
          const body = (item.markdown ?? '').trim();
          const title = (item.title ?? summary.title).trim();
          const normalized = normalizeSettingMdContent(
            body.startsWith('#') ? body : `# ${title}\n\n${body}`,
          );
          if (normalized === undefined) {
            throw new Error(`setting-md(${relPath}) 内容为空或不可规范化`);
          }
          nextMd = normalized;
        }
        if (!allowAdult && hasAdultRestrictedTextContent(nextMd)) {
          throw new Error('dual-track-isolated: 全龄/公开轨禁止在设定文档写入成人受限内容');
        }
        pendingSettingWrites.set(relPath, { absPath, relPath, content: nextMd });
        settingRelPaths.push(relPath);
      }
      if (settingRelPaths.length > 0) {
        appliedDomains.push({
          domain: 'setting-md',
          summary: `写入 ${settingRelPaths.length} 份设定 Markdown 档案`,
          affectedIds: settingRelPaths,
          itemCount: settingRelPaths.length,
        });
        diffSummaries.push(`- **setting-md**：更新设定文档（${settingRelPaths.join(', ')}）`);
      }

      // Archival Place 2 file path (settings/inquiry-reports/YYYY-MM-DD-<safeSlug>-<runSlice>.md)
      const reportFileRelPath = buildInquiryReportSettingRelPath(summary.title, runId, appliedAtMs);
      const reportFileAbsPath = path.resolve(projectRoot, reportFileRelPath);
      assertWithinProject(projectRoot, reportFileAbsPath);
      await captureSettingOriginal(reportFileAbsPath);

      // 8. story_decisions (+ Archival Place 3 ADR entry)
      if (!nextDoc.novel || typeof nextDoc.novel !== 'object') {
        nextDoc.novel = { chapters: [], story_decisions: [] };
      }
      let workingDecisions = Array.isArray(nextDoc.novel.story_decisions)
        ? [...nextDoc.novel.story_decisions]
        : [];
      const affectedDecisionIds: string[] = [];

      for (const item of decisionPayloads) {
        const acts: StoryDecisionAction[] = [];
        if (item.actions) {
          for (const rawAct of item.actions) acts.push(storyDecisionActionSchema.parse(rawAct));
        }
        if (item.decisions) {
          for (const rawDec of item.decisions) {
            acts.push(storyDecisionActionSchema.parse({ op: 'register', decision: rawDec }));
          }
        }
        if (acts.length > 0) {
          const decRes = applyDecisionActions(workingDecisions, acts, {
            force:
              actor === 'author_ui' &&
              (lockPolicy === 'override_with_audit' || item.force === true),
            nowISO: nowIso,
          });
          if (!decRes.ok) {
            throw new Error(`story_decisions 更新失败：${decRes.error}`);
          }
          workingDecisions = decRes.next;
          for (const a of acts) {
            affectedDecisionIds.push(a.op === 'drop' ? a.id : a.decision.id);
          }
        }
      }

      // Archival Place 3: ALWAYS append an archival ADR entry referencing runId + snapshotId + reportFilePath
      const archivalDecisionId = `inq-report-${runSlice}-${appliedAtMs.toString(36)}-${randomUUID().slice(0, 8)}`;
      const archivalDecisionDraft = storyDecisionDraftSchema.parse({
        id: archivalDecisionId,
        summary: `DeepInquiry 审定批落盘：《${summary.title}》(${appliedDomains.map((d) => d.domain).join(', ') || 'archive'})`,
        reason: [
          `runId=${runId}`,
          `snapshotId=${snapshotId}`,
          `reportFilePath=${reportFileRelPath}`,
          `appliedDomains=[${appliedDomains.map((d) => `${d.domain}:${d.itemCount}`).join('; ')}]`,
          ...(lockPolicy === 'override_with_audit'
            ? [`lockOverride=${auditOverrideReason || 'leader-audit-override'}`]
            : []),
        ].join(' | '),
        risk:
          skippedLockedItems.length > 0
            ? `已跳过 ${skippedLockedItems.length} 项锁定条目：${skippedLockedItems.map((s) => `${s.domain}:${s.itemId}`).join(', ')}`
            : '已通过全量 Schema 校验与字节级快照回滚保护。',
        status: 'decided',
        source: 'workbench',
        landingState: `已原子落盘 · 快照 ${snapshotId}`,
      });
      const archivalDecRes = applyDecisionActions(
        workingDecisions,
        [{ op: 'register', decision: archivalDecisionDraft }],
        { force: false, nowISO: nowIso },
      );
      if (!archivalDecRes.ok) {
        throw new Error(`story_decisions 归档条目登记失败：${archivalDecRes.error}`);
      }
      workingDecisions = archivalDecRes.next;
      affectedDecisionIds.push(archivalDecisionId);
      nextDoc.novel.story_decisions = workingDecisions;

      appliedDomains.push({
        domain: 'story_decisions',
        summary: `登记 ${affectedDecisionIds.length} 条正式创作决议（含批落盘归档 ADR）`,
        affectedIds: affectedDecisionIds,
        itemCount: affectedDecisionIds.length,
      });
      diffSummaries.push(
        `- **story_decisions**：登记创作决议与落盘台账（${affectedDecisionIds.join(', ')}）`,
      );

      if (skippedUnsupportedCandidates.length > 0) {
        diffSummaries.push(
          `- **skipped（未直落候选）**：${skippedUnsupportedCandidates
            .map((s) => `${s.candidateId}(${s.targetKind}): ${s.reason}`)
            .join('；')}`,
        );
      }

      // Persist downstream stale flags in field_metadata BEFORE validating full ProjectDocument
      if (staleFields.length > 0) {
        const existingMeta =
          nextDoc.field_metadata && typeof nextDoc.field_metadata === 'object'
            ? ({ ...(nextDoc.field_metadata as Record<string, unknown>) } as Record<
                string,
                unknown
              >)
            : {};
        for (const fieldKey of staleFields) {
          const prev =
            existingMeta[fieldKey] && typeof existingMeta[fieldKey] === 'object'
              ? (existingMeta[fieldKey] as Record<string, unknown>)
              : {};
          existingMeta[fieldKey] = {
            version:
              typeof prev.version === 'number' && Number.isFinite(prev.version) ? prev.version : 0,
            source:
              prev.source === 'user' ||
              prev.source === 'agent' ||
              prev.source === 'imported' ||
              prev.source === 'sync'
                ? prev.source
                : 'agent',
            locked: prev.locked === true,
            ...prev,
            stale: true,
          };
        }
        nextDoc.field_metadata = existingMeta;
      }

      // Update project meta version & validate full ProjectDocument BEFORE any disk write
      nextDoc.meta = {
        ...nextDoc.meta,
        version: typeof nextDoc.meta?.version === 'number' ? nextDoc.meta.version + 1 : 1,
        updated_at: nowIso,
      };
      const validatedDoc = requireProjectDocumentLenient(nextDoc, 'deepInquiryApply');

      const executionReport: LandingExecutionReport = {
        runId,
        appliedAtMs,
        snapshotId,
        lockPolicy,
        appliedDomains,
        diffSummaryMarkdown: diffSummaries.join('\n'),
        skippedLockedItems,
        reportFilePath: reportFileRelPath,
        storyDecisionId: archivalDecisionId,
        errors: skippedUnsupportedCandidates.map(
          (s) => `skipped:${s.candidateId}(${s.targetKind}): ${s.reason}`,
        ),
      };
      const indexedReportMarkdown = formatLandingExecutionReportMarkdown(summary, executionReport);
      pendingSettingWrites.set(reportFileRelPath, {
        absPath: reportFileAbsPath,
        relPath: reportFileRelPath,
        content: indexedReportMarkdown,
      });

      // ── Pre-Apply Git Safety Anchor (best-effort, non-fatal) ──
      await createMilestoneCheckpoint({
        projectPath: projectRoot,
        category: 'safety-anchor',
        label: `深度推演「${summary.title}」应用前`,
        runId,
      });

      // ── Commit Phase with Full Byte-Level Rollback on Any Throw ──
      let landingReportArtifactAbsPath: string | null = null;
      let landingReportHadPriorBytes = false;
      let landingReportPriorBytes: Buffer | null = null;
      let sqliteUpdated = false;

      try {
        for (const item of pendingSettingWrites.values()) {
          await ensureDirAsync(path.dirname(item.absPath));
          registerSelfWrite(item.absPath);
          await atomicWriteFileAsync(item.absPath, item.content);
        }

        if (beforeProjectSaveFaultHookForTest) {
          beforeProjectSaveFaultHookForTest();
        }

        saveProject(projectRoot, validatedDoc);

        // Archival Place 1: in-situ DeepInquiry run report in SQLite + LANDING_REPORT.md
        const existingLandingArtifact = path.join(
          projectRoot,
          summary.artifactDirRelPath,
          'LANDING_REPORT.md',
        );
        landingReportArtifactAbsPath = existingLandingArtifact;
        const priorBuf = await readBufferOrNullAsync(existingLandingArtifact);
        if (priorBuf !== null) {
          landingReportHadPriorBytes = true;
          landingReportPriorBytes = priorBuf;
        }
        store.updateRun(runId, { landingExecutionReport: executionReport });
        sqliteUpdated = true;
        projectLandingExecutionReportArtifacts(summary, executionReport);
      } catch (commitErr) {
        // Restore project.yaml exact original bytes
        try {
          await atomicWriteFileAsync(projectYamlPath, originalProjectBytes);
          invalidateParsedProjectDocumentCache(projectRoot);
        } catch {
          // Best-effort secondary guard during rollback.
        }
        // Restore or unlink every touched settings/*.md and inquiry report file
        for (const [absPath, origBytes] of preWriteSettingBytes.entries()) {
          try {
            if (origBytes === null) {
              await removeIfExistsAsync(absPath);
            } else {
              await atomicWriteFileAsync(absPath, origBytes);
            }
          } catch {
            // Continue restoring remaining files.
          }
        }
        // Restore or unlink LANDING_REPORT.md & SQLite report
        if (landingReportArtifactAbsPath) {
          try {
            if (landingReportHadPriorBytes && landingReportPriorBytes !== null) {
              await atomicWriteFileAsync(landingReportArtifactAbsPath, landingReportPriorBytes);
            } else if (await existsAsync(landingReportArtifactAbsPath)) {
              await removeIfExistsAsync(landingReportArtifactAbsPath);
            }
          } catch {
            // Ignore cleanup race.
          }
        }
        if (sqliteUpdated) {
          try {
            store.updateRun(runId, { landingExecutionReport: previousLandingReport });
          } catch {
            // Ignore SQLite rollback error.
          }
        }
        throw commitErr;
      }

      // Best-effort index refresh & UI notification (never fails committed write)
      for (const item of pendingSettingWrites.values()) {
        try {
          await reindexSettingMd(projectRoot, item.absPath);
        } catch (idxErr) {
          getLogger().warn(
            { err: idxErr instanceof Error ? idxErr.message : String(idxErr), file: item.relPath },
            'deep_inquiry_apply: settingMd reindex failed (non-fatal)',
          );
        }
        await publishDerivedSourceFileBestEffort(projectRoot, item.relPath).catch(() => undefined);
        try {
          notifyUI({ type: 'file:changed', path: item.relPath, projectPath: projectRoot });
        } catch {
          // non-fatal when running headless without Electron BrowserWindow
        }
      }
      if (
        appliedDomains.some(
          (d) =>
            d.domain === 'asset_cards' ||
            d.domain === 'relationship_graph' ||
            d.domain === 'promise_registry',
        )
      ) {
        try {
          await reindexAssetCards(projectRoot);
        } catch (idxErr) {
          getLogger().warn(
            { err: idxErr instanceof Error ? idxErr.message : String(idxErr) },
            'deep_inquiry_apply: assetCards reindex failed (non-fatal)',
          );
        }
      }
      if (appliedDomains.some((d) => d.domain === 'promise_registry')) {
        try {
          const projectId = resolveAuthoritativeProjectId(projectRoot);
          reindexForeshadowRegistry(validatedDoc.promise_registry, projectId, {
            projectDir: projectRoot,
            projectDoc: validatedDoc,
          });
        } catch (idxErr) {
          getLogger().warn(
            { err: idxErr instanceof Error ? idxErr.message : String(idxErr) },
            'deep_inquiry_apply: foreshadow reindex failed (non-fatal)',
          );
        }
      }
      try {
        scheduleBestEffortSdkNwmPostWriteRefresh({
          projectPath: projectRoot,
          reason: 'deep_inquiry_apply',
        });
      } catch {
        // non-fatal best-effort refresh
      }

      // ── Post-Apply Semantic Milestone Checkpoint (best-effort, non-fatal) ──
      await createMilestoneCheckpoint({
        projectPath: projectRoot,
        category: 'deep-inquiry',
        label: `应用深度推演「${summary.title}」（更新 ${appliedDomains.length} 个设定域）`,
        runId,
      });

      return { ok: true, runId, report: executionReport };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, runId, error: message };
    }
  });
}

export const deepInquiryApplyHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  const result = await executeDeepInquiryDirectApply({
    projectDir,
    params,
    actor: 'agent_tool',
    ...(readContext !== undefined ? { readContext } : {}),
  });
  if (!result.ok || !result.report) {
    return {
      title: `deep_inquiry_apply: ${result.runId} (failed)`,
      output: `原子批落盘失败（已保证未留半写入脏状态）：${result.error ?? 'unknown error'}`,
      metadata: { ok: false, runId: result.runId, error: result.error },
    };
  }
  rebindRunOwnerIfCrossSession(projectDir, result.report.runId, sessionId);
  const r = result.report;
  return {
    title: `deep_inquiry_apply: ${r.runId} (${r.appliedDomains.length} domains)`,
    output: [
      `已完成 DeepInquiry v2 高权限单一原子批落盘（runId=${r.runId}）：`,
      `- 快照 ID：${r.snapshotId}`,
      `- 设定档案留档：${r.reportFilePath}`,
      `- 创作决议 ID：${r.storyDecisionId ?? '(none)'}`,
      `- 已落盘域（${r.appliedDomains.length}）：${r.appliedDomains.map((d) => d.domain).join('、')}`,
      ...(r.skippedLockedItems.length > 0
        ? [
            `- 已跳过锁定项（${r.skippedLockedItems.length}）：${r.skippedLockedItems.map((s) => `${s.domain}:${s.itemId}`).join('、')}`,
          ]
        : []),
      '',
      r.diffSummaryMarkdown,
    ].join('\n'),
    metadata: {
      ok: true,
      runId: r.runId,
      report: r,
    },
    ...effectApplied('deep_inquiry_apply'),
  };
};

// ── Wave 18B: Leader 4 Real-Time Bidirectional Command Tool Handlers ──

function failToolResult(
  title: string,
  output: string,
  error: string | undefined,
  extra?: Record<string, unknown>,
) {
  return { title, output, metadata: { ok: false, error, ...(extra ?? {}) } };
}

function guardMutatingInquiryCommand(opts: {
  toolId: string;
  projectDir: string;
  sessionId: string;
  readContext: Parameters<ToolHandler>[0]['readContext'];
  runId: string;
  payload: unknown;
  readonlyMsg: string;
  adultMsg: string;
}): { ok: true; allowAdult: boolean } | { ok: false; result: Awaited<ReturnType<ToolHandler>> } {
  if (isAuthoritativeSessionReadonly(opts.sessionId, opts.projectDir)) {
    return {
      ok: false,
      result: failToolResult(opts.toolId, opts.readonlyMsg, 'readonly-session-forbidden'),
    };
  }
  const allowAdult = resolveCreativeFieldAllowAdult(opts.projectDir, opts.readContext);
  if (
    !allowAdult &&
    (payloadHasAdultOnlyContent(opts.payload) || valueContainsAdultSignal(opts.payload))
  ) {
    return { ok: false, result: failToolResult(opts.toolId, opts.adultMsg, 'dual-track-isolated') };
  }
  const access = assertRunAccessibleForTrack(opts.projectDir, opts.runId, allowAdult);
  if (!access.ok) {
    return {
      ok: false,
      result: failToolResult(
        `${opts.toolId}: ${opts.runId} (not found)`,
        access.error,
        access.error,
      ),
    };
  }
  rebindRunOwnerIfCrossSession(opts.projectDir, opts.runId, opts.sessionId);
  return { ok: true, allowAdult };
}

function assertRunAccessibleForTrack(
  projectDir: string,
  runId: string,
  allowAdult: boolean,
): { ok: true } | { ok: false; error: string } {
  const store = getDeepInquiryStore(path.resolve(projectDir));
  const summary = store.getRunSummary(runId);
  if (!summary) {
    return { ok: false, error: `未找到深度推演运行：${runId}` };
  }
  if (!allowAdult) {
    const adultScope = collectDeepInquiryAdultScope(path.resolve(projectDir));
    if (isDeepInquiryRunAdultRestricted(store, summary, adultScope)) {
      // Zero existence oracle on all-ages track
      return { ok: false, error: `未找到深度推演运行：${runId}` };
    }
  }
  return { ok: true };
}

function refuseNonAuthorPovForCommand(
  toolId: string,
  readContext: Parameters<ToolHandler>[0]['readContext'],
): ReturnType<ToolHandler> | null {
  const effectiveReadContext =
    readContext && readContext.h?.kind !== 'unavailable' ? readContext : undefined;
  if (
    effectiveReadContext &&
    effectiveReadContext.pov?.kind !== undefined &&
    effectiveReadContext.pov.kind !== 'author'
  ) {
    return Promise.resolve({
      title: toolId,
      output: `深度创作指挥工具（${toolId}）仅支持作者视角（author POV），已拒绝非作者视角调用。`,
      metadata: {
        ok: false,
        error: 'author-plan-scope-required',
        reason: 'author-plan-scope-required',
      },
    });
  }
  return null;
}

export const deepInquirySteerHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChain();
  assertNotShowcaseSandboxWrite({ projectDir });
  assertWritableSafePath(projectDir);
  const povRefusal = refuseNonAuthorPovForCommand('deep_inquiry_steer', readContext);
  if (povRefusal) return povRefusal;
  if (isAuthoritativeSessionReadonly(sessionId, projectDir))
    return failToolResult(
      'deep_inquiry_steer',
      '当前会话处于只读模式，禁止向深度推演注入实时方向约束。',
      'readonly-session-forbidden',
    );
  const parsed = deepInquirySteerToolInputSchema.safeParse(params);
  if (!parsed.success)
    return failToolResult(
      'deep_inquiry_steer',
      `deep_inquiry_steer 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      parsed.error.message,
    );
  const guard = guardMutatingInquiryCommand({
    toolId: 'deep_inquiry_steer',
    projectDir,
    sessionId,
    readContext,
    runId: parsed.data.runId,
    payload: parsed.data,
    readonlyMsg: '当前会话处于只读模式，禁止向深度推演注入实时方向约束。',
    adultMsg: '当前处于全龄/公开轨，禁止在推演实时纠偏指令中注入成人受限内容。',
  });
  if (!guard.ok) return guard.result;

  const res = await sendSteerMessageToSister({
    projectPath: projectDir,
    runId: parsed.data.runId,
    ...(parsed.data.targetNodeId ? { targetNodeId: parsed.data.targetNodeId } : {}),
    ...(parsed.data.targetCardId ? { targetCardId: parsed.data.targetCardId } : {}),
    intent: parsed.data.intent,
    message: parsed.data.message,
  });
  if (!res.ok || !res.receipt)
    return failToolResult(
      `deep_inquiry_steer: ${parsed.data.runId} (rejected)`,
      `注入实时方向约束失败：${res.error ?? 'unknown error'}`,
      res.error,
      { errorCode: res.errorCode },
    );
  return {
    title: `deep_inquiry_steer: ${res.receipt.steerId}`,
    output: [
      `已实时注入作者方向约束（steerId=${res.receipt.steerId}，状态=${res.receipt.status}）：`,
      `- 运行：${res.receipt.runId}${res.receipt.targetNodeId ? ` · 节点=${res.receipt.targetNodeId}` : ''}${res.receipt.targetCardId ? ` · 卡片=${res.receipt.targetCardId}` : ''}`,
      `- 意图：${res.receipt.intent}`,
      `- 指令：${res.receipt.message}`,
    ].join('\n'),
    metadata: { ok: true, receipt: res.receipt },
  };
};

export const deepInquiryPlanChangeHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChain();
  assertNotShowcaseSandboxWrite({ projectDir });
  assertWritableSafePath(projectDir);
  const povRefusal = refuseNonAuthorPovForCommand('deep_inquiry_plan_change', readContext);
  if (povRefusal) return povRefusal;
  if (isAuthoritativeSessionReadonly(sessionId, projectDir))
    return failToolResult(
      'deep_inquiry_plan_change',
      '当前会话处于只读模式，禁止修改深度推演活计划或发起专家咨询升格。',
      'readonly-session-forbidden',
    );
  const parsed = deepInquiryPlanChangeToolInputSchema.safeParse(params);
  if (!parsed.success)
    return failToolResult(
      'deep_inquiry_plan_change',
      `deep_inquiry_plan_change 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      parsed.error.message,
    );
  const guard = guardMutatingInquiryCommand({
    toolId: 'deep_inquiry_plan_change',
    projectDir,
    sessionId,
    readContext,
    runId: parsed.data.runId,
    payload: parsed.data,
    readonlyMsg: '当前会话处于只读模式，禁止修改深度推演活计划或发起专家咨询升格。',
    adultMsg: '当前处于全龄/公开轨，禁止在推演计划变更中注入成人受限内容。',
  });
  if (!guard.ok) return guard.result;
  const allowAdult = guard.allowAdult;

  const d = parsed.data;
  const invalidPlan = (op: string, msg: string, err: string) =>
    failToolResult(`deep_inquiry_plan_change: ${op} (invalid)`, msg, err);
  if (d.op === 'consult') {
    assertNotShowcaseSandboxBilling({ projectDir });
    if (!d.cardId || !d.question)
      return invalidPlan(
        'consult',
        'consult 操作必须提供 cardId 与 question。',
        'missing-cardId-or-question',
      );
    const consultRes = await consultCompletedSisterCard({
      projectPath: projectDir,
      runId: d.runId,
      cardId: d.cardId,
      question: d.question,
      allowAdult,
      ...(readContext ? { readContext } : {}),
    });
    if (!consultRes.ok || !consultRes.consultation)
      return failToolResult(
        'deep_inquiry_plan_change: consult (failed)',
        `专家短咨询失败：${consultRes.error ?? 'unknown error'}`,
        consultRes.error,
      );
    let promotedNodeId: string | undefined;
    if (d.promote === true) {
      const promoted = await promoteConsultationToGraphBranch({
        projectPath: projectDir,
        runId: d.runId,
        consultationId: consultRes.consultation.consultationId,
      });
      promotedNodeId = promoted.consultations.find(
        (c) => c.consultationId === consultRes.consultation!.consultationId,
      )?.promotedNodeId;
    }
    const answerText = allowAdult
      ? consultRes.consultation.answerMarkdown
      : stripRestrictedTextBlocks(
          consultRes.consultation.answerMarkdown,
          DEEP_INQUIRY_HANDLER_ADULT_PRUNE,
        );
    const sanitizedConsultation = allowAdult
      ? consultRes.consultation
      : {
          ...consultRes.consultation,
          question: stripRestrictedTextBlocks(
            consultRes.consultation.question,
            DEEP_INQUIRY_HANDLER_ADULT_PRUNE,
          ),
          answerMarkdown: answerText,
        };
    return {
      title: `deep_inquiry_plan_change: consult (${sanitizedConsultation.consultationId})`,
      output: [
        `已完成专家短咨询（consultationId=${sanitizedConsultation.consultationId}）${promotedNodeId ? `，并已升格为正式节点 ${promotedNodeId}` : ''}：`,
        answerText.slice(0, 2400),
      ].join('\n\n'),
      metadata: {
        ok: true,
        consultation: sanitizedConsultation,
        ...(promotedNodeId ? { promotedNodeId } : {}),
      },
    };
  }

  if (d.op === 'promote_consultation') {
    if (!d.consultationId)
      return invalidPlan(
        'promote_consultation',
        'promote_consultation 操作必须提供 consultationId。',
        'missing-consultationId',
      );
    const detail = await promoteConsultationToGraphBranch({
      projectPath: projectDir,
      runId: d.runId,
      consultationId: d.consultationId,
    });
    if (!detail.ok)
      return failToolResult(
        'deep_inquiry_plan_change: promote_consultation (failed)',
        `升格咨询为正式节点失败：${detail.error ?? 'unknown error'}`,
        detail.error,
      );
    const promoted = detail.consultations.find((c) => c.consultationId === d.consultationId);
    return {
      title: 'deep_inquiry_plan_change: promote_consultation',
      output: `已将咨询 ${d.consultationId} 升格为正式推演节点：${promoted?.promotedNodeId ?? '(updated)'}。`,
      metadata: {
        ok: true,
        promotedNodeId: promoted?.promotedNodeId,
        livingGapTree: detail.livingGapTree,
      },
    };
  }

  let opPayload: PlanChangeOp;
  switch (d.op) {
    case 'add_card':
      if (!d.nodeId || !d.question)
        return invalidPlan(
          'add_card',
          'add_card 操作必须提供 nodeId 与 question。',
          'missing-nodeId-or-question',
        );
      opPayload = {
        op: 'add_card',
        nodeId: d.nodeId,
        question: d.question,
        ...(d.title ? { title: d.title } : {}),
        ...(d.sisterId ? { sisterId: d.sisterId } : {}),
        ...(d.sisterPersona ? { sisterPersona: d.sisterPersona } : {}),
      };
      break;
    case 'reassign_card':
      if (!d.cardId)
        return invalidPlan(
          'reassign_card',
          'reassign_card 操作必须提供 cardId。',
          'missing-cardId',
        );
      opPayload = {
        op: 'reassign_card',
        cardId: d.cardId,
        ...(d.question ? { question: d.question } : {}),
        ...(d.sisterId ? { sisterId: d.sisterId } : {}),
        ...(d.sisterPersona ? { sisterPersona: d.sisterPersona } : {}),
      };
      break;
    case 'cancel_card':
      if (!d.cardId)
        return invalidPlan('cancel_card', 'cancel_card 操作必须提供 cardId。', 'missing-cardId');
      opPayload = {
        op: 'cancel_card',
        cardId: d.cardId,
        ...(d.reason ? { reason: d.reason } : {}),
      };
      break;
    case 'add_child_node':
      if (!d.parentNodeIds?.length || !d.title || !d.question)
        return invalidPlan(
          'add_child_node',
          'add_child_node 操作必须提供 parentNodeIds、title 与 question。',
          'missing-child-node-fields',
        );
      opPayload = {
        op: 'add_child_node',
        parentNodeIds: d.parentNodeIds,
        title: d.title,
        question: d.question,
        ...(d.nodeKind ? { nodeKind: d.nodeKind } : {}),
        ...(d.pathKey ? { pathKey: d.pathKey } : {}),
        ...(d.anchorRef ? { anchorRef: d.anchorRef } : {}),
        ...(d.userInstructions ? { userInstructions: d.userInstructions } : {}),
      };
      break;
    case 'prune_branch':
      if (!d.nodeId)
        return invalidPlan('prune_branch', 'prune_branch 操作必须提供 nodeId。', 'missing-nodeId');
      opPayload = {
        op: 'prune_branch',
        nodeId: d.nodeId,
        ...(d.reason ? { reason: d.reason } : {}),
        ...(d.recordAsRejected !== undefined ? { recordAsRejected: d.recordAsRejected } : {}),
        ...(d.authorConstraint ? { authorConstraint: d.authorConstraint } : {}),
      };
      break;
  }

  const res = await applyInquiryPlanChange({
    projectPath: projectDir,
    runId: d.runId,
    op: opPayload,
  });
  if (!res.ok)
    return failToolResult(
      `deep_inquiry_plan_change: ${d.op} (failed)`,
      `活计划变更失败：${res.error ?? 'unknown error'}`,
      res.error,
    );
  return {
    title: `deep_inquiry_plan_change: ${d.op}`,
    output: [
      `已执行活计划变更（op=${d.op}，runId=${d.runId}）：`,
      ...(res.affectedCardId ? [`- 影响卡片：${res.affectedCardId}`] : []),
      ...(res.affectedNodeId ? [`- 影响节点：${res.affectedNodeId}`] : []),
      ...(res.prunedNodeIds?.length
        ? [`- 已剪枝节点（${res.prunedNodeIds.length}）：${res.prunedNodeIds.join(', ')}`]
        : []),
    ].join('\n'),
    metadata: { ...res, ok: true },
  };
};

export const deepInquiryDecideHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChain();
  assertNotShowcaseSandboxWrite({ projectDir });
  assertNotShowcaseSandboxBilling({ projectDir });
  assertWritableSafePath(projectDir);
  const povRefusal = refuseNonAuthorPovForCommand('deep_inquiry_decide', readContext);
  if (povRefusal) return povRefusal;
  const readonlyMsg = '当前会话处于只读模式，禁止落盘作者权威裁决。';
  if (isAuthoritativeSessionReadonly(sessionId, projectDir))
    return failToolResult('deep_inquiry_decide', readonlyMsg, 'readonly-session-forbidden');
  const parsed = deepInquiryDecideToolInputSchema.safeParse(params);
  if (!parsed.success)
    return failToolResult(
      'deep_inquiry_decide',
      `deep_inquiry_decide 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      parsed.error.message,
    );
  const guard = guardMutatingInquiryCommand({
    toolId: 'deep_inquiry_decide',
    projectDir,
    sessionId,
    readContext,
    runId: parsed.data.runId,
    payload: parsed.data,
    readonlyMsg,
    adultMsg: '当前处于全龄/公开轨，禁止在作者裁决中注入成人受限内容。',
  });
  if (!guard.ok) return guard.result;
  const res = await submitLeaderDecision({
    projectPath: projectDir,
    ...parsed.data,
    ...(readContext !== undefined ? { readContext } : {}),
  });
  if (!res.ok)
    return {
      title: `deep_inquiry_decide: ${parsed.data.action} (failed)`,
      output: `落盘权威裁决失败：${res.error ?? 'unknown error'}`,
      metadata: { ok: false, error: res.error },
    };
  return {
    title: `deep_inquiry_decide: ${parsed.data.action}`,
    output: [
      `已按作者意志落盘最高权威 canonical ruling（action=${parsed.data.action}，runId=${parsed.data.runId}）：`,
      ...(parsed.data.nodeId ? [`- 目标节点：${parsed.data.nodeId}`] : []),
      ...(parsed.data.pathKey ? [`- 目标路径：${parsed.data.pathKey}`] : []),
      ...(res.cascadedNodeIds?.length
        ? [`- 自动级联下游节点（${res.cascadedNodeIds.length}）：${res.cascadedNodeIds.join(', ')}`]
        : []),
      ...(res.detail?.livingGapTree ? ['', res.detail.livingGapTree.compactMarkdown] : []),
    ].join('\n'),
    metadata: {
      ok: true,
      cascadedNodeIds: res.cascadedNodeIds ?? [],
      livingGapTree: res.detail?.livingGapTree,
      runStatus: res.detail?.run?.status,
    },
  };
};

export const deepInquiryControlHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChain();
  const parsed = deepInquiryControlToolInputSchema.safeParse(params);
  if (!parsed.success) {
    return {
      title: 'deep_inquiry_control',
      output: `deep_inquiry_control 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      metadata: { ok: false, error: parsed.error.message },
    };
  }
  const d = parsed.data;

  // Pure read-only branch: `living_tree_snapshot` (zero DB creation, dual-track & POV guarded)
  if (d.action === 'living_tree_snapshot') {
    const effectiveReadContext =
      readContext && readContext.h?.kind !== 'unavailable' ? readContext : undefined;
    if (
      effectiveReadContext &&
      effectiveReadContext.pov?.kind !== undefined &&
      effectiveReadContext.pov.kind !== 'author'
    ) {
      return {
        title: 'deep_inquiry_control: living_tree_snapshot',
        output: '活体缺口树仅支持作者视角（author POV）读取。',
        metadata: { ok: false, reason: 'author-plan-scope-required' },
      };
    }
    const snap = getLivingGapTreeSnapshot({
      projectPath: projectDir,
      runId: d.runId,
      readContext: effectiveReadContext,
    });
    if (!snap) {
      return {
        title: `deep_inquiry_control: ${d.runId} (not found)`,
        output: `未找到推演运行的活体缺口树：${d.runId}`,
        metadata: { ok: false, error: `未找到推演运行：${d.runId}` },
      };
    }
    return {
      title: `deep_inquiry_control: living_tree_snapshot (${d.runId})`,
      output: snap.compactMarkdown,
      metadata: { ok: true, livingGapTree: snap },
    };
  }

  // All other control actions mutate run state -> enforce sandbox, billing, writable path, POV, readonly & dual-track guards!
  assertNotShowcaseSandboxWrite({ projectDir });
  if (d.action === 'resume' || d.action === 'limits' || d.action === 'update-budget') {
    assertNotShowcaseSandboxBilling({ projectDir });
  }
  assertWritableSafePath(projectDir);
  const povRefusal = refuseNonAuthorPovForCommand('deep_inquiry_control', readContext);
  if (povRefusal) return povRefusal;
  const guard = guardMutatingInquiryCommand({
    toolId: `deep_inquiry_control: ${d.action}`,
    projectDir,
    sessionId,
    readContext,
    runId: d.runId,
    payload: d,
    readonlyMsg: '当前会话处于只读模式，禁止修改深度推演运行状态或限额。',
    adultMsg: '当前处于全龄/公开轨，禁止在控制参数中注入成人受限内容。',
  });
  if (!guard.ok) return guard.result;

  const mappedAction = d.action === 'limits' ? 'update-limits' : d.action;
  const mergedLimitsPatch: RuntimeLimitsPatch = {
    ...(d.limits ?? {}),
    ...(d.limitsPatch ?? {}),
    ...(d.maxDepth !== undefined ? { maxDepth: d.maxDepth } : {}),
    ...(d.maxNodes !== undefined ? { maxNodes: d.maxNodes } : {}),
    ...(d.cardsPerNode !== undefined ? { cardsPerNode: d.cardsPerNode } : {}),
    ...(d.maxFollowups !== undefined ? { maxFollowups: d.maxFollowups } : {}),
    ...(d.maxRevisions !== undefined ? { maxRevisions: d.maxRevisions } : {}),
    ...(d.parallelNodes !== undefined ? { parallelNodes: d.parallelNodes } : {}),
    ...(d.sisterParallel !== undefined ? { sisterParallel: d.sisterParallel } : {}),
    ...(d.executionMode !== undefined ? { executionMode: d.executionMode } : {}),
  };

  const res = await controlInquiryRun({
    projectPath: projectDir,
    runId: d.runId,
    action: mappedAction,
    ...(d.nodeId ? { nodeId: d.nodeId } : {}),
    ...(d.unlimitedCeiling !== undefined ? { unlimitedCeiling: d.unlimitedCeiling } : {}),
    ...(d.softCeilingTokens !== undefined ? { softCeilingTokens: d.softCeilingTokens } : {}),
    ...(d.addTokensDelta !== undefined ? { addTokensDelta: d.addTokensDelta } : {}),
    ...(d.settleAfterCurrentRound !== undefined
      ? { settleAfterCurrentRound: d.settleAfterCurrentRound }
      : {}),
    ...(Object.keys(mergedLimitsPatch).length > 0 ? { limitsPatch: mergedLimitsPatch } : {}),
    ...(d.userInstructions ? { userInstructions: d.userInstructions } : {}),
  });
  if (!res.ok) {
    return {
      title: `deep_inquiry_control: ${d.action} (failed)`,
      output: `推演控制操作失败（${d.action}）：${res.error ?? 'unknown error'}`,
      metadata: { ok: false, error: res.error },
    };
  }
  const snap = getLivingGapTreeSnapshot({ projectPath: projectDir, runId: d.runId, readContext });
  return {
    title: `deep_inquiry_control: ${d.action} (${d.runId})`,
    output: [
      `已执行推演控制操作（action=${d.action}，runId=${d.runId}，当前状态=${res.run?.status ?? 'updated'}）。`,
      ...(snap ? ['', snap.compactMarkdown] : []),
    ].join('\n'),
    metadata: { ok: true, run: res.run, ...(snap ? { livingGapTree: snap } : {}) },
  };
};

// ── Wave 20B: Leader Shadow Branch Merge & Discard Tool Handlers ──

const deepInquiryMergeToolHandlerInputSchema = z.object({
  runId: z.string().trim().min(1),
  selection: branchMergeSelectionSchema.optional(),
  requireCleanDirectMerge: z.boolean().optional(),
  commitMessage: z.string().max(400).optional(),
  deleteBranchAfter: z.boolean().optional(),
});

const deepInquiryDiscardBranchHandlerInputSchema = z.object({
  runId: z.string().trim().min(1),
});

function assertPersistedRunAccessibleIfDbExists(
  projectDir: string,
  runId: string,
  allowAdult: boolean,
): { ok: true } | { ok: false; error: string } {
  const resolved = path.resolve(projectDir);
  if (!isDeepInquiryStoreOpen(resolved) && !hasInquiryDbOnDisk(resolved)) {
    return { ok: true };
  }
  const store = getDeepInquiryStore(resolved);
  const summary = store.getRunSummary(runId);
  if (!summary) return { ok: true };
  if (!allowAdult) {
    const adultScope = collectDeepInquiryAdultScope(resolved);
    if (isDeepInquiryRunAdultRestricted(store, summary, adultScope)) {
      return { ok: false, error: `未找到深度推演运行：${runId}` };
    }
  }
  return { ok: true };
}

function emitRunUpdatedBestEffort(projectDir: string, runId: string): void {
  try {
    emitDeepInquiryEvent({ projectPath: path.resolve(projectDir), runId, kind: 'run-updated' });
  } catch {
    /* headless test environments */
  }
}

export const handleDeepInquiryMerge: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChain();
  assertNotShowcaseSandboxWrite({ projectDir });
  assertWritableSafePath(projectDir);
  const povRefusal = refuseNonAuthorPovForCommand('deep_inquiry_merge', readContext);
  if (povRefusal) return povRefusal;
  if (isAuthoritativeSessionReadonly(sessionId, projectDir)) {
    return failToolResult(
      'deep_inquiry_merge',
      '当前会话处于只读模式，禁止将深度推演影子分支合并到正式项目。',
      'readonly-session-forbidden',
    );
  }
  const parsed = deepInquiryMergeToolHandlerInputSchema.safeParse(params);
  if (!parsed.success) {
    return failToolResult(
      'deep_inquiry_merge',
      `deep_inquiry_merge 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      parsed.error.message,
    );
  }
  const ratingDecision = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
  if (
    !ratingDecision.allowAdult &&
    (payloadHasAdultOnlyContent(parsed.data) || hasBranchAdultRestrictedValue(parsed.data))
  ) {
    return failToolResult(
      `deep_inquiry_merge: ${parsed.data.runId} (blocked)`,
      '当前处于全龄/公开轨，禁止在分支合并入参中注入成人受限内容。',
      'dual-track-isolated',
      { reason: 'dual_track_adult_rejected' },
    );
  }
  const access = assertPersistedRunAccessibleIfDbExists(
    projectDir,
    parsed.data.runId,
    ratingDecision.allowAdult,
  );
  if (!access.ok)
    return failToolResult(
      `deep_inquiry_merge: ${parsed.data.runId} (not found)`,
      access.error,
      access.error,
    );
  rebindRunOwnerIfCrossSession(projectDir, parsed.data.runId, sessionId);

  try {
    const res = await executeDeepInquiryBranchMerge({
      mainProjectPath: projectDir,
      runId: parsed.data.runId,
      effectiveRatingTrack: ratingDecision.track,
      ...(parsed.data.selection ? { selection: parsed.data.selection } : {}),
      ...(parsed.data.requireCleanDirectMerge !== undefined
        ? { requireCleanDirectMerge: parsed.data.requireCleanDirectMerge }
        : {}),
      ...(parsed.data.commitMessage ? { commitMessage: parsed.data.commitMessage } : {}),
      ...(parsed.data.deleteBranchAfter !== undefined
        ? { deleteBranchAfter: parsed.data.deleteBranchAfter }
        : {}),
    });

    const mergeAdultBlocked = () =>
      failToolResult(
        `deep_inquiry_merge: ${parsed.data.runId} (blocked)`,
        '当前处于全龄/公开轨，已拒绝合并或暴露包含成人/受限内容的分支差异。',
        'dual-track-isolated',
        { runId: parsed.data.runId, reason: 'dual_track_adult_rejected' },
      );
    if (!ratingDecision.allowAdult && res.reason === 'dual_track_adult_rejected') {
      return mergeAdultBlocked();
    }
    let safeRes = res;
    if (
      !ratingDecision.allowAdult &&
      res.report &&
      (payloadHasAdultOnlyContent(res.report) || hasAdultRestrictedBranchReportContent(res.report))
    ) {
      if (!res.ok) return mergeAdultBlocked();
      safeRes = { ...res, report: redactBranchReportForDualTrack(res.report) };
    }

    if (!safeRes.ok) {
      const conflictLines = safeRes.report.conflicts.map((c) =>
        formatConflictLineWithWindow(c, '-'),
      );
      const reasonText =
        safeRes.reason === 'unresolved_conflicts' || safeRes.reason === 'not_clean_for_direct_merge'
          ? `分支 ${safeRes.report.branchName} 存在 ${safeRes.report.conflicts.length} 项未解决冲突（含锁定字段冲突 ${safeRes.report.lockedConflictCount} 项），已安全中止合并（零写入主项目）。请向作者清晰呈现冲突方案并在确认后传入 selection.resolutions（覆盖锁定字段需 allowLockedOverride=true）。`
          : `深度推演分支合并未完成（reason=${safeRes.reason ?? 'unknown'}）：${safeRes.error ?? '请检查分支状态'}`;
      return {
        title: `deep_inquiry_merge: ${parsed.data.runId} (${safeRes.reason ?? 'failed'})`,
        output: [
          reasonText,
          ...(conflictLines.length > 0 ? ['', '### 冲突明细', ...conflictLines] : []),
        ].join('\n'),
        metadata: {
          ok: false,
          runId: parsed.data.runId,
          reason: safeRes.reason,
          report: safeRes.report,
          conflicts: safeRes.report.conflicts,
          lockedConflictCount: safeRes.report.lockedConflictCount,
          ...(safeRes.error ? { error: safeRes.error } : {}),
        },
      };
    }

    emitRunUpdatedBestEffort(projectDir, parsed.data.runId);
    const writtenCount = safeRes.writtenPaths?.length ?? 0;
    const deletedCount = safeRes.deletedPaths?.length ?? 0;
    const journalReplayed = safeRes.journalReplay?.appliedOpIds.length ?? 0;
    const globalProposals = safeRes.globalProposalsToSurface ?? [];
    return {
      title: `deep_inquiry_merge: ${parsed.data.runId} (merged)`,
      output: [
        `已成功将深度推演影子分支 ${safeRes.report.branchName} 合并回主项目（runId=${parsed.data.runId}）：`,
        `- 合并提交 OID：${safeRes.mergeCommitOid ?? '(none)'}`,
        `- 合并前安全快照 OID：${safeRes.preMergeSnapshotOid ?? '(none)'}`,
        `- 写入文件（${writtenCount}）：${writtenCount > 0 ? safeRes.writtenPaths!.join('、') : '（无）'}`,
        ...(deletedCount > 0
          ? [`- 删除文件（${deletedCount}）：${safeRes.deletedPaths!.join('、')}`]
          : []),
        ...(journalReplayed > 0 ? [`- 已幂等重放派生日志：${journalReplayed} 条`] : []),
        ...(globalProposals.length > 0
          ? [
              `- 待作者确认的跨书全局建议（${globalProposals.length} 条，未自动写入全局库）：`,
              ...globalProposals.map((p) => `  · [${p.opId}] ${p.summary}: ${p.content}`),
            ]
          : []),
      ].join('\n'),
      metadata: { ...safeRes, ok: true, runId: parsed.data.runId },
      ...effectApplied('deep_inquiry_merge'),
    };
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err)) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    return failToolResult(
      `deep_inquiry_merge: ${parsed.data.runId} (error)`,
      `合并深度推演分支失败：${msg}`,
      msg,
      { runId: parsed.data.runId },
    );
  }
};

export const handleDeepInquiryDiscardBranch: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChain();
  assertNotShowcaseSandboxWrite({ projectDir });
  assertWritableSafePath(projectDir);
  const povRefusal = refuseNonAuthorPovForCommand('deep_inquiry_discard_branch', readContext);
  if (povRefusal) return povRefusal;
  if (isAuthoritativeSessionReadonly(sessionId, projectDir)) {
    return failToolResult(
      'deep_inquiry_discard_branch',
      '当前会话处于只读模式，禁止丢弃深度推演影子分支。',
      'readonly-session-forbidden',
    );
  }
  const parsed = deepInquiryDiscardBranchHandlerInputSchema.safeParse(params);
  if (!parsed.success) {
    return failToolResult(
      'deep_inquiry_discard_branch',
      `deep_inquiry_discard_branch 参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      parsed.error.message,
    );
  }
  const allowAdult = resolveCreativeFieldAllowAdult(projectDir, readContext);
  const access = assertPersistedRunAccessibleIfDbExists(projectDir, parsed.data.runId, allowAdult);
  if (!access.ok)
    return failToolResult(
      `deep_inquiry_discard_branch: ${parsed.data.runId} (not found)`,
      access.error,
      access.error,
    );
  rebindRunOwnerIfCrossSession(projectDir, parsed.data.runId, sessionId);
  try {
    const res = await discardDeepInquiryBranch({
      mainProjectPath: projectDir,
      runId: parsed.data.runId,
    });
    emitRunUpdatedBestEffort(projectDir, parsed.data.runId);
    return {
      title: `deep_inquiry_discard_branch: ${parsed.data.runId}`,
      output: `已丢弃深度推演影子分支 ${res.branchName} 并清理隔离工作区（runId=${parsed.data.runId}，refDeleted=${res.refDeleted}），主项目未受任何影响。`,
      metadata: {
        ok: res.ok,
        runId: parsed.data.runId,
        branchName: res.branchName,
        refDeleted: res.refDeleted,
      },
      ...(res.ok ? effectApplied('deep_inquiry_discard_branch') : {}),
    };
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err)) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    return failToolResult(
      `deep_inquiry_discard_branch: ${parsed.data.runId} (error)`,
      `丢弃深度推演分支失败：${msg}`,
      msg,
      { runId: parsed.data.runId },
    );
  }
};
