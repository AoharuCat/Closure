import { createHash, randomUUID } from 'node:crypto';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { normalizeProjectPathKey } from './drawVariants';

/**
 * W3A Phase 2 (#3): ProposalOverlay — Same-turn uncommitted multi-write proposal overlay.
 *
 * Collects multiple uncommitted write proposals produced within a single Agent turn,
 * isolates ownership per `projectPath` with bounded LRU capacity, detects same-target
 * multi-write & CAS hash drift conflicts (including deleted pre-existing files),
 * recovers cleanly from `conflict_blocked` once conflicts are deselected, and supports:
 *   - Batch accept (`acceptAll`)
 *   - Batch reject (`rejectAll`)
 *   - Per-item toggle (`setProposalSelection`)
 *   - Atomic commit of selected items with LIFO rollback on write failure.
 */

const MAX_OVERLAY_TURNS = 64;

export type OverlayProposalTargetKind =
  | 'chapter'
  | 'asset_card'
  | 'outline'
  | 'scene_graph'
  | 'setting_md'
  | 'promise_registry'
  | 'other';

export type OverlayProposalStatus =
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'applied'
  | 'conflict_blocked'
  | 'rolled_back';

export interface ProposalLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface StageOverlayProposalInput {
  readonly proposalId?: string;
  readonly projectPath?: string;
  readonly toolId: string;
  readonly targetPath: string;
  readonly targetKind: OverlayProposalTargetKind;
  readonly summary: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  /** Whether target file already existed on disk when staged (defaults to `beforeContent.length > 0`). */
  readonly existedBefore?: boolean;
  readonly lineRange?: ProposalLineRange;
  readonly selected?: boolean;
  readonly metadata?: Record<string, unknown>;
}

export interface OverlayProposal {
  readonly proposalId: string;
  readonly turnKey: string;
  readonly projectPath?: string;
  readonly seq: number;
  readonly toolId: string;
  readonly targetPath: string;
  readonly targetKind: OverlayProposalTargetKind;
  readonly summary: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly existedBefore: boolean;
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly lineRange?: ProposalLineRange;
  selected: boolean;
  status: OverlayProposalStatus;
  readonly createdAt: number;
  readonly metadata?: Record<string, unknown>;
}

export interface OverlayConflict {
  readonly kind: 'same-target-overlap' | 'cas-hash-drift';
  readonly targetPath: string;
  readonly proposalIds: readonly string[];
  readonly message: string;
}

export interface OverlayPreviewSummary {
  readonly turnKey: string;
  readonly totalCount: number;
  readonly selectedCount: number;
  readonly pendingCount: number;
  readonly conflicts: readonly OverlayConflict[];
  readonly hasBlockingConflicts: boolean;
  readonly items: ReadonlyArray<{
    readonly proposalId: string;
    readonly seq: number;
    readonly toolId: string;
    readonly targetPath: string;
    readonly targetKind: OverlayProposalTargetKind;
    readonly summary: string;
    readonly selected: boolean;
    readonly status: OverlayProposalStatus;
    readonly addedChars: number;
    readonly removedChars: number;
    readonly beforeHash: string;
    readonly afterHash: string;
  }>;
}

export interface OverlayCommitWriter {
  readCurrentContent(targetPath: string): Promise<string | undefined>;
  writeContent(targetPath: string, content: string): Promise<void>;
  /** Removes a newly-created file during rollback (`existedBefore === false`). */
  removeContent?(targetPath: string): Promise<void>;
}

export interface OverlayCommitResult {
  readonly ok: boolean;
  readonly appliedIds: readonly string[];
  readonly rejectedIds: readonly string[];
  readonly conflicts: readonly OverlayConflict[];
  readonly rolledBackIds: readonly string[];
  readonly error?: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isActionableStatus(status: OverlayProposalStatus): boolean {
  return status === 'pending' || status === 'accepted' || status === 'conflict_blocked';
}

function normalizeTargetPathKey(targetPath: string): string {
  const clean = targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return foldPathForDenyOrKey(clean);
}

export function detectProposalConflicts(
  proposals: readonly OverlayProposal[],
  currentHashesByTarget?: Readonly<Record<string, string | undefined>>,
): OverlayConflict[] {
  const conflicts: OverlayConflict[] = [];
  const selectedActive = proposals.filter((p) => p.selected && isActionableStatus(p.status));

  // 1. Multiple selected whole-file proposals targeting the same file ALWAYS conflict
  //    because sequential full-content writes would silently clobber earlier edits.
  const byTarget = new Map<string, OverlayProposal[]>();
  for (const p of selectedActive) {
    const key = normalizeTargetPathKey(p.targetPath);
    const list = byTarget.get(key) ?? [];
    list.push(p);
    byTarget.set(key, list);
  }
  for (const group of byTarget.values()) {
    if (group.length < 2) continue;
    const displayPath = group[0]!.targetPath;
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const left = group[i]!;
        const right = group[j]!;
        conflicts.push({
          kind: 'same-target-overlap',
          targetPath: displayPath,
          proposalIds: [left.proposalId, right.proposalId],
          message: `proposal-overlay: multiple selected proposals target "${displayPath}" (${left.proposalId} vs ${right.proposalId}); deselect one before committing`,
        });
      }
    }
  }

  // 2. Check external CAS hash drift (including deletion of a previously existing file!)
  if (currentHashesByTarget) {
    for (const p of selectedActive) {
      const hasEntry = Object.prototype.hasOwnProperty.call(currentHashesByTarget, p.targetPath);
      if (!hasEntry) continue;
      const currentHash = currentHashesByTarget[p.targetPath];
      if (currentHash === undefined) {
        if (p.existedBefore) {
          conflicts.push({
            kind: 'cas-hash-drift',
            targetPath: p.targetPath,
            proposalIds: [p.proposalId],
            message: `proposal-overlay: target "${p.targetPath}" was deleted after proposal was staged (expected ${p.beforeHash.slice(0, 12)})`,
          });
        }
        continue;
      }
      if (currentHash !== p.beforeHash) {
        conflicts.push({
          kind: 'cas-hash-drift',
          targetPath: p.targetPath,
          proposalIds: [p.proposalId],
          message: `proposal-overlay: target "${p.targetPath}" modified externally (expected ${p.beforeHash.slice(0, 12)}, got ${currentHash.slice(0, 12)})`,
        });
      }
    }
  }

  return conflicts;
}

interface OverlayTurnBucket {
  projectPath?: string;
  nextSeq: number;
  proposals: OverlayProposal[];
}

export class ProposalOverlayManager {
  private readonly turns = new Map<string, OverlayTurnBucket>();

  private assertBucketProjectMatch(bucket: OverlayTurnBucket, projectPath?: string): void {
    if (!projectPath || !bucket.projectPath) return;
    if (normalizeProjectPathKey(bucket.projectPath) !== normalizeProjectPathKey(projectPath)) {
      throw new Error('proposal-overlay: project-mismatch');
    }
  }

  private touchTurn(turnKey: string, bucket: OverlayTurnBucket): OverlayTurnBucket {
    this.turns.delete(turnKey);
    this.turns.set(turnKey, bucket);
    return bucket;
  }

  private getOrCreate(turnKey: string, projectPath?: string): OverlayTurnBucket {
    const existing = this.turns.get(turnKey);
    if (existing) {
      this.assertBucketProjectMatch(existing, projectPath);
      if (!existing.projectPath && projectPath) {
        existing.projectPath = projectPath;
      }
      return this.touchTurn(turnKey, existing);
    }
    if (this.turns.size >= MAX_OVERLAY_TURNS) {
      const oldest = this.turns.keys().next().value;
      if (oldest !== undefined) this.turns.delete(oldest);
    }
    const created: OverlayTurnBucket = {
      ...(projectPath ? { projectPath } : {}),
      nextSeq: 1,
      proposals: [],
    };
    this.turns.set(turnKey, created);
    return created;
  }

  stageProposal(turnKey: string, input: StageOverlayProposalInput): OverlayProposal {
    const bucket = this.getOrCreate(turnKey, input.projectPath);
    const effectiveProject = input.projectPath ?? bucket.projectPath;
    const existedBefore = input.existedBefore ?? input.beforeContent.length > 0;
    const proposal: OverlayProposal = {
      proposalId: input.proposalId ?? `prop_${randomUUID().slice(0, 12)}`,
      turnKey,
      ...(effectiveProject ? { projectPath: effectiveProject } : {}),
      seq: bucket.nextSeq++,
      toolId: input.toolId,
      targetPath: input.targetPath,
      targetKind: input.targetKind,
      summary: input.summary,
      beforeContent: input.beforeContent,
      afterContent: input.afterContent,
      existedBefore,
      beforeHash: sha256(input.beforeContent),
      afterHash: sha256(input.afterContent),
      ...(input.lineRange ? { lineRange: input.lineRange } : {}),
      selected: input.selected ?? true,
      status: 'pending',
      createdAt: Date.now(),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    bucket.proposals.push(proposal);
    return { ...proposal };
  }

  listProposals(turnKey: string, projectPath?: string): readonly OverlayProposal[] {
    const bucket = this.turns.get(turnKey);
    if (!bucket) return [];
    this.assertBucketProjectMatch(bucket, projectPath);
    return bucket.proposals.map((p) => ({ ...p }));
  }

  setProposalSelection(
    turnKey: string,
    proposalId: string,
    selected: boolean,
    projectPath?: string,
  ): boolean {
    const bucket = this.turns.get(turnKey);
    if (!bucket) return false;
    this.assertBucketProjectMatch(bucket, projectPath);
    const item = bucket.proposals.find((p) => p.proposalId === proposalId);
    if (!item || item.status === 'applied') return false;
    item.selected = selected;
    // Recover previously conflict_blocked items back to pending so deselecting a conflicting
    // proposal immediately unblocks committing the remaining proposal.
    for (const p of bucket.proposals) {
      if (p.status === 'conflict_blocked') {
        p.status = 'pending';
      }
    }
    return true;
  }

  acceptAll(turnKey: string, projectPath?: string): number {
    const bucket = this.turns.get(turnKey);
    if (!bucket) return 0;
    this.assertBucketProjectMatch(bucket, projectPath);
    let count = 0;
    for (const p of bucket.proposals) {
      if (p.status === 'pending' || p.status === 'rejected' || p.status === 'conflict_blocked') {
        p.selected = true;
        p.status = 'accepted';
        count += 1;
      }
    }
    return count;
  }

  rejectAll(turnKey: string, projectPath?: string): number {
    const bucket = this.turns.get(turnKey);
    if (!bucket) return 0;
    this.assertBucketProjectMatch(bucket, projectPath);
    let count = 0;
    for (const p of bucket.proposals) {
      if (p.status !== 'applied') {
        p.selected = false;
        p.status = 'rejected';
        count += 1;
      }
    }
    return count;
  }

  buildPreview(
    turnKey: string,
    currentHashesByTarget?: Readonly<Record<string, string | undefined>>,
    projectPath?: string,
  ): OverlayPreviewSummary {
    const bucket = this.turns.get(turnKey);
    if (bucket) {
      this.assertBucketProjectMatch(bucket, projectPath);
    }
    const proposals = bucket?.proposals ?? [];
    const conflicts = detectProposalConflicts(proposals, currentHashesByTarget);
    return {
      turnKey,
      totalCount: proposals.length,
      selectedCount: proposals.filter((p) => p.selected).length,
      pendingCount: proposals.filter((p) => isActionableStatus(p.status)).length,
      conflicts,
      hasBlockingConflicts: conflicts.length > 0,
      items: proposals.map((p) => ({
        proposalId: p.proposalId,
        seq: p.seq,
        toolId: p.toolId,
        targetPath: p.targetPath,
        targetKind: p.targetKind,
        summary: p.summary,
        selected: p.selected,
        status: p.status,
        addedChars: Math.max(0, p.afterContent.length - p.beforeContent.length),
        removedChars: Math.max(0, p.beforeContent.length - p.afterContent.length),
        beforeHash: p.beforeHash,
        afterHash: p.afterHash,
      })),
    };
  }

  /**
   * Commit all currently selected actionable proposals atomically with pre-write
   * CAS SHA-256 verification and full LIFO rollback on any write error.
   */
  async commitSelected(
    turnKey: string,
    writer: OverlayCommitWriter,
    options?: { readonly projectPath?: string },
  ): Promise<OverlayCommitResult> {
    const bucket = this.turns.get(turnKey);
    if (!bucket || bucket.proposals.length === 0) {
      return { ok: true, appliedIds: [], rejectedIds: [], conflicts: [], rolledBackIds: [] };
    }
    this.assertBucketProjectMatch(bucket, options?.projectPath);

    const candidates = bucket.proposals.filter((p) => isActionableStatus(p.status));
    const selected = candidates.filter((p) => p.selected);
    const unselected = candidates.filter((p) => !p.selected);

    // Pre-write CAS hash read for every selected target
    const currentHashes: Record<string, string | undefined> = {};
    for (const p of selected) {
      if (!(p.targetPath in currentHashes)) {
        const raw = await writer.readCurrentContent(p.targetPath);
        currentHashes[p.targetPath] = raw !== undefined ? sha256(raw) : undefined;
      }
    }

    const conflicts = detectProposalConflicts(selected, currentHashes);
    if (conflicts.length > 0) {
      const blockedSet = new Set(conflicts.flatMap((c) => c.proposalIds));
      for (const p of selected) {
        if (blockedSet.has(p.proposalId)) {
          p.status = 'conflict_blocked';
        }
      }
      return {
        ok: false,
        appliedIds: [],
        rejectedIds: [],
        conflicts,
        rolledBackIds: [],
        error: conflicts.map((c) => c.message).join('; '),
      };
    }

    // Clear stale conflict_blocked flags once conflict check succeeds
    for (const p of selected) {
      if (p.status === 'conflict_blocked') p.status = 'accepted';
    }

    const applied: OverlayProposal[] = [];
    try {
      for (const p of selected) {
        await writer.writeContent(p.targetPath, p.afterContent);
        p.status = 'applied';
        applied.push(p);
      }
    } catch (err) {
      const rolledBackIds: string[] = [];
      for (const item of [...applied].reverse()) {
        try {
          if (item.existedBefore === false) {
            if (!writer.removeContent) continue;
            await writer.removeContent(item.targetPath);
          } else {
            await writer.writeContent(item.targetPath, item.beforeContent);
          }
          item.status = 'rolled_back';
          rolledBackIds.push(item.proposalId);
        } catch {
          // Best-effort rollback continues for remaining targets
        }
      }
      return {
        ok: false,
        appliedIds: [],
        rejectedIds: [],
        conflicts: [],
        rolledBackIds,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const rejectedIds: string[] = [];
    for (const p of unselected) {
      p.status = 'rejected';
      rejectedIds.push(p.proposalId);
    }

    return {
      ok: true,
      appliedIds: applied.map((p) => p.proposalId),
      rejectedIds,
      conflicts: [],
      rolledBackIds: [],
    };
  }

  evictProject(projectPath: string): void {
    const targetKey = normalizeProjectPathKey(projectPath);
    if (!targetKey) return;
    for (const [turnKey, bucket] of this.turns.entries()) {
      if (bucket.projectPath && normalizeProjectPathKey(bucket.projectPath) === targetKey) {
        this.turns.delete(turnKey);
      }
    }
  }

  clearTurn(turnKey: string): void {
    this.turns.delete(turnKey);
  }
}

export function createProposalOverlayManager(): ProposalOverlayManager {
  return new ProposalOverlayManager();
}

const defaultOverlayManager = new ProposalOverlayManager();

export function getDefaultProposalOverlayManager(): ProposalOverlayManager {
  return defaultOverlayManager;
}
