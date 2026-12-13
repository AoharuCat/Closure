import type { WorkbenchChildRoundTarget } from '@closure/shared-contracts';
import type {
  PiNativeOperationRef,
  PiNativeOperationUsage,
  PiNativeSessionHistoryEntry,
  WorkbenchAuthority,
  WorkbenchMessageTarget,
} from '@closure/shared-contracts';
import { piNativeUserContentSchema } from '@closure/shared-contracts';
import {
  workbenchTaskViewInputSchema,
  workbenchTaskViewResultSchema,
  workbenchTaskRecordViewSchema,
} from '@closure/shared-contracts';
import type {
  WorkbenchTaskView,
  WorkbenchTaskViewInput,
  WorkbenchTaskViewResult,
  WorkbenchTaskRecordView,
} from '@closure/shared-contracts';

/** All fields are read from native mapping/adjudicated binding in one host snapshot.
 * null authority means no stored workbench state, not a synthesized initial child cap. */
export interface WorkbenchTaskViewAncestor {
  readonly projectPath: string;
  readonly workId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly mapKind: 'session' | 'child';
  readonly parentSessionId?: string;
  readonly inputRevision: number;
  readonly originRequestId?: string;
  readonly authority: WorkbenchAuthority | null;
  readonly nativePermissions?: readonly string[];
}
export interface WorkbenchTaskViewNativeTask {
  readonly taskId: string;
  readonly conversationId: string;
  readonly raw: Readonly<Record<string, unknown>>;
}
export interface WorkbenchTaskViewSourceConstraint {
  readonly kind: 'context-continuation';
  readonly target: WorkbenchChildRoundTarget;
  readonly budgetOperation: PiNativeOperationRef;
  readonly ancestry: readonly WorkbenchTaskViewAncestor[];
}
export interface WorkbenchTaskViewSelection {
  readonly sourceConstraints?: readonly WorkbenchTaskViewSourceConstraint[];
  readonly sourceConstraintsUnavailable?: string;
  readonly projectPath: string;
  readonly workId: string;
  /** Complete native root-to-selected ancestry, including every authority above the requested parent. */
  readonly ancestry: readonly WorkbenchTaskViewAncestor[];
  readonly conversationId: string;
  readonly operation: PiNativeOperationRef;
  /** Existing qualified accounting root. An arbitrary child ref need not be an accounting root. */
  readonly usageOperation: PiNativeOperationRef;
  readonly selection: 'current' | 'history';
  /** Complete actual selected-conversation membership for this operation; never role/time inference. */
  readonly taskIds: readonly string[];
  readonly tasks: readonly WorkbenchTaskViewNativeTask[];
  /** Exact original input from the operation's native submission, not the oldest visible page entry. */
  readonly inputEntry?: PiNativeSessionHistoryEntry;
}
export interface WorkbenchTaskViewPorts {
  /** Same canonical, already path-guarded project used by the existing native host. */
  readonly projectPath: string;
  readonly now: () => number;
  /** Must qualify actual map_kind=child ancestry, frozen operation binding and native task membership. */
  readonly resolveSelection: (
    input: WorkbenchTaskViewInput,
  ) => Promise<WorkbenchTaskViewSelection | undefined>;
  readonly readTarget: (input: {
    projectPath: string;
    sessionId: string;
  }) => Promise<WorkbenchMessageTarget | undefined>;
  readonly readOperationUsage: (input: {
    operation: PiNativeOperationRef;
  }) => Promise<PiNativeOperationUsage>;
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nativeId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
const sameOperation = (a: PiNativeOperationRef, b: PiNativeOperationRef) =>
  a.projectPath === b.projectPath &&
  a.sessionId === b.sessionId &&
  a.originalRequestId === b.originalRequestId;
const sameTarget = (
  a: WorkbenchMessageTarget | undefined,
  b: WorkbenchMessageTarget | undefined,
) =>
  a === undefined
    ? b === undefined
    : b !== undefined &&
      sameOperation(a.operation, b.operation) &&
      a.parentSessionId === b.parentSessionId &&
      a.conversationId === b.conversationId &&
      a.taskId === b.taskId &&
      a.attemptId === b.attemptId &&
      a.inputRevision === b.inputRevision;
const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason });
const available = <T>(value: T) => ({ status: 'available' as const, value });
const safeText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096 ? value : undefined;

function selectionError(
  input: WorkbenchTaskViewInput,
  selection: WorkbenchTaskViewSelection,
): string | undefined {
  const { ancestry, operation, usageOperation } = selection;
  if (
    selection.projectPath !== input.projectPath ||
    operation.projectPath !== input.projectPath ||
    usageOperation.projectPath !== input.projectPath
  )
    return 'wrong-project';
  if (
    operation.sessionId !== input.sessionId ||
    (input.operation && !sameOperation(operation, input.operation))
  )
    return 'wrong-operation';
  if (
    ancestry.length < 2 ||
    ancestry.length > 32 ||
    ancestry[0].parentSessionId !== undefined ||
    ancestry[0].mapKind !== 'session' ||
    !ancestry.slice(0, -1).some((node) => node.sessionId === input.parentSessionId) ||
    ancestry.at(-1)?.sessionId !== input.sessionId ||
    ancestry.at(-1)?.conversationId !== selection.conversationId
  )
    return 'foreign-child';
  const sessions = new Set<string>();
  const conversations = new Set<string>();
  for (let index = 0; index < ancestry.length; index++) {
    const node = ancestry[index];
    if (
      node.projectPath !== input.projectPath ||
      node.workId !== selection.workId ||
      !nativeId(node.conversationId) ||
      sessions.has(node.sessionId) ||
      conversations.has(node.conversationId)
    )
      return 'invalid-ancestry';
    if (
      index > 0 &&
      (node.mapKind !== 'child' || node.parentSessionId !== ancestry[index - 1].sessionId)
    )
      return 'foreign-child';
    if (
      node.authority &&
      (node.authority.workId !== selection.workId || node.authority.sessionId !== node.sessionId)
    )
      return 'foreign-authority';
    sessions.add(node.sessionId);
    conversations.add(node.conversationId);
  }
  if (selection.sourceConstraints) {
    if (selection.sourceConstraints.length > 32) return 'source-constraint-limit';
    for (const source of selection.sourceConstraints) {
      const nodes = source.ancestry;
      if (
        source.target.projectPath !== input.projectPath ||
        source.target.sessionId === input.sessionId ||
        !sameOperation(source.budgetOperation, selection.usageOperation) ||
        !nodes.slice(0, -1).some((node) => node.sessionId === source.target.leaderSessionId) ||
        source.budgetOperation.projectPath !== input.projectPath ||
        nodes.length < 2 ||
        nodes.length > 32 ||
        nodes[0].parentSessionId !== undefined ||
        nodes[0].mapKind !== 'session' ||
        nodes.at(-1)?.sessionId !== source.target.sessionId ||
        nodes.at(-1)?.conversationId !== source.target.conversationId
      )
        return 'invalid-source-constraint';
      const ids = new Set<string>();
      const nativeIds = new Set<string>();
      for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        if (
          nativeIds.has(node.conversationId) ||
          node.projectPath !== input.projectPath ||
          node.workId !== selection.workId ||
          ids.has(node.sessionId) ||
          !nativeId(node.conversationId) ||
          (index > 0 &&
            (node.mapKind !== 'child' || node.parentSessionId !== nodes[index - 1].sessionId)) ||
          (node.authority &&
            (node.authority.workId !== selection.workId ||
              node.authority.sessionId !== node.sessionId))
        )
          return 'invalid-source-constraint';
        ids.add(node.sessionId);
        nativeIds.add(node.conversationId);
      }
    }
  }
  if (selection.taskIds.length > 128 || selection.tasks.length > 128) return 'task-limit';
  if (
    selection.taskIds.some((id) => !nativeId(id)) ||
    new Set(selection.taskIds).size !== selection.taskIds.length
  )
    return 'invalid-membership';
  return undefined;
}

function taskProjection(task: WorkbenchTaskViewNativeTask): WorkbenchTaskRecordView | undefined {
  const raw = task.raw;
  if (
    String(raw.id) !== task.taskId ||
    String(raw.conversationId) !== task.conversationId ||
    !object(raw.state)
  )
    return undefined;
  const kind = safeText(raw.kind);
  const nativeState = safeText(raw.state.status);
  if (!kind || !nativeState) return undefined;
  const checkpoint = object(raw.state.checkpoint) ? raw.state.checkpoint : undefined;
  const phase = safeText(checkpoint?.phase);
  const outcome =
    nativeState === 'terminal' && object(raw.state.outcome) ? raw.state.outcome : undefined;
  const outcomeStatus = safeText(outcome?.status);
  const result = outcome && object(outcome.result) ? outcome.result : undefined;
  const entryId = result?.entryId === undefined ? undefined : String(result.entryId);
  const reason = safeText(outcome?.reason) ?? safeText(outcome?.error);
  const ownerTaskId = raw.owner === undefined ? undefined : String(raw.owner);
  const toolInput = kind === 'pi.tool' && object(raw.input) ? raw.input : undefined;
  const assistantEntryId =
    toolInput?.assistant === undefined ? undefined : String(toolInput.assistant);
  const callId = safeText(toolInput?.callId);
  const parsed = workbenchTaskRecordViewSchema.safeParse({
    taskId: task.taskId,
    conversationId: task.conversationId,
    kind,
    nativeState,
    ...(phase ? { phase } : {}),
    ...(typeof raw.abortRequested === 'boolean' ? { abortRequested: raw.abortRequested } : {}),
    ...(nativeId(ownerTaskId) ? { ownerTaskId } : {}),
    ...(nativeId(assistantEntryId) && callId ? { toolCall: { assistantEntryId, callId } } : {}),
    ...(outcomeStatus
      ? {
          terminalOutcome: {
            status: outcomeStatus,
            ...(reason ? { reason } : {}),
            ...(nativeId(entryId) ? { entryId } : {}),
          },
        }
      : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

function goalProjection(selection: WorkbenchTaskViewSelection): WorkbenchTaskView['goal'] {
  const entry = selection.inputEntry;
  if (!entry) return unavailable('original-native-input-unavailable');
  const raw = entry.raw;
  if (
    !nativeId(entry.entryId) ||
    String(raw.id) !== entry.entryId ||
    String(raw.conversationId) !== selection.conversationId ||
    raw.kind !== 'pi.user' ||
    !Array.isArray(raw.model) ||
    raw.model.length !== 1 ||
    !object(raw.model[0]) ||
    raw.model[0].role !== 'user'
  )
    return unavailable('original-native-input-invalid');
  const content = raw.model[0].content;
  // The final wire schema validates native parts. Bound before passing detached content to a renderer.
  const encoded = JSON.stringify(content);
  if (encoded === undefined || encoded.length > 256_000)
    return unavailable('original-native-input-limit');
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((part) => object(part) && part.type === 'text' && typeof part.text === 'string')
            .map((part) => (part as { text: string }).text)
            .join('\n')
        : undefined;
  if (text === undefined) return unavailable('original-native-input-unsupported');
  const parsed = piNativeUserContentSchema.safeParse(content);
  if (!parsed.success) return unavailable('original-native-input-unsupported');
  return available({
    conversationId: selection.conversationId,
    entryId: entry.entryId,
    content: parsed.data,
    text,
  });
}

function usageProjection(
  selection: WorkbenchTaskViewSelection,
  usage: PiNativeOperationUsage,
): WorkbenchTaskView['usage'] {
  if (
    usage.complete !== true ||
    !usage.operations.some((op) => sameOperation(op, selection.usageOperation)) ||
    usage.operations.some((op) => op.projectPath !== selection.projectPath)
  )
    return unavailable('operation-usage-membership-unavailable');
  const tasks = new Set(selection.taskIds);
  if (tasks.size === 0) return unavailable('selected-task-membership-unavailable');
  const attempts = usage.byCallKey
    .flatMap((group) => group.attempts)
    .filter(
      (attempt) => attempt.conversationId === selection.conversationId && tasks.has(attempt.taskId),
    );
  if (attempts.length === 0) return unavailable('selected-native-attempts-unavailable');
  if (attempts.length > 512) return unavailable('selected-attempt-limit');
  const seen = new Set<string>();
  let knownTokens = 0;
  let heldTokens = 0;
  let hasUnknown = false;
  let hasViolation = false;
  for (const attempt of attempts) {
    // One physical attempt is one charge. Duplicate rows are not silently merged or counted twice.
    if (seen.has(attempt.attemptId)) return unavailable('duplicate-native-attempt');
    seen.add(attempt.attemptId);
    knownTokens += attempt.tokens ?? attempt.observedTokens ?? 0;
    heldTokens += attempt.heldTokens;
    if (!Number.isSafeInteger(knownTokens) || !Number.isSafeInteger(heldTokens))
      return unavailable('usage-total-overflow');
    hasUnknown ||= attempt.tokens === undefined || !['settled', 'aborted'].includes(attempt.status);
    hasViolation ||= attempt.violation !== undefined;
  }
  return available({
    scope: 'selected-conversation-tasks',
    operation: selection.usageOperation,
    complete: true,
    knownTokens,
    calls: attempts.length,
    heldTokens,
    hasUnknown,
    hasViolation,
    attempts: attempts.map(({ violation, budgetUnits: _budgetUnits, ...attempt }) => ({
      ...attempt,
      violationRecorded: violation !== undefined,
    })),
    cost: unavailable('native-cost-not-recorded'),
  });
}

/** Pure bounded projection over injected existing reads. No harness creation, storage, effect or polling. */
export function createWorkbenchTaskViewReader(ports: WorkbenchTaskViewPorts) {
  return async (raw: WorkbenchTaskViewInput): Promise<WorkbenchTaskViewResult> => {
    const parsed = workbenchTaskViewInputSchema.safeParse(raw);
    if (!parsed.success) return { status: 'refused', reason: 'invalid-input' };
    const input = parsed.data;
    if (input.projectPath !== ports.projectPath)
      return { status: 'refused', reason: 'wrong-project' };
    if (input.sessionId === input.parentSessionId)
      return { status: 'refused', reason: 'selected-session-is-not-child' };
    const selection = await ports.resolveSelection(input);
    if (!selection) return unavailable('qualified-native-selection-unavailable');
    const error = selectionError(input, selection);
    if (error) return { status: 'refused', reason: error };
    const address = { projectPath: input.projectPath, sessionId: input.sessionId };
    const before = await ports.readTarget(address);
    if (
      input.expectedTarget &&
      (!sameTarget(input.expectedTarget, before) ||
        !sameOperation(input.expectedTarget.operation, selection.operation) ||
        !selection.taskIds.includes(input.expectedTarget.taskId))
    )
      return { status: 'refused', reason: 'stale-target' };
    if (
      before &&
      (before.operation.projectPath !== input.projectPath ||
        before.operation.sessionId !== input.sessionId ||
        before.conversationId !== selection.conversationId ||
        before.parentSessionId !== selection.ancestry.at(-1)?.parentSessionId)
    )
      return { status: 'refused', reason: 'foreign-current-target' };
    const taskIds = new Set(selection.taskIds);
    const tasks: WorkbenchTaskRecordView[] = [];
    const represented = new Set<string>();
    for (const task of selection.tasks) {
      if (
        task.conversationId !== selection.conversationId ||
        !taskIds.has(task.taskId) ||
        represented.has(task.taskId)
      )
        return { status: 'refused', reason: 'foreign-task-record' };
      represented.add(task.taskId);
      const projection = taskProjection(task);
      if (projection) tasks.push(projection);
    }
    let usage: WorkbenchTaskView['usage'];
    try {
      usage = usageProjection(
        selection,
        await ports.readOperationUsage({ operation: selection.usageOperation }),
      );
    } catch (error) {
      usage = unavailable(
        error instanceof Error && /^native-operation-usage-[a-z-]{1,120}$/.test(error.message)
          ? error.message
          : 'native-operation-usage-read-failed',
      );
    }
    const after = await ports.readTarget(address);
    if (!sameTarget(before, after)) return unavailable('target-changed-during-read');
    const selectedTarget =
      before && sameOperation(before.operation, selection.operation) && taskIds.has(before.taskId)
        ? before
        : undefined;
    const currentTask = selectedTarget
      ? tasks.find((task) => task.taskId === selectedTarget.taskId)
      : undefined;
    let current: WorkbenchTaskView['current'] = unavailable(
      selection.selection === 'history'
        ? 'historical-selection'
        : 'current-native-target-unavailable',
    );
    if (selection.selection === 'current' && selectedTarget) {
      if (currentTask?.nativeState === 'terminal') return unavailable('target-task-state-changed');
      current = available({
        target: selectedTarget,
        task: currentTask ? available(currentTask) : unavailable('native-task-shape-unavailable'),
        cancellation:
          currentTask?.terminalOutcome?.status === 'aborted'
            ? 'confirmed'
            : currentTask?.abortRequested === true
              ? 'requested'
              : currentTask?.abortRequested === false
                ? 'not-requested'
                : 'unavailable',
      });
    }
    const constraints = (nodes: readonly WorkbenchTaskViewAncestor[]) =>
      nodes.map((node) => ({
        sessionId: node.sessionId,
        conversationId: node.conversationId,
        inputRevision: node.inputRevision,
        ...(node.originRequestId ? { originRequestId: node.originRequestId } : {}),
        authority: node.authority,
        ...(node.nativePermissions ? { nativePermissions: [...node.nativePermissions] } : {}),
      }));
    const sourceConstraints = selection.sourceConstraintsUnavailable
      ? unavailable(selection.sourceConstraintsUnavailable)
      : selection.sourceConstraints
        ? available(
            selection.sourceConstraints.map((source) => ({
              kind: source.kind,
              target: source.target,
              budgetOperation: source.budgetOperation,
              ancestry: source.ancestry.map((node) => ({
                sessionId: node.sessionId,
                conversationId: node.conversationId,
                ...(node.parentSessionId ? { parentSessionId: node.parentSessionId } : {}),
              })),
              authorities: constraints(source.ancestry),
            })),
          )
        : undefined;
    const projectedIds = new Set(tasks.map((task) => task.taskId));
    const candidate = {
      status: 'ok',
      view: {
        projectPath: selection.projectPath,
        workId: selection.workId,
        parentSessionId: input.parentSessionId,
        sessionId: input.sessionId,
        conversationId: selection.conversationId,
        operation: selection.operation,
        observedAtMs: ports.now(),
        consistency: 'sequential-reads',
        selection: selection.selection,
        ancestry: selection.ancestry.map((node) => ({
          sessionId: node.sessionId,
          conversationId: node.conversationId,
          ...(node.parentSessionId ? { parentSessionId: node.parentSessionId } : {}),
        })),
        goal: goalProjection(selection),
        boundary: available({
          authorities: constraints(selection.ancestry),
          ...(sourceConstraints ? { sourceConstraints } : {}),
        }),
        current,
        tasks,
        unavailableTaskIds: selection.taskIds.filter((id) => !projectedIds.has(id)),
        recovery: unavailable('native-recovery-projection-unavailable'),
        usage,
      },
    };
    if (JSON.stringify(candidate).length > 2_000_000) return unavailable('native-projection-limit');
    const result = workbenchTaskViewResultSchema.safeParse(candidate);
    return result.success ? result.data : unavailable('native-projection-shape-unavailable');
  };
}
