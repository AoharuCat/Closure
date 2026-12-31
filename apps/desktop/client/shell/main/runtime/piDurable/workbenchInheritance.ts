import type { WorkbenchEffect } from '@closure/shared-contracts';
import { readNativeWorkbenchTaskOrigin } from './nativeWorkbenchTaskOrigin';
import type { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

/** Fresh native ancestry is the only grant inheritance route. Own discussion state caps a child. */
export function assertWorkbenchInheritedEffect(
  tx: BetterSqliteTransactionContext,
  authority: ClosurePiAuthority,
  input: {
    projectPath: string;
    sessionId: string;
    conversationId: string;
    workId: string;
    actor: string;
    originalRequestId: string;
    effect: WorkbenchEffect;
  },
): void {
  let sessionId = input.sessionId;
  const seen = new Set<string>();
  for (let depth = 0; depth < 32; depth++) {
    if (seen.has(sessionId)) throw new Error('workbench-ancestor-cycle');
    seen.add(sessionId);
    const rows = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
      "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      input.projectPath,
      sessionId,
    );
    if (rows.length !== 1 || (depth === 0 && rows[0].conversation_id !== input.conversationId))
      throw new Error('workbench-ancestor-unavailable');
    const row = rows[0];
    const verdict = authority.adjudicateInTx(tx, 'conversation', row.conversation_id, {
      actor: input.actor,
      expectedProjectPath: input.projectPath,
    });
    if (!verdict.ok) throw new Error(`workbench-ancestor-${verdict.code}`);
    const origin = readNativeWorkbenchTaskOrigin(tx, row.conversation_id, verdict.binding);
    if (depth === 0 && (origin !== input.originalRequestId || input.effect.taskId !== origin))
      throw new Error('workbench-effect-stale-operation');
    const state = authority.readWorkbenchInTx(tx, row.conversation_id);
    if (state) {
      if (state.workId !== input.workId || state.sessionId !== sessionId)
        throw new Error('workbench-ancestor-owner-mismatch');
      const scope = state.grant?.scope;
      // A task grant names the actual native operation at the grant-owning ancestor.
      // Continuing grants deliberately survive later operations of that same session until revoked.
      if (scope?.termination.kind === 'task' && scope.taskId !== origin)
        throw new Error('workbench-effect-task-completed');
      authority.assertWorkbenchEffectInTx(tx, row.conversation_id, input.workId, sessionId, {
        ...input.effect,
        taskId: scope?.taskId ?? input.effect.taskId,
      });
    }
    if (!row.parent_business_id) {
      if (!state) throw new Error('workbench-effect-discussion');
      return;
    }
    sessionId = row.parent_business_id;
  }
  throw new Error('workbench-ancestor-limit');
}

/** Read-only coarse tool-face projection; exact effects still run the complete target/tool guard. */
export function readWorkbenchInheritedState(
  tx: BetterSqliteTransactionContext,
  authority: ClosurePiAuthority,
  input: { projectPath: string; sessionId: string; workId: string; actor: string },
): 'discussion' | 'execution' {
  let sessionId = input.sessionId;
  const seen = new Set<string>();
  for (let depth = 0; depth < 32; depth++) {
    if (seen.has(sessionId)) throw new Error('workbench-ancestor-cycle');
    seen.add(sessionId);
    const rows = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
      "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      input.projectPath,
      sessionId,
    );
    if (rows.length !== 1) throw new Error('workbench-ancestor-unavailable');
    const row = rows[0];
    const verdict = authority.adjudicateInTx(tx, 'conversation', row.conversation_id, {
      actor: input.actor,
      expectedProjectPath: input.projectPath,
    });
    if (!verdict.ok) throw new Error(`workbench-ancestor-${verdict.code}`);
    const state = authority.readWorkbenchInTx(tx, row.conversation_id);
    if (state) {
      if (state.workId !== input.workId || state.sessionId !== sessionId)
        throw new Error('workbench-ancestor-owner-mismatch');
      if (state.state !== 'execution' || !state.grant || state.grant.revokedAtMs !== undefined)
        return 'discussion';
      const origin = readNativeWorkbenchTaskOrigin(tx, row.conversation_id, verdict.binding);
      if (state.grant.scope.termination.kind === 'task' && state.grant.scope.taskId !== origin)
        return 'discussion';
    }
    if (!row.parent_business_id) return state ? 'execution' : 'discussion';
    sessionId = row.parent_business_id;
  }
  throw new Error('workbench-ancestor-limit');
}
