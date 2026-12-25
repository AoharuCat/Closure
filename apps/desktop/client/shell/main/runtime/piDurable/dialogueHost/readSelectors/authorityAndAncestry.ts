import type { PiAuthorityBinding } from '@closure/shared-contracts';
import { OPERATION_ORIGIN_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  type NativeReadContextIdentity,
  parseNativeLiveToolOccurrence,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { ARC_RECIPE_REVISION, ATLAS_SYNC_RECIPE_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeRecipeConstants';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeTurnControls,
  originalThinkingControl,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import {
  type ConfiguredOrigin,
  nativeId,
  type NativeOriginalOriginInput,
  type NativeOwnerReadContext,
  permitsNativeMode,
  sessionRefusal,
} from '../types/ownerGuards';
import { cachedBindingCanonicalSha256, readCachedBindingJson } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/readSelectors/bindingJsonCache';

export interface OriginalProducerAncestryFacts {
  readonly mapping: {
    readonly conversation_id: string;
    readonly parent_business_id: string | null;
    readonly map_kind: string;
  };
  readonly conversationId: string;
  readonly current: { readonly binding: PiAuthorityBinding };
}

export function createAuthorityAndAncestrySelectors(projectPath: string, actor: string) {
  const readNativeAuthorityChainInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    permissions?: readonly string[],
    skipCurrent = false,
  ): PiAuthorityBinding[] => {
    const chain: PiAuthorityBinding[] = [];
    const seen = new Set<string>();
    let current: string | undefined = conversationId;
    while (current !== undefined) {
      if (seen.has(current) || seen.size >= 64)
        return sessionRefusal('native-session-ancestry-unsupported');
      seen.add(current);
      const stored = tx.getSync<{ record: string }>(
        'SELECT record FROM conversations WHERE id = ?',
        nativeId(current),
      );
      if (stored === undefined) return sessionRefusal('native-session-conversation-missing');
      let record: { id?: unknown; parent?: { conversationId?: unknown; at?: unknown } };
      try {
        record = JSON.parse(stored.record);
      } catch {
        return sessionRefusal('native-session-ancestry-corrupt');
      }
      if (record === null || typeof record !== 'object' || String(record.id) !== current) {
        return sessionRefusal('native-session-ancestry-corrupt');
      }
      if (!skipCurrent || current !== conversationId) {
        const verdict = host.authority.adjudicateInTx(tx, 'conversation', current, {
          actor,
          expectedProjectPath: projectPath,
        });
        if (!verdict.ok) return sessionRefusal(`native-session-${verdict.code}`);
        if (
          permissions?.some(
            (permission) => !permitsNativeMode(verdict.binding.permissions, permission),
          )
        ) {
          return sessionRefusal('native-session-policy-denied');
        }
        const binding = verdict.binding;
        if (
          ![binding.inputRevision, binding.basisEpoch, binding.cancelGeneration].every(
            Number.isSafeInteger,
          ) ||
          binding.inputRevision < 1 ||
          binding.basisEpoch < 1 ||
          binding.cancelGeneration < 0
        ) {
          return sessionRefusal('native-session-authority-unsupported');
        }
        chain.push(binding);
      }
      if (record.parent === undefined) break;
      if (
        record.parent === null ||
        typeof record.parent !== 'object' ||
        typeof record.parent.conversationId !== 'number' ||
        typeof record.parent.at !== 'number' ||
        !Number.isSafeInteger(record.parent.at) ||
        record.parent.at < 0
      ) {
        return sessionRefusal('native-session-ancestry-corrupt');
      }
      current = String(record.parent.conversationId);
      nativeId(current);
    }
    return chain;
  };

  const readNativeParentsInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    explicitParent?: string,
    arcInput = false,
    atlasInput = false,
  ): NativeTurnControls['nativeParents'] => {
    const chain = readNativeAuthorityChainInTx(host, tx, conversationId, undefined, true);
    if (
      explicitParent !== undefined &&
      !chain.some((binding) => binding.scopeId === explicitParent)
    ) {
      chain.push(...readNativeAuthorityChainInTx(host, tx, explicitParent));
    }
    const current = host.authority.adjudicateInTx(tx, 'conversation', conversationId, {
      actor,
      expectedProjectPath: projectPath,
    });
    const operationOrigin =
      current.ok && current.binding.revisions[OPERATION_ORIGIN_REVISION] !== undefined
        ? (JSON.parse(current.binding.revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin)
        : undefined;
    const enhancedSolver =
      operationOrigin?.kind === 'operation' && operationOrigin.enhanced?.phase === 'tvd';
    if (
      arcInput ||
      atlasInput ||
      enhancedSolver ||
      (current.ok &&
        (current.binding.revisions[ARC_RECIPE_REVISION] !== undefined ||
          current.binding.revisions[ATLAS_SYNC_RECIPE_REVISION] !== undefined))
    ) {
      const mapped = tx.allSync<{ parent_business_id: string | null }>(
        "SELECT parent_business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='child'",
        projectPath,
        conversationId,
      );
      if (mapped.length > 1) return sessionRefusal('native-session-parent-map-ambiguous');
      const parents = new Set<string>();
      if (mapped[0]?.parent_business_id) {
        const rows = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          mapped[0].parent_business_id,
        );
        if (rows.length !== 1) return sessionRefusal('native-session-parent-map-unavailable');
        parents.add(rows[0].conversation_id);
      }
      const originParent = current.ok
        ? current.binding.revisions['origin-parent-conversation']
        : undefined;
      if (originParent !== undefined) {
        nativeId(originParent);
        parents.add(originParent);
      }
      for (const parent of parents)
        if (!chain.some((binding) => binding.scopeId === parent))
          chain.push(...readNativeAuthorityChainInTx(host, tx, parent));
    }
    const unique = new Map(chain.map((binding) => [binding.scopeId, binding.cancelGeneration]));
    return [...unique].map(([id, cancelGeneration]) => ({ conversationId: id, cancelGeneration }));
  };

  const parseNativeParents = (value: unknown): NativeTurnControls['nativeParents'] => {
    if (!Array.isArray(value) || value.length > 64)
      return sessionRefusal('native-session-parent-witness-unsupported');
    const seen = new Set<string>();
    for (const parent of value as NativeTurnControls['nativeParents']) {
      if (
        parent === null ||
        typeof parent !== 'object' ||
        typeof parent.conversationId !== 'string' ||
        !Number.isSafeInteger(parent.cancelGeneration) ||
        parent.cancelGeneration < 0 ||
        seen.has(parent.conversationId)
      ) {
        return sessionRefusal('native-session-parent-witness-unsupported');
      }
      nativeId(parent.conversationId);
      seen.add(parent.conversationId);
    }
    return value as NativeTurnControls['nativeParents'];
  };

  const assertFrozenNativeParents = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    explicitParent: string | undefined,
    controlsText: unknown,
  ): NativeTurnControls['nativeParents'] => {
    const current = readNativeParentsInTx(host, tx, conversationId, explicitParent);
    if (controlsText === undefined && current.length === 0) return [];
    let controls: { nativeParents?: unknown };
    try {
      controls = JSON.parse(typeof controlsText === 'string' ? controlsText : '');
    } catch {
      return sessionRefusal('native-session-parent-witness-unsupported');
    }
    const frozen = parseNativeParents(controls?.nativeParents);
    if (
      current.length !== frozen.length ||
      frozen.some(
        (parent) =>
          !current.some(
            (binding) =>
              binding.conversationId === parent.conversationId &&
              binding.cancelGeneration === parent.cancelGeneration,
          ),
      )
    ) {
      return sessionRefusal('native-session-parent-cancel-generation-mismatch');
    }
    return frozen;
  };

  const readOriginalAncestryInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    facts: OriginalProducerAncestryFacts,
    witness: NativeReadContextIdentity,
  ) => {
    const { mapping, conversationId, current } = facts;
    if (input.toolOccurrence !== undefined || input.acceptedToolSource !== undefined) {
      if (JSON.stringify(witness.authority.media) !== JSON.stringify(current.binding.media))
        return sessionRefusal('native-one-shot-original-live-media-mismatch');
    }
    if (
      !permitsNativeMode(witness.authority.permissions, 'readonly') ||
      !permitsNativeMode(current.binding.permissions, 'readonly')
    ) {
      return sessionRefusal('native-one-shot-original-policy-denied');
    }
    let explicitParent: string | undefined;
    if (mapping.parent_business_id !== null) {
      const parents = tx.allSync<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child', 'oneshot', 'card')`,
        projectPath,
        mapping.parent_business_id,
      );
      if (parents.length !== 1)
        return sessionRefusal('native-one-shot-original-parent-map-unsupported');
      explicitParent = parents[0].conversation_id;
    }
    assertFrozenNativeParents(host, tx, conversationId, explicitParent, witness.controlsText);
    readNativeAuthorityChainInTx(host, tx, conversationId, ['readonly']);
    if (explicitParent !== undefined)
      readNativeAuthorityChainInTx(host, tx, explicitParent, ['readonly']);
    if (witness.sourceRevisions['origin-original-request'] !== undefined) {
      const refs = witness.sourceRevisions;
      const parentSession = refs['origin-session'],
        parentRequest = refs['origin-original-request'],
        parentConversation = refs['origin-parent-conversation'];
      const hash = refs['origin-original-binding-hash'];
      if (
        !parentSession ||
        !parentRequest ||
        !parentConversation ||
        !/^[0-9a-f]{64}$/.test(hash ?? '') ||
        parentConversation === conversationId
      )
        return sessionRefusal('native-one-shot-original-nested-reference-unsupported');
      const parentRow = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        parentConversation,
        parentRequest,
      );
      if (!parentRow || cachedBindingCanonicalSha256(parentRow.binding_json) !== hash)
        return sessionRefusal('native-one-shot-original-parent-binding-mismatch');
      const parentBinding = readCachedBindingJson(parentRow.binding_json).parsed as {
        authority?: { revisions?: Record<string, string> };
      };
      const controls = JSON.parse(
        parentBinding.authority?.revisions?.[TURN_CONTROLS_REVISION] ?? '',
      ) as NativeTurnControls;
      const occurrence =
        refs['origin-tool-occurrence'] === undefined
          ? undefined
          : parseNativeLiveToolOccurrence(JSON.parse(refs['origin-tool-occurrence']));
      if (occurrence) {
        const entry: unknown = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(occurrence.sourceMessageId.slice(3)),
          )?.record ?? 'null',
        );
        const assistant =
          isPlainObject(entry) && Array.isArray(entry.model) ? entry.model[0] : undefined;
        const calls =
          isPlainObject(assistant) && Array.isArray(assistant.content)
            ? assistant.content.filter((value) => isPlainObject(value) && value.type === 'toolCall')
            : [];
        const call = calls[occurrence.callIndex];
        if (
          !isPlainObject(entry) ||
          entry.kind !== 'pi.assistant' ||
          String(entry.conversationId) !== parentConversation ||
          !isPlainObject(call) ||
          call.id !== occurrence.callId ||
          call.name !== occurrence.toolName
        )
          return sessionRefusal('native-one-shot-original-parent-occurrence-unavailable');
      }
      const parentSubmission = tx.getSync<{ status: string }>(
        'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(parentConversation),
        parentRequest,
      );
      const parentInput: NativeOriginalOriginInput = {
        sessionId: parentSession,
        originalRequestId: parentRequest,
        expectedConversationId: parentConversation,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        configuredRoleWitness: true,
        ...(parentSubmission?.status === 'done' || occurrence === undefined
          ? {}
          : { toolOccurrence: occurrence }),
      };
      return { input: parentInput, explicitParent };
    }
    return undefined;
  };

  return {
    readNativeAuthorityChainInTx,
    readNativeParentsInTx,
    parseNativeParents,
    assertFrozenNativeParents,
    readOriginalAncestryInTx,
  };
}
