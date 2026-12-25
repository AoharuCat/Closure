import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  closeProjectSqliteDatabase,
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  foldPathForDenyOrKey,
  resolveDeepInquiryRuntimeLimits,
  type AuthorRulingInput,
  type ContradictionCategory,
  type ContradictionDisposition,
  type DeepInquiryBranchMetadata,
  type DeepInquiryBudgetInput,
  type DeepInquiryCreateInput,
  type DeepInquiryRoleModels,
  type DeepInquiryRunSummary,
  type DeepInquiryRuntimeLimits,
  type DeepInquiryWorkspaceMode,
  type DeepReadingSessionSummary,
  type DeepReadingTurnView,
  type EffectiveRatingTrack,
  type InquiryAnchorRef,
  type InquiryCanonicalRuling,
  type InquiryConsultationView,
  type InquiryContradictionView,
  type InquiryDagNodeKind,
  type InquiryDivergenceOptionView,
  type InquiryEdgeKind,
  type InquiryEdgeView,
  type InquiryGenrePreset,
  type InquiryNodeKind,
  type InquiryNodeLifecycleState,
  type InquiryNodeView,
  type InquiryPathEntry,
  type InquiryPathKind,
  type InquiryPathStatus,
  type InquiryPendingAuthorPrompt,
  type InquiryPhase,
  type InquiryRunStatus,
  type InquiryScalePreset,
  type InquirySisterCardView,
  type InquirySourceCitationView,
  type InquirySteerReceiptView,
  type LandingExecutionReport,
  type LivingGapTreeSnapshot,
  type ModelRetryStatusEvent,
  type PlanChangeOp,
  type ReadingDagDerivesKind,
  type ReadingDagEdge,
  type ReadingDagTurn,
  type ReadingActionKind,
  type RuntimeLimitsPatch,
  type SteerDeliveryStatus,
  type SteerIntentKind,
  type WorldbuildingCoverageScores,
} from '@closure/shared-contracts';
import { buildLivingGapTreeSnapshotFromData, normalizeInquiryPathKey } from './livingGapTree';
import {
  countActiveBranchRuns as countActiveBranchRunsInDb,
  ensureInquiryRunsV22BranchColumns,
  extractBranchMetadataFromRunRow,
  findRunByBranchName as findRunByBranchNameInDb,
  listActiveBranchRunRecords,
  readRunBranchMetadata,
  serializeBranchMetadataForInsert,
  updateRunBranchMetadata as updateRunBranchMetadataInDb,
  type ActiveBranchRunRecord,
  type DeepInquiryBranchMetadataPatch,
  type InquiryRunBranchRowSlice,
} from './branchRunStoreHelpers';

export const INQUIRY_DB_USER_VERSION = 22;
export interface StoredInquiryRunConfig {
  readonly scenarioId?: DeepInquiryCreateInput['scenarioId'];
  readonly depth: number;
  readonly sisterParallel: number;
  readonly runtimeLimits?: DeepInquiryRuntimeLimits;
  readonly userInstructions?: string[];
  readonly materialDocIds: string[];
  readonly asOfEpisodeId?: string;
  readonly targetChapterId?: string;
  readonly ratingTrack?: EffectiveRatingTrack;
  readonly povCharacterId?: string;
  readonly characterPair?: { characterA?: string; characterB?: string };
  readonly plotBranches?: { branchA?: string; branchB?: string };
  readonly budget: DeepInquiryBudgetInput;
  readonly roleModels: DeepInquiryRoleModels;
  readonly sourceSessionId?: string;
  readonly settleAfterCurrentRound?: boolean;
  readonly recomputeDownstream?: boolean;
  readonly enableWebResearch?: boolean;
  readonly authorNote?: string;
  readonly selectedOptionIds?: string[];
  readonly workspaceMode?: DeepInquiryWorkspaceMode;
  readonly autoResumeCount?: number;
  readonly lastAutoResumeAtMs?: number;
}
export interface StoredApplyPlanCandidate {
  readonly candidateId: string;
  readonly targetKind:
    | 'setting-md'
    | 'asset-cards'
    | 'creative-field'
    | 'chapter-candidate'
    | 'story-decision'
    | 'author-profile-note'
    | 'overview';
  readonly creativeField?:
    | 'outline'
    | 'outline_v2'
    | 'episode_outlines'
    | 'scene_graph'
    | 'creative_brief'
    | 'promise_registry'
    | 'relationship_graph';
  readonly title: string;
  readonly targetLabel: string;
  readonly summary: string;
  readonly markdownBody: string;
  readonly targetRelPath?: string;
  readonly structuredPayload?: unknown;
  readonly sourceCardIds: string[];
}

interface RunRow extends InquiryRunBranchRowSlice {
  run_id: string;
  project_path: string;
  slug: string;
  mode: 'research' | 'read' | 'card_board';
  title: string;
  root_question: string;
  scenario_id: string | null;
  genre_preset: InquiryGenrePreset;
  scale_preset: InquiryScalePreset;
  status: InquiryRunStatus;
  current_phase: InquiryPhase;
  dual_loop_round: number;
  active_sisters_count: number;
  unread_results: number;
  pending_author_decision_count: number;
  tokens_settled: number;
  unlimited_ceiling: number;
  soft_ceiling_tokens: number | null;
  lease_health: 'healthy' | 'deep-reading' | 'near-ceiling';
  worldbuilding_coverage_json: string | null;
  artifact_dir_rel_path: string;
  config_json: string;
  narrative_report_markdown: string | null;
  audit_report_markdown: string | null;
  apply_plan_json: string | null;
  source_session_id: string | null;
  landing_execution_report_json: string | null;
  archived_at_ms: number | null;
  runtime_limits_json?: string | null;
  user_instructions_json?: string | null;
  rating_track?: EffectiveRatingTrack | null;
  target_chapter_id?: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface NodeRow {
  node_id: string;
  run_id: string;
  kind: InquiryNodeKind;
  depth: number;
  status: InquiryNodeView['status'];
  title: string;
  question: string;
  covered_by_card_ids_json: string;
  coverage_status: InquiryNodeView['coverageStatus'] | null;
  markdown_rel_path: string | null;
  summary_excerpt: string | null;
  error_reason: string | null;
  retry_state_json: string | null;
  lifecycle_state?: InquiryNodeLifecycleState | null;
  node_kind?: InquiryDagNodeKind | null;
  real_depth?: number | null;
  parent_node_ids_json?: string | null;
  blocked_by_node_ids_json?: string | null;
  anchor_ref_json?: string | null;
  user_instructions_json?: string | null;
  pending_author_prompt_json?: string | null;
  canonical_ruling_json?: string | null;
  path_key?: string | null;
  suspended_from_state?: InquiryNodeLifecycleState | null;
  ordinal: number;
  updated_at_ms: number;
}

interface PathRow {
  run_id: string;
  path_key: string;
  topic: string;
  kind: InquiryPathKind;
  status: InquiryPathStatus;
  reason: string | null;
  author_constraint: string | null;
  node_id: string | null;
  created_at: number;
  updated_at: number;
}

interface EdgeRow {
  run_id: string;
  from_node_id: string;
  to_node_id: string;
  edge_kind: InquiryEdgeKind;
}

interface CardRow {
  card_id: string;
  run_id: string;
  node_id: string;
  sister_id: string;
  sister_persona: string;
  question: string;
  status: InquirySisterCardView['status'];
  ally_provider: string | null;
  streaming_text: string | null;
  tool_trace_json: string;
  delivery_rel_path: string | null;
  delivery_sha256: string | null;
  delivery_bytes: number | null;
  summary_excerpt: string | null;
  error_reason: string | null;
  retry_state_json: string | null;
  ordinal: number;
  updated_at_ms: number;
}

interface ContradictionRow {
  contradiction_id: string;
  run_id: string;
  node_id: string;
  category: ContradictionCategory;
  severity: 'high' | 'medium' | 'low';
  title: string;
  claim_a_json: string;
  claim_b_json: string;
  nwm_domain_hint: InquiryContradictionView['nwmDomainHint'] | null;
  recommended_disposition: ContradictionDisposition;
  author_ruling_json: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface ConsultationRow {
  consultation_id: string;
  card_id: string;
  run_id: string;
  question: string;
  answer_markdown: string;
  promoted_node_id: string | null;
  created_at_ms: number;
}

interface SteerRow {
  steer_id: string;
  run_id: string;
  target_card_id: string | null;
  target_node_id: string | null;
  intent: SteerIntentKind;
  message: string;
  status: SteerDeliveryStatus;
  created_at_ms: number;
  updated_at_ms: number;
}

interface SourceRow {
  citation_id: string;
  run_id: string;
  card_id: string | null;
  doc_id: string;
  doc_title: string;
  quote_excerpt: string;
  verify_status: InquirySourceCitationView['verifyStatus'];
  claimed_page: number | null;
  physical_page: number | null;
  printed_page: string | null;
  asset_token: string | null;
  sha256: string | null;
  created_at_ms: number;
}

interface DivergenceRow {
  option_id: string;
  run_id: string;
  title: string;
  summary: string;
  pros_json: string;
  cons_json: string;
  affected_chapters_hint: string | null;
  recommended: number;
  selected: number;
  ordinal: number;
}

interface ReadingSessionRow {
  session_id: string;
  project_path: string;
  slug: string;
  title: string;
  doc_ids_json: string;
  status: DeepReadingSessionSummary['status'];
  current_action: ReadingActionKind | null;
  turn_count: number;
  artifact_dir_rel_path: string;
  focus_prompt: string | null;
  rating_track?: EffectiveRatingTrack | null;
  target_chapter_id?: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface ReadingTurnRow {
  turn_id: string;
  session_id: string;
  action_kind: ReadingActionKind;
  page_range_label: string | null;
  physical_page: number | null;
  printed_page: string | null;
  notes_markdown: string;
  citations_json: string;
  promoted_run_id: string | null;
  parent_turn_ids_json?: string | null;
  lens?: string | null;
  derives_kind?: ReadingDagDerivesKind | null;
  relation_edges_json?: string | null;
  ordinal: number;
  created_at_ms: number;
}

const bootstrappedInquiryConns = new WeakSet<Database.Database>();
const hasInquiryRunsTable = (db: Database.Database): boolean => {
  try {
    return Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inquiry_runs' LIMIT 1",
        )
        .get(),
    );
  } catch {
    return false;
  }
};

export function resolveInquiryDbPath(projectPath: string): string {
  return resolveProjectSqlitePath(projectPath);
}

/** Pure-read check: true iff `.closure/workspace.sqlite` exists and contains `inquiry_runs`. */
export function hasInquiryDbOnDisk(projectPath: string): boolean {
  if (!projectPath?.trim()) return false;
  if (isProjectSqliteDatabaseOpen(projectPath))
    return hasInquiryRunsTable(openProjectSqliteDatabase(projectPath));
  const dbPath = resolveProjectSqlitePath(projectPath);
  if (!existsSync(dbPath)) return false; // sync-fs-allow: sqlite-readonly-presence-probe
  let ro: Database.Database | null = null;
  try {
    ro = openManagedSqliteDatabase(dbPath, {
      readonly: true,
      fileMustExist: true,
      queryOnly: true,
      enforceForeignKeys: false,
      trackForShutdown: false,
    });
    return hasInquiryRunsTable(ro);
  } catch {
    return false;
  } finally {
    try {
      ro?.close();
    } catch {
      /* ignore */
    }
  }
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function dedupeNonEmptyStrings(items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function rowToRunSummary(row: RunRow): DeepInquiryRunSummary {
  const worldbuildingCoverage = safeJsonParse<WorldbuildingCoverageScores | undefined>(
    row.worldbuilding_coverage_json,
    undefined,
  );
  const landingExecutionReport = safeJsonParse<LandingExecutionReport | undefined>(
    row.landing_execution_report_json,
    undefined,
  );
  const runtimeLimits = safeJsonParse<DeepInquiryRuntimeLimits | undefined>(
    row.runtime_limits_json ?? null,
    undefined,
  );
  const userInstructions = safeJsonParse<string[] | undefined>(
    row.user_instructions_json ?? null,
    undefined,
  );
  const sourceSessionId = row.source_session_id?.trim() ? row.source_session_id.trim() : undefined;
  const branchMetadata = extractBranchMetadataFromRunRow(row);
  return {
    runId: row.run_id,
    projectPath: row.project_path,
    slug: row.slug,
    mode: row.mode,
    title: row.title,
    rootQuestion: row.root_question,
    genrePreset: row.genre_preset,
    scalePreset: row.scale_preset,
    status: row.status,
    currentPhase: row.current_phase,
    dualLoopRound: row.dual_loop_round,
    activeSistersCount: row.active_sisters_count,
    unreadResults: row.unread_results,
    pendingAuthorDecisionCount: row.pending_author_decision_count,
    tokensSettled: row.tokens_settled,
    unlimitedCeiling: row.unlimited_ceiling === 1,
    ...(row.soft_ceiling_tokens !== null ? { softCeilingTokens: row.soft_ceiling_tokens } : {}),
    leaseHealth: row.lease_health,
    ...(worldbuildingCoverage !== undefined ? { worldbuildingCoverage } : {}),
    artifactDirRelPath: row.artifact_dir_rel_path,
    ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
    ...(landingExecutionReport !== undefined ? { landingExecutionReport } : {}),
    ...(typeof row.archived_at_ms === 'number' ? { archivedAtMs: row.archived_at_ms } : {}),
    ...(runtimeLimits !== undefined ? { runtimeLimits } : {}),
    ...(Array.isArray(userInstructions) && userInstructions.length > 0 ? { userInstructions } : {}),
    ...(branchMetadata !== undefined ? { branchMetadata } : {}),
    ...(row.rating_track ? { ratingTrack: row.rating_track } : {}),
    ...(row.target_chapter_id ? { targetChapterId: row.target_chapter_id } : {}),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function rowToNodeView(row: NodeRow): InquiryNodeView {
  const retryState = safeJsonParse<ModelRetryStatusEvent | undefined>(
    row.retry_state_json,
    undefined,
  );
  const parentNodeIds = safeJsonParse<string[] | undefined>(
    row.parent_node_ids_json ?? null,
    undefined,
  );
  const blockedByNodeIds = safeJsonParse<string[] | undefined>(
    row.blocked_by_node_ids_json ?? null,
    undefined,
  );
  const anchorRef = safeJsonParse<InquiryAnchorRef | undefined>(
    row.anchor_ref_json ?? null,
    undefined,
  );
  const userInstructions = safeJsonParse<string[] | undefined>(
    row.user_instructions_json ?? null,
    undefined,
  );
  const pendingAuthorPrompt = safeJsonParse<InquiryPendingAuthorPrompt | undefined>(
    row.pending_author_prompt_json ?? null,
    undefined,
  );
  const canonicalRuling = safeJsonParse<InquiryCanonicalRuling | undefined>(
    row.canonical_ruling_json ?? null,
    undefined,
  );
  return {
    nodeId: row.node_id,
    runId: row.run_id,
    kind: row.kind,
    depth: row.depth,
    status: row.status,
    title: row.title,
    question: row.question,
    coveredByCardIds: safeJsonParse<string[]>(row.covered_by_card_ids_json, []),
    ...(row.coverage_status !== null ? { coverageStatus: row.coverage_status } : {}),
    ...(row.markdown_rel_path !== null ? { markdownRelPath: row.markdown_rel_path } : {}),
    ...(row.summary_excerpt !== null ? { summaryExcerpt: row.summary_excerpt } : {}),
    ...(row.error_reason !== null && row.error_reason !== undefined
      ? { errorReason: row.error_reason }
      : {}),
    ...(retryState !== undefined ? { retryState } : {}),
    ...(row.lifecycle_state !== null && row.lifecycle_state !== undefined
      ? { lifecycleState: row.lifecycle_state }
      : {}),
    ...(row.node_kind !== null && row.node_kind !== undefined ? { nodeKind: row.node_kind } : {}),
    ...(typeof row.real_depth === 'number' ? { realDepth: row.real_depth } : {}),
    ...(Array.isArray(parentNodeIds) ? { parentNodeIds } : {}),
    ...(Array.isArray(blockedByNodeIds) ? { blockedByNodeIds } : {}),
    ...(anchorRef !== undefined ? { anchorRef } : {}),
    ...(Array.isArray(userInstructions) ? { userInstructions } : {}),
    ...(pendingAuthorPrompt !== undefined ? { pendingAuthorPrompt } : {}),
    ...(canonicalRuling !== undefined ? { canonicalRuling } : {}),
    ...(row.path_key !== null && row.path_key !== undefined ? { pathKey: row.path_key } : {}),
    updatedAtMs: row.updated_at_ms,
  };
}

function rowToPathEntry(row: PathRow): InquiryPathEntry {
  return {
    runId: row.run_id,
    pathKey: row.path_key,
    topic: row.topic,
    kind: row.kind,
    status: row.status,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.author_constraint !== null ? { authorConstraint: row.author_constraint } : {}),
    ...(row.node_id !== null ? { nodeId: row.node_id } : {}),
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
  };
}

function rowToCardView(row: CardRow): InquirySisterCardView {
  const traces = safeJsonParse<string[]>(row.tool_trace_json, []);
  const retryState = safeJsonParse<ModelRetryStatusEvent | undefined>(
    row.retry_state_json,
    undefined,
  );
  return {
    cardId: row.card_id,
    runId: row.run_id,
    nodeId: row.node_id,
    sisterId: row.sister_id,
    sisterPersona: row.sister_persona,
    question: row.question,
    status: row.status,
    ...(row.ally_provider !== null ? { allyProvider: row.ally_provider } : {}),
    ...(row.streaming_text !== null ? { streamingText: row.streaming_text } : {}),
    ...(traces.length > 0 ? { toolTraceSummary: traces } : {}),
    ...(row.delivery_rel_path !== null ? { deliveryRelPath: row.delivery_rel_path } : {}),
    ...(row.delivery_sha256 !== null ? { deliverySha256: row.delivery_sha256 } : {}),
    ...(row.delivery_bytes !== null ? { deliveryBytes: row.delivery_bytes } : {}),
    ...(row.summary_excerpt !== null ? { summaryExcerpt: row.summary_excerpt } : {}),
    ...(row.error_reason !== null ? { errorReason: row.error_reason } : {}),
    ...(retryState !== undefined ? { retryState } : {}),
    updatedAtMs: row.updated_at_ms,
  };
}

function rowToContradictionView(row: ContradictionRow): InquiryContradictionView {
  const authorRuling = safeJsonParse<InquiryContradictionView['authorRuling']>(
    row.author_ruling_json,
    undefined,
  );
  return {
    contradictionId: row.contradiction_id,
    runId: row.run_id,
    nodeId: row.node_id,
    category: row.category,
    severity: row.severity,
    title: row.title,
    claimA: safeJsonParse<{ text: string; sourceRef?: string }>(row.claim_a_json, { text: '' }),
    claimB: safeJsonParse<{ text: string; sourceRef?: string }>(row.claim_b_json, { text: '' }),
    ...(row.nwm_domain_hint !== null ? { nwmDomainHint: row.nwm_domain_hint } : {}),
    recommendedDisposition: row.recommended_disposition,
    ...(authorRuling !== undefined ? { authorRuling } : {}),
  };
}

function rowToConsultationView(row: ConsultationRow): InquiryConsultationView {
  return {
    consultationId: row.consultation_id,
    cardId: row.card_id,
    runId: row.run_id,
    question: row.question,
    answerMarkdown: row.answer_markdown,
    ...(row.promoted_node_id !== null ? { promotedNodeId: row.promoted_node_id } : {}),
    createdAtMs: row.created_at_ms,
  };
}

function rowToSteerReceipt(row: SteerRow): InquirySteerReceiptView {
  return {
    steerId: row.steer_id,
    runId: row.run_id,
    ...(row.target_card_id !== null ? { targetCardId: row.target_card_id } : {}),
    ...(row.target_node_id !== null ? { targetNodeId: row.target_node_id } : {}),
    intent: row.intent,
    message: row.message,
    status: row.status,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function rowToSourceView(row: SourceRow): InquirySourceCitationView {
  return {
    citationId: row.citation_id,
    docId: row.doc_id,
    docTitle: row.doc_title,
    quoteExcerpt: row.quote_excerpt,
    verifyStatus: row.verify_status,
    ...(row.claimed_page !== null ? { claimedPage: row.claimed_page } : {}),
    ...(row.physical_page !== null ? { physicalPage: row.physical_page } : {}),
    ...(row.printed_page !== null ? { printedPage: row.printed_page } : {}),
    ...(row.asset_token !== null ? { assetToken: row.asset_token } : {}),
    ...(row.sha256 !== null ? { sha256: row.sha256 } : {}),
  };
}

function rowToDivergenceView(row: DivergenceRow): InquiryDivergenceOptionView {
  return {
    optionId: row.option_id,
    title: row.title,
    summary: row.summary,
    pros: safeJsonParse<string[]>(row.pros_json, []),
    cons: safeJsonParse<string[]>(row.cons_json, []),
    ...(row.affected_chapters_hint !== null
      ? { affectedChaptersHint: row.affected_chapters_hint }
      : {}),
    ...(row.recommended === 1 ? { recommended: true } : {}),
  };
}

function rowToReadingSession(row: ReadingSessionRow): DeepReadingSessionSummary {
  return {
    sessionId: row.session_id,
    projectPath: row.project_path,
    slug: row.slug,
    title: row.title,
    docIds: safeJsonParse<string[]>(row.doc_ids_json, []),
    status: row.status,
    ...(row.current_action !== null ? { currentAction: row.current_action } : {}),
    turnCount: row.turn_count,
    artifactDirRelPath: row.artifact_dir_rel_path,
    ...(row.rating_track ? { ratingTrack: row.rating_track } : {}),
    ...(row.target_chapter_id ? { targetChapterId: row.target_chapter_id } : {}),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function rowToReadingTurn(row: ReadingTurnRow): DeepReadingTurnView {
  return {
    turnId: row.turn_id,
    sessionId: row.session_id,
    actionKind: row.action_kind,
    ...(row.page_range_label !== null ? { pageRangeLabel: row.page_range_label } : {}),
    ...(row.physical_page !== null ? { physicalPage: row.physical_page } : {}),
    ...(row.printed_page !== null ? { printedPage: row.printed_page } : {}),
    notesMarkdown: row.notes_markdown,
    citations: safeJsonParse<InquirySourceCitationView[]>(row.citations_json, []),
    ...(row.promoted_run_id !== null ? { promotedRunId: row.promoted_run_id } : {}),
    createdAtMs: row.created_at_ms,
  };
}

function normalizeDerivesKind(raw: unknown): ReadingDagDerivesKind {
  if (
    raw === 'fork' ||
    raw === 'compare' ||
    raw === 'reread' ||
    raw === 'presuppose' ||
    raw === 'linear'
  ) {
    return raw;
  }
  return 'linear';
}

function rowToReadingDagTurn(row: ReadingTurnRow): ReadingDagTurn {
  const base = rowToReadingTurn(row);
  const parentTurnIds = dedupeNonEmptyStrings(
    safeJsonParse<string[]>(row.parent_turn_ids_json, []),
  );
  const relationEdges = safeJsonParse<ReadingDagEdge[]>(row.relation_edges_json, []);
  return {
    ...base,
    parentTurnIds,
    ...(row.lens !== null && row.lens !== undefined && row.lens.trim() ? { lens: row.lens } : {}),
    derivesKind: normalizeDerivesKind(row.derives_kind),
    relationEdges: Array.isArray(relationEdges) ? relationEdges : [],
  };
}

export class DeepInquirySqliteStore {
  readonly projectPath: string;
  readonly dbPath: string;
  private readonly db: Database.Database;
  private readonly readonlyMode: boolean;
  private readonly ownsConnection: boolean;
  private closed = false;

  constructor(
    projectPath: string,
    opts?: { reconcileOrphansOnOpen?: boolean; readonly?: boolean; customDbPath?: string },
  ) {
    this.projectPath = path.resolve(projectPath);
    const customPath = opts?.customDbPath?.trim() ? path.resolve(opts.customDbPath.trim()) : null;
    this.dbPath = customPath ?? resolveInquiryDbPath(this.projectPath);
    this.readonlyMode = opts?.readonly === true;
    if (this.readonlyMode) {
      this.ownsConnection = true;
      this.db = openManagedSqliteDatabase(this.dbPath, {
        readonly: true,
        fileMustExist: true,
        queryOnly: true,
        enforceForeignKeys: false,
        trackForShutdown: false,
      });
      return;
    }
    if (isShowcaseSandboxTarget({ projectDir: this.projectPath })) {
      throw new Error(
        'showcase-sandbox-readonly: deep inquiry sqlite store cannot write in 00000 sandbox',
      );
    }
    if (customPath) {
      mkdirSync(path.dirname(customPath), { recursive: true }); // sync-fs-allow: sqlite-custom-test-db-init
      this.ownsConnection = true;
      this.db = openManagedSqliteDatabase(customPath, { synchronous: 'NORMAL' });
    } else {
      this.ownsConnection = false;
      this.db = openProjectSqliteDatabase(this.projectPath);
    }
    if (!bootstrappedInquiryConns.has(this.db)) {
      this.bootstrap();
      bootstrappedInquiryConns.add(this.db);
    }
    if (opts?.reconcileOrphansOnOpen !== false) this.reconcileOrphanedWork(Date.now());
  }

  private bootstrap(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS inquiry_runs (
        run_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        slug TEXT NOT NULL,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        root_question TEXT NOT NULL,
        scenario_id TEXT,
        genre_preset TEXT NOT NULL,
        scale_preset TEXT NOT NULL,
        status TEXT NOT NULL,
        current_phase TEXT NOT NULL,
        dual_loop_round INTEGER NOT NULL DEFAULT 0,
        active_sisters_count INTEGER NOT NULL DEFAULT 0,
        unread_results INTEGER NOT NULL DEFAULT 0,
        pending_author_decision_count INTEGER NOT NULL DEFAULT 0,
        tokens_settled INTEGER NOT NULL DEFAULT 0,
        unlimited_ceiling INTEGER NOT NULL DEFAULT 1,
        soft_ceiling_tokens INTEGER,
        lease_health TEXT NOT NULL DEFAULT 'healthy',
        worldbuilding_coverage_json TEXT,
        artifact_dir_rel_path TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        narrative_report_markdown TEXT,
        audit_report_markdown TEXT,
        apply_plan_json TEXT,
        source_session_id TEXT,
        landing_execution_report_json TEXT,
        archived_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_runs_updated
        ON inquiry_runs(project_path, updated_at_ms DESC);

      CREATE TABLE IF NOT EXISTS inquiry_nodes (
        node_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        depth INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        question TEXT NOT NULL,
        covered_by_card_ids_json TEXT NOT NULL DEFAULT '[]',
        coverage_status TEXT,
        markdown_rel_path TEXT,
        summary_excerpt TEXT,
        ordinal INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_nodes_run
        ON inquiry_nodes(run_id, ordinal ASC);

      CREATE TABLE IF NOT EXISTS inquiry_edges (
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        from_node_id TEXT NOT NULL,
        to_node_id TEXT NOT NULL,
        edge_kind TEXT NOT NULL,
        PRIMARY KEY (run_id, from_node_id, to_node_id, edge_kind)
      );

      CREATE TABLE IF NOT EXISTS inquiry_cards (
        card_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        sister_id TEXT NOT NULL,
        sister_persona TEXT NOT NULL,
        question TEXT NOT NULL,
        status TEXT NOT NULL,
        ally_provider TEXT,
        streaming_text TEXT,
        tool_trace_json TEXT NOT NULL DEFAULT '[]',
        delivery_rel_path TEXT,
        delivery_sha256 TEXT,
        delivery_bytes INTEGER,
        summary_excerpt TEXT,
        error_reason TEXT,
        ordinal INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_cards_run
        ON inquiry_cards(run_id, ordinal ASC);

      CREATE TABLE IF NOT EXISTS inquiry_contradictions (
        contradiction_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        claim_a_json TEXT NOT NULL,
        claim_b_json TEXT NOT NULL,
        nwm_domain_hint TEXT,
        recommended_disposition TEXT NOT NULL,
        author_ruling_json TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_contradictions_run
        ON inquiry_contradictions(run_id, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS inquiry_consultations (
        consultation_id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES inquiry_cards(card_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        answer_markdown TEXT NOT NULL,
        promoted_node_id TEXT,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_consultations_run
        ON inquiry_consultations(run_id, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS inquiry_steers (
        steer_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        target_card_id TEXT,
        target_node_id TEXT,
        intent TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_steers_run
        ON inquiry_steers(run_id, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS inquiry_sources (
        citation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        card_id TEXT,
        doc_id TEXT NOT NULL,
        doc_title TEXT NOT NULL,
        quote_excerpt TEXT NOT NULL,
        verify_status TEXT NOT NULL,
        claimed_page INTEGER,
        physical_page INTEGER,
        printed_page TEXT,
        asset_token TEXT,
        sha256 TEXT,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_sources_run
        ON inquiry_sources(run_id, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS inquiry_divergence_options (
        option_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        pros_json TEXT NOT NULL,
        cons_json TEXT NOT NULL,
        affected_chapters_hint TEXT,
        recommended INTEGER NOT NULL DEFAULT 0,
        selected INTEGER NOT NULL DEFAULT 0,
        ordinal INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_divergence_run
        ON inquiry_divergence_options(run_id, ordinal ASC);

      CREATE TABLE IF NOT EXISTS reading_sessions (
        session_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        doc_ids_json TEXT NOT NULL,
        status TEXT NOT NULL,
        current_action TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        artifact_dir_rel_path TEXT NOT NULL,
        focus_prompt TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reading_sessions_updated
        ON reading_sessions(project_path, updated_at_ms DESC);

      CREATE TABLE IF NOT EXISTS reading_turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES reading_sessions(session_id) ON DELETE CASCADE,
        action_kind TEXT NOT NULL,
        page_range_label TEXT,
        physical_page INTEGER,
        printed_page TEXT,
        notes_markdown TEXT NOT NULL,
        citations_json TEXT NOT NULL DEFAULT '[]',
        promoted_run_id TEXT,
        ordinal INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reading_turns_session
        ON reading_turns(session_id, ordinal ASC);

      CREATE TABLE IF NOT EXISTS inquiry_paths (
        run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE,
        path_key TEXT NOT NULL,
        topic TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        author_constraint TEXT,
        node_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, path_key)
      );
      CREATE INDEX IF NOT EXISTS idx_inquiry_paths_run_status
        ON inquiry_paths(run_id, status);
    `);
    const addCols = (table: string, defs: ReadonlyArray<[string, string]>) => {
      const existing = new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      for (const [col, ddl] of defs) {
        if (!existing.has(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      }
    };
    addCols('inquiry_runs', [
      ['source_session_id', 'TEXT'],
      ['landing_execution_report_json', 'TEXT'],
      ['archived_at_ms', 'INTEGER'],
      ['runtime_limits_json', 'TEXT'],
      ['user_instructions_json', 'TEXT'],
      ['rating_track', 'TEXT'],
      ['target_chapter_id', 'TEXT'],
    ]);
    addCols('inquiry_nodes', [
      ['error_reason', 'TEXT'],
      ['retry_state_json', 'TEXT'],
      ['lifecycle_state', 'TEXT'],
      ['node_kind', 'TEXT'],
      ['real_depth', 'INTEGER'],
      ['parent_node_ids_json', 'TEXT'],
      ['blocked_by_node_ids_json', 'TEXT'],
      ['anchor_ref_json', 'TEXT'],
      ['user_instructions_json', 'TEXT'],
      ['pending_author_prompt_json', 'TEXT'],
      ['canonical_ruling_json', 'TEXT'],
      ['path_key', 'TEXT'],
      ['suspended_from_state', 'TEXT'],
    ]);
    addCols('inquiry_cards', [['retry_state_json', 'TEXT']]);
    addCols('reading_sessions', [
      ['rating_track', 'TEXT'],
      ['target_chapter_id', 'TEXT'],
    ]);
    addCols('reading_turns', [
      ['parent_turn_ids_json', 'TEXT'],
      ['lens', 'TEXT'],
      ['derives_kind', 'TEXT'],
      ['relation_edges_json', 'TEXT'],
    ]);

    ensureInquiryRunsV22BranchColumns(this.db);

    this.db.pragma(`user_version = ${INQUIRY_DB_USER_VERSION}`);
  }

  getUserVersion(): number {
    return Number(this.db.pragma('user_version', { simple: true }));
  }

  isOpen(): boolean {
    return !this.closed && this.db.open;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [k, s] of storesByProject) if (s === this) storesByProject.delete(k);
    if (!this.ownsConnection) return;
    if (!this.readonlyMode) {
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        /* best-effort */
      }
    }
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * L5 Crash Recovery: flips any orphaned `'running'` / `'pending'` runs, cards, nodes,
   * and reading sessions left over from an abnormal process exit into `'interrupted'`
   * so Resumability Center can resume or dismiss them cleanly.
   */
  reconcileOrphanedWork(nowMs = Date.now()): {
    reconciledRuns: number;
    reconciledReadingSessions: number;
  } {
    return this.transaction(() => {
      const runInfo = this.db
        .prepare(
          `UPDATE inquiry_runs
           SET status = 'interrupted', active_sisters_count = 0, updated_at_ms = ?
           WHERE status IN ('running', 'pending')`,
        )
        .run(nowMs);
      this.db
        .prepare(
          `UPDATE inquiry_cards
           SET status = 'interrupted', retry_state_json = NULL, updated_at_ms = ?
           WHERE status IN ('running', 'retrying')`,
        )
        .run(nowMs);
      this.db
        .prepare(
          `UPDATE inquiry_nodes
           SET status = 'pending', retry_state_json = NULL, updated_at_ms = ?
           WHERE status IN ('running', 'retrying')`,
        )
        .run(nowMs);
      const readInfo = this.db
        .prepare(
          `UPDATE reading_sessions
           SET status = 'interrupted', updated_at_ms = ?
           WHERE status = 'running'`,
        )
        .run(nowMs);
      return {
        reconciledRuns: runInfo.changes,
        reconciledReadingSessions: readInfo.changes,
      };
    });
  }

  // ── Runs ──

  insertRun(input: {
    summary: DeepInquiryRunSummary;
    config: StoredInquiryRunConfig;
  }): DeepInquiryRunSummary {
    const s = input.summary;
    const limits = resolveDeepInquiryRuntimeLimits(
      s.runtimeLimits ??
        input.config.runtimeLimits ?? {
          maxDepth: input.config.depth,
          sisterParallel: input.config.sisterParallel,
        },
    );
    const userInstructions = dedupeNonEmptyStrings([
      ...(s.userInstructions ?? []),
      ...(input.config.userInstructions ?? []),
    ]);
    const branchCols = serializeBranchMetadataForInsert(
      s.branchMetadata,
      input.config.workspaceMode,
    );
    this.db
      .prepare(
        `INSERT INTO inquiry_runs (
          run_id, project_path, slug, mode, title, root_question, scenario_id,
          genre_preset, scale_preset, status, current_phase, dual_loop_round,
          active_sisters_count, unread_results, pending_author_decision_count,
          tokens_settled, unlimited_ceiling, soft_ceiling_tokens, lease_health,
          worldbuilding_coverage_json, artifact_dir_rel_path, config_json,
          source_session_id, landing_execution_report_json, archived_at_ms,
          runtime_limits_json, user_instructions_json, rating_track, target_chapter_id,
          workspace_mode, branch_name, base_commit_oid, head_commit_oid,
          shadow_workspace_path, merge_status, commit_count, journal_op_count,
          merge_commit_oid, pre_merge_snapshot_oid, last_dry_run_at, merge_report_json,
          created_at_ms, updated_at_ms
        ) VALUES (
          @run_id, @project_path, @slug, @mode, @title, @root_question, @scenario_id,
          @genre_preset, @scale_preset, @status, @current_phase, @dual_loop_round,
          @active_sisters_count, @unread_results, @pending_author_decision_count,
          @tokens_settled, @unlimited_ceiling, @soft_ceiling_tokens, @lease_health,
          @worldbuilding_coverage_json, @artifact_dir_rel_path, @config_json,
          @source_session_id, @landing_execution_report_json, @archived_at_ms,
          @runtime_limits_json, @user_instructions_json, @rating_track, @target_chapter_id,
          @workspace_mode, @branch_name, @base_commit_oid, @head_commit_oid,
          @shadow_workspace_path, @merge_status, @commit_count, @journal_op_count,
          @merge_commit_oid, @pre_merge_snapshot_oid, @last_dry_run_at, @merge_report_json,
          @created_at_ms, @updated_at_ms
        )`,
      )
      .run({
        run_id: s.runId,
        project_path: this.projectPath,
        slug: s.slug,
        mode: s.mode,
        title: s.title,
        root_question: s.rootQuestion,
        scenario_id: input.config.scenarioId ?? null,
        genre_preset: s.genrePreset,
        scale_preset: s.scalePreset,
        status: s.status,
        current_phase: s.currentPhase,
        dual_loop_round: s.dualLoopRound,
        active_sisters_count: s.activeSistersCount,
        unread_results: s.unreadResults,
        pending_author_decision_count: s.pendingAuthorDecisionCount,
        tokens_settled: s.tokensSettled,
        unlimited_ceiling: s.unlimitedCeiling ? 1 : 0,
        soft_ceiling_tokens: s.softCeilingTokens ?? null,
        lease_health: s.leaseHealth,
        worldbuilding_coverage_json: s.worldbuildingCoverage
          ? JSON.stringify(s.worldbuildingCoverage)
          : null,
        artifact_dir_rel_path: s.artifactDirRelPath,
        config_json: JSON.stringify(input.config),
        source_session_id: (s.sourceSessionId ?? input.config.sourceSessionId)?.trim() || null,
        landing_execution_report_json: s.landingExecutionReport
          ? JSON.stringify(s.landingExecutionReport)
          : null,
        archived_at_ms: s.archivedAtMs ?? null,
        runtime_limits_json: JSON.stringify(limits),
        user_instructions_json: JSON.stringify(userInstructions),
        rating_track: s.ratingTrack ?? input.config.ratingTrack ?? null,
        target_chapter_id: s.targetChapterId ?? input.config.targetChapterId ?? null,
        ...branchCols,
        created_at_ms: s.createdAtMs,
        updated_at_ms: s.updatedAtMs,
      });
    return this.getRunSummary(s.runId)!;
  }

  private attachLiveCardCounts(summary: DeepInquiryRunSummary): DeepInquiryRunSummary {
    const counts = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS failed_count,
           SUM(CASE WHEN status = 'retrying' THEN 1 ELSE 0 END) AS retrying_count
         FROM inquiry_cards
         WHERE run_id = ?`,
      )
      .get(summary.runId) as
      | { failed_count: number | null; retrying_count: number | null }
      | undefined;
    return {
      ...summary,
      failedCardsCount: counts?.failed_count ?? 0,
      retryingCardsCount: counts?.retrying_count ?? 0,
    };
  }

  getRunSummary(runId: string): DeepInquiryRunSummary | undefined {
    const row = this.db.prepare('SELECT * FROM inquiry_runs WHERE run_id = ?').get(runId) as
      | RunRow
      | undefined;
    return row ? this.attachLiveCardCounts(rowToRunSummary(row)) : undefined;
  }

  getRunConfig(runId: string): StoredInquiryRunConfig | undefined {
    const row = this.db
      .prepare('SELECT config_json FROM inquiry_runs WHERE run_id = ?')
      .get(runId) as { config_json: string } | undefined;
    if (!row) return undefined;
    return safeJsonParse<StoredInquiryRunConfig>(row.config_json, {
      depth: 5,
      sisterParallel: 3,
      materialDocIds: [],
      budget: { unlimitedCeiling: true },
      roleModels: {},
    });
  }

  getRunReports(runId: string): {
    narrativeReportMarkdown?: string;
    auditReportMarkdown?: string;
    applyPlanCandidates: StoredApplyPlanCandidate[];
    landingExecutionReport?: LandingExecutionReport;
  } {
    const row = this.db
      .prepare(
        'SELECT narrative_report_markdown, audit_report_markdown, apply_plan_json, landing_execution_report_json FROM inquiry_runs WHERE run_id = ?',
      )
      .get(runId) as
      | {
          narrative_report_markdown: string | null;
          audit_report_markdown: string | null;
          apply_plan_json: string | null;
          landing_execution_report_json: string | null;
        }
      | undefined;
    if (!row) return { applyPlanCandidates: [] };
    const landingExecutionReport = safeJsonParse<LandingExecutionReport | undefined>(
      row.landing_execution_report_json,
      undefined,
    );
    return {
      ...(row.narrative_report_markdown !== null
        ? { narrativeReportMarkdown: row.narrative_report_markdown }
        : {}),
      ...(row.audit_report_markdown !== null
        ? { auditReportMarkdown: row.audit_report_markdown }
        : {}),
      applyPlanCandidates: safeJsonParse<StoredApplyPlanCandidate[]>(row.apply_plan_json, []),
      ...(landingExecutionReport !== undefined ? { landingExecutionReport } : {}),
    };
  }

  listRuns(): DeepInquiryRunSummary[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM inquiry_runs WHERE project_path = ? ORDER BY updated_at_ms DESC, created_at_ms DESC',
      )
      .all(this.projectPath) as RunRow[];
    const countRows = this.db
      .prepare(
        `SELECT
           c.run_id,
           SUM(CASE WHEN c.status = 'error' THEN 1 ELSE 0 END) AS failed_count,
           SUM(CASE WHEN c.status = 'retrying' THEN 1 ELSE 0 END) AS retrying_count
         FROM inquiry_cards c
         JOIN inquiry_runs r ON r.run_id = c.run_id
         WHERE r.project_path = ?
         GROUP BY c.run_id`,
      )
      .all(this.projectPath) as Array<{
      run_id: string;
      failed_count: number | null;
      retrying_count: number | null;
    }>;
    const countsByRun = new Map(
      countRows.map((c) => [
        c.run_id,
        { failed: c.failed_count ?? 0, retrying: c.retrying_count ?? 0 },
      ]),
    );
    return rows.map((row) => {
      const counts = countsByRun.get(row.run_id);
      return {
        ...rowToRunSummary(row),
        failedCardsCount: counts?.failed ?? 0,
        retryingCardsCount: counts?.retrying ?? 0,
      };
    });
  }

  updateRun(
    runId: string,
    patch: Partial<{
      status: InquiryRunStatus;
      currentPhase: InquiryPhase;
      dualLoopRound: number;
      activeSistersCount: number;
      unreadResults: number;
      pendingAuthorDecisionCount: number;
      tokensSettled: number;
      unlimitedCeiling: boolean;
      softCeilingTokens: number | null;
      leaseHealth: 'healthy' | 'deep-reading' | 'near-ceiling';
      worldbuildingCoverage: WorldbuildingCoverageScores | null;
      config: StoredInquiryRunConfig;
      narrativeReportMarkdown: string;
      auditReportMarkdown: string;
      applyPlanCandidates: StoredApplyPlanCandidate[];
      sourceSessionId: string | null;
      landingExecutionReport: LandingExecutionReport | null;
      archivedAtMs: number | null;
      runtimeLimits: DeepInquiryRuntimeLimits;
      userInstructions: string[];
      branchMetadata: DeepInquiryBranchMetadataPatch;
      updatedAtMs: number;
    }>,
  ): DeepInquiryRunSummary | undefined {
    const existing = this.db.prepare('SELECT * FROM inquiry_runs WHERE run_id = ?').get(runId) as
      | RunRow
      | undefined;
    if (!existing) return undefined;
    const nowMs = patch.updatedAtMs ?? Date.now();
    this.db
      .prepare(
        'UPDATE inquiry_runs SET status=?, current_phase=?, dual_loop_round=?, active_sisters_count=?, unread_results=?, pending_author_decision_count=?, tokens_settled=?, unlimited_ceiling=?, soft_ceiling_tokens=?, lease_health=?, worldbuilding_coverage_json=?, config_json=?, narrative_report_markdown=?, audit_report_markdown=?, apply_plan_json=?, source_session_id=?, landing_execution_report_json=?, archived_at_ms=?, runtime_limits_json=?, user_instructions_json=?, updated_at_ms=? WHERE run_id=?',
      )
      .run(
        patch.status ?? existing.status,
        patch.currentPhase ?? existing.current_phase,
        patch.dualLoopRound ?? existing.dual_loop_round,
        patch.activeSistersCount ?? existing.active_sisters_count,
        patch.unreadResults ?? existing.unread_results,
        patch.pendingAuthorDecisionCount ?? existing.pending_author_decision_count,
        patch.tokensSettled ?? existing.tokens_settled,
        patch.unlimitedCeiling !== undefined
          ? patch.unlimitedCeiling
            ? 1
            : 0
          : existing.unlimited_ceiling,
        patch.softCeilingTokens !== undefined
          ? patch.softCeilingTokens
          : existing.soft_ceiling_tokens,
        patch.leaseHealth ?? existing.lease_health,
        patch.worldbuildingCoverage !== undefined
          ? patch.worldbuildingCoverage === null
            ? null
            : JSON.stringify(patch.worldbuildingCoverage)
          : existing.worldbuilding_coverage_json,
        patch.config !== undefined ? JSON.stringify(patch.config) : existing.config_json,
        patch.narrativeReportMarkdown !== undefined
          ? patch.narrativeReportMarkdown
          : existing.narrative_report_markdown,
        patch.auditReportMarkdown !== undefined
          ? patch.auditReportMarkdown
          : existing.audit_report_markdown,
        patch.applyPlanCandidates !== undefined
          ? JSON.stringify(patch.applyPlanCandidates)
          : existing.apply_plan_json,
        patch.sourceSessionId !== undefined
          ? patch.sourceSessionId?.trim() || null
          : existing.source_session_id,
        patch.landingExecutionReport !== undefined
          ? patch.landingExecutionReport === null
            ? null
            : JSON.stringify(patch.landingExecutionReport)
          : existing.landing_execution_report_json,
        patch.archivedAtMs !== undefined ? patch.archivedAtMs : existing.archived_at_ms,
        patch.runtimeLimits !== undefined
          ? JSON.stringify(resolveDeepInquiryRuntimeLimits(patch.runtimeLimits))
          : (existing.runtime_limits_json ?? null),
        patch.userInstructions !== undefined
          ? JSON.stringify(dedupeNonEmptyStrings(patch.userInstructions))
          : (existing.user_instructions_json ?? null),
        nowMs,
        runId,
      );
    if (patch.branchMetadata) {
      updateRunBranchMetadataInDb(this.db, runId, patch.branchMetadata, nowMs);
    }
    return this.getRunSummary(runId);
  }

  rebindRunSourceSession(runId: string, newSessionId: string): DeepInquiryRunSummary | undefined {
    if (this.readonlyMode) {
      throw new Error('deep-inquiry-store-readonly: cannot rebind source session in readonly mode');
    }
    const trimmed = newSessionId.trim();
    if (!trimmed) return undefined;
    const row = this.db
      .prepare('SELECT source_session_id, config_json FROM inquiry_runs WHERE run_id = ?')
      .get(runId) as { source_session_id: string | null; config_json: string } | undefined;
    if (!row) return undefined;
    const parsedCfg = safeJsonParse<Record<string, unknown>>(row.config_json, {});
    const nextCfgJson = JSON.stringify({ ...parsedCfg, sourceSessionId: trimmed });
    this.db
      .prepare('UPDATE inquiry_runs SET source_session_id = ?, config_json = ? WHERE run_id = ?')
      .run(trimmed, nextCfgJson, runId);
    return this.getRunSummary(runId);
  }

  getRunBranchMetadata(runId: string): DeepInquiryBranchMetadata | undefined {
    return readRunBranchMetadata(this.db, runId);
  }

  updateRunBranchMetadata(
    runId: string,
    patch: DeepInquiryBranchMetadataPatch,
    nowMs = Date.now(),
  ): DeepInquiryBranchMetadata | undefined {
    if (this.readonlyMode) {
      throw new Error(
        'deep-inquiry-store-readonly: cannot update branch metadata in readonly mode',
      );
    }
    return updateRunBranchMetadataInDb(this.db, runId, patch, nowMs);
  }

  listActiveBranchRuns(): ActiveBranchRunRecord[] {
    return listActiveBranchRunRecords(this.db, this.projectPath);
  }

  countActiveBranchRuns(): number {
    return countActiveBranchRunsInDb(this.db, this.projectPath);
  }

  findRunByBranchName(branchName: string): ActiveBranchRunRecord | undefined {
    return findRunByBranchNameInDb(this.db, this.projectPath, branchName);
  }

  addSettledTokens(
    runId: string,
    deltaTokens: number,
    nowMs = Date.now(),
  ): DeepInquiryRunSummary | undefined {
    const existing = this.getRunSummary(runId);
    if (!existing) return undefined;
    const total = Math.max(0, existing.tokensSettled + Math.max(0, Math.trunc(deltaTokens)));
    let leaseHealth: DeepInquiryRunSummary['leaseHealth'] = 'healthy';
    if (
      !existing.unlimitedCeiling &&
      existing.softCeilingTokens &&
      existing.softCeilingTokens > 0
    ) {
      const ratio = total / existing.softCeilingTokens;
      if (ratio >= 0.85) leaseHealth = 'near-ceiling';
      else if (ratio >= 0.5) leaseHealth = 'deep-reading';
    } else if (total >= 120_000) {
      leaseHealth = 'deep-reading';
    }
    return this.updateRun(runId, {
      tokensSettled: total,
      leaseHealth,
      updatedAtMs: nowMs,
    });
  }

  // ── Nodes & Edges ──

  upsertNode(node: InquiryNodeView, ordinal = 0): InquiryNodeView {
    const existing = this.getNode(node.nodeId);
    const resolvedMarkdownRelPath = Object.prototype.hasOwnProperty.call(node, 'markdownRelPath')
      ? (node.markdownRelPath ?? null)
      : (existing?.markdownRelPath ?? null);
    const resolvedSummaryExcerpt = Object.prototype.hasOwnProperty.call(node, 'summaryExcerpt')
      ? (node.summaryExcerpt ?? null)
      : (existing?.summaryExcerpt ?? null);
    const resolvedErrorReason = Object.prototype.hasOwnProperty.call(node, 'errorReason')
      ? (node.errorReason ?? null)
      : node.status === 'completed' || node.status === 'running' || node.status === 'pending'
        ? null
        : (existing?.errorReason ?? null);
    const resolvedRetryStateJson =
      node.retryState !== undefined ? JSON.stringify(node.retryState) : null;
    const resolvedLifecycleState = Object.prototype.hasOwnProperty.call(node, 'lifecycleState')
      ? (node.lifecycleState ?? null)
      : (existing?.lifecycleState ?? null);
    const resolvedNodeKind = Object.prototype.hasOwnProperty.call(node, 'nodeKind')
      ? (node.nodeKind ?? null)
      : (existing?.nodeKind ?? null);
    const resolvedRealDepth = Object.prototype.hasOwnProperty.call(node, 'realDepth')
      ? (node.realDepth ?? null)
      : (existing?.realDepth ?? null);
    const resolvedParentNodeIdsJson = Object.prototype.hasOwnProperty.call(node, 'parentNodeIds')
      ? node.parentNodeIds !== undefined
        ? JSON.stringify(dedupeNonEmptyStrings(node.parentNodeIds))
        : null
      : existing?.parentNodeIds !== undefined
        ? JSON.stringify(existing.parentNodeIds)
        : null;
    const resolvedBlockedByNodeIdsJson = Object.prototype.hasOwnProperty.call(
      node,
      'blockedByNodeIds',
    )
      ? node.blockedByNodeIds !== undefined
        ? JSON.stringify(dedupeNonEmptyStrings(node.blockedByNodeIds))
        : null
      : existing?.blockedByNodeIds !== undefined
        ? JSON.stringify(existing.blockedByNodeIds)
        : null;
    const resolvedAnchorRefJson = Object.prototype.hasOwnProperty.call(node, 'anchorRef')
      ? node.anchorRef !== undefined
        ? JSON.stringify(node.anchorRef)
        : null
      : existing?.anchorRef !== undefined
        ? JSON.stringify(existing.anchorRef)
        : null;
    const resolvedUserInstructionsJson = Object.prototype.hasOwnProperty.call(
      node,
      'userInstructions',
    )
      ? node.userInstructions !== undefined
        ? JSON.stringify(dedupeNonEmptyStrings(node.userInstructions))
        : null
      : existing?.userInstructions !== undefined
        ? JSON.stringify(existing.userInstructions)
        : null;
    const resolvedPendingAuthorPromptJson = Object.prototype.hasOwnProperty.call(
      node,
      'pendingAuthorPrompt',
    )
      ? node.pendingAuthorPrompt !== undefined
        ? JSON.stringify(node.pendingAuthorPrompt)
        : null
      : existing?.pendingAuthorPrompt !== undefined
        ? JSON.stringify(existing.pendingAuthorPrompt)
        : null;
    const resolvedCanonicalRulingJson = Object.prototype.hasOwnProperty.call(
      node,
      'canonicalRuling',
    )
      ? node.canonicalRuling !== undefined
        ? JSON.stringify(node.canonicalRuling)
        : null
      : existing?.canonicalRuling !== undefined
        ? JSON.stringify(existing.canonicalRuling)
        : null;
    const resolvedPathKey = Object.prototype.hasOwnProperty.call(node, 'pathKey')
      ? (node.pathKey ?? null)
      : (existing?.pathKey ?? null);

    this.db
      .prepare(
        `INSERT INTO inquiry_nodes (
          node_id, run_id, kind, depth, status, title, question,
          covered_by_card_ids_json, coverage_status, markdown_rel_path,
          summary_excerpt, error_reason, retry_state_json,
          lifecycle_state, node_kind, real_depth, parent_node_ids_json,
          blocked_by_node_ids_json, anchor_ref_json, user_instructions_json,
          pending_author_prompt_json, canonical_ruling_json, path_key,
          ordinal, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET
          kind = excluded.kind,
          depth = excluded.depth,
          status = excluded.status,
          title = excluded.title,
          question = excluded.question,
          covered_by_card_ids_json = excluded.covered_by_card_ids_json,
          coverage_status = excluded.coverage_status,
          markdown_rel_path = excluded.markdown_rel_path,
          summary_excerpt = excluded.summary_excerpt,
          error_reason = excluded.error_reason,
          retry_state_json = excluded.retry_state_json,
          lifecycle_state = excluded.lifecycle_state,
          node_kind = excluded.node_kind,
          real_depth = excluded.real_depth,
          parent_node_ids_json = excluded.parent_node_ids_json,
          blocked_by_node_ids_json = excluded.blocked_by_node_ids_json,
          anchor_ref_json = excluded.anchor_ref_json,
          user_instructions_json = excluded.user_instructions_json,
          pending_author_prompt_json = excluded.pending_author_prompt_json,
          canonical_ruling_json = excluded.canonical_ruling_json,
          path_key = excluded.path_key,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        node.nodeId,
        node.runId,
        node.kind,
        node.depth,
        node.status,
        node.title,
        node.question,
        JSON.stringify(node.coveredByCardIds),
        node.coverageStatus ?? null,
        resolvedMarkdownRelPath,
        resolvedSummaryExcerpt,
        resolvedErrorReason,
        resolvedRetryStateJson,
        resolvedLifecycleState,
        resolvedNodeKind,
        resolvedRealDepth,
        resolvedParentNodeIdsJson,
        resolvedBlockedByNodeIdsJson,
        resolvedAnchorRefJson,
        resolvedUserInstructionsJson,
        resolvedPendingAuthorPromptJson,
        resolvedCanonicalRulingJson,
        resolvedPathKey,
        ordinal,
        node.updatedAtMs,
      );
    return this.getNode(node.nodeId)!;
  }

  getNode(nodeId: string): InquiryNodeView | undefined {
    const row = this.db.prepare('SELECT * FROM inquiry_nodes WHERE node_id = ?').get(nodeId) as
      | NodeRow
      | undefined;
    return row ? rowToNodeView(row) : undefined;
  }

  listNodes(runId: string): InquiryNodeView[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM inquiry_nodes WHERE run_id = ? ORDER BY ordinal ASC, updated_at_ms ASC',
      )
      .all(runId) as NodeRow[];
    return rows.map(rowToNodeView);
  }

  insertEdge(runId: string, edge: InquiryEdgeView): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO inquiry_edges (run_id, from_node_id, to_node_id, edge_kind)
         VALUES (?, ?, ?, ?)`,
      )
      .run(runId, edge.fromNodeId, edge.toNodeId, edge.edgeKind);
  }

  listEdges(runId: string): InquiryEdgeView[] {
    const rows = this.db
      .prepare('SELECT * FROM inquiry_edges WHERE run_id = ?')
      .all(runId) as EdgeRow[];
    return rows.map((r) => ({
      fromNodeId: r.from_node_id,
      toNodeId: r.to_node_id,
      edgeKind: r.edge_kind,
    }));
  }

  // ── Sister Cards ──

  upsertCard(card: InquirySisterCardView, ordinal = 0): InquirySisterCardView {
    const retryStateJson = card.retryState !== undefined ? JSON.stringify(card.retryState) : null;
    this.db
      .prepare(
        `INSERT INTO inquiry_cards (
          card_id, run_id, node_id, sister_id, sister_persona, question,
          status, ally_provider, streaming_text, tool_trace_json,
          delivery_rel_path, delivery_sha256, delivery_bytes,
          summary_excerpt, error_reason, retry_state_json, ordinal, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(card_id) DO UPDATE SET
          status = excluded.status,
          ally_provider = COALESCE(excluded.ally_provider, inquiry_cards.ally_provider),
          streaming_text = excluded.streaming_text,
          tool_trace_json = excluded.tool_trace_json,
          delivery_rel_path = COALESCE(excluded.delivery_rel_path, inquiry_cards.delivery_rel_path),
          delivery_sha256 = COALESCE(excluded.delivery_sha256, inquiry_cards.delivery_sha256),
          delivery_bytes = COALESCE(excluded.delivery_bytes, inquiry_cards.delivery_bytes),
          summary_excerpt = COALESCE(excluded.summary_excerpt, inquiry_cards.summary_excerpt),
          error_reason = excluded.error_reason,
          retry_state_json = excluded.retry_state_json,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        card.cardId,
        card.runId,
        card.nodeId,
        card.sisterId,
        card.sisterPersona,
        card.question,
        card.status,
        card.allyProvider ?? null,
        card.streamingText ?? null,
        JSON.stringify(card.toolTraceSummary ?? []),
        card.deliveryRelPath ?? null,
        card.deliverySha256 ?? null,
        card.deliveryBytes ?? null,
        card.summaryExcerpt ?? null,
        card.errorReason ?? null,
        retryStateJson,
        ordinal,
        card.updatedAtMs,
      );
    return this.getCard(card.cardId)!;
  }

  getCard(cardId: string): InquirySisterCardView | undefined {
    const row = this.db.prepare('SELECT * FROM inquiry_cards WHERE card_id = ?').get(cardId) as
      | CardRow
      | undefined;
    return row ? rowToCardView(row) : undefined;
  }

  listCards(runId: string): InquirySisterCardView[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM inquiry_cards WHERE run_id = ? ORDER BY ordinal ASC, updated_at_ms ASC',
      )
      .all(runId) as CardRow[];
    return rows.map(rowToCardView);
  }

  // ── Contradictions ──

  upsertContradiction(
    item: InquiryContradictionView,
    nowMs = Date.now(),
  ): InquiryContradictionView {
    this.db
      .prepare(
        `INSERT INTO inquiry_contradictions (
          contradiction_id, run_id, node_id, category, severity, title,
          claim_a_json, claim_b_json, nwm_domain_hint, recommended_disposition,
          author_ruling_json, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(contradiction_id) DO UPDATE SET
          category = excluded.category,
          severity = excluded.severity,
          title = excluded.title,
          claim_a_json = excluded.claim_a_json,
          claim_b_json = excluded.claim_b_json,
          nwm_domain_hint = excluded.nwm_domain_hint,
          recommended_disposition = excluded.recommended_disposition,
          author_ruling_json = COALESCE(excluded.author_ruling_json, inquiry_contradictions.author_ruling_json),
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        item.contradictionId,
        item.runId,
        item.nodeId,
        item.category,
        item.severity,
        item.title,
        JSON.stringify(item.claimA),
        JSON.stringify(item.claimB),
        item.nwmDomainHint ?? null,
        item.recommendedDisposition,
        item.authorRuling ? JSON.stringify(item.authorRuling) : null,
        nowMs,
        nowMs,
      );
    const row = this.db
      .prepare('SELECT * FROM inquiry_contradictions WHERE contradiction_id = ?')
      .get(item.contradictionId) as ContradictionRow;
    return rowToContradictionView(row);
  }

  listContradictions(runId: string): InquiryContradictionView[] {
    const rows = this.db
      .prepare('SELECT * FROM inquiry_contradictions WHERE run_id = ? ORDER BY created_at_ms ASC')
      .all(runId) as ContradictionRow[];
    return rows.map(rowToContradictionView);
  }

  // ── Consultations (R40) ──

  insertConsultation(item: InquiryConsultationView): InquiryConsultationView {
    this.db
      .prepare(
        `INSERT INTO inquiry_consultations (
          consultation_id, card_id, run_id, question, answer_markdown, promoted_node_id, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.consultationId,
        item.cardId,
        item.runId,
        item.question,
        item.answerMarkdown,
        item.promotedNodeId ?? null,
        item.createdAtMs,
      );
    return this.getConsultation(item.consultationId)!;
  }

  getConsultation(consultationId: string): InquiryConsultationView | undefined {
    const row = this.db
      .prepare('SELECT * FROM inquiry_consultations WHERE consultation_id = ?')
      .get(consultationId) as ConsultationRow | undefined;
    return row ? rowToConsultationView(row) : undefined;
  }

  setConsultationPromotedNode(
    consultationId: string,
    promotedNodeId: string,
  ): InquiryConsultationView | undefined {
    this.db
      .prepare('UPDATE inquiry_consultations SET promoted_node_id = ? WHERE consultation_id = ?')
      .run(promotedNodeId, consultationId);
    return this.getConsultation(consultationId);
  }

  listConsultations(runId: string): InquiryConsultationView[] {
    const rows = this.db
      .prepare('SELECT * FROM inquiry_consultations WHERE run_id = ? ORDER BY created_at_ms ASC')
      .all(runId) as ConsultationRow[];
    return rows.map(rowToConsultationView);
  }

  // ── Steer Receipts (tell) ──

  insertSteer(item: InquirySteerReceiptView): InquirySteerReceiptView {
    this.db
      .prepare(
        `INSERT INTO inquiry_steers (
          steer_id, run_id, target_card_id, target_node_id, intent, message, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.steerId,
        item.runId,
        item.targetCardId ?? null,
        item.targetNodeId ?? null,
        item.intent,
        item.message,
        item.status,
        item.createdAtMs,
        item.updatedAtMs,
      );
    return this.getSteer(item.steerId)!;
  }

  getSteer(steerId: string): InquirySteerReceiptView | undefined {
    const row = this.db.prepare('SELECT * FROM inquiry_steers WHERE steer_id = ?').get(steerId) as
      | SteerRow
      | undefined;
    return row ? rowToSteerReceipt(row) : undefined;
  }

  updateSteerStatus(
    steerId: string,
    status: SteerDeliveryStatus,
    nowMs = Date.now(),
  ): InquirySteerReceiptView | undefined {
    this.db
      .prepare('UPDATE inquiry_steers SET status = ?, updated_at_ms = ? WHERE steer_id = ?')
      .run(status, nowMs, steerId);
    return this.getSteer(steerId);
  }

  listSteers(runId: string): InquirySteerReceiptView[] {
    const rows = this.db
      .prepare('SELECT * FROM inquiry_steers WHERE run_id = ? ORDER BY created_at_ms ASC')
      .all(runId) as SteerRow[];
    return rows.map(rowToSteerReceipt);
  }

  // ── Sources ──

  upsertSource(
    runId: string,
    item: InquirySourceCitationView,
    cardId?: string,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO inquiry_sources (
          citation_id, run_id, card_id, doc_id, doc_title, quote_excerpt,
          verify_status, claimed_page, physical_page, printed_page, asset_token, sha256, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(citation_id) DO UPDATE SET
          doc_id = excluded.doc_id,
          doc_title = excluded.doc_title,
          quote_excerpt = excluded.quote_excerpt,
          verify_status = excluded.verify_status,
          physical_page = COALESCE(excluded.physical_page, inquiry_sources.physical_page),
          printed_page = COALESCE(excluded.printed_page, inquiry_sources.printed_page),
          asset_token = COALESCE(excluded.asset_token, inquiry_sources.asset_token),
          sha256 = COALESCE(excluded.sha256, inquiry_sources.sha256)`,
      )
      .run(
        item.citationId,
        runId,
        cardId ?? null,
        item.docId,
        item.docTitle,
        item.quoteExcerpt,
        item.verifyStatus,
        item.claimedPage ?? null,
        item.physicalPage ?? null,
        item.printedPage ?? null,
        item.assetToken ?? null,
        item.sha256 ?? null,
        nowMs,
      );
  }

  listSources(runId: string): InquirySourceCitationView[] {
    const rows = this.db
      .prepare('SELECT * FROM inquiry_sources WHERE run_id = ? ORDER BY created_at_ms ASC')
      .all(runId) as SourceRow[];
    return rows.map(rowToSourceView);
  }

  // ── Divergence Options ──

  replaceDivergenceOptions(runId: string, options: readonly InquiryDivergenceOptionView[]): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM inquiry_divergence_options WHERE run_id = ?').run(runId);
      const stmt = this.db.prepare(
        `INSERT INTO inquiry_divergence_options (
          option_id, run_id, title, summary, pros_json, cons_json,
          affected_chapters_hint, recommended, selected, ordinal
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      );
      options.forEach((opt, idx) => {
        stmt.run(
          opt.optionId,
          runId,
          opt.title,
          opt.summary,
          JSON.stringify(opt.pros),
          JSON.stringify(opt.cons),
          opt.affectedChaptersHint ?? null,
          opt.recommended ? 1 : 0,
          idx,
        );
      });
    });
  }

  listDivergenceOptions(runId: string): InquiryDivergenceOptionView[] {
    const rows = this.db
      .prepare('SELECT * FROM inquiry_divergence_options WHERE run_id = ? ORDER BY ordinal ASC')
      .all(runId) as DivergenceRow[];
    return rows.map(rowToDivergenceView);
  }

  // ── Deep Reading Sessions & Turns ──

  insertReadingSession(
    session: DeepReadingSessionSummary,
    focusPrompt?: string,
  ): DeepReadingSessionSummary {
    this.db
      .prepare(
        `INSERT INTO reading_sessions (session_id, project_path, slug, title, doc_ids_json, status, current_action, turn_count, artifact_dir_rel_path, focus_prompt, rating_track, target_chapter_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.sessionId,
        this.projectPath,
        session.slug,
        session.title,
        JSON.stringify(session.docIds),
        session.status,
        session.currentAction ?? null,
        session.turnCount,
        session.artifactDirRelPath,
        focusPrompt ?? null,
        session.ratingTrack ?? null,
        session.targetChapterId ?? null,
        session.createdAtMs,
        session.updatedAtMs,
      );
    return this.getReadingSession(session.sessionId)!;
  }

  getReadingSession(sessionId: string): DeepReadingSessionSummary | undefined {
    const row = this.db
      .prepare('SELECT * FROM reading_sessions WHERE session_id = ?')
      .get(sessionId) as ReadingSessionRow | undefined;
    return row ? rowToReadingSession(row) : undefined;
  }

  getReadingFocusPrompt(sessionId: string): string | undefined {
    const row = this.db
      .prepare('SELECT focus_prompt FROM reading_sessions WHERE session_id = ?')
      .get(sessionId) as { focus_prompt: string | null } | undefined;
    return row?.focus_prompt ?? undefined;
  }

  listReadingSessions(): DeepReadingSessionSummary[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM reading_sessions WHERE project_path = ? ORDER BY updated_at_ms DESC, created_at_ms DESC',
      )
      .all(this.projectPath) as ReadingSessionRow[];
    return rows.map(rowToReadingSession);
  }

  updateReadingSession(
    sessionId: string,
    patch: Partial<{
      status: DeepReadingSessionSummary['status'];
      currentAction: ReadingActionKind | null;
      turnCount: number;
      updatedAtMs: number;
    }>,
  ): DeepReadingSessionSummary | undefined {
    const existing = this.db
      .prepare('SELECT * FROM reading_sessions WHERE session_id = ?')
      .get(sessionId) as ReadingSessionRow | undefined;
    if (!existing) return undefined;
    const nowMs = patch.updatedAtMs ?? Date.now();
    this.db
      .prepare(
        'UPDATE reading_sessions SET status = ?, current_action = ?, turn_count = ?, updated_at_ms = ? WHERE session_id = ?',
      )
      .run(
        patch.status ?? existing.status,
        patch.currentAction !== undefined ? patch.currentAction : existing.current_action,
        patch.turnCount ?? existing.turn_count,
        nowMs,
        sessionId,
      );
    return this.getReadingSession(sessionId);
  }

  insertReadingTurn(
    turn: DeepReadingTurnView &
      Partial<Pick<ReadingDagTurn, 'parentTurnIds' | 'lens' | 'derivesKind' | 'relationEdges'>>,
    ordinal?: number,
  ): DeepReadingTurnView {
    return this.db.transaction(() => {
      const parentTurnIds = dedupeNonEmptyStrings(turn.parentTurnIds);
      const derivesKind = normalizeDerivesKind(turn.derivesKind);
      const relationEdges = Array.isArray(turn.relationEdges) ? turn.relationEdges : [];
      const allReferencedParents = new Set<string>(parentTurnIds);
      for (const edge of relationEdges) {
        if (!edge || typeof edge.fromTurnId !== 'string' || typeof edge.toTurnId !== 'string') {
          throw new Error('reading-dag-invalid-edge: malformed reading DAG edge');
        }
        if (edge.fromTurnId === edge.toTurnId) {
          throw new Error(`reading-dag-cycle: self-loop edge on turn ${edge.fromTurnId}`);
        }
        if (edge.toTurnId !== turn.turnId) {
          throw new Error(
            `reading-dag-invalid-edge: edge target ${edge.toTurnId} must match turn ${turn.turnId}`,
          );
        }
        allReferencedParents.add(edge.fromTurnId);
      }

      if (allReferencedParents.size > 0) {
        for (const pid of allReferencedParents) {
          if (pid === turn.turnId) {
            throw new Error(
              `reading-dag-cycle: turn ${turn.turnId} cannot reference itself as parent`,
            );
          }
          const parentRow = this.db
            .prepare('SELECT turn_id, session_id FROM reading_turns WHERE turn_id = ?')
            .get(pid) as { turn_id: string; session_id: string } | undefined;
          if (!parentRow) {
            throw new Error(`reading-dag-invalid-parent: parent turn ${pid} does not exist`);
          }
          if (parentRow.session_id !== turn.sessionId) {
            throw new Error(
              `reading-dag-cross-session-parent: parent turn ${pid} belongs to session ${parentRow.session_id}, not ${turn.sessionId}`,
            );
          }
        }

        const sessionRows = this.db
          .prepare('SELECT turn_id, parent_turn_ids_json FROM reading_turns WHERE session_id = ?')
          .all(turn.sessionId) as Array<{ turn_id: string; parent_turn_ids_json?: string | null }>;
        const parentsByTurn = new Map(
          sessionRows.map((row) => [
            row.turn_id,
            dedupeNonEmptyStrings(safeJsonParse<string[]>(row.parent_turn_ids_json, [])),
          ]),
        );
        const visited = new Set<string>();
        const queue = [...allReferencedParents];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          if (cur === turn.turnId)
            throw new Error(
              `reading-dag-cycle: adding parent edges to ${turn.turnId} would introduce a cycle`,
            );
          if (visited.has(cur)) continue;
          visited.add(cur);
          for (const gp of parentsByTurn.get(cur) ?? []) if (!visited.has(gp)) queue.push(gp);
        }
      }

      const resolvedOrdinal =
        ordinal !== undefined && ordinal > 0
          ? ordinal
          : ((
              this.db
                .prepare(
                  'SELECT COALESCE(MAX(ordinal), 0) AS m FROM reading_turns WHERE session_id = ?',
                )
                .get(turn.sessionId) as { m: number } | undefined
            )?.m ?? 0) + 1;
      this.db
        .prepare(
          'INSERT INTO reading_turns (turn_id, session_id, action_kind, page_range_label, physical_page, printed_page, notes_markdown, citations_json, promoted_run_id, parent_turn_ids_json, lens, derives_kind, relation_edges_json, ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          turn.turnId,
          turn.sessionId,
          turn.actionKind,
          turn.pageRangeLabel ?? null,
          turn.physicalPage ?? null,
          turn.printedPage ?? null,
          turn.notesMarkdown,
          JSON.stringify(turn.citations),
          turn.promotedRunId ?? null,
          JSON.stringify(parentTurnIds),
          turn.lens?.trim() || null,
          derivesKind,
          JSON.stringify(relationEdges),
          resolvedOrdinal,
          turn.createdAtMs,
        );
      return this.getReadingTurn(turn.turnId)!;
    })();
  }

  getReadingTurn(turnId: string): DeepReadingTurnView | undefined {
    const row = this.db.prepare('SELECT * FROM reading_turns WHERE turn_id = ?').get(turnId) as
      | ReadingTurnRow
      | undefined;
    return row ? rowToReadingTurn(row) : undefined;
  }

  getReadingDagTurn(turnId: string): ReadingDagTurn | undefined {
    const row = this.db.prepare('SELECT * FROM reading_turns WHERE turn_id = ?').get(turnId) as
      | ReadingTurnRow
      | undefined;
    return row ? rowToReadingDagTurn(row) : undefined;
  }

  setReadingTurnPromotedRun(
    turnId: string,
    promotedRunId: string,
  ): DeepReadingTurnView | undefined {
    this.db
      .prepare('UPDATE reading_turns SET promoted_run_id = ? WHERE turn_id = ?')
      .run(promotedRunId, turnId);
    return this.getReadingTurn(turnId);
  }

  listReadingTurns(sessionId: string): DeepReadingTurnView[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM reading_turns WHERE session_id = ? ORDER BY ordinal ASC, created_at_ms ASC',
      )
      .all(sessionId) as ReadingTurnRow[];
    return rows.map(rowToReadingTurn);
  }

  listReadingDagTurns(sessionId: string): ReadingDagTurn[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM reading_turns WHERE session_id = ? ORDER BY ordinal ASC, created_at_ms ASC',
      )
      .all(sessionId) as ReadingTurnRow[];
    return rows.map(rowToReadingDagTurn);
  }

  // ── Wave 18A: Inquiry Paths Ledger, Hot Limits, Live Plan Change, Non-Blocking Author Suspension & Living Gap Tree ──

  upsertInquiryPath(
    entry: Omit<InquiryPathEntry, 'createdAtMs' | 'updatedAtMs'> & {
      readonly createdAtMs?: number;
      readonly updatedAtMs?: number;
    },
  ): InquiryPathEntry {
    const normalizedKey = normalizeInquiryPathKey(entry.pathKey || entry.topic);
    const nowMs = entry.updatedAtMs ?? Date.now();
    const createdMs = entry.createdAtMs ?? nowMs;
    this.db
      .prepare(
        `INSERT INTO inquiry_paths (
          run_id, path_key, topic, kind, status, reason, author_constraint, node_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, path_key) DO UPDATE SET
          topic = excluded.topic,
          kind = excluded.kind,
          status = excluded.status,
          reason = COALESCE(excluded.reason, inquiry_paths.reason),
          author_constraint = COALESCE(excluded.author_constraint, inquiry_paths.author_constraint),
          node_id = COALESCE(excluded.node_id, inquiry_paths.node_id),
          updated_at = excluded.updated_at`,
      )
      .run(
        entry.runId,
        normalizedKey,
        entry.topic.trim(),
        entry.kind,
        entry.status,
        entry.reason?.trim() || null,
        entry.authorConstraint?.trim() || null,
        entry.nodeId?.trim() || null,
        createdMs,
        nowMs,
      );
    return this.getInquiryPath(entry.runId, normalizedKey)!;
  }

  getInquiryPath(runId: string, pathKeyOrTopic: string): InquiryPathEntry | undefined {
    const normalizedKey = normalizeInquiryPathKey(pathKeyOrTopic);
    try {
      const row = this.db
        .prepare('SELECT * FROM inquiry_paths WHERE run_id = ? AND path_key = ?')
        .get(runId, normalizedKey) as PathRow | undefined;
      return row ? rowToPathEntry(row) : undefined;
    } catch (err) {
      if (
        this.readonlyMode &&
        /no such table/i.test(err instanceof Error ? err.message : String(err))
      ) {
        return undefined;
      }
      throw err;
    }
  }

  listInquiryPaths(
    runId: string,
    filter?: { readonly status?: InquiryPathStatus; readonly kind?: InquiryPathKind },
  ): InquiryPathEntry[] {
    try {
      const clauses = ['run_id = ?'];
      const args: unknown[] = [runId];
      if (filter?.status) {
        clauses.push('status = ?');
        args.push(filter.status);
      }
      if (filter?.kind) {
        clauses.push('kind = ?');
        args.push(filter.kind);
      }
      const rows = this.db
        .prepare(
          `SELECT * FROM inquiry_paths WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, path_key ASC`,
        )
        .all(...args) as PathRow[];
      return rows.map(rowToPathEntry);
    } catch (err) {
      if (
        this.readonlyMode &&
        /no such table/i.test(err instanceof Error ? err.message : String(err))
      ) {
        return [];
      }
      throw err;
    }
  }

  isRejectedPathWithoutRebuttal(
    runId: string,
    pathKeyOrTopic: string,
    rebuttalToReason?: string,
  ): { readonly blocked: boolean; readonly matchedEntry?: InquiryPathEntry } {
    const normalizedKey = normalizeInquiryPathKey(pathKeyOrTopic);
    const rejected = this.listInquiryPaths(runId, { status: 'rejected_with_reason' });
    const match = rejected.find(
      (entry) =>
        entry.pathKey === normalizedKey || normalizeInquiryPathKey(entry.topic) === normalizedKey,
    );
    if (!match) return { blocked: false };
    const rebuttal = rebuttalToReason?.trim() ?? '';
    if (rebuttal.length >= 6) {
      return { blocked: false, matchedEntry: match };
    }
    return { blocked: true, matchedEntry: match };
  }

  getRunLimits(runId: string): DeepInquiryRuntimeLimits {
    const summary = this.getRunSummary(runId);
    const config = this.getRunConfig(runId);
    return resolveDeepInquiryRuntimeLimits(
      summary?.runtimeLimits ??
        config?.runtimeLimits ??
        (config
          ? {
              maxDepth: config.depth,
              sisterParallel: config.sisterParallel,
            }
          : undefined),
    );
  }

  updateRunLimits(
    runId: string,
    patch: RuntimeLimitsPatch,
    nowMs = Date.now(),
  ): { readonly limits: DeepInquiryRuntimeLimits; readonly summary?: DeepInquiryRunSummary } {
    return this.transaction(() => {
      const current = this.getRunLimits(runId);
      const next = resolveDeepInquiryRuntimeLimits(patch, current);
      const config = this.getRunConfig(runId);
      const summary = this.updateRun(runId, {
        runtimeLimits: next,
        ...(config
          ? {
              config: {
                ...config,
                depth: next.maxDepth,
                sisterParallel: next.sisterParallel,
                runtimeLimits: next,
              },
            }
          : {}),
        updatedAtMs: nowMs,
      });
      return { limits: next, summary };
    });
  }

  getRunUserInstructions(runId: string): string[] {
    const summary = this.getRunSummary(runId);
    const config = this.getRunConfig(runId);
    return dedupeNonEmptyStrings([
      ...(summary?.userInstructions ?? []),
      ...(config?.userInstructions ?? []),
      ...(config?.authorNote ? [config.authorNote] : []),
    ]);
  }

  appendRunUserInstructions(
    runId: string,
    instructions: readonly string[],
    nowMs = Date.now(),
  ): string[] {
    return this.transaction(() => {
      const merged = dedupeNonEmptyStrings([
        ...this.getRunUserInstructions(runId),
        ...instructions,
      ]);
      const config = this.getRunConfig(runId);
      this.updateRun(runId, {
        userInstructions: merged,
        ...(config ? { config: { ...config, userInstructions: merged } } : {}),
        updatedAtMs: nowMs,
      });
      return merged;
    });
  }

  applyPlanChange(
    runId: string,
    op: PlanChangeOp,
    nowMs = Date.now(),
  ): {
    readonly ok: boolean;
    readonly error?: string;
    readonly affectedCardId?: string;
    readonly affectedNodeId?: string;
    readonly prunedNodeIds?: string[];
  } {
    return this.transaction(() => {
      const run = this.getRunSummary(runId);
      if (!run) return { ok: false, error: `run-not-found:${runId}` };

      switch (op.op) {
        case 'add_card': {
          const node = this.getNode(op.nodeId);
          if (!node || node.runId !== runId) {
            return { ok: false, error: `node-not-found:${op.nodeId}` };
          }
          if (node.lifecycleState === 'cancelled') {
            return { ok: false, error: `node-cancelled:${op.nodeId}` };
          }
          const cards = this.listCards(runId);
          const cardId = `card-hot-${randomUUID().slice(0, 8)}`;
          this.upsertCard(
            {
              cardId,
              runId,
              nodeId: op.nodeId,
              sisterId: op.sisterId?.trim() || 'custom-specialist',
              sisterPersona: op.sisterPersona?.trim() || op.title?.trim() || '增派调查专家',
              question: op.question.trim(),
              status: 'pending',
              updatedAtMs: nowMs,
            },
            cards.length,
          );
          // Reopen completed/partial node into executing without disturbing running cards on other branches.
          if (node.lifecycleState === 'completed' || node.lifecycleState === 'partial') {
            this.upsertNode({
              ...node,
              status: 'pending',
              lifecycleState: 'executing',
              updatedAtMs: nowMs,
            });
          }
          return { ok: true, affectedCardId: cardId, affectedNodeId: op.nodeId };
        }

        case 'reassign_card': {
          const card = this.getCard(op.cardId);
          if (!card || card.runId !== runId) {
            return { ok: false, error: `card-not-found:${op.cardId}` };
          }
          if (card.status === 'running' || card.status === 'completed') {
            return { ok: false, error: `cannot-reassign-card-in-status:${card.status}` };
          }
          this.db
            .prepare(
              `UPDATE inquiry_cards
               SET question = ?, sister_id = ?, sister_persona = ?, status = 'pending', error_reason = NULL, retry_state_json = NULL, updated_at_ms = ?
               WHERE card_id = ?`,
            )
            .run(
              op.question?.trim() || card.question,
              op.sisterId?.trim() || card.sisterId,
              op.sisterPersona?.trim() || card.sisterPersona,
              nowMs,
              card.cardId,
            );
          return { ok: true, affectedCardId: card.cardId, affectedNodeId: card.nodeId };
        }

        case 'cancel_card': {
          const card = this.getCard(op.cardId);
          if (!card || card.runId !== runId) {
            return { ok: false, error: `card-not-found:${op.cardId}` };
          }
          if (card.status === 'completed') {
            return { ok: false, error: 'cannot-cancel-completed-card' };
          }
          if (card.status === 'running') {
            return { ok: false, error: 'cannot-cancel-running-card-midflight' };
          }
          this.upsertCard({
            ...card,
            status: 'interrupted',
            errorReason: op.reason?.trim() || 'cancelled-by-plan-change',
            retryState: undefined,
            updatedAtMs: nowMs,
          });
          return { ok: true, affectedCardId: card.cardId, affectedNodeId: card.nodeId };
        }

        case 'add_child_node': {
          const parents: InquiryNodeView[] = [];
          for (const pid of op.parentNodeIds) {
            const p = this.getNode(pid);
            if (!p || p.runId !== runId) {
              return { ok: false, error: `parent-node-not-found:${pid}` };
            }
            parents.push(p);
          }
          const parentIds = dedupeNonEmptyStrings(op.parentNodeIds);
          const realDepth = Math.min(
            12,
            Math.max(...parents.map((p) => p.realDepth ?? p.depth)) + 1,
          );
          const nodeKind: InquiryDagNodeKind =
            parentIds.length > 1 ? 'join' : (op.nodeKind ?? 'possibility');
          const pathKey = normalizeInquiryPathKey(op.pathKey || op.title);
          const inheritedInstructions = dedupeNonEmptyStrings([
            ...this.getRunUserInstructions(runId),
            ...parents.flatMap((p) => p.userInstructions ?? []),
            ...(op.userInstructions ?? []),
          ]);
          const blockedBy = parents
            .filter((p) => p.lifecycleState === 'awaiting_author')
            .map((p) => p.nodeId);
          const allNodes = this.listNodes(runId);
          const nodeId = `node-${nodeKind}-${randomUUID().slice(0, 8)}`;
          this.upsertNode(
            {
              nodeId,
              runId,
              kind: nodeKind === 'join' ? 'join_merge' : 'fork_branch',
              depth: realDepth,
              realDepth,
              nodeKind,
              lifecycleState: 'planning',
              status: blockedBy.length > 0 ? 'blocked' : 'pending',
              title: op.title.trim(),
              question: op.question.trim(),
              coveredByCardIds: [],
              coverageStatus: 'gap',
              parentNodeIds: parentIds,
              blockedByNodeIds: blockedBy,
              ...(op.anchorRef ? { anchorRef: op.anchorRef } : {}),
              userInstructions: inheritedInstructions,
              pathKey,
              updatedAtMs: nowMs,
            },
            allNodes.length,
          );
          for (const pid of parentIds) {
            this.insertEdge(runId, {
              fromNodeId: pid,
              toNodeId: nodeId,
              edgeKind: parentIds.length > 1 ? 'join' : 'fork',
            });
          }
          this.upsertInquiryPath({
            runId,
            pathKey,
            topic: op.title.trim(),
            kind: nodeKind === 'gap' ? 'gap' : 'possibility',
            status: 'active',
            nodeId,
            updatedAtMs: nowMs,
          });
          return { ok: true, affectedNodeId: nodeId };
        }

        case 'prune_branch': {
          const target = this.getNode(op.nodeId);
          if (!target || target.runId !== runId) {
            return { ok: false, error: `node-not-found:${op.nodeId}` };
          }
          const allNodes = this.listNodes(runId);
          const allEdges = this.listEdges(runId);
          const descendants = new Set<string>([target.nodeId]);
          let expanded = true;
          while (expanded) {
            expanded = false;
            for (const n of allNodes) {
              if (descendants.has(n.nodeId)) continue;
              const parents = n.parentNodeIds ?? [];
              const edgeParents = allEdges
                .filter((e) => e.toNodeId === n.nodeId)
                .map((e) => e.fromNodeId);
              const allParents = dedupeNonEmptyStrings([...parents, ...edgeParents]);
              if (allParents.length > 0 && allParents.every((pid) => descendants.has(pid))) {
                descendants.add(n.nodeId);
                expanded = true;
              }
            }
          }

          const prunedNodeIds: string[] = [];
          const allCards = this.listCards(runId);
          for (const nid of descendants) {
            const node = allNodes.find((n) => n.nodeId === nid);
            if (!node) continue;
            const isDone = node.lifecycleState
              ? node.lifecycleState === 'completed'
              : node.status === 'completed';
            if (isDone) continue;
            this.upsertNode({
              ...node,
              status: 'blocked',
              lifecycleState: 'cancelled',
              pendingAuthorPrompt: undefined,
              errorReason: op.reason?.trim() || 'pruned-by-plan-change',
              updatedAtMs: nowMs,
            });
            prunedNodeIds.push(nid);
            // Cancel only pending/error/interrupted cards; never kill mid-flight running or completed cards.
            for (const c of allCards) {
              if (c.nodeId === nid && c.status !== 'running' && c.status !== 'completed') {
                this.upsertCard({
                  ...c,
                  status: 'interrupted',
                  errorReason: op.reason?.trim() || 'branch-pruned',
                  retryState: undefined,
                  updatedAtMs: nowMs,
                });
              }
            }
          }

          if (op.recordAsRejected !== false) {
            const pathKey = target.pathKey || normalizeInquiryPathKey(target.title);
            this.upsertInquiryPath({
              runId,
              pathKey,
              topic: target.title,
              kind: target.nodeKind === 'gap' ? 'gap' : 'possibility',
              status: 'rejected_with_reason',
              reason: op.reason?.trim() || '作者/总控剪枝否决',
              ...(op.authorConstraint ? { authorConstraint: op.authorConstraint } : {}),
              nodeId: target.nodeId,
              updatedAtMs: nowMs,
            });
          }

          this.syncPendingAuthorDecisionCount(runId, nowMs);
          return { ok: true, affectedNodeId: target.nodeId, prunedNodeIds };
        }
      }
    });
  }

  private collectDownstreamNodeIds(runId: string, rootNodeId: string): string[] {
    const allNodes = this.listNodes(runId);
    const allEdges = this.listEdges(runId);
    const visited = new Set<string>([rootNodeId]);
    const queue = [rootNodeId];
    const downstream: string[] = [];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const n of allNodes) {
        if (visited.has(n.nodeId)) continue;
        const isChild =
          (n.parentNodeIds?.includes(cur) ?? false) ||
          allEdges.some((e) => e.fromNodeId === cur && e.toNodeId === n.nodeId);
        if (isChild) {
          visited.add(n.nodeId);
          downstream.push(n.nodeId);
          queue.push(n.nodeId);
        }
      }
    }
    return downstream;
  }

  private syncPendingAuthorDecisionCount(runId: string, nowMs = Date.now()): number {
    const awaitingNodes = this.listNodes(runId).filter(
      (n) => n.lifecycleState === 'awaiting_author' && n.pendingAuthorPrompt !== undefined,
    );
    const unresolvedContradictions = this.listContradictions(runId).filter(
      (c) => !c.authorRuling && c.recommendedDisposition === 'escalate_to_author',
    );
    const count = Math.max(awaitingNodes.length, unresolvedContradictions.length);
    this.updateRun(runId, { pendingAuthorDecisionCount: count, updatedAtMs: nowMs });
    return count;
  }

  suspendBranchForAuthor(
    runId: string,
    nodeId: string,
    prompt: InquiryPendingAuthorPrompt,
    nowMs = Date.now(),
  ): {
    readonly ok: boolean;
    readonly node?: InquiryNodeView;
    readonly blockedDownstreamNodeIds: string[];
  } {
    return this.transaction(() => {
      const target = this.getNode(nodeId);
      if (!target || target.runId !== runId) {
        return { ok: false, blockedDownstreamNodeIds: [] };
      }
      const enrichedPrompt: InquiryPendingAuthorPrompt = {
        ...prompt,
        createdAtMs: prompt.createdAtMs ?? nowMs,
      };
      const priorRow = this.db
        .prepare('SELECT suspended_from_state FROM inquiry_nodes WHERE node_id = ?')
        .get(nodeId) as { suspended_from_state?: InquiryNodeLifecycleState | null } | undefined;
      const suspendedFromState: InquiryNodeLifecycleState | null =
        target.lifecycleState && target.lifecycleState !== 'awaiting_author'
          ? target.lifecycleState
          : (priorRow?.suspended_from_state ?? null);

      const updated = this.upsertNode({
        ...target,
        status: 'blocked',
        lifecycleState: 'awaiting_author',
        pendingAuthorPrompt: enrichedPrompt,
        updatedAtMs: nowMs,
      });
      this.db
        .prepare('UPDATE inquiry_nodes SET suspended_from_state = ? WHERE node_id = ?')
        .run(suspendedFromState, nodeId);

      const downstreamIds = this.collectDownstreamNodeIds(runId, nodeId);
      for (const did of downstreamIds) {
        const dNode = this.getNode(did);
        if (
          !dNode ||
          dNode.lifecycleState === 'completed' ||
          dNode.lifecycleState === 'cancelled'
        ) {
          continue;
        }
        const nextBlockedBy = dedupeNonEmptyStrings([...(dNode.blockedByNodeIds ?? []), nodeId]);
        this.upsertNode({
          ...dNode,
          status: 'blocked',
          blockedByNodeIds: nextBlockedBy,
          updatedAtMs: nowMs,
        });
      }

      this.syncPendingAuthorDecisionCount(runId, nowMs);
      return { ok: true, node: updated, blockedDownstreamNodeIds: downstreamIds };
    });
  }

  resolveBranchRuling(
    runId: string,
    ruling: Omit<AuthorRulingInput, 'projectPath' | 'runId'>,
    nowMs = Date.now(),
  ): {
    readonly ok: boolean;
    readonly error?: string;
    readonly node?: InquiryNodeView;
    readonly unblockedNodeIds: string[];
    readonly recordedPath?: InquiryPathEntry;
  } {
    return this.transaction(() => {
      const allNodes = this.listNodes(runId);
      const target = ruling.nodeId
        ? allNodes.find((n) => n.nodeId === ruling.nodeId)
        : ruling.pathKey
          ? allNodes.find((n) => n.pathKey === normalizeInquiryPathKey(ruling.pathKey!))
          : allNodes.find((n) => n.lifecycleState === 'awaiting_author');

      const constraintAdditions = dedupeNonEmptyStrings([
        ...(ruling.authorConstraints ?? []),
        ...(ruling.overrideNote?.trim() ? [ruling.overrideNote.trim()] : []),
      ]);
      if (constraintAdditions.length > 0) {
        this.appendRunUserInstructions(runId, constraintAdditions, nowMs);
      }

      if (!target) {
        if (!ruling.pathKey) {
          return { ok: false, error: 'no-awaiting-node-or-path-found', unblockedNodeIds: [] };
        }
        const pathKey = normalizeInquiryPathKey(ruling.pathKey);
        const existingPath = this.getInquiryPath(runId, pathKey);
        const statusMap: Record<AuthorRulingInput['action'], InquiryPathStatus> = {
          approve: 'approved',
          override: 'approved',
          reject: 'rejected_with_reason',
          defer: 'deferred',
          intentionally_blank: 'intentionally_blank',
        };
        const recorded = this.upsertInquiryPath({
          runId,
          pathKey,
          topic: existingPath?.topic ?? ruling.pathKey,
          kind: existingPath?.kind ?? 'possibility',
          status: statusMap[ruling.action],
          reason: ruling.overrideNote?.trim() || `作者裁决：${ruling.action}`,
          ...(constraintAdditions.length > 0
            ? { authorConstraint: constraintAdditions.join('；') }
            : {}),
          updatedAtMs: nowMs,
        });
        this.syncPendingAuthorDecisionCount(runId, nowMs);
        return { ok: true, unblockedNodeIds: [], recordedPath: recorded };
      }

      const canonicalRuling: InquiryCanonicalRuling = {
        action: ruling.action,
        ...(ruling.overrideNote?.trim() ? { overrideNote: ruling.overrideNote.trim() } : {}),
        ...(constraintAdditions.length > 0 ? { authorConstraints: constraintAdditions } : {}),
        ...(ruling.selectedOptionIds?.length
          ? { selectedOptionIds: ruling.selectedOptionIds }
          : {}),
        decidedAtMs: nowMs,
      };
      const mergedNodeInstructions = dedupeNonEmptyStrings([
        ...(target.userInstructions ?? []),
        ...constraintAdditions,
      ]);
      const pathKey = target.pathKey || normalizeInquiryPathKey(target.title);
      const nodeCards = this.listCards(runId).filter((c) => c.nodeId === target.nodeId);
      const hasCompletedCard = nodeCards.some((c) => c.status === 'completed');
      const suspendedRow = this.db
        .prepare('SELECT suspended_from_state FROM inquiry_nodes WHERE node_id = ?')
        .get(target.nodeId) as
        | { suspended_from_state?: InquiryNodeLifecycleState | null }
        | undefined;
      const suspendedFromState = suspendedRow?.suspended_from_state ?? null;

      let nextStatus: InquiryNodeView['status'] = 'pending';
      let nextLifecycle: InquiryNodeLifecycleState = hasCompletedCard ? 'deciding' : 'planning';
      let nextPathStatus: InquiryPathStatus = 'approved';

      if (ruling.action === 'approve' && suspendedFromState === 'disposing') {
        nextLifecycle = 'diverging';
      } else if (ruling.action === 'reject') {
        nextStatus = 'blocked';
        nextLifecycle = 'cancelled';
        nextPathStatus = 'rejected_with_reason';
      } else if (ruling.action === 'defer') {
        nextStatus = 'blocked';
        nextLifecycle = 'partial';
        nextPathStatus = 'deferred';
      } else if (ruling.action === 'intentionally_blank') {
        nextStatus = 'completed';
        nextLifecycle = 'completed';
        nextPathStatus = 'intentionally_blank';
      }

      const updatedNode = this.upsertNode({
        ...target,
        status: nextStatus,
        lifecycleState: nextLifecycle,
        pendingAuthorPrompt: undefined,
        canonicalRuling,
        userInstructions: mergedNodeInstructions,
        ...(ruling.action === 'intentionally_blank'
          ? { summaryExcerpt: ruling.overrideNote?.trim() || '作者明确决定此处刻意留白' }
          : {}),
        updatedAtMs: nowMs,
      });
      this.db
        .prepare('UPDATE inquiry_nodes SET suspended_from_state = NULL WHERE node_id = ?')
        .run(target.nodeId);

      const recordedPath = this.upsertInquiryPath({
        runId,
        pathKey,
        topic: target.title,
        kind: target.nodeKind === 'gap' ? 'gap' : 'possibility',
        status: nextPathStatus,
        reason: ruling.overrideNote?.trim() || `作者拍板：${ruling.action}`,
        ...(constraintAdditions.length > 0
          ? { authorConstraint: constraintAdditions.join('；') }
          : {}),
        nodeId: target.nodeId,
        updatedAtMs: nowMs,
      });

      const unblockedNodeIds: string[] = [];
      const downstreamIds = this.collectDownstreamNodeIds(runId, target.nodeId);
      const allEdges = this.listEdges(runId);

      // Fixed-point convergence for `reject` cascades so diamond DAGs (P -> C1 -> C2 & P -> C2) cancel cleanly!
      const cancelledByReject = new Set<string>();
      if (ruling.action === 'reject') {
        const refreshedNodes = this.listNodes(runId);
        for (const n of refreshedNodes) {
          if (n.lifecycleState === 'cancelled') cancelledByReject.add(n.nodeId);
        }
        cancelledByReject.add(target.nodeId);
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (const did of downstreamIds) {
            if (cancelledByReject.has(did)) continue;
            const dNode = refreshedNodes.find((n) => n.nodeId === did);
            if (!dNode) continue;
            const isDone = dNode.lifecycleState
              ? dNode.lifecycleState === 'completed'
              : dNode.status === 'completed';
            if (isDone) continue;
            const edgeParents = allEdges.filter((e) => e.toNodeId === did).map((e) => e.fromNodeId);
            const allParents = dedupeNonEmptyStrings([
              ...(dNode.parentNodeIds ?? []),
              ...edgeParents,
            ]);
            if (allParents.length > 0 && allParents.every((pid) => cancelledByReject.has(pid))) {
              cancelledByReject.add(did);
              expanded = true;
            }
          }
        }
      }

      for (const did of downstreamIds) {
        const dNode = this.getNode(did);
        if (!dNode) continue;
        const remainingBlockers = (dNode.blockedByNodeIds ?? []).filter((b) => b !== target.nodeId);
        const dInstructions = dedupeNonEmptyStrings([
          ...(dNode.userInstructions ?? []),
          ...constraintAdditions,
        ]);
        if (ruling.action === 'reject' && cancelledByReject.has(did)) {
          this.upsertNode({
            ...dNode,
            status: 'blocked',
            lifecycleState: 'cancelled',
            blockedByNodeIds: remainingBlockers,
            userInstructions: dInstructions,
            updatedAtMs: nowMs,
          });
          continue;
        }
        const canUnblock =
          remainingBlockers.length === 0 &&
          dNode.lifecycleState !== 'awaiting_author' &&
          dNode.lifecycleState !== 'completed' &&
          dNode.lifecycleState !== 'cancelled';
        this.upsertNode({
          ...dNode,
          status: canUnblock ? 'pending' : dNode.status,
          blockedByNodeIds: remainingBlockers,
          userInstructions: dInstructions,
          updatedAtMs: nowMs,
        });
        if (canUnblock) unblockedNodeIds.push(did);
      }

      this.syncPendingAuthorDecisionCount(runId, nowMs);
      return { ok: true, node: updatedNode, unblockedNodeIds, recordedPath };
    });
  }

  buildLivingGapTreeSnapshot(runId: string, nowMs = Date.now()): LivingGapTreeSnapshot | undefined {
    const summary = this.getRunSummary(runId);
    if (!summary) return undefined;
    return buildLivingGapTreeSnapshotFromData({
      summary,
      limits: this.getRunLimits(runId),
      userInstructions: this.getRunUserInstructions(runId),
      nodes: this.listNodes(runId),
      cards: this.listCards(runId),
      paths: this.listInquiryPaths(runId),
      nowMs,
    });
  }

  deleteRunCascade(runId: string): { hadRow: boolean; removedDbRows: number } {
    return deleteInquiryRowsByColumn(this.db, 'run_id', 'inquiry_runs', runId);
  }

  deleteReadingSessionCascade(sessionId: string): { hadRow: boolean; removedDbRows: number } {
    return deleteInquiryRowsByColumn(this.db, 'session_id', 'reading_sessions', sessionId);
  }
}

export function deleteInquiryRowsByColumn(
  db: Database.Database,
  columnName: 'run_id' | 'session_id',
  primaryTable: 'inquiry_runs' | 'reading_sessions',
  targetId: string,
): { hadRow: boolean; removedDbRows: number } {
  const allTables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const matched = allTables
    .map((t) => t.name)
    .filter((name) =>
      (
        db.prepare(`PRAGMA table_info("${name.replace(/"/g, '""')}")`).all() as Array<{
          name?: string;
        }>
      ).some((col) => col.name === columnName),
    );
  let removedDbRows = 0;
  let hadRow = false;
  db.transaction((id: string) => {
    for (const tbl of matched) {
      if (tbl === primaryTable) continue;
      try {
        removedDbRows += db
          .prepare(`DELETE FROM "${tbl.replace(/"/g, '""')}" WHERE ${columnName} = ?`)
          .run(id).changes;
      } catch {
        /* FK cascade */
      }
    }
    if (matched.includes(primaryTable)) {
      const res = db.prepare(`DELETE FROM "${primaryTable}" WHERE ${columnName} = ?`).run(id);
      hadRow = res.changes > 0;
      removedDbRows += res.changes;
    }
  })(targetId);
  try {
    db.pragma('wal_checkpoint(PASSIVE)');
  } catch {
    /* best-effort checkpoint */
  }
  return { hadRow, removedDbRows };
}

const storesByProject = new Map<string, DeepInquirySqliteStore>();

function normalizeInquiryProjectLexicalKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
}

function normalizeInquiryProjectRealKey(projectPath: string): string {
  let resolved = path.resolve(projectPath);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    /* lexical fallback */
  }
  return foldPathForDenyOrKey(resolved);
}

const isSameInquiryProjectPath = (a: string, b: string): boolean =>
  normalizeInquiryProjectRealKey(a) === normalizeInquiryProjectRealKey(b) ||
  normalizeInquiryProjectLexicalKey(a) === normalizeInquiryProjectLexicalKey(b);

function isSameOrInsideInquiryProjectPath(candidate: string, targetRoot: string): boolean {
  for (const [cand, root] of [
    [normalizeInquiryProjectRealKey(candidate), normalizeInquiryProjectRealKey(targetRoot)],
    [normalizeInquiryProjectLexicalKey(candidate), normalizeInquiryProjectLexicalKey(targetRoot)],
  ] as const) {
    if (cand === root) return true;
    const rel = path.relative(root, cand);
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return true;
  }
  return false;
}

export function isDeepInquiryStoreOpen(projectPath: string): boolean {
  for (const [key, store] of storesByProject) {
    if (
      (isSameInquiryProjectPath(key, projectPath) ||
        isSameInquiryProjectPath(store.projectPath, projectPath)) &&
      store.isOpen()
    ) {
      return true;
    }
  }
  return false;
}

export function getDeepInquiryStore(
  projectPath: string,
  opts?: { reconcileOrphansOnOpen?: boolean },
): DeepInquirySqliteStore {
  const normalized = path.resolve(projectPath);
  for (const [key, existing] of storesByProject) {
    if (
      isSameInquiryProjectPath(key, normalized) ||
      isSameInquiryProjectPath(existing.projectPath, normalized)
    ) {
      if (existing.isOpen()) return existing;
      storesByProject.delete(key);
    }
  }
  const created = new DeepInquirySqliteStore(normalized, opts);
  storesByProject.set(normalized, created);
  return created;
}

/** Pure read-only accessor: zero mkdir/DDL/WAL/orphan-reconcile side effects on clean projects or `00000` sandbox. */
export function withExistingDeepInquiryStoreReadonly<T>(
  projectPath: string,
  fn: (store: DeepInquirySqliteStore) => T,
  fallback: T,
): T {
  const normalized = path.resolve(projectPath);
  const isShowcase = isShowcaseSandboxTarget({ projectDir: normalized });
  if (!isShowcase) {
    for (const [key, existing] of storesByProject) {
      if (
        isSameInquiryProjectPath(key, normalized) ||
        isSameInquiryProjectPath(existing.projectPath, normalized)
      ) {
        if (existing.isOpen()) return fn(existing);
        storesByProject.delete(key);
      }
    }
  }
  if (!hasInquiryDbOnDisk(normalized)) return fallback;
  let ro: DeepInquirySqliteStore | undefined;
  try {
    ro = new DeepInquirySqliteStore(normalized, { readonly: true, reconcileOrphansOnOpen: false });
    return fn(ro);
  } catch (err) {
    if (isShowcase) return fallback;
    if (
      /no such table|SQLITE_NOTADB|SQLITE_CANTOPEN|SQLITE_READONLY/i.test(
        err instanceof Error ? err.message : String(err),
      )
    ) {
      return fallback;
    }
    throw err;
  } finally {
    ro?.close();
  }
}

export function closeDeepInquiryStoreForProject(projectPath: string): void {
  for (const [key, store] of [...storesByProject.entries()]) {
    if (
      isSameOrInsideInquiryProjectPath(key, projectPath) ||
      isSameOrInsideInquiryProjectPath(store.projectPath, projectPath)
    ) {
      storesByProject.delete(key);
      store.close();
    }
  }
}

export const closeDeepInquiryStore = (projectPath: string): void =>
  closeDeepInquiryStoreForProject(projectPath);

export function closeAllDeepInquiryStores(): void {
  const sharedProjects = new Set<string>();
  for (const [key, store] of [...storesByProject.entries()]) {
    storesByProject.delete(key);
    if (store.dbPath === resolveProjectSqlitePath(store.projectPath))
      sharedProjects.add(store.projectPath);
    store.close();
  }
  for (const projectPath of sharedProjects) closeProjectSqliteDatabase(projectPath);
}
