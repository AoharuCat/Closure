import { vi } from 'vitest';
import type {
  PiNativeOperationUsage,
  PiRunBudgetBindingBlock,
  WorkbenchMessageTarget,
} from '@closure/shared-contracts';
import { createWorkbenchTaskViewReader } from '@closure/pi-runtime-host/runtime/piDurable/workbenchTaskView';
import type {
  WorkbenchTaskViewPorts,
  WorkbenchTaskViewSelection,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchTaskView';
import { readNativeOperationUsageInTx } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import type { NativeOperationAttemptRow } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

/** Detached records use the actual native entry/task/attempt shapes consumed by
 * workbenchMessages/nativePreparationWitness. No harness, DB, provider or filesystem is opened. */
export function workbenchTaskViewFixture() {
  const projectPath = 'selected-project';
  const rootOperation = { projectPath, sessionId: 'parent', originalRequestId: 'parent-request' };
  const operation = { projectPath, sessionId: 'child', originalRequestId: 'child-request' };
  const nativeTask = {
    id: 20,
    conversationId: 2,
    kind: 'pi.generation',
    abortRequested: false,
    state: { status: 'waiting', checkpoint: { phase: 'tools', assistant: 8, tools: [21] } },
  };
  const nativeTool = {
    id: 21,
    conversationId: 2,
    kind: 'pi.tool',
    owner: 20,
    abortRequested: false,
    input: { assistant: 8, callId: 'call-1' },
    state: { status: 'running' },
  };
  let selection: WorkbenchTaskViewSelection = {
    projectPath,
    workId: 'work',
    conversationId: '2',
    operation,
    usageOperation: rootOperation,
    selection: 'current',
    ancestry: [
      {
        projectPath,
        workId: 'work',
        sessionId: 'parent',
        conversationId: '1',
        mapKind: 'session',
        inputRevision: 2,
        originRequestId: 'parent-request',
        authority: {
          version: 1,
          revision: 1,
          workId: 'work',
          sessionId: 'parent',
          state: 'execution',
          grant: {
            questionId: 'q',
            questionEntryId: '1',
            answerEntryId: '2',
            answerText: 'Only this chapter',
            grantedAtMs: 1,
            scope: {
              taskId: 'parent-request',
              goal: 'Chapter 3 only',
              targets: [{ domain: 'chapter', id: '3' }],
              toolIds: ['chapter_write'],
              termination: { kind: 'task', taskId: 'parent-request' },
            },
          },
        },
      },
      {
        projectPath,
        workId: 'work',
        sessionId: 'child',
        conversationId: '2',
        parentSessionId: 'parent',
        mapKind: 'child',
        inputRevision: 3,
        originRequestId: 'child-request',
        authority: null,
      },
    ],
    taskIds: ['20', '21'],
    tasks: [
      { taskId: '20', conversationId: '2', raw: nativeTask },
      { taskId: '21', conversationId: '2', raw: nativeTool },
    ],
    inputEntry: {
      entryId: '7',
      raw: {
        id: 7,
        conversationId: 2,
        kind: 'pi.user',
        model: [
          { role: 'user', content: 'Full native delegated goal.\nRetain the second constraint.' },
        ],
      },
    },
  };
  let target: WorkbenchMessageTarget | undefined = {
    operation,
    parentSessionId: 'parent',
    conversationId: '2',
    taskId: '20',
    attemptId: 'child-second',
    inputRevision: 3,
  };
  const block: PiRunBudgetBindingBlock = {
    version: 1,
    unit: 'total-tokens',
    budgetRef: 'budget',
    ceilingTokens: 1000,
    source: 'ordinary-run-plan',
    sourceRef: 'fixture',
    boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
  };
  const rows: NativeOperationAttemptRow[] = [
    ['parent-attempt', '1', '10', 100],
    ['child-first', '2', '20', 11],
    ['child-second', '2', '20', undefined],
    ['sibling-attempt', '3', '30', 70],
    ['grandchild-attempt', '4', '40', 5],
  ].map(([attemptId, conversationId, taskId, tokens], index) => ({
    rowid: index + 1,
    attempt_id: String(attemptId),
    conversation_id: String(conversationId),
    task_id: String(taskId),
    phase: 'generation',
    carrier_attempt: index,
    model_provider: 'provider',
    model_id: 'assigned',
    actor: 'author',
    status: tokens === undefined ? 'unknown' : 'settled',
    denial_reason: null,
    usage_json: JSON.stringify({ totalTokens: tokens ?? 3 }),
    outcome_json: JSON.stringify({
      runBudget: {
        version: 1,
        unit: 'total-tokens',
        budgetRef: 'budget',
        ceilingTokens: 1000,
        reservedTokens: 40,
        ...(tokens === undefined ? {} : { settledTokens: tokens }),
        bound: {
          source: 'validated-hard-model-limits',
          provenance: 'fixture-native-limits',
          contextWindow: 1000,
          maxOutputTokens: 40,
          requestAmount: 40,
        },
      },
    }),
  }));
  // Only the read transaction boundary is replaced. Actual production accounting
  // parses native holds and usages, scans rows, and groups distinct physical attempts.
  const tx = {
    allSync: (_sql: string, before: number) =>
      rows.filter((row) => row.rowid < before).sort((a, b) => b.rowid - a.rowid),
  } as unknown as BetterSqliteTransactionContext;
  const accounting = (): PiNativeOperationUsage =>
    readNativeOperationUsageInTx(tx, {
      operations: [rootOperation, operation],
      domains: new Map([['budget', block]]),
      classifyAmbiguous: () => undefined,
      qualify: (row) => ({
        callKey: `native-call:${row.conversation_id}:${row.task_id}`,
        modelRef: { keyId: 'key', modelId: 'assigned' },
        ...(row.attempt_id === 'child-second'
          ? {
              physicalTarget: {
                protocol: 'openai-compatible' as const,
                modelRef: { keyId: 'fallback-key', modelId: 'actual-fallback' },
                fallbackIndex: 1,
              },
            }
          : {}),
      }),
    });
  const ports: WorkbenchTaskViewPorts = {
    projectPath,
    now: () => 1234,
    resolveSelection: vi.fn(async () => selection),
    readTarget: vi.fn(async () => target),
    readOperationUsage: vi.fn(async () => accounting()),
  };
  return {
    projectPath,
    operation,
    rootOperation,
    nativeTask,
    nativeTool,
    rows,
    ports,
    accounting,
    input: { projectPath, parentSessionId: 'parent', sessionId: 'child' },
    read: createWorkbenchTaskViewReader(ports),
    selection: () => selection,
    replaceSelection: (next: WorkbenchTaskViewSelection) => {
      selection = next;
    },
    target: () => target,
    replaceTarget: (next: WorkbenchMessageTarget | undefined) => {
      target = next;
    },
  };
}
