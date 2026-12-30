import { loadProject } from '../../../../sync';
import { readNativeForkPoint } from '@closure/pi-runtime-host/runtime/piDurable/nativeBranchOrigin';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readWorkbenchChildRound } from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import { finishWorkbenchCheckpointSafely } from '@closure/pi-runtime-host/runtime/piDurable/workbenchCheckpoints';
import { createWorkbenchPorts } from '../../workbenchHost';
import {
  canReopenClosedWorkbenchCheckpointForChapterResumeInTx,
  isClosedWorkbenchCheckpointError,
} from './chapterResumeCheckpointHelper';
import {
  createWorkbenchTaskViewReader,
  type WorkbenchTaskViewAncestor,
  type WorkbenchTaskViewSourceConstraint,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchTaskView';
import { TURN_CONTROLS_REVISION } from '../types/internalHostState';
import {
  type ConfiguredOrigin,
  hasLiveNativeChapterClaimInProcess,
  isNativeChapterChainLiveInProcess,
  permitsNativeMode,
} from '../types/ownerGuards';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createWorkbenchTaskViewPort(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  'readNativeWorkbenchTaskView' | 'finishNativeChapterResumeCheckpoint'
> &
  ReturnType<typeof createWorkbenchPorts> {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    externalTurns,
    late,
    log,
    mutable,
    now,
    options,
    projectOperationUsageInTx,
    projectPath,
    readMappedConversationId,
    resolveConversation,
    workbenchCheckpoints,
    workbenchInputs,
  } = deps.kernel;
  const { discussionPlans, readContextQuestions } = deps.workflow;
  return {
    async readNativeWorkbenchTaskView(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      let capturedUsage: import('@closure/shared-contracts').PiNativeOperationUsage | undefined;
      const read = createWorkbenchTaskViewReader({
        projectPath,
        now,
        readTarget: (address) => late.ports.readNativeWorkbenchTarget!(address),
        readOperationUsage: async ({ operation }) => {
          if (
            !capturedUsage ||
            !capturedUsage.operations.some(
              (ref) => nativeSourceHash(ref) === nativeSourceHash(operation),
            )
          )
            throw new Error('native-operation-usage-selection-changed');
          return capturedUsage;
        },
        resolveSelection: async (selected) =>
          host.runtime.adapter.transactionSyncQueued((tx) => {
            const workId =
              options.resolveWorkbenchIdentity?.().workId ?? loadProject(projectPath)?.meta.id;
            if (!workId) return undefined;
            const readAncestry = (leaf: string) => {
              const ancestry: WorkbenchTaskViewAncestor[] = [];
              const seen = new Set<string>();
              let sid = leaf;
              for (let depth = 0; depth < 32; depth++) {
                if (seen.has(sid)) return undefined;
                seen.add(sid);
                const maps = tx.allSync<{
                  conversation_id: string;
                  map_kind: 'session' | 'child';
                  parent_business_id: string | null;
                }>(
                  "SELECT conversation_id,map_kind,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
                  projectPath,
                  sid,
                );
                if (maps.length !== 1) return undefined;
                const mapping = maps[0];
                // Cancellation blocks dispatch, not the author's read of an exact historical child.
                const authority = tx.getSync<{
                  actor: string;
                  project_path: string;
                  permissions_json: string;
                  revisions_json: string;
                  input_revision: number;
                }>(
                  "SELECT actor,project_path,permissions_json,revisions_json,input_revision FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
                  mapping.conversation_id,
                );
                if (
                  !authority ||
                  authority.actor !== actor ||
                  authority.project_path !== projectPath ||
                  !permitsNativeMode(JSON.parse(authority.permissions_json), 'readonly')
                )
                  return undefined;
                const originRequestId = JSON.parse(
                  JSON.parse(authority.revisions_json)[TURN_CONTROLS_REVISION] ?? 'null',
                )?.originRequestId;
                ancestry.unshift({
                  projectPath,
                  workId,
                  sessionId: sid,
                  conversationId: mapping.conversation_id,
                  mapKind: mapping.map_kind,
                  ...(mapping.parent_business_id
                    ? { parentSessionId: mapping.parent_business_id }
                    : {}),
                  inputRevision: authority.input_revision,
                  ...(typeof originRequestId === 'string' ? { originRequestId } : {}),
                  nativePermissions: JSON.parse(authority.permissions_json),
                  authority:
                    host.runtime.authority.readWorkbenchInTx(tx, mapping.conversation_id) ?? null,
                });
                if (!mapping.parent_business_id) break;
                sid = mapping.parent_business_id;
              }
              return ancestry.length && !ancestry[0].parentSessionId ? ancestry : undefined;
            };
            const ancestry = readAncestry(selected.sessionId);
            if (!ancestry) return undefined;
            const own = ancestry.at(-1)!;
            const originalRequestId = selected.operation?.originalRequestId ?? own.originRequestId;
            if (!originalRequestId) return undefined;
            const operation = { projectPath, sessionId: selected.sessionId, originalRequestId };
            const original = tx.getSync<{ binding_json: string }>(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              own.conversationId,
              originalRequestId,
            );
            const binding = JSON.parse(original?.binding_json ?? 'null');
            if (
              !isPlainObject(binding) ||
              binding.conversationId !== own.conversationId ||
              binding.requestId !== originalRequestId ||
              !isPlainObject(binding.authority) ||
              binding.authority.actor !== actor ||
              binding.authority.projectPath !== projectPath ||
              !isPlainObject(binding.authority.revisions)
            )
              return undefined;
            let usageOperation: PiNativeOperationRef;
            if (binding.authority.revisions[OPERATION_REVISION] !== undefined) {
              const qualified = exactOperationBindingInTx(host, tx, operation, 'history');
              usageOperation = qualified.lineage.at(-1)!;
            } else {
              const origin = JSON.parse(
                String(binding.authority.revisions[OPERATION_ORIGIN_REVISION] ?? 'null'),
              ) as ConfiguredOrigin | null;
              if (origin?.kind !== 'operation' && origin?.kind !== 'discussion') return undefined;
              let accounting = origin.operation;
              if (origin.kind === 'discussion') {
                const history = discussionPlans.history(tx, origin);
                if (
                  origin.childSessionId !== selected.sessionId ||
                  origin.childRequestId !== originalRequestId ||
                  history.bindingHash !==
                    nativeSourceHash(
                      JSON.parse(
                        tx.getSync<{ binding_json: string }>(
                          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                          origin.plan.conversationId,
                          origin.operation.originalRequestId,
                        )?.binding_json ?? 'null',
                      ),
                    )
                )
                  return undefined;
                accounting = history.executionBudget?.operation ?? accounting;
              }
              const root = exactOperationBindingInTx(host, tx, accounting, 'history');
              const budget = readRunBudgetFromBindingJson(original!.binding_json);
              if (
                budget.kind !== 'block' ||
                !sameRunBudgetBindingBlock(budget.block, root.block) ||
                !ancestry.some((node) => node.sessionId === origin.operation.sessionId)
              )
                return undefined;
              usageOperation = root.lineage.at(-1)!;
            }
            // Reuse the existing complete accounting qualification in this same read transaction.
            // The pure view later filters these real attempts; no second charge calculation or index.
            capturedUsage = projectOperationUsageInTx(host, tx, [usageOperation]);
            const taskIds = new Set<string>();
            for (const attempt of capturedUsage.byCallKey.flatMap((group) => group.attempts)) {
              if (attempt.conversationId !== own.conversationId) continue;
              const row = tx.getSync<{ outcome_json: string }>(
                'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
                attempt.attemptId,
              );
              const facts = JSON.parse(row?.outcome_json ?? 'null');
              if (
                facts?.cliInvocation?.originalRequestId === originalRequestId ||
                facts?.nativeInputOrigin?.requestId === originalRequestId ||
                facts?.workbenchInputOrigin?.originalRequestId === originalRequestId
              )
                taskIds.add(attempt.taskId);
            }
            const rows = tx.allSync<{ id: number; record: string }>(
              'SELECT id,record FROM tasks WHERE conversation_id=? ORDER BY id DESC LIMIT 129',
              Number(own.conversationId),
            );
            if (rows.length > 128) return undefined;
            const tasks = rows.map((row) => ({
              taskId: String(row.id),
              conversationId: own.conversationId,
              raw: JSON.parse(row.record) as Record<string, unknown>,
            }));
            // Native owner edges add only tools/tasks belonging to an already qualified generation.
            for (let depth = 0; depth < 128; depth++) {
              let added = false;
              for (const task of tasks)
                if (
                  typeof task.raw.owner === 'number' &&
                  taskIds.has(String(task.raw.owner)) &&
                  !taskIds.has(task.taskId)
                ) {
                  taskIds.add(task.taskId);
                  added = true;
                }
              if (!added) break;
            }
            const submission = JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                Number(own.conversationId),
                originalRequestId,
              )?.record ?? 'null',
            );
            const entry =
              typeof submission?.entry === 'number'
                ? JSON.parse(
                    tx.getSync<{ record: string }>(
                      'SELECT record FROM entries WHERE conversation_id=? AND id=?',
                      Number(own.conversationId),
                      submission.entry,
                    )?.record ?? 'null',
                  )
                : undefined;
            const sourceConstraints: WorkbenchTaskViewSourceConstraint[] = [];
            let sourceConstraintsUnavailable: string | undefined;
            let forkConversation = own.conversationId;
            const forks = new Set<string>();
            try {
              for (let depth = 0; depth < 33; depth++) {
                const fork = readNativeForkPoint(tx, forkConversation);
                if (!fork) break;
                if (depth === 32 || forks.has(fork.conversationId))
                  throw new Error('native-source-constraint-limit');
                forks.add(fork.conversationId);
                const maps = tx.allSync<{ business_id: string }>(
                  "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='child'",
                  projectPath,
                  fork.conversationId,
                );
                if (maps.length !== 1) throw new Error('native-source-constraint-unavailable');
                const submissions = tx.allSync<{ record: string }>(
                  "SELECT record FROM submissions WHERE conversation_id=? AND status='done' AND json_extract(record,'$.answer')=? LIMIT 2",
                  Number(fork.conversationId),
                  Number(fork.entryId),
                );
                if (submissions.length !== 1) throw new Error('native-source-cutoff-unavailable');
                const request = JSON.parse(submissions[0].record).requestId;
                const prior = readWorkbenchChildRound(tx, projectPath, actor, {
                  parentSessionId: selected.parentSessionId,
                  sessionId: maps[0].business_id,
                  requestId: request,
                });
                if (prior.target.answerEntryId !== fork.entryId)
                  throw new Error('native-source-cutoff-mismatch');
                const chain = readAncestry(maps[0].business_id);
                if (!chain) throw new Error('native-source-ancestry-unavailable');
                const original = exactOperationBindingInTx(host, tx, prior.budgetOrigin, 'history');
                if (!sameRunBudgetBindingBlock(original.block, prior.block))
                  throw new Error('native-source-budget-origin-mismatch');
                sourceConstraints.push({
                  kind: 'context-continuation',
                  target: prior.target,
                  budgetOperation: prior.budgetOrigin,
                  ancestry: chain,
                });
                forkConversation = fork.conversationId;
              }
            } catch (error) {
              sourceConstraintsUnavailable =
                error instanceof Error && /^native-source-[a-z-]{1,100}$/.test(error.message)
                  ? error.message
                  : 'native-source-constraints-unavailable';
            }
            return {
              projectPath,
              workId,
              ancestry,
              conversationId: own.conversationId,
              operation,
              usageOperation,
              sourceConstraints,
              ...(sourceConstraintsUnavailable ? { sourceConstraintsUnavailable } : {}),
              selection:
                originalRequestId === own.originRequestId
                  ? ('current' as const)
                  : ('history' as const),
              taskIds: [...taskIds],
              tasks: tasks.filter((task) => taskIds.has(task.taskId)),
              ...(entry && entry.kind === 'pi.user' && String(entry.id) === String(submission.entry)
                ? { inputEntry: { entryId: String(entry.id), raw: entry } }
                : {}),
            };
          }),
      });
      return read(input);
    },
    ...createWorkbenchPorts({
      projectPath,
      actor,
      now,
      inputs: workbenchInputs,
      host: ensureHost,
      sources: options.workbenchSources,
      readContextQuestions,
      bootstrapArchiveOwner: async (sessionId) => {
        const host = await ensureHost();
        await resolveConversation(host, 'session', sessionId);
      },
      qualifySupplement: (conversationId) => {
        const external = externalTurns.get(conversationId);
        if (external && !external.supportsSupplementResume)
          throw new Error('workbench-message-external-carrier-qualified-resume-unavailable');
      },
      prepareEffect: async (conversationId, requestId) => {
        try {
          return await workbenchCheckpoints.begin(conversationId, requestId);
        } catch (error) {
          if (!isClosedWorkbenchCheckpointError(error)) throw error;
          const host = await ensureHost();
          if (host.activeTurns.has(conversationId)) throw error;
          const allowed = await host.runtime.adapter.transactionSyncQueued((tx) =>
            canReopenClosedWorkbenchCheckpointForChapterResumeInTx(tx, {
              projectPath,
              actor,
              conversationId,
              requestId,
              hasActiveClaim: (claimId) => hasLiveNativeChapterClaimInProcess(projectPath, claimId),
              isLiveRunning: (sid) => isNativeChapterChainLiveInProcess(projectPath, sid),
            }),
          );
          if (!allowed) throw error;
          return workbenchCheckpoints.begin(conversationId, requestId, {
            allowReopenClosed: true,
          });
        }
      },
      workId: () => {
        const verified = options.resolveWorkbenchIdentity?.();
        if (verified) return verified.workId;
        const doc = loadProject(projectPath);
        if (!doc?.meta.id) throw new Error('workbench-work-identity-unavailable');
        return doc.meta.id;
      },
    }),
    async finishNativeChapterResumeCheckpoint(input) {
      assertProject(input.projectPath);
      const host = mutable.state;
      if (!host || host.closed || mutable.closing !== undefined || mutable.runtimeFailed) return;
      const conversationId = await readMappedConversationId(host, 'session', input.sessionId);
      if (!conversationId || host.activeTurns.has(conversationId)) return;
      if (!workbenchCheckpoints.hasPending(conversationId, input.originalRequestId)) return;
      await finishWorkbenchCheckpointSafely(
        workbenchCheckpoints,
        {
          conversationId,
          requestId: input.originalRequestId,
          status: input.status,
          log,
        },
        () => Boolean(mutable.closing !== undefined || mutable.runtimeFailed || host.closed),
        () => mutable.runtimeFailed,
      );
    },
  };
}
