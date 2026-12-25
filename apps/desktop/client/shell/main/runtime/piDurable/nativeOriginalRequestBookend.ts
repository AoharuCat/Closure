import type { PiAuthorityBinding, PiNativeLiveToolOccurrence } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from './nativeSessionPresentationWitness';
import { withNativeReadonlySnapshot } from './nativeReadonlySnapshot';
import { PREPARATION_ORIGIN_MEMO } from './nativePreparationWitness';
import { isPlainObject } from './runBudget';
import { adjudicateNativeAuthorityInTx, PiAdmissionAuthorityError } from './authority';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  parseNativeLiveToolOccurrence,
  qualifyNativeConfiguredRoleToolProducer,
  qualifyNativeWorkbenchToolProducer,
  qualifyNativeOriginalAnswer,
} from './nativeOriginalRequestWitness';

export interface NativeOriginalRequestBookend {
  readonly original: Readonly<{
    projectPath: string;
    sessionId: string;
    originalRequestId: string;
    conversationId: string;
    actor: string;
    submissionId: number;
    inputEntryId: number;
    taskId: number;
    toolTaskId?: number;
    toolOccurrence?: PiNativeLiveToolOccurrence;
  }>;
  /** Synchronous fresh native read, usable after the consumer's final await. */
  readonly assertCurrent: () => void;
}
export interface NativeOriginalRequestBookendInput {
  projectPath: string;
  sessionId: string;
  originalRequestId: string;
  actor?: string;
  toolOccurrence?: PiNativeLiveToolOccurrence;
}
export interface NativeOriginalRequestParent extends NativeOriginalRequestBookend {
  readonly signal: AbortSignal;
}
const unavailable = (): never => {
  throw new Error('native-original-request-bookend-unavailable');
};
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const hash = (value: unknown) => canonicalJsonHash(value as never);
function record(
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks',
  id: unknown,
): Record<string, unknown> {
  if (!positive(id)) return unavailable();
  const value: unknown = JSON.parse(
    tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? 'null',
  );
  return isPlainObject(value) ? value : unavailable();
}

/** A locator acquires no authority. The original native binding/input/producer
 * must already exist. Completed history does not acquire the latest turn's
 * cancellation/model generation. No paid admission or budget is created. */
export function captureNativeOriginalRequestBookend(
  input: NativeOriginalRequestBookendInput,
): NativeOriginalRequestBookend {
  // A detached locator cannot prove a live owner's synchronous cancellation state.
  if (input.toolOccurrence !== undefined)
    throw new Error('native-original-request-live-owner-required');
  return captureNativeOriginalRequestRecord(input);
}

/** Persisted half of the Main host's capture. Live callers must use the actual
 * host/registry capture, which additionally binds its existing activeTurns token. */
export function captureNativeOriginalRequestRecord(
  input: NativeOriginalRequestBookendInput,
): NativeOriginalRequestBookend {
  return captureOriginalRequestRecord(input, false);
}

/** Qualify the issuing live tool once, then retain its parent input/authority.
 * Tool task scheduling may advance; the original assistant/input may not change.
 * Only the held Main host may supply the corresponding parent lifetime. */
export function captureNativeOriginalRequestParentRecord(
  input: NativeOriginalRequestBookendInput,
): NativeOriginalRequestBookend {
  if (input.toolOccurrence === undefined)
    throw new Error('native-original-request-live-tool-required');
  return captureOriginalRequestRecord(input, true);
}

function captureOriginalRequestRecord(
  input: NativeOriginalRequestBookendInput,
  parentLifetime: boolean,
): NativeOriginalRequestBookend {
  const locator = Object.freeze({
    ...input,
    actor: input.actor ?? DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ...(input.toolOccurrence === undefined
      ? {}
      : { toolOccurrence: parseNativeLiveToolOccurrence(input.toolOccurrence) }),
  });
  let parentProducer:
    | (Pick<NativeOriginalRequestBookend, 'original'> & { producer: unknown })
    | undefined;
  const read = () =>
    withNativeReadonlySnapshot(locator.projectPath, (tx, storage) => {
      const mappings = tx.allSync<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map
      WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')`,
        locator.projectPath,
        locator.sessionId,
      );
      if (mappings.length !== 1) return unavailable();
      const conversationId = mappings[0].conversation_id;
      const bindingJson = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        locator.originalRequestId,
      )?.binding_json;
      const binding: unknown = JSON.parse(bindingJson ?? 'null');
      if (
        !isPlainObject(binding) ||
        String(binding.conversationId) !== conversationId ||
        binding.requestId !== locator.originalRequestId ||
        !isPlainObject(binding.authority) ||
        binding.authority.actor !== locator.actor ||
        binding.authority.projectPath !== locator.projectPath
      )
        return unavailable();
      const authority = tx.getSync<{
        actor: string;
        project_path: string;
        cancelled: number;
        cancel_generation: number;
        revisions_json: string;
        permissions_json: string;
      }>(
        "SELECT actor,project_path,cancelled,cancel_generation,revisions_json,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        conversationId,
      );
      if (authority?.actor !== locator.actor || authority.project_path !== locator.projectPath)
        return unavailable();
      const submission: unknown = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(conversationId),
          locator.originalRequestId,
        )?.record ?? 'null',
      );
      if (!isPlainObject(submission) || !positive(submission.id) || !positive(submission.entry))
        return unavailable();
      const inputEntry = record(tx, 'entries', submission.entry);
      if (
        inputEntry.kind !== 'pi.user' ||
        inputEntry.id !== submission.entry ||
        String(inputEntry.conversationId) !== conversationId
      )
        return unavailable();
      const occurrence = locator.toolOccurrence;
      if (occurrence) {
        // Only the original live generation is cancel-sensitive here. Never infer
        // a historical original's cancel status from a later conversation turn.
        if (
          authority.cancelled !== 0 ||
          authority.cancel_generation !== binding.authority.cancelGeneration
        )
          return unavailable();
        const revisions: unknown = JSON.parse(authority.revisions_json);
        const controls: unknown = isPlainObject(revisions)
          ? JSON.parse(String(revisions['closure.turn-controls'] ?? 'null'))
          : null;
        if (!isPlainObject(controls) || controls.originRequestId !== locator.originalRequestId)
          return unavailable();
        if (
          !positive(binding.authority.inputRevision) ||
          !isPlainObject(binding.authority.revisions) ||
          !Array.isArray(binding.authority.permissions) ||
          !binding.authority.permissions.length ||
          !binding.authority.permissions.every((value) => typeof value === 'string')
        )
          return unavailable();
        const frozen = binding.authority as unknown as PiAuthorityBinding;
        const current = adjudicateNativeAuthorityInTx(tx, 'conversation', conversationId, {
          actor: locator.actor,
          expectedProjectPath: locator.projectPath,
          expectedInputRevision: frozen.inputRevision,
          // Recheck the original issued modes. An ordinary native read tool is not
          // a new effect-leaf request and does not acquire tool:* permissions here.
          expectedOwnerScope: frozen.ownerScope,
          permissions: frozen.permissions,
          expectedRole: frozen.role,
          expectedModel: frozen.model as { provider: string; modelId: string } | undefined,
          expectedRevisions: frozen.revisions,
        });
        if (!current.ok)
          throw new PiAdmissionAuthorityError(
            current.code,
            current.detail ?? '',
            'conversation',
            conversationId,
          );
        // The shared adjudicator permits absent optional revisions. This original
        // already froze them, so removing one is also a source/control change.
        for (const [key, value] of Object.entries(frozen.revisions)) {
          if (current.binding.revisions[key] !== value)
            throw new PiAdmissionAuthorityError(
              'revision-mismatch',
              'original revision changed',
              'conversation',
              conversationId,
            );
        }
        const assistant = record(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
        // A browser can remain open across several tools in this same turn. Its
        // owner is still the exact issued parent, not the settled opening tool.
        if (parentProducer)
          return {
            ...parentProducer,
            storage,
            bindingHash: hash(binding),
            inputHash: hash(inputEntry),
            assistantHash: hash(assistant),
            liveAuthority: current.binding,
          };
        const generation = record(tx, 'tasks', assistant.byTaskId);
        const checkpoint = isPlainObject(generation.state)
          ? generation.state.checkpoint
          : undefined;
        const ids = isPlainObject(checkpoint) ? checkpoint.tools : undefined;
        if (!Array.isArray(ids) || ids.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT || !ids.every(positive))
          return unavailable();
        const facts = {
          conversationId,
          originalRequestId: locator.originalRequestId,
          occurrence,
          submission,
          inputEntry,
          assistant,
          generation,
          tools: ids.map((id) => record(tx, 'tasks', id)),
        };
        const memo = isPlainObject(generation.memos)
          ? generation.memos[PREPARATION_ORIGIN_MEMO]
          : undefined;
        const producer =
          isPlainObject(memo) && memo.kind === 'generic'
            ? qualifyNativeWorkbenchToolProducer(tx, facts, locator.projectPath)
            : qualifyNativeConfiguredRoleToolProducer(facts);
        const issued = {
          original: {
            projectPath: locator.projectPath,
            sessionId: locator.sessionId,
            originalRequestId: locator.originalRequestId,
            conversationId,
            actor: locator.actor,
            submissionId: submission.id,
            inputEntryId: submission.entry,
            taskId: producer.taskId,
            toolTaskId: producer.toolTaskId,
            toolOccurrence: occurrence,
          },
          producer,
        };
        if (parentLifetime) parentProducer = issued;
        return {
          ...issued,
          storage,
          bindingHash: hash(binding),
          inputHash: hash(inputEntry),
          assistantHash: hash(assistant),
          liveAuthority: current.binding,
        };
      }
      const answer = record(tx, 'entries', submission.answer);
      const task = record(tx, 'tasks', answer.byTaskId);
      const producer = qualifyNativeOriginalAnswer({
        conversationId,
        originalRequestId: locator.originalRequestId,
        submission,
        answer,
        task,
      });
      let readPermissions: unknown;
      try {
        readPermissions = JSON.parse(authority.permissions_json);
      } catch {
        throw new PiAdmissionAuthorityError(
          'policy-denied',
          'native-original-request-read-policy-malformed',
          'conversation',
          conversationId,
        );
      }
      // Match the existing ordinary historical read's current native-mode policy.
      // This is a fresh read check, not the original issued permissions or B's
      // input/model/cancellation generation. Pin the policy through the last await.
      if (
        !Array.isArray(readPermissions) ||
        !readPermissions.every((permission) => typeof permission === 'string') ||
        !readPermissions.some((permission) =>
          ['*', 'discussion', 'execution', 'readonly', 'suggest', 'auto'].includes(permission),
        )
      ) {
        throw new PiAdmissionAuthorityError(
          'policy-denied',
          'native-original-request-read-denied',
          'conversation',
          conversationId,
        );
      }
      return {
        original: {
          projectPath: locator.projectPath,
          sessionId: locator.sessionId,
          originalRequestId: locator.originalRequestId,
          conversationId,
          actor: locator.actor,
          submissionId: submission.id,
          inputEntryId: submission.entry,
          taskId: producer.taskId,
        },
        storage,
        bindingHash: hash(binding),
        inputHash: hash(inputEntry),
        assistantHash: hash(answer),
        producer,
        readPolicy: [...new Set(readPermissions)].sort(),
      };
    });
  const captured = read(),
    expected = hash(captured);
  return Object.freeze({
    original: Object.freeze(captured.original),
    assertCurrent() {
      if (hash(read()) !== expected) throw new Error('native-original-request-bookend-changed');
    },
  });
}
