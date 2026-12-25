import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  readAtlasOuterRow,
  readAtlasSealedRefusalInTx,
  readCurrentRootAtlasGate,
  requireAtlasOperation,
} from '../../atlasHostProxy';
import type { ClosureDialogueHost } from '../types/publicContracts';
import type { HostFacadeDeps } from './mcpLaneService';

export function createFacadeAtlasToolOpsMethods(
  deps: HostFacadeDeps,
): Pick<ClosureDialogueHost, 'readAtlasToolOperation' | 'executeAtlasToolOperation'> {
  const { assertProject, projectPath } = deps.kernel;
  const { captureOriginalRequestBookend } = deps.enhanced;
  const {
    findAtlasOuterForCallInTx,
    heldAtlasInstallation,
    readHeldAtlasOperationSettlementInternal,
  } = deps.tools;

  return {
    async readAtlasToolOperation(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const installation = heldAtlasInstallation();
      try {
        const actual = await installation.native.readRetainedAgentAtlasTool(ctx);
        const ref = ctx.nativeTurnReference;
        if (
          !ref?.originalRequestId ||
          !ref.toolOccurrence ||
          !['atlas_edit', 'atlas_operation'].includes(ref.toolOccurrence.toolName)
        )
          return undefined;
        const occurrence = ref.toolOccurrence;
        const found = await installation.held.runtime.adapter.transactionSyncQueued((tx) => {
          installation.held.runtime.owner.guard(tx);
          const maps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            ref.sessionId ?? ctx.sessionId,
          );
          if (maps.length === 0) return undefined;
          requireAtlasOperation(maps.length === 1, 'business-parent-ambiguous');
          const found = findAtlasOuterForCallInTx(installation.held, tx, maps[0].conversation_id, {
            ...occurrence,
            args: ctx.params,
          });
          // The current outer is dispatched before Main creates its first inner
          // original. Only that exact live gate has no retained result yet.
          if (
            actual === undefined &&
            found?.row.status === 'dispatching' &&
            found.row.evidence_json === null &&
            found.row.result_json === null
          ) {
            const gate = readCurrentRootAtlasGate(ctx);
            if (
              gate &&
              found.row.occurrence_key === gate.proof.enclosing.occurrenceKey &&
              nativeSourceHash(found.producer) === nativeSourceHash(gate.producer)
            )
              return undefined;
          }
          return found;
        });
        if (!found) {
          requireAtlasOperation(actual === undefined, 'link-mismatch');
          return undefined;
        }
        // Even a zero-S refusal must pass the held S owner/source/absence read.
        const recovered = await readHeldAtlasOperationSettlementInternal(found.identity);
        if (recovered !== undefined) return recovered.response;
        installation.assertCurrent();
        return installation.held.runtime.adapter.transactionSyncQueued((tx) => {
          const row = readAtlasOuterRow(tx, found.row.occurrence_key);
          requireAtlasOperation(row, 'link-mismatch');
          const seal = readAtlasSealedRefusalInTx(tx, found.producer, row);
          return { title: 'Atlas', output: seal.execution.output };
        });
      } finally {
        await installation.native.dispose();
      }
    },
    async executeAtlasToolOperation(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const installation = heldAtlasInstallation();
      try {
        return await installation.native.executeAgentAtlasTool(ctx, () => {
          installation.assertCurrent();
          ctx.abort.throwIfAborted();
          const ref = ctx.nativeTurnReference;
          requireAtlasOperation(
            ref?.originalRequestId &&
              ref.toolOccurrence &&
              ['atlas_edit', 'atlas_operation'].includes(ref.toolOccurrence.toolName),
            'current-tool-required',
          );
          return captureOriginalRequestBookend({
            projectPath,
            sessionId: ref.sessionId ?? ctx.sessionId,
            originalRequestId: ref.originalRequestId,
            toolOccurrence: ref.toolOccurrence,
          });
        });
      } finally {
        await installation.native.dispose();
      }
    },
  };
}
