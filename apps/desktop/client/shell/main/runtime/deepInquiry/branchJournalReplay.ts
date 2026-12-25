import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  BRANCH_JOURNAL_FILENAME,
  WORKSPACE_DIRECTORY_NAME,
  branchJournalFileSchema,
  customTableOpSchema,
  customTableRowSchema,
  customWorldTableDefSchema,
  doesEffectiveRatingTrackAllowAdult,
  feedbackLedgerWriteRequestSchema,
  hindsightRetainInputSchema,
  writeWorldStateRequestSchema,
  type BranchJournalFile,
  type BranchJournalOp,
  type BranchJournalOpKind,
  type BranchJournalOpSummary,
  type CustomTableOpInput,
  type CustomTableRow,
  type CustomWorldTableDef,
  type EffectiveRatingTrack,
  type HindsightRatingScope,
  type WorldPatchInput,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { isDbOpen } from '@closure/storage-engine/db';
import { upsertFeedbackLedger } from '@closure/storage-engine/db/feedbackLedgerRepository';
import { resolveAuthoritativeProjectId } from '@closure/storage-engine/db/projectDatabase';
import {
  mutateCustomWorldTable,
  upsertCustomWorldTable,
} from '@closure/storage-engine/db/worldCustomTablesRepository';
import { insertWorldSlice, resolveWorldSubjectIdentity } from '../../db/worldStateRepository';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { valueContainsAdultSignal } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { retainHindsightMemory } from '@closure/storage-engine/runtime/hindsight/retain';
import { acquireProjectHindsightDbForRead } from '@closure/storage-engine/runtime/hindsight/store';

// ── Types ──

export interface GlobalProposalSurfaceNote {
  opId: string;
  summary: string;
  content: string;
  domain?: string;
  createdAt: string;
  payload: Record<string, unknown>;
}

export interface RejectedJournalOp {
  opId: string;
  kind: BranchJournalOpKind;
  reason: 'dual_track_adult_rejected' | 'invalid_payload';
  detail: string;
}

export interface FailedJournalOp {
  opId: string;
  kind: BranchJournalOpKind;
  error: string;
}

export interface BranchJournalReplayResult {
  ok: boolean;
  appliedOpIds: string[];
  skippedDuplicateOpIds: string[];
  rejectedOps: RejectedJournalOp[];
  failedOps: FailedJournalOp[];
  globalProposalsToSurface: GlobalProposalSurfaceNote[];
  warnings: string[];
  hindsightChanged: boolean;
  worldChanged: boolean;
}

export interface ReplayBranchJournalInput {
  mainProjectPath: string;
  journal: BranchJournalFile | null;
  effectiveRatingTrack: EffectiveRatingTrack;
  projectIdOverride?: string;
}

// ── Journal Parsing & Summarization ──

export function parseBranchJournalContent(
  rawText: string | null | undefined,
): BranchJournalFile | null {
  if (!rawText || !rawText.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(rawText);
    const validated = branchJournalFileSchema.safeParse(parsed);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

export function readBranchJournalFileSync(dirPath: string): BranchJournalFile | null {
  const filePath = path.join(path.resolve(dirPath), BRANCH_JOURNAL_FILENAME);
  if (!existsSync(filePath)) return null;
  try {
    return parseBranchJournalContent(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function summarizeBranchJournalOps(
  journal: BranchJournalFile | null,
): BranchJournalOpSummary[] {
  if (!journal) return [];
  return journal.ops.map((op) => ({
    opId: op.opId,
    kind: op.kind,
    ...(op.summary ? { summary: op.summary } : {}),
    ...(op.ratingTrack ? { ratingTrack: op.ratingTrack } : {}),
  }));
}

// ── Persistent Idempotency Ledger (survives derived SQLite invalidation) ──

const REPLAY_LEDGER_FILENAME = 'replayed-journal-ops.json';
const MAX_STORED_REPLAY_IDS = 5000;

interface ReplayedOpsLedger {
  version: 1;
  opIds: string[];
}

function replayLedgerPath(mainProjectPath: string): string {
  return path.join(
    path.resolve(mainProjectPath),
    WORKSPACE_DIRECTORY_NAME,
    'inquiry',
    REPLAY_LEDGER_FILENAME,
  );
}

function loadReplayedOpIds(mainProjectPath: string): Set<string> {
  const filePath = replayLedgerPath(mainProjectPath);
  if (!existsSync(filePath)) return new Set();
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ReplayedOpsLedger>;
    if (Array.isArray(raw.opIds)) {
      return new Set(
        raw.opIds.filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
    }
  } catch {
    // Ignore corrupt ledger and treat as empty
  }
  return new Set();
}

function saveReplayedOpIds(mainProjectPath: string, opIds: ReadonlySet<string>): void {
  const filePath = replayLedgerPath(mainProjectPath);
  mkdirSync(path.dirname(filePath), { recursive: true });
  const list = [...opIds];
  const bounded =
    list.length > MAX_STORED_REPLAY_IDS ? list.slice(list.length - MAX_STORED_REPLAY_IDS) : list;
  const payload: ReplayedOpsLedger = { version: 1, opIds: bounded };
  atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

// ── Fail-Closed Dual-Track Adult Guard ──

function isOpAdultRestricted(op: BranchJournalOp): boolean {
  if (op.ratingTrack && doesEffectiveRatingTrackAllowAdult(op.ratingTrack)) {
    return true;
  }
  const p = op.payload;
  if (p.ratingScope === 'adult_only' || p.rating_scope === 'adult_only') {
    return true;
  }
  if (op.summary && valueContainsAdultSignal(op.summary)) {
    return true;
  }
  return valueContainsAdultSignal(p);
}

function hasHindsightEvidenceOpId(mainProjectPath: string, opId: string): boolean {
  const tag = `branch-journal-op:${opId}`;
  const reader = acquireProjectHindsightDbForRead(mainProjectPath);
  if (!reader) return false;
  try {
    const row = reader.db
      .prepare(
        `SELECT 1 FROM hs_memory_units
         WHERE EXISTS (SELECT 1 FROM json_each(evidence_ids_json) WHERE value = ?)
         LIMIT 1`,
      )
      .get(tag);
    return Boolean(row);
  } catch {
    return false;
  } finally {
    reader.dispose();
  }
}

// ── Individual Op Replayers ──

function replayWorldTableDefine(projectId: string, payload: Record<string, unknown>): void {
  const { schema, tableDef, rows, initialRows, ...flatRest } = payload;
  const defCandidate = (schema ?? tableDef ?? flatRest) as Record<string, unknown>;
  const parsedDef: CustomWorldTableDef = customWorldTableDefSchema.parse(defCandidate);
  const rawRows = rows ?? initialRows;
  const parsedRows: CustomTableRow[] | undefined = Array.isArray(rawRows)
    ? rawRows.map((r) => customTableRowSchema.parse(r))
    : undefined;
  upsertCustomWorldTable(projectId, parsedDef, parsedRows);
}

function replayWorldTableMutate(
  projectId: string,
  opId: string,
  payload: Record<string, unknown>,
): void {
  const tableId = typeof payload.tableId === 'string' ? payload.tableId.trim() : '';
  if (!tableId) {
    throw new Error('world_table_mutate missing tableId');
  }
  const parsedOp = payload.op !== undefined ? customTableOpSchema.parse(payload.op) : undefined;
  const parsedOps = Array.isArray(payload.ops)
    ? payload.ops.map((item) => customTableOpSchema.parse(item))
    : undefined;
  if (!parsedOp && (!parsedOps || parsedOps.length === 0)) {
    throw new Error('world_table_mutate missing op or ops');
  }
  const res = mutateCustomWorldTable({
    projectId,
    tableId,
    op: parsedOp as CustomTableOpInput | undefined,
    ops: parsedOps as CustomTableOpInput[] | undefined,
    storyTime: typeof payload.storyTime === 'number' ? payload.storyTime : 0,
    chapterId: typeof payload.chapterId === 'string' ? payload.chapterId : undefined,
    episodeId: typeof payload.episodeId === 'string' ? payload.episodeId : undefined,
    allowDebt: payload.allowDebt === true,
    allowHistoricalEdit: payload.allowHistoricalEdit === true,
    source: 'deep_inquiry_branch',
    deltaId: opId,
  });
  if (!res.ok) {
    throw new Error(res.error ?? 'world_table_mutate validation failed');
  }
}

function replayWorldSliceOp(
  projectId: string,
  source: 'derived' | 'amendment',
  payload: Record<string, unknown>,
): void {
  const parsed = writeWorldStateRequestSchema.parse(payload);
  const identity = resolveWorldSubjectIdentity(
    projectId,
    parsed.subjects,
    parsed.patches as WorldPatchInput[],
  );
  insertWorldSlice(projectId, parsed.slice, identity.patches, identity.subjects, source, false);
}

function replayFeedbackLedgerWrite(projectId: string, payload: Record<string, unknown>): void {
  const parsed = feedbackLedgerWriteRequestSchema.parse(payload);
  upsertFeedbackLedger(projectId, parsed.episodeId, parsed.artifactKey, parsed.payload);
}

function replayHindsightProjectOp(
  mainProjectPath: string,
  op: BranchJournalOp,
  allowAdult: boolean,
  warnings: string[],
): 'applied' | 'duplicate' {
  if (hasHindsightEvidenceOpId(mainProjectPath, op.opId)) {
    return 'duplicate';
  }
  const raw = { ...op.payload };
  if (raw.scope === 'global') {
    warnings.push(
      `[hindsight] op ${op.opId} requested global scope; coerced strictly to project scope.`,
    );
  }
  const existingEvidence = Array.isArray(raw.evidenceIds)
    ? raw.evidenceIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const tag = `branch-journal-op:${op.opId}`;
  const evidenceIds = existingEvidence.includes(tag)
    ? existingEvidence
    : [...existingEvidence, tag];

  const ratingScope: HindsightRatingScope = allowAdult
    ? raw.ratingScope === 'adult_only'
      ? 'adult_only'
      : 'general'
    : 'general';

  const parsedInput = hindsightRetainInputSchema.parse({
    ...raw,
    scope: 'project',
    ratingScope,
    evidenceIds,
  });

  retainHindsightMemory(mainProjectPath, parsedInput);
  return 'applied';
}

// ── Main Replay Orchestrator ──

export function replayBranchJournal(input: ReplayBranchJournalInput): BranchJournalReplayResult {
  const projectId = resolveAuthoritativeProjectId(input.mainProjectPath, input.projectIdOverride);
  // Strictly Fail-Closed on 00000 showcase sandbox (covering projectDir + authoritative/override projectId)
  assertNotShowcaseSandboxWrite({ projectDir: input.mainProjectPath, projectId });

  const result: BranchJournalReplayResult = {
    ok: true,
    appliedOpIds: [],
    skippedDuplicateOpIds: [],
    rejectedOps: [],
    failedOps: [],
    globalProposalsToSurface: [],
    warnings: [],
    hindsightChanged: false,
    worldChanged: false,
  };

  if (!input.journal || input.journal.ops.length === 0) {
    return result;
  }

  const allowAdult = doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack);
  const replayedSet = loadReplayedOpIds(input.mainProjectPath);
  let ledgerDirty = false;

  for (const op of input.journal.ops) {
    if (replayedSet.has(op.opId)) {
      result.skippedDuplicateOpIds.push(op.opId);
      continue;
    }

    // Fail-Closed dual-track check BEFORE executing any op (including global_proposal_note)
    if (!allowAdult && isOpAdultRestricted(op)) {
      result.rejectedOps.push({
        opId: op.opId,
        kind: op.kind,
        reason: 'dual_track_adult_rejected',
        detail: `Rejected adult-restricted journal op (${op.kind}) on ${input.effectiveRatingTrack} project.`,
      });
      result.warnings.push(
        `[dual-track] Skipped adult-restricted branch journal op ${op.opId} (${op.kind}) on ${input.effectiveRatingTrack} track.`,
      );
      continue;
    }

    if (op.kind === 'global_proposal_note') {
      // NEVER write global DB — surface to Leader for explicit author confirmation
      const content =
        typeof op.payload.content === 'string' && op.payload.content.trim()
          ? op.payload.content.trim()
          : (op.summary ?? JSON.stringify(op.payload));
      result.globalProposalsToSurface.push({
        opId: op.opId,
        summary: op.summary ?? content.slice(0, 80),
        content,
        domain: typeof op.payload.domain === 'string' ? op.payload.domain : undefined,
        createdAt: op.createdAt,
        payload: op.payload,
      });
      replayedSet.add(op.opId);
      ledgerDirty = true;
      continue;
    }

    try {
      if (op.kind === 'hindsight_retain_project') {
        const status = replayHindsightProjectOp(
          input.mainProjectPath,
          op,
          allowAdult,
          result.warnings,
        );
        if (status === 'duplicate') {
          result.skippedDuplicateOpIds.push(op.opId);
        } else {
          result.appliedOpIds.push(op.opId);
          result.hindsightChanged = true;
        }
        replayedSet.add(op.opId);
        ledgerDirty = true;
        continue;
      }

      // Remaining ops write to projects.db via repositories; require open DB
      if (!isDbOpen()) {
        throw new Error(`projects.db is not initialized; cannot replay ${op.kind}`);
      }

      switch (op.kind) {
        case 'world_table_define':
          replayWorldTableDefine(projectId, op.payload);
          result.worldChanged = true;
          break;
        case 'world_table_mutate':
          replayWorldTableMutate(projectId, op.opId, op.payload);
          result.worldChanged = true;
          break;
        case 'write_world_events':
          replayWorldSliceOp(projectId, 'derived', op.payload);
          result.worldChanged = true;
          break;
        case 'amend_world_state':
          replayWorldSliceOp(projectId, 'amendment', op.payload);
          result.worldChanged = true;
          break;
        case 'feedback_ledger_write':
          replayFeedbackLedgerWrite(projectId, op.payload);
          result.worldChanged = true;
          break;
      }

      result.appliedOpIds.push(op.opId);
      replayedSet.add(op.opId);
      ledgerDirty = true;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      result.failedOps.push({ opId: op.opId, kind: op.kind, error: errorMsg });
      result.warnings.push(`[journal-replay] Failed op ${op.opId} (${op.kind}): ${errorMsg}`);
      result.ok = false;
    }
  }

  if (ledgerDirty) {
    saveReplayedOpIds(input.mainProjectPath, replayedSet);
  }

  return result;
}
