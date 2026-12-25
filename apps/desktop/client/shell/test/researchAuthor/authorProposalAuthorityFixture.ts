/**
 * Minimal V1-free test fixture for live `ClosureAuthorApplicationLane` tests
 * (`deepInquiryProducerV2.test.ts` and `authorLockKeyOverlap.test.ts`).
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type {
  AuthorApplyResult,
  AuthorApplyTarget,
  AuthorApplyTargetOutcome,
  AuthorDecideResult,
  AuthorFieldPatchOp,
  AuthorStageResult,
  CreativeFieldKey,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchFn } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  AUTHOR_APPLY_ORIGIN,
  CREATIVE_FIELD_DOC_KEY,
  observeCreativeFieldBaseline,
  sha256Hex,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
import type { CreativeFieldBaselineObserved } from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
import type { ClosureAuthorApplicationLane } from '../../main/runtime/researchAuthor/authorApplicationLane';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';

const fixtureDirs: string[] = [];

export function cleanupLater(dirPath: string): void {
  fixtureDirs.push(dirPath);
}

export function disposeFixtureDirs(): void {
  while (fixtureDirs.length > 0) {
    const dir = fixtureDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup on Windows.
    }
  }
}

export function rejectReasonOf(result: {
  readonly status: string;
  readonly reason?: string;
}): string | undefined {
  return result.status === 'rejected' ? result.reason : undefined;
}

const quietDispatch: GatewayDispatchFn = async (call) => ({
  model: call.payload.request.model,
  text: 'author-fixture-unexpected-dispatch',
  finishReason: 'stop' as const,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
});

export interface OpenAuthorHostOptions {
  readonly script?: { readonly dispatch: GatewayDispatchFn };
  readonly projectPath?: string;
}

export interface AuthorHostEnv {
  readonly host: ClosureDialogueHost;
  readonly projectPath: string;
  readonly authorLane: () => ClosureAuthorApplicationLane;
}

export async function openAuthorHost(options: OpenAuthorHostOptions = {}): Promise<AuthorHostEnv> {
  const projectPath =
    options.projectPath ?? mkdtempSync(path.join(tmpdir(), 'closure-author-fixture-'));
  if (options.projectPath === undefined) cleanupLater(projectPath);
  saveProject(projectPath, createEmptyProjectDocument('Author Application Fixture', 'novel'));
  const gateway = createGatewayModels({
    gatewayDispatch: options.script?.dispatch ?? quietDispatch,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    authorApplication: true,
  });
  const authorLane = await host.ensureAuthorApplicationLane();
  return {
    host,
    projectPath,
    authorLane: () => authorLane,
  };
}

type ProjectDocumentArg = Parameters<typeof saveProject>[1];

function mutateDoc(projectPath: string): Record<string, unknown> {
  const doc = loadProject(projectPath);
  if (doc === null) {
    throw new Error(`project.yaml missing under ${projectPath}`);
  }
  return structuredClone(doc) as unknown as Record<string, unknown>;
}

export function seedCreativeField(
  projectPath: string,
  field: CreativeFieldKey,
  value: unknown,
  version: number,
): void {
  const next = mutateDoc(projectPath);
  next[CREATIVE_FIELD_DOC_KEY[field]] = value;
  const existingMeta = (next.field_metadata ?? {}) as Record<string, unknown>;
  next.field_metadata = {
    ...existingMeta,
    [field]: { version, source: 'user', locked: false, dependsOn: [], stale: false },
  };
  saveProject(projectPath, next as unknown as ProjectDocumentArg);
}

export function observeBaselineOf(
  projectPath: string,
  field: CreativeFieldKey,
): CreativeFieldBaselineObserved {
  const doc = loadProject(projectPath);
  if (doc === null) throw new Error(`project.yaml missing under ${projectPath}`);
  const observed = observeCreativeFieldBaseline(doc as unknown as Record<string, unknown>, field);
  if (observed === undefined) {
    throw new Error(`creative field ${field} unmapped in CREATIVE_FIELD_DOC_KEY`);
  }
  return observed;
}

export function fieldValueOf(projectPath: string, field: CreativeFieldKey): unknown {
  const doc = loadProject(projectPath);
  if (doc === null) throw new Error(`project.yaml missing under ${projectPath}`);
  return (doc as unknown as Record<string, unknown>)[CREATIVE_FIELD_DOC_KEY[field]] ?? null;
}

export function projectYamlSha(projectPath: string): string {
  return sha256Hex(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8'));
}

export function creativeFieldTarget(input: {
  readonly projectPath: string;
  readonly field: CreativeFieldKey;
  readonly ops: readonly AuthorFieldPatchOp[];
  readonly outputFieldVersion: number;
}): AuthorApplyTarget {
  const baseline = observeBaselineOf(input.projectPath, input.field);
  return {
    targetKind: 'creative-field',
    targetId: input.field,
    ops: input.ops,
    outputFieldVersion: input.outputFieldVersion,
    baseline: {
      fieldVersion: baseline.fieldVersion,
      valueSha256: baseline.valueSha256,
      locked: baseline.locked,
      schemaVersion: 1,
    },
  };
}

export interface StagedProposal {
  readonly proposalId: string;
  readonly version: number;
  readonly manifestHash: string;
  readonly replayed: boolean;
}

export async function stageAuthorProposal(
  lane: ClosureAuthorApplicationLane,
  projectPath: string,
  targets: readonly AuthorApplyTarget[],
  options: { readonly proposalId?: string; readonly proposalKind?: string } = {},
): Promise<StagedProposal> {
  const result: AuthorStageResult = await lane.stage({
    projectPath,
    payload: {
      ...(options.proposalId !== undefined ? { proposalId: options.proposalId } : {}),
      proposalKind: options.proposalKind ?? 'world-rule',
      sourceRefs: [],
      targets,
      summaryText: 'Author proposal authority test fixture',
      generatedBy: 'author-proposal-authority-fixture',
    },
  });
  if (result.status !== 'accepted') {
    throw new Error(`expected accepted stage, got: ${JSON.stringify(result)}`);
  }
  return result;
}

export interface AuthorDecisionAccepted {
  readonly actionKey: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly manifestHash: string;
  readonly payloadHash: string;
  readonly decision: 'approved' | 'rejected';
  readonly replayed: boolean;
}

export async function decideAuthor(
  lane: ClosureAuthorApplicationLane,
  input: {
    readonly projectPath: string;
    readonly proposalId: string;
    readonly proposalVersion: number;
    readonly actionKey: string;
    readonly selectedTargetIds: readonly string[];
    readonly decision?: 'approved' | 'rejected';
  },
): Promise<AuthorDecisionAccepted> {
  const result: AuthorDecideResult = await lane.decide({
    projectPath: input.projectPath,
    proposalId: input.proposalId,
    proposalVersion: input.proposalVersion,
    actionKey: input.actionKey,
    decision: input.decision ?? 'approved',
    selectedTargetIds: input.selectedTargetIds,
  });
  if (result.status !== 'accepted') {
    throw new Error(`expected accepted decide, got: ${JSON.stringify(result)}`);
  }
  return result;
}

export function outcomeOf(result: AuthorApplyResult, targetId: string): AuthorApplyTargetOutcome {
  const outcomes = ((result as { readonly outcomes?: readonly unknown[] }).outcomes ??
    []) as readonly AuthorApplyTargetOutcome[];
  const found = outcomes.find((outcome) => outcome.targetId === targetId);
  if (found === undefined) {
    throw new Error(`expected outcome for target ${targetId}, got: ${JSON.stringify(result)}`);
  }
  return found;
}

export type AuthorDb = Database.Database;

export function openAuthorDb(projectPath: string): AuthorDb {
  return new Database(
    path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    { readonly: true },
  );
}

export function authorOccurrenceRows(db: AuthorDb): {
  readonly occurrence_key: string;
  readonly status: string;
  readonly evidence_json: string | null;
  readonly result_json: string | null;
}[] {
  return db
    .prepare(
      `SELECT occurrence_key, status, evidence_json, result_json FROM closure_pi_occurrences
        WHERE origin = ?`,
    )
    .all(AUTHOR_APPLY_ORIGIN) as {
    occurrence_key: string;
    status: string;
    evidence_json: string | null;
    result_json: string | null;
  }[];
}
