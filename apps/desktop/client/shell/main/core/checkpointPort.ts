/**
 * Tier-0 DI port registry inverting `db/worldSimV2Repository.ts` &
 * `atlas/syncAutoReflow.ts` → `ipc/milestoneCheckpointService.ts`.
 */
export interface CreateMilestoneCheckpointInput {
  projectPath: string;
  category?: string;
  label?: string;
  trigger?: string;
  message?: string;
  tag?: string;
  episodeId?: string;
  chapterId?: string;
  runId?: string;
  atlasRevision?: number;
  anchorKey?: string;
  allowEmpty?: boolean;
  author?: { name: string; email: string };
  [key: string]: unknown;
}

export interface MilestoneCheckpointResult {
  committed: boolean;
  skipped?: boolean;
  oid?: string;
  headOid?: string | null;
  message?: string;
  tag?: string;
  stagedFilesCount?: number;
  changedFiles?: string[];
  reason?: string;
  error?: string;
  commitOid?: string;
  [key: string]: unknown;
}

export interface CreateAtlasSafetyAnchorCheckpointInput {
  projectPath: string;
  label?: string;
  anchorKey?: string;
  atlasRevision?: number;
  episodeId?: string;
  [key: string]: unknown;
}

export interface CheckpointPorts {
  createMilestoneCheckpoint?: (
    input: CreateMilestoneCheckpointInput,
  ) => Promise<MilestoneCheckpointResult>;
  createAtlasSafetyAnchorCheckpoint?: (
    input: CreateAtlasSafetyAnchorCheckpointInput,
  ) => Promise<MilestoneCheckpointResult>;
}

const SYM = Symbol.for('closure.checkpointPorts');

function getStore(): CheckpointPorts {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as CheckpointPorts | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

export function registerCheckpointPorts(partial: Partial<CheckpointPorts>): void {
  const store = getStore();
  if (partial.createMilestoneCheckpoint !== undefined)
    store.createMilestoneCheckpoint = partial.createMilestoneCheckpoint;
  if (partial.createAtlasSafetyAnchorCheckpoint !== undefined)
    store.createAtlasSafetyAnchorCheckpoint = partial.createAtlasSafetyAnchorCheckpoint;
}

export function getCheckpointPorts(): Readonly<CheckpointPorts> {
  return getStore();
}

export async function createMilestoneCheckpointViaPort(
  input: CreateMilestoneCheckpointInput,
): Promise<MilestoneCheckpointResult> {
  const fn = getStore().createMilestoneCheckpoint;
  if (typeof fn !== 'function') {
    throw new Error('core-port-unregistered:checkpointPort.createMilestoneCheckpoint');
  }
  return fn(input);
}

export async function createAtlasSafetyAnchorCheckpointViaPort(
  input: CreateAtlasSafetyAnchorCheckpointInput,
): Promise<MilestoneCheckpointResult> {
  const fn = getStore().createAtlasSafetyAnchorCheckpoint;
  if (typeof fn !== 'function') {
    throw new Error('core-port-unregistered:checkpointPort.createAtlasSafetyAnchorCheckpoint');
  }
  return fn(input);
}
