import {
  qualifyNativeRestoreWriteOwnerInTx,
  type NativeRestoreWriteOwner,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  assertNativeSourceUpdateNoOverlapInTx,
  parseNativeSourceUpdateArtifact,
} from './sourceUpdateActions';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation } from '@earendil-works/pi-durable';
import type {
  Json,
  PiAuthorityBinding,
  PiRunBudgetBindingBlock,
  PiNativeOwnerScope,
} from '@closure/shared-contracts';
import { currentCommitSeq } from '@closure/pi-runtime-host/runtime/piDurable/hostFacts';
import { nativeSubmissionBinding, type PiDomainGate } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { PiAdmissionAuthorityError, type ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject, parseRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';

const purposes = {
  'sdk-nwm-index': {
    kind: 'closure.sdk-nwm-index-action',
    revision: 'closure.sdk-nwm-index-action',
    permission: 'discussion',
  },
  'source-update': {
    kind: 'closure.source-update-action',
    revision: 'closure.source-update-action',
    permission: 'readonly',
  },
  'manual-chapter': {
    kind: 'closure.manual-chapter-action',
    revision: 'closure.manual-chapter-action',
    permission: 'discussion',
  },
  'image-operation': {
    kind: 'closure.image-operation-action',
    revision: 'closure.image-operation-action',
    permission: 'discussion',
  },
  'character-graph': {
    kind: 'closure.character-graph-action',
    revision: 'closure.character-graph-action',
    permission: 'discussion',
  },
  atlas: {
    kind: 'closure.atlas-action',
    revision: 'closure.atlas-action',
    permission: 'discussion',
  },
  'git-restore': {
    kind: 'closure.git-restore-action',
    revision: 'closure.git-restore-action',
    permission: 'readonly',
  },
  'global-material-local-outcome': {
    kind: 'closure.global-material-local-outcome',
    revision: 'closure.global-material-local-outcome',
    permission: 'readonly',
  },
  'global-material-parser-source': {
    kind: 'closure.global-material-parser-source',
    revision: 'closure.global-material-parser-source',
    permission: 'readonly',
  },
  'global-material-publication-complete': {
    kind: 'closure.global-material-publication-complete',
    revision: 'closure.global-material-publication-complete',
    permission: 'readonly',
  },
  'global-material-cue-artifact-intent': {
    kind: 'closure.global-material-cue-artifact-intent',
    revision: 'closure.global-material-cue-artifact-intent',
    permission: 'readonly',
  },
  'global-material-cue-artifact-complete': {
    kind: 'closure.global-material-cue-artifact-complete',
    revision: 'closure.global-material-cue-artifact-complete',
    permission: 'readonly',
  },
  'global-material-root-rebind': {
    kind: 'closure.global-material-root-rebind',
    revision: 'closure.global-material-root-rebind',
    permission: 'readonly',
  },
  'global-material-derived-index': {
    kind: 'closure.global-material-derived-index',
    revision: 'closure.global-material-derived-index',
    permission: 'discussion',
  },
} as const;
type Purpose = keyof typeof purposes;
const fail = (reason: string): never => {
  throw new PiAdmissionAuthorityError('policy-denied', `native-author-action-${reason}`);
};
type BindingRow = {
  conversation_id: string;
  request_id: string;
  payload_hash: string;
  binding_json: string;
  created_at_ms: number;
};
interface NativeAuthorActionWriteBase {
  conversation: Conversation;
  requestId: string;
  artifact: Json;
  expectedAuthority: PiAuthorityBinding;
  runBudget?: PiRunBudgetBindingBlock;
}
export type NativeAuthorActionWriteInput = NativeAuthorActionWriteBase &
  (
    | { purpose: Exclude<Purpose, 'git-restore'>; restoreOwner?: never }
    | { purpose: 'git-restore'; restoreOwner: NativeRestoreWriteOwner; runBudget?: never }
  );

/** One closed-purpose hook per writer. It binds only the actual
 * newly committed write, never a synthetic model/input/task or a later orphan. */
export function createNativeAuthorActionWriter(options: {
  adapter: BetterSqliteAdapter;
  authority: ClosurePiAuthority;
  gate: PiDomainGate;
  services: PiGatewayServices;
  actor: string;
  projectPath: string | null;
  now?: () => number;
  ownerScope?: PiNativeOwnerScope;
  qualifyGlobal?: (tx: BetterSqliteTransactionContext, artifact: Json) => void;
  qualifyImageOperation?: (tx: BetterSqliteTransactionContext, artifact: Json) => void;
  qualifyCharacterGraph?: (tx: BetterSqliteTransactionContext, artifact: Json) => void;
  qualifyAtlas?: (tx: BetterSqliteTransactionContext, artifact: Json) => void;
  qualifySdkNwmIndex?: (tx: BetterSqliteTransactionContext, artifact: Json) => void;
}) {
  const globalSources = new Map<string, (tx: BetterSqliteTransactionContext) => void>();
  const pending = new Map<
    string,
    {
      input: NativeAuthorActionWriteInput;
      payloadHash: string;
      entry: { kind: string; data: Json };
      createdAtMs: number;
    }
  >();
  let released = false;
  const keyOf = (conversationId: string, requestId: string) =>
    `${conversationId}\u0000${requestId}`;
  const readNative = (
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    requestId: string,
  ) => {
    const submission: unknown = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(conversationId),
        requestId,
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(submission) ||
      submission.type !== 'write' ||
      submission.status !== 'done' ||
      String(submission.conversationId) !== conversationId ||
      submission.requestId !== requestId ||
      typeof submission.id !== 'number' ||
      typeof submission.entry !== 'number'
    )
      return undefined;
    const row = tx.getSync<{ record: string; commit_seq: number }>(
      'SELECT record,commit_seq FROM entries WHERE id=?',
      submission.entry,
    );
    const entry: unknown = JSON.parse(row?.record ?? 'null');
    if (
      !row ||
      !isPlainObject(entry) ||
      entry.id !== submission.entry ||
      String(entry.conversationId) !== conversationId
    )
      return fail('write-entry-mismatch');
    return { submission, entry, commitSeq: row.commit_seq };
  };
  const qualify = (
    tx: BetterSqliteTransactionContext,
    intent: typeof pending extends Map<string, infer T> ? T : never,
  ) => {
    const input = intent.input,
      conversationId = String(input.conversation.id),
      definition = purposes[input.purpose];
    const global =
      input.purpose === 'global-material-local-outcome' ||
      input.purpose === 'global-material-parser-source' ||
      input.purpose === 'global-material-publication-complete' ||
      input.purpose === 'global-material-root-rebind' ||
      input.purpose === 'global-material-derived-index' ||
      input.purpose === 'global-material-cue-artifact-intent' ||
      input.purpose === 'global-material-cue-artifact-complete';
    if (
      global !== (options.ownerScope?.kind === 'global-materials') ||
      (global && options.projectPath !== null)
    )
      return fail('owner-scope-mismatch');
    if (input.purpose === 'git-restore') {
      if (options.projectPath === null) return fail('restore-project-required');
      try {
        qualifyNativeRestoreWriteOwnerInTx(tx, input.restoreOwner, {
          projectPath: options.projectPath,
          actor: options.actor,
          conversationId,
          requestId: input.requestId,
          artifact: input.artifact,
          expectedAuthority: input.expectedAuthority,
        });
      } catch (error) {
        const refusal = new PiAdmissionAuthorityError(
          'policy-denied',
          'native-author-action-restore-owner-unqualified',
        );
        refusal.cause = error;
        throw refusal;
      }
    } else if (options.services.isLatched()) return fail('admission-latched');
    if (
      !definition ||
      !input.requestId ||
      input.expectedAuthority.scope !== 'conversation' ||
      input.expectedAuthority.scopeId !== conversationId ||
      input.expectedAuthority.actor !== options.actor ||
      input.expectedAuthority.projectPath !== options.projectPath ||
      input.expectedAuthority.role !== input.purpose ||
      nativeSourceHash(input.expectedAuthority.permissions) !==
        nativeSourceHash([definition.permission]) ||
      input.expectedAuthority.revisions[definition.revision] !== nativeSourceHash(input.artifact)
    )
      return fail('purpose-authority-mismatch');
    const verdict = options.authority.adjudicateInTx(tx, 'conversation', conversationId, {
      actor: options.actor,
      ...(options.projectPath === null ? {} : { expectedProjectPath: options.projectPath }),
      ...(options.ownerScope === undefined ? {} : { expectedOwnerScope: options.ownerScope }),
    });
    if (
      !verdict.ok ||
      nativeSourceHash(verdict.binding) !== nativeSourceHash(input.expectedAuthority)
    )
      return fail('authority-changed');
    if (
      !isPlainObject(input.artifact) ||
      !isPlainObject(input.artifact.packet) ||
      input.artifact.packet.purpose !== input.purpose
    )
      return fail('purpose-artifact-mismatch');
    if (global) {
      if (
        'projectPath' in input.artifact.packet ||
        'workId' in input.artifact.packet ||
        'registryId' in input.artifact.packet ||
        options.qualifyGlobal === undefined ||
        !globalSources.has(input.requestId) ||
        (input.purpose !== 'global-material-derived-index' && input.artifact.packet.budget !== null)
      )
        return fail('global-source-unqualified');
      if (
        input.purpose === 'global-material-derived-index' &&
        (input.artifact.packet.budget === null ||
          !isPlainObject(input.artifact.packet.original) ||
          input.artifact.packet.original.kind !== 'native-global-material-derived-index-original' ||
          nativeSourceHash(input.expectedAuthority.model) !==
            nativeSourceHash(input.artifact.packet.original.modelPlan))
      )
        return fail('global-index-plan-unqualified');
      const refuseQualification = (error: unknown): never => {
        const refusal = new PiAdmissionAuthorityError(
          'policy-denied',
          `native-author-action-global-source-unqualified: ${error instanceof Error ? error.message : String(error)}`,
          'conversation',
          conversationId,
        );
        refusal.cause = error;
        throw refusal;
      };
      try {
        options.qualifyGlobal(tx, input.artifact);
      } catch (error) {
        // Journal/SQL failures retain the native infrastructure failure path.
        if (error instanceof Error && /^(global-material-|native IPC:)/.test(error.message))
          refuseQualification(error);
        throw error;
      }
      try {
        globalSources.get(input.requestId)!(tx);
      } catch (error) {
        refuseQualification(error);
      }
    } else if (input.artifact.packet.projectPath !== options.projectPath)
      return fail('purpose-artifact-mismatch');
    if (input.purpose === 'image-operation') {
      if (options.projectPath === null || options.qualifyImageOperation === undefined)
        return fail('image-operation-unqualified');
      options.qualifyImageOperation(tx, input.artifact);
    }
    if (input.purpose === 'character-graph') {
      if (options.projectPath === null || options.qualifyCharacterGraph === undefined)
        return fail('character-graph-unqualified');
      if (input.artifact.packet.budget !== null || input.runBudget !== undefined)
        return fail('character-graph-model-budget-forbidden');
      options.qualifyCharacterGraph(tx, input.artifact);
    }
    if (input.purpose === 'atlas') {
      if (options.projectPath === null || options.qualifyAtlas === undefined)
        return fail('atlas-unqualified');
      if (input.artifact.packet.budget !== null || input.runBudget !== undefined)
        return fail('atlas-model-budget-forbidden');
      options.qualifyAtlas(tx, input.artifact);
    }
    if (input.purpose === 'sdk-nwm-index') {
      if (options.projectPath === null || options.qualifySdkNwmIndex === undefined)
        return fail('sdk-nwm-index-unqualified');
      options.qualifySdkNwmIndex(tx, input.artifact);
    }
    if (input.purpose === 'source-update') {
      try {
        assertNativeSourceUpdateNoOverlapInTx(
          tx,
          parseNativeSourceUpdateArtifact(input.artifact),
          options.actor,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('native-source-update-overlapping-operation:')
        )
          return fail(error.message);
        throw error;
      }
    }
    const budget = input.artifact.packet.budget;
    if (budget === null) {
      if (input.runBudget !== undefined) return fail('no-model-budget-forged');
    } else {
      const block = parseRunBudgetBindingBlock(input.runBudget);
      if (
        !isPlainObject(budget) ||
        !block ||
        block.source !== 'ordinary-run-plan' ||
        block.sourceRef !== budget.planId ||
        block.ceilingTokens !== budget.ceilingTokens ||
        block.outputCapTokens !== undefined
      )
        return fail('budget-mismatch');
    }
  };
  const unsubscribe = options.adapter.appendBeforeCommitHook((tx) => {
    const seq = currentCommitSeq(tx);
    for (const intent of pending.values()) {
      const conversationId = String(intent.input.conversation.id),
        requestId = intent.input.requestId;
      const native = readNative(tx, conversationId, requestId);
      if (!native) continue;
      const existing = tx.getSync<BindingRow>(
        'SELECT * FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        requestId,
      );
      if (existing) {
        if (existing.payload_hash !== intent.payloadHash) return fail('binding-conflict');
        continue;
      }
      // An old unbound write may never be adopted by some unrelated later commit.
      if (seq === undefined || native.commitSeq !== seq) return fail('write-not-in-current-commit');
      if (
        native.entry.kind !== intent.entry.kind ||
        nativeSourceHash(native.entry.data) !== nativeSourceHash(intent.entry.data)
      )
        return fail('write-payload-conflict');
      qualify(tx, intent);
      const binding = nativeSubmissionBinding(
        conversationId,
        requestId,
        intent.payloadHash,
        intent.input.expectedAuthority,
        intent.input.runBudget,
        intent.createdAtMs,
      );
      tx.runSync(
        'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
        conversationId,
        requestId,
        intent.payloadHash,
        JSON.stringify(binding),
        binding.createdAtMs,
      );
    }
  });
  const releaseIfIdle = () => {
    if (!released || pending.size > 0) return;
    unsubscribe();
    globalSources.clear();
  };
  return {
    /** Stop new writes; keep pending intents and their source guards until finally. */
    release(): void {
      released = true;
      releaseIfIdle();
    },
    /** Main-only synchronous source requalification in the actual native write commit. */
    qualifyGlobalAction(
      requestId: string,
      assertCurrent: (tx: BetterSqliteTransactionContext) => void,
    ): () => void {
      if (released) return fail('writer-released');
      if (options.ownerScope?.kind !== 'global-materials' || globalSources.has(requestId))
        return fail('global-source-conflict');
      globalSources.set(requestId, assertCurrent);
      return () => {
        if (globalSources.get(requestId) === assertCurrent) globalSources.delete(requestId);
      };
    },
    async write(input: NativeAuthorActionWriteInput, context: Context) {
      if (released) return fail('writer-released');
      const conversationId = String(input.conversation.id),
        key = keyOf(conversationId, input.requestId);
      if (pending.has(key) || pending.size >= 128) return fail('write-already-armed');
      const definition = purposes[input.purpose];
      if (!definition) return fail('purpose-unsupported');
      const entry = { kind: definition.kind, data: nativeSourceJson(input.artifact) };
      const draft = { type: 'write' as const, requestId: input.requestId, entry };
      const common = {
        artifact: structuredClone(entry.data),
        expectedAuthority: structuredClone(input.expectedAuthority),
      };
      const frozenInput: NativeAuthorActionWriteInput =
        input.purpose === 'git-restore'
          ? { ...input, ...common, runBudget: undefined }
          : {
              ...input,
              ...common,
              runBudget:
                input.runBudget === undefined ? undefined : structuredClone(input.runBudget),
            };
      const intent = {
        input: frozenInput,
        payloadHash: nativeSourceHash(draft),
        entry,
        createdAtMs: options.now?.() ?? Date.now(),
      };
      // Qualification in the actual native commit is decisive. No cache or
      // binding is published merely because this process armed an intent.
      pending.set(key, intent);
      try {
        const submitted = await input.conversation.submit(draft, context);
        const status = await submitted.status(context);
        const committed = await options.adapter.transactionSyncQueued((tx) => {
          const native = readNative(tx, conversationId, input.requestId);
          const row = tx.getSync<BindingRow>(
            'SELECT * FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            conversationId,
            input.requestId,
          );
          if (
            !native ||
            !row ||
            row.payload_hash !== intent.payloadHash ||
            status.entry !== native.entry.id ||
            native.entry.kind !== entry.kind ||
            nativeSourceHash(native.entry.data) !== nativeSourceHash(entry.data)
          )
            return fail('committed-write-unavailable');
          const binding: unknown = JSON.parse(row.binding_json);
          if (
            nativeSourceHash(binding) !==
            nativeSourceHash(
              nativeSubmissionBinding(
                conversationId,
                input.requestId,
                intent.payloadHash,
                intent.input.expectedAuthority,
                intent.input.runBudget,
                row.created_at_ms,
              ),
            )
          )
            return fail('committed-binding-mismatch');
          return {
            row,
            submissionId: String(native.submission.id),
            entryId: String(native.entry.id),
            binding,
          };
        });
        options.gate.hydrate([committed.row]);
        return {
          conversationId,
          submissionId: committed.submissionId,
          entryId: committed.entryId,
          binding: committed.binding,
        };
      } finally {
        pending.delete(key);
        releaseIfIdle();
      }
    },
  };
}
