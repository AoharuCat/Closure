import { createHash } from 'node:crypto';
import type {
  PiNativeChapterSourceBasis,
  PiNativeOperationCapture,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import {
  planAutoCreateChapter,
  resolveChapterIdForEpisode,
  runChapterChainInputSchema,
} from '@closure/shared-contracts';
import type {
  AutoCreateChapterPlan,
  ResolvableChapter,
  ResolvableEpisode,
} from '@closure/shared-contracts';
import type {
  PiNativeManualChapterAuthorRef,
  PiNativeManualChapterInput,
} from '@closure/shared-contracts';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { captureNativeSourceBasis } from './nativeOrdinarySource';
import { createNativeChapterSourceValidator } from '../nativeChapterSourceReceipt';
import {
  readNativeOperationCapture,
  parseNativeConfiguredRole,
  type NativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

export const MANUAL_CHAPTER_ACTION_KIND = 'closure.manual-chapter-action';
export const MANUAL_CHAPTER_REVISION = MANUAL_CHAPTER_ACTION_KIND;
export const MANUAL_CHAPTER_QUESTION_KIND = 'closure.manual-chapter-content-question';
export const MANUAL_CHAPTER_ANSWER_KIND = 'closure.manual-chapter-content-answer';
const fail = (reason: string): never => {
  throw new Error(`native-manual-chapter-${reason}`);
};
type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
export function manualChapterOperation(
  projectPath: string,
  actionId: string,
): PiNativeOperationRef {
  const sessionId = `manual-chapter-${sha(`${projectPath}\0${actionId}`)}`;
  return { projectPath, sessionId, originalRequestId: `${sessionId}:original` };
}
export interface NativeManualChapterArtifact {
  readonly version: 1;
  readonly packet: {
    readonly version: 1;
    readonly purpose: 'manual-chapter';
    readonly actionId: string;
    readonly projectPath: string;
    readonly sessionId: string;
    readonly request: PiNativeManualChapterInput;
    readonly work: { readonly workId: string; readonly registryId: string };
    readonly chapterId: string;
    readonly createPlan?: AutoCreateChapterPlan;
    readonly sourceBasisSha256: string;
    readonly budget: { readonly planId: string; readonly ceilingTokens: number };
    readonly capturedAtMs: number;
  };
  readonly basis: PiNativeChapterSourceBasis;
  readonly modelCapture: NativeOperationCapture;
  readonly sourceRevisions: Readonly<Record<string, string>>;
}
const captures = new WeakMap<object, NativeManualChapterArtifact>();

/** Main-only intake. No context/prompt/provider precedes this original capture. */
export async function captureNativeManualChapterAction(
  input: PiNativeManualChapterInput,
  token: PiNativeOperationCapture,
): Promise<void> {
  runChapterChainInputSchema.parse(input);
  if (captures.has(input)) return fail('capture-reused');
  const request = structuredClone(input);
  const modelCapture = readNativeOperationCapture(token, input.projectPath);
  if (
    modelCapture.authorPermissionMode !== 'discussion' ||
    !modelCapture.roles['chain-mutation'] ||
    Object.values(modelCapture.roles).some(
      (role) => role.permissionMode !== undefined && role.permissionMode !== 'discussion',
    )
  )
    return fail('capture-cap-invalid');
  const artifact = await withProjectLock(
    input.projectPath,
    async (): Promise<NativeManualChapterArtifact> => {
      const identity = resolveProjectWorkIdentity(input.projectPath);
      if (!identity.ok) return fail(`work-${identity.errorKind}`);
      const basis = captureNativeSourceBasis(input.projectPath);
      const validator = await createNativeChapterSourceValidator({
        projectPath: input.projectPath,
        basis,
        readReceipts: async () => [],
      });
      await validator.validateSource();
      const doc = basis.project as {
        episode_outlines?: ResolvableEpisode[];
        novel?: { chapters?: ResolvableChapter[] };
      };
      const createPlan = planAutoCreateChapter({
        episodeId: input.episodeId,
        episodeOutlines: doc.episode_outlines,
        novelChapters: doc.novel?.chapters,
        ...(input.chapterId ? { directChapterId: input.chapterId } : {}),
      });
      const chapterId =
        resolveChapterIdForEpisode(
          doc.episode_outlines,
          doc.novel?.chapters,
          input.episodeId,
          input.chapterId,
        ) ?? createPlan?.stem;
      if (!chapterId) return fail('target-unresolved');
      const operation = manualChapterOperation(input.projectPath, input.actionId);
      return {
        version: 1,
        packet: {
          version: 1,
          purpose: 'manual-chapter',
          actionId: input.actionId,
          projectPath: input.projectPath,
          sessionId: operation.sessionId,
          request,
          work: identity.identity,
          chapterId,
          ...(createPlan ? { createPlan } : {}),
          sourceBasisSha256: nativeSourceHash(basis),
          budget: { planId: modelCapture.planId, ceilingTokens: modelCapture.ceilingTokens },
          capturedAtMs: Date.now(),
        },
        basis,
        modelCapture,
        sourceRevisions: validator.sourceRevisions,
      };
    },
  );
  if (nativeSourceHash(input) !== nativeSourceHash(request)) return fail('intake-changed');
  captures.set(input, artifact);
}
export function consumeNativeManualChapterCapture(
  input: PiNativeManualChapterInput,
): NativeManualChapterArtifact {
  const artifact = captures.get(input);
  captures.delete(input);
  if (!artifact || nativeSourceHash(artifact.packet.request) !== nativeSourceHash(input))
    return fail('capture-unqualified');
  return structuredClone(artifact);
}
export function parseNativeManualChapterArtifact(value: unknown): NativeManualChapterArtifact {
  if (
    !isPlainObject(value) ||
    value.version !== 1 ||
    !isPlainObject(value.packet) ||
    !isPlainObject(value.basis) ||
    !isPlainObject(value.modelCapture) ||
    !isPlainObject(value.sourceRevisions) ||
    !Object.values(value.sourceRevisions).every((value) => typeof value === 'string')
  )
    return fail('artifact-corrupt');
  const packet = value.packet;
  if (
    packet.version !== 1 ||
    packet.purpose !== 'manual-chapter' ||
    typeof packet.projectPath !== 'string' ||
    typeof packet.actionId !== 'string' ||
    !isPlainObject(packet.request) ||
    !runChapterChainInputSchema.safeParse(packet.request).success ||
    !isPlainObject(packet.work) ||
    typeof packet.work.workId !== 'string' ||
    typeof packet.work.registryId !== 'string' ||
    typeof packet.chapterId !== 'string' ||
    !isPlainObject(packet.budget) ||
    !Number.isSafeInteger(packet.budget.ceilingTokens) ||
    Number(packet.budget.ceilingTokens) < 1 ||
    typeof packet.budget.planId !== 'string' ||
    !Number.isFinite(packet.capturedAtMs) ||
    packet.sourceBasisSha256 !== nativeSourceHash(value.basis) ||
    value.basis.version !== 1 ||
    !isPlainObject(value.basis.project) ||
    packet.request.projectPath !== packet.projectPath ||
    packet.request.actionId !== packet.actionId ||
    packet.sessionId !== manualChapterOperation(packet.projectPath, packet.actionId).sessionId
  )
    return fail('artifact-packet-mismatch');
  const model = value.modelCapture;
  if (
    model.projectPath !== packet.projectPath ||
    model.planId !== packet.budget.planId ||
    model.ceilingTokens !== packet.budget.ceilingTokens ||
    model.authorPermissionMode !== 'discussion' ||
    !isPlainObject(model.roles) ||
    !model.roles['chain-mutation']
  )
    return fail('artifact-model-mismatch');
  for (const role of Object.values(model.roles)) {
    const selected = parseNativeConfiguredRole(role);
    if (selected.permissionMode !== undefined && selected.permissionMode !== 'discussion')
      return fail('artifact-cap-invalid');
  }
  return structuredClone(value) as unknown as NativeManualChapterArtifact;
}

/** Reads real native write/submission/binding; serialized refs confer no authority. */
export function readNativeManualChapterInTx(
  tx: Reader,
  operation: PiNativeOperationRef,
  actor: string,
  reference?: PiNativeManualChapterAuthorRef,
) {
  const maps = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session' LIMIT 2",
    operation.projectPath,
    operation.sessionId,
  );
  if (maps.length !== 1) return fail('map-unavailable');
  const conversationId = maps[0].conversation_id;
  const binding: unknown = JSON.parse(
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      operation.originalRequestId,
    )?.binding_json ?? 'null',
  );
  const submission: unknown = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      operation.originalRequestId,
    )?.record ?? 'null',
  );
  if (
    !isPlainObject(binding) ||
    binding.conversationId !== conversationId ||
    binding.requestId !== operation.originalRequestId ||
    !isPlainObject(binding.authority) ||
    binding.authority.actor !== actor ||
    binding.authority.projectPath !== operation.projectPath ||
    !isPlainObject(binding.authority.revisions) ||
    !isPlainObject(submission) ||
    submission.type !== 'write' ||
    submission.status !== 'done' ||
    submission.requestId !== operation.originalRequestId ||
    String(submission.conversationId) !== conversationId ||
    typeof submission.entry !== 'number' ||
    !Number.isSafeInteger(submission.entry)
  )
    return fail('original-unavailable');
  const entry: unknown = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
      ?.record ?? 'null',
  );
  if (
    !isPlainObject(entry) ||
    entry.id !== submission.entry ||
    String(entry.conversationId) !== conversationId ||
    entry.kind !== MANUAL_CHAPTER_ACTION_KIND
  )
    return fail('entry-mismatch');
  const artifact = parseNativeManualChapterArtifact(entry.data);
  const packetSha256 = nativeSourceHash(artifact);
  if (
    nativeSourceHash(operation) !==
      nativeSourceHash(
        manualChapterOperation(artifact.packet.projectPath, artifact.packet.actionId),
      ) ||
    binding.authority.revisions[MANUAL_CHAPTER_REVISION] !== packetSha256 ||
    binding.payloadHash !==
      nativeSourceHash({
        type: 'write',
        requestId: operation.originalRequestId,
        entry: { kind: MANUAL_CHAPTER_ACTION_KIND, data: nativeSourceJson(artifact) },
      })
  )
    return fail('binding-packet-mismatch');
  const author: PiNativeManualChapterAuthorRef = {
    kind: 'manual-chapter',
    operation,
    inputEntryId: String(entry.id),
    packetSha256,
  };
  if (reference && nativeSourceHash(reference) !== nativeSourceHash(author))
    return fail('reference-mismatch');
  return {
    artifact,
    author,
    conversationId,
    binding,
    submission,
    entry,
    revisions: binding.authority.revisions,
  };
}
export function assertNativeManualChapterCurrentInTx(
  tx: Reader,
  operation: PiNativeOperationRef,
  actor: string,
  reference?: PiNativeManualChapterAuthorRef,
) {
  const original = readNativeManualChapterInTx(tx, operation, actor, reference);
  const current = tx.getSync<{
    actor: string;
    project_path: string;
    cancelled: number;
    input_revision: number;
    cancel_generation: number;
    permissions_json: string;
    revisions_json: string;
    role: string;
  }>(
    "SELECT actor,project_path,cancelled,input_revision,cancel_generation,permissions_json,revisions_json,role FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    original.conversationId,
  );
  const frozen = original.binding.authority;
  if (
    !current ||
    !isPlainObject(frozen) ||
    current.actor !== actor ||
    current.project_path !== operation.projectPath ||
    current.cancelled ||
    current.input_revision !== frozen.inputRevision ||
    current.cancel_generation !== frozen.cancelGeneration ||
    current.role !== 'manual-chapter' ||
    nativeSourceHash(JSON.parse(current.permissions_json)) !== nativeSourceHash(['discussion']) ||
    nativeSourceHash(JSON.parse(current.revisions_json)) !== nativeSourceHash(frozen.revisions)
  )
    return fail('authority-stale');
  return original;
}
