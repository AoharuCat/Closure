import {
  collectLiveEnhancedGoalIds,
  collectWildcardEnhancedGoalViewsInTx,
  parseArchivedGoalRow,
  reconcileOrphanEnhancedGoalsInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/enhancedGoalLifecycle';
import { nativeEnhancedGoalId } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { OPERATION_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import { BUILTIN_ENHANCED_GOAL_RESTORERS } from '../types/publicContracts';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createEnhancedGoalResolvePorts(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, 'registerNativeEnhancedGoalRestorer' | 'resolveNativeEnhancedGoals'> {
  const { assertProject, ensureHost, exactOperationBindingInTx, now, projectPath } = deps.kernel;
  const {
    chapterCheckpoints,
    enhancedGoalContinuationControllers,
    enhancedGoalControllers,
    enhancedGoalRestorers,
    enhancedGoalViewInTx,
    enhancedOriginalWorkflowPendingInTx,
  } = deps.enhanced;
  return {
    registerNativeEnhancedGoalRestorer(restorer) {
      const prior = enhancedGoalRestorers.get(restorer.family);
      if (prior && prior !== restorer) {
        // Preserve Shell's built-in authoritative restorer (setting-summary / world-extraction)
        // when workflow.ts replays fallback registration at project host open (#829).
        if (BUILTIN_ENHANCED_GOAL_RESTORERS.has(prior)) return;
        throw new Error('native-enhanced-restorer-conflict');
      }
      enhancedGoalRestorers.set(restorer.family, restorer);
    },
    async resolveNativeEnhancedGoals(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        if (input.activityId !== undefined) {
          return { status: 'unavailable' as const, reason: 'mapping-unavailable' as const };
        }
        const liveGoalIds = collectLiveEnhancedGoalIds(
          enhancedGoalControllers,
          enhancedGoalContinuationControllers,
        );
        if (input.sessionId === '*') {
          return {
            status: 'available' as const,
            goals: collectWildcardEnhancedGoalViewsInTx(tx, {
              projectPath,
              liveGoalIds,
              nowMs: now(),
              goalIdOf: nativeEnhancedGoalId,
              isWorkflowPending: (ref, state) =>
                enhancedOriginalWorkflowPendingInTx(host, tx, ref, state),
              buildView: (ref) => enhancedGoalViewInTx(host, tx, ref),
            }),
          };
        }
        const mappings = tx.allSync<{ business_id: string; conversation_id: string }>(
          `WITH RECURSIVE linked(business_id) AS (
          SELECT ? UNION SELECT m.business_id FROM closure_pi_session_map m JOIN linked l ON m.parent_business_id=l.business_id WHERE m.project_path=?
        ) SELECT DISTINCT m.business_id,m.conversation_id FROM closure_pi_session_map m JOIN linked l ON l.business_id=m.business_id
          WHERE m.project_path=? AND m.map_kind IN ('session','child','oneshot')`,
          input.sessionId,
          projectPath,
          projectPath,
        );
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: input.sessionId,
          forCancellation: true,
        });
        const { sessionId } = input;
        if (!mappings.length && !checkpoint)
          return { status: 'unavailable' as const, reason: 'mapping-unavailable' as const };
        const sessionIds = new Set<string>([sessionId, ...mappings.map((m) => m.business_id)]);
        if (checkpoint) sessionIds.add(checkpoint.operation.sessionId);
        reconcileOrphanEnhancedGoalsInTx(tx, {
          projectPath,
          sessionIds: [...sessionIds],
          liveGoalIds,
          nowMs: now(),
        });
        const operations = new Map<string, PiNativeOperationRef>();
        let armed = false;
        const add = (operation: PiNativeOperationRef) => {
          const root = exactOperationBindingInTx(host, tx, operation, 'history');
          if (!root.snapshot.enhancedGeneration) return;
          armed = true;
          operations.set(nativeSourceHash(operation), operation);
        };
        if (checkpoint) add(checkpoint.operation);
        for (const mapping of mappings) {
          const latest = tx.getSync<{ request_id: string; binding_json: string }>(
            `SELECT request_id,binding_json FROM closure_pi_bindings
             WHERE conversation_id=?
               AND request_id NOT LIKE 'workbench-input:%'
               AND request_id NOT LIKE 'workbench-accepted:%'
               AND request_id NOT LIKE 'workbench-admission:%'
               AND request_id NOT LIKE 'workbench-mode:%'
               AND request_id NOT LIKE 'workbench-question:%'
               AND request_id NOT LIKE 'workbench-answer:%'
               AND request_id NOT LIKE 'workbench-parent:%'
               AND request_id NOT LIKE 'read-context-question:%'
               AND request_id NOT LIKE 'read-context-answer:%'
               AND request_id NOT LIKE 'discussion-plan:%'
               AND request_id NOT LIKE 'discussion-answer:%'
               AND request_id NOT LIKE 'discussion-member:%'
               AND request_id NOT LIKE 'enhanced-normal-history:%'
             ORDER BY created_at_ms DESC, rowid DESC LIMIT 1`,
            mapping.conversation_id,
          );
          if (!latest) continue;
          const binding = JSON.parse(latest.binding_json) as {
            authority?: { revisions?: Record<string, string> };
          };
          const rawOperation = binding.authority?.revisions?.[OPERATION_REVISION];
          if (!rawOperation) continue;
          let resolvedRequestId = latest.request_id;
          try {
            const parsedOp = JSON.parse(rawOperation) as {
              projectPath?: unknown;
              sessionId?: unknown;
              originalRequestId?: unknown;
            };
            if (
              parsedOp &&
              typeof parsedOp === 'object' &&
              parsedOp.projectPath === projectPath &&
              parsedOp.sessionId === mapping.business_id &&
              typeof parsedOp.originalRequestId === 'string' &&
              parsedOp.originalRequestId.length > 0 &&
              parsedOp.originalRequestId !== latest.request_id
            ) {
              const rootBinding = tx.getSync<{ request_id: string }>(
                'SELECT request_id FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                mapping.conversation_id,
                parsedOp.originalRequestId,
              );
              if (rootBinding) resolvedRequestId = parsedOp.originalRequestId;
            }
          } catch {
            /* fall through to exactOperationBindingInTx which fails closed */
          }
          add({
            projectPath,
            sessionId: mapping.business_id,
            originalRequestId: resolvedRequestId,
          });
        }
        // P0-3: Union all non-terminal paused goals (from earlier request_ids in the
        // same session tree) so sending a new turn never evaporates paused goals.
        const pausedGoals: import('@closure/shared-contracts').PiNativeEnhancedGoalView[] = [];
        const seenGoalIds = new Set<string>();
        for (const mapping of mappings) {
          const rows = tx.allSync<{ operation_json: string; goal_key: string; state_json: string }>(
            `SELECT operation_json,goal_key,state_json FROM closure_pi_enhanced_goals
             WHERE json_extract(operation_json,'$.projectPath')=? AND json_extract(operation_json,'$.sessionId')=?
             ORDER BY updated_at_ms DESC`,
            projectPath,
            mapping.business_id,
          );
          for (const row of rows) {
            const state = JSON.parse(
              row.state_json,
            ) as import('@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore').NativeEnhancedGoalState;
            const operation = JSON.parse(row.operation_json) as PiNativeOperationRef;
            const ref = { operation, goalKey: row.goal_key };
            const nonTerminal = !state.completed && state.stage !== 'cancelled';
            const workflowPending =
              state.completed && enhancedOriginalWorkflowPendingInTx(host, tx, ref, state);
            if (!nonTerminal && !workflowPending) continue;
            try {
              const root = exactOperationBindingInTx(host, tx, operation, 'history');
              if (!root.snapshot.enhancedGeneration) continue;
              armed = true;
              const view = enhancedGoalViewInTx(host, tx, ref);
              const goalId = nativeEnhancedGoalId(ref);
              if (view && !seenGoalIds.has(goalId)) {
                seenGoalIds.add(goalId);
                pausedGoals.push(view);
              }
            } catch {
              /* ignore unbindable rows */
            }
          }
        }
        if (!armed) return { status: 'unavailable' as const, reason: 'not-armed' as const };
        const goals: import('@closure/shared-contracts').PiNativeEnhancedGoalView[] = [];
        for (const operation of operations.values()) {
          for (const row of tx.allSync<{ goal_key: string; state_json: string }>(
            `SELECT goal_key,state_json FROM closure_pi_enhanced_goals WHERE json_extract(operation_json,'$.projectPath')=?
            AND json_extract(operation_json,'$.sessionId')=? AND json_extract(operation_json,'$.originalRequestId')=? ORDER BY updated_at_ms DESC`,
            projectPath,
            operation.sessionId,
            operation.originalRequestId,
          )) {
            const ref = { operation, goalKey: row.goal_key };
            const goalId = nativeEnhancedGoalId(ref);
            if (seenGoalIds.has(goalId) || parseArchivedGoalRow(row.state_json)) continue;
            const view = enhancedGoalViewInTx(host, tx, ref);
            if (view) {
              seenGoalIds.add(goalId);
              goals.push(view);
            }
          }
        }
        goals.push(...pausedGoals);
        return { status: 'available' as const, goals };
      });
    },
  };
}
