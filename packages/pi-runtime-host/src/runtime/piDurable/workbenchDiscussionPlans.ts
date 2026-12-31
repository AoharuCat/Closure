import { randomUUID } from 'node:crypto';
import type { EntryDraft } from '@earendil-works/pi-durable';
import type { Json } from '@closure/shared-contracts';
import type {
  ModelRef,
  PiNativeDiscussionPlanInput,
  PiNativeOperationRef,
  PiNativeLiveToolOccurrence,
  PiNativeToolSpec,
  NativeDialoguePorts,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import {
  WORKBENCH_DISCUSSION_QUESTION_PREFIX,
  WORKBENCH_DISCUSSION_READ_TOOLS,
  workbenchDiscussionRequestSchema,
  workbenchDiscussionPlanRefSchema,
  workbenchDiscussionAnswerSchema,
  type WorkbenchDiscussionPlanRef,
  type WorkbenchDiscussionPlan,
  type PiNativeDiscussionClaim,
  type WorkbenchDiscussionMaterial,
} from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { NativeConfiguredRole } from './nativeOperation';
import type { NativeLiveToolProducer } from './nativeOriginalRequestWitness';
const KIND = 'closure.workbench-discussion-plan',
  ANSWER = 'closure.workbench-discussion-answer',
  CLAIM = 'closure.workbench-discussion-claim';
const fail = (reason: string): never => {
  throw new Error(`workbench-discussion-${reason}`);
};
export interface DiscussionRoot {
  conversationId: string;
  block: PiRunBudgetBindingBlock;
  revisions: Record<string, string>;
  lineage: readonly PiNativeOperationRef[];
  bindingHash: string;
  tools: readonly PiNativeToolSpec[];
  producer: NativeLiveToolProducer;
  input: { entryId: string; sha256: string; text: string };
  turnAuthorTexts?: readonly string[];
  childRoundTarget?: import('@closure/shared-contracts').WorkbenchChildRoundTarget;
}
const normalizeExcerptText = (s: string) => s.replace(/\s+/g, ' ').trim();
const compactExcerptText = (s: string) => s.replace(/[\s「」『』"']/g, '');
export const matchesCurrentAuthorCorpus = (
  excerpt: string,
  root: Pick<DiscussionRoot, 'input' | 'turnAuthorTexts'>,
): boolean => {
  const corpus = [root.input.text, ...(root.turnAuthorTexts ?? [])];
  if (corpus.some((text) => text.includes(excerpt))) return true;
  const normExcerpt = normalizeExcerptText(excerpt);
  const compactExcerpt = compactExcerptText(excerpt);
  if (!normExcerpt) return false;
  if (
    corpus.some(
      (text) =>
        normalizeExcerptText(text).includes(normExcerpt) ||
        (compactExcerpt.length >= 2 && compactExcerptText(text).includes(compactExcerpt)),
    )
  )
    return true;
  const segments = excerpt
    .split(/\s*(?:\/|\||\n|；|;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (
    segments.length > 1 &&
    segments.every((seg) => {
      const c = compactExcerptText(seg);
      return (
        c.length > 0 &&
        corpus.some((text) => text.includes(seg) || compactExcerptText(text).includes(c))
      );
    })
  )
    return true;
  if (
    (root.turnAuthorTexts?.length ?? 0) > 0 &&
    segments.some((seg) => {
      const c = compactExcerptText(seg);
      return c.length >= 2 && corpus.some((text) => compactExcerptText(text).includes(c));
    })
  )
    return true;
  return false;
};
export interface DiscussionClaimOrigin {
  kind: 'discussion';
  role: 'council-member';
  plan: WorkbenchDiscussionPlanRef;
  memberId: string;
  nonce: string;
  operation: PiNativeOperationRef;
  toolOccurrence: PiNativeLiveToolOccurrence;
  params: { plan: WorkbenchDiscussionPlanRef; memberId: string };
  childSessionId: string;
  childRequestId: string;
}
/** A purpose-bound association inside the native plan, never a caller budget. */
export interface DiscussionExecutionBudget {
  version: 1;
  operation: PiNativeOperationRef;
  block: PiRunBudgetBindingBlock;
  bindingHash: string;
  lineage: readonly PiNativeOperationRef[];
}
interface Stored {
  version: 1;
  materials?: readonly WorkbenchDiscussionMaterial[];
  request: PiNativeDiscussionPlanInput['params'];
  operation: PiNativeOperationRef;
  occurrence: PiNativeLiveToolOccurrence;
  root: {
    conversationId: string;
    bindingHash: string;
    input: DiscussionRoot['input'];
    taskId: number;
    toolTaskId: number;
  };
  members: readonly {
    id: string;
    selection: NativeConfiguredRole;
    sourceHash: string;
    executionBudget?: DiscussionExecutionBudget;
  }[];
  tools: readonly PiNativeToolSpec[];
}
interface Ports {
  materials?: (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    root: DiscussionRoot,
    refs: PiNativeDiscussionPlanInput['params']['draftRefs'],
  ) => readonly WorkbenchDiscussionMaterial[];
  readTools?: (tools: readonly PiNativeToolSpec[]) => readonly PiNativeToolSpec[];
  continuation: (
    tx: BetterSqliteTransactionContext,
    target: import('@closure/shared-contracts').WorkbenchChildRoundTarget,
  ) => {
    block: PiRunBudgetBindingBlock;
    maxRounds: number;
    tools: readonly PiNativeToolSpec[];
    executionBudget: DiscussionExecutionBudget;
  };
  assertBudgetReady: (
    tx: BetterSqliteTransactionContext,
    budget: DiscussionExecutionBudget,
  ) => void;
  projectPath: string;
  now: () => number;
  transaction: <T>(fn: (tx: BetterSqliteTransactionContext) => T) => Promise<T>;
  write: (sessionId: string, requestId: string, entry: EntryDraft) => Promise<string>;
  root: (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    occurrence: PiNativeLiveToolOccurrence,
    params: unknown,
  ) => DiscussionRoot;
  selection: (
    model: ModelRef,
    tools: readonly PiNativeToolSpec[],
    maxRounds: number,
  ) => { selection: NativeConfiguredRole; sourceHash: string };
}
export function createWorkbenchDiscussionPlans(ports: Ports) {
  const claims = new WeakMap<PiNativeDiscussionClaim, DiscussionClaimOrigin>(),
    active = new Map<string, DiscussionClaimOrigin>();
  const readers = createWorkbenchDiscussionReadSelectors(ports);
  const { entry, submitted, read, continuationFor, continuationBounds } = readers;
  const locate = (
    tx: BetterSqliteTransactionContext,
    input: { projectPath: string; sessionId: string; id: string },
  ) => {
    if (input.projectPath !== ports.projectPath) return fail('foreign-project');
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
      ports.projectPath,
      input.sessionId,
    );
    if (maps.length !== 1) return fail('owner-unavailable');
    const row = submitted(tx, maps[0].conversation_id, `discussion-plan:${input.id}`);
    if (!row || row.kind !== KIND) return fail('plan-unavailable');
    return read(tx, {
      ...input,
      conversationId: maps[0].conversation_id,
      entryId: String(row.id),
      sha256: nativeSourceHash(row.data),
    });
  };
  const qualify = (tx: BetterSqliteTransactionContext, origin: DiscussionClaimOrigin) => {
    const { stored, view } = read(tx, origin.plan);
    if (
      ![
        'interpreted-current-author-request',
        'author-candidate',
        'author-child-round-action',
      ].includes(view.admission)
    )
      return fail('not-admitted');
    if (nativeSourceHash(stored.operation) !== nativeSourceHash(origin.operation))
      return fail('operation-changed');
    const root = ports.root(tx, origin.operation, origin.toolOccurrence, origin.params);
    if (
      root.bindingHash !== stored.root.bindingHash ||
      root.conversationId !== stored.root.conversationId
    )
      return fail('original-binding-changed');
    const member = stored.members.find((item) => item.id === origin.memberId);
    if (!member) return fail('member-unavailable');
    const current = ports.selection(
      member.selection.modelRef,
      stored.tools,
      stored.request.maxRounds,
    );
    if (
      current.sourceHash !== member.sourceHash ||
      nativeSourceHash(current.selection) !== nativeSourceHash(member.selection)
    )
      return fail('selected-source-changed');
    const continuation = continuationFor(tx, stored, member, root.block);
    return {
      ...root,
      planningRoot: root,
      selection: member.selection,
      materials: stored.materials ?? [],
      ...(continuation ? { continuation: continuation.target } : {}),
      ...(continuation?.executionBudget
        ? {
            block: continuation.executionBudget.block,
            executionBudget: continuation.executionBudget,
          }
        : {}),
    };
  };
  const methods: Pick<
    NativeDialoguePorts,
    | 'createNativeDiscussionPlan'
    | 'readNativeDiscussionPlan'
    | 'answerNativeDiscussionPlan'
    | 'claimNativeDiscussionMember'
  > = {
    async createNativeDiscussionPlan(input) {
      const request = workbenchDiscussionRequestSchema.parse(input.params);
      if (
        input.toolOccurrence.toolName !== 'workbench_plan_discussion' ||
        input.operation.projectPath !== ports.projectPath ||
        input.resolvedModels.length !== request.members.length
      )
        return fail('planning-occurrence-invalid');
      if (
        input.tools.length > WORKBENCH_DISCUSSION_READ_TOOLS.length ||
        new Set(input.tools.map((tool) => tool.id)).size !== input.tools.length ||
        input.tools.some(
          (tool) => !(WORKBENCH_DISCUSSION_READ_TOOLS as readonly string[]).includes(tool.id),
        )
      )
        return fail('readonly-manifest-invalid');
      const stored = await ports.transaction((tx) => {
        const root = ports.root(tx, input.operation, input.toolOccurrence, request);
        if (
          input.tools.some(
            (tool) =>
              !root.tools.some(
                (candidate) =>
                  candidate.id === tool.id &&
                  nativeSourceHash(candidate) === nativeSourceHash(tool),
              ),
          )
        )
          return fail('readonly-manifest-unregistered');
        if (
          root.childRoundTarget &&
          (request.members.length !== 1 ||
            nativeSourceHash(request.members[0].continueFrom ?? null) !==
              nativeSourceHash(root.childRoundTarget))
        )
          return fail('author-round-target-mismatch');
        if (request.basis.kind === 'current-author-child-round-action' && !root.childRoundTarget)
          return fail('author-round-action-unavailable');
        const tools = ports.readTools?.(input.tools) ?? input.tools;
        const materials = ports.materials?.(tx, input.operation, root, request.draftRefs);
        const members = request.members.map((member, index) => {
          const selection = ports.selection(input.resolvedModels[index], tools, request.maxRounds);
          if (!member.continueFrom) return { id: member.id, ...selection };
          if (member.continueFrom.leaderSessionId !== input.operation.sessionId)
            return fail('continuation-parent-mismatch');
          const prior = ports.continuation(tx, member.continueFrom);
          continuationBounds(prior, request.maxRounds, tools);
          ports.assertBudgetReady(tx, prior.executionBudget);
          return { id: member.id, ...selection, executionBudget: prior.executionBudget };
        });
        if (
          request.basis.kind === 'interpreted-current-author-request' &&
          !matchesCurrentAuthorCorpus(request.basis.excerpt, root)
        )
          return fail(
            `current-author-excerpt-mismatch (basis.excerpt 须直接原样摘录作者本轮输入或本轮 ask_author 回答原文，如 ${JSON.stringify(root.input.text.slice(0, 80))})`,
          );
        return {
          version: 1,
          request,
          operation: structuredClone(input.operation),
          occurrence: structuredClone(input.toolOccurrence),
          root: {
            conversationId: root.conversationId,
            bindingHash: root.bindingHash,
            input: root.input,
            taskId: root.producer.taskId,
            toolTaskId: root.producer.toolTaskId,
          },
          members,
          tools: structuredClone(tools),
          ...(materials?.length ? { materials } : {}),
        } satisfies Stored;
      });
      const id = await ports.write(input.operation.sessionId, `discussion-plan:${request.id}`, {
        kind: KIND,
        data: JSON.parse(JSON.stringify(stored)),
      });
      return ports.transaction((tx) => {
        ports.root(tx, input.operation, input.toolOccurrence, request);
        return read(tx, {
          projectPath: ports.projectPath,
          sessionId: input.operation.sessionId,
          conversationId: stored.root.conversationId,
          id: request.id,
          entryId: id,
          sha256: nativeSourceHash(stored),
        }).view;
      });
    },
    async readNativeDiscussionPlan(input) {
      return ports.transaction((tx) => locate(tx, input).view);
    },
    async answerNativeDiscussionPlan(raw) {
      const input = workbenchDiscussionAnswerSchema.parse(raw);
      if (input.answer.text !== ['启动这份讨论计划', '继续讨论，不派发成员'][input.answer.index])
        return fail('edited-answer-requires-new-plan');
      const current = await ports.transaction((tx) => read(tx, input.plan));
      if (
        input.projectPath !== ports.projectPath ||
        input.sessionId !== input.plan.sessionId ||
        input.questionId !== `${WORKBENCH_DISCUSSION_QUESTION_PREFIX}${input.plan.id}` ||
        current.stored.request.basis.kind !== 'proposal'
      )
        return fail('answer-target-mismatch');
      // Genuine author handler is the only caller. Preserve candidate identity and text; never infer yes.
      const data = { plan: input.plan, answerId: input.answerId, answer: input.answer };
      await ports.write(input.sessionId, `discussion-answer:${input.plan.entryId}`, {
        kind: ANSWER,
        data: data as unknown as Json,
      });
      return ports.transaction((tx) => read(tx, input.plan).view);
    },
    async claimNativeDiscussionMember(input) {
      if (
        input.toolOccurrence.toolName !== 'dispatch_council_member' ||
        nativeSourceHash(input.params.plan) !==
          nativeSourceHash(workbenchDiscussionPlanRefSchema.parse(input.params.plan))
      )
        return fail('dispatch-occurrence-invalid');
      const nonce = randomUUID();
      const origin: DiscussionClaimOrigin = {
        kind: 'discussion',
        role: 'council-member',
        plan: input.params.plan,
        memberId: input.params.memberId,
        nonce,
        operation: input.operation,
        toolOccurrence: input.toolOccurrence,
        params: input.params,
        childSessionId: input.childSessionId,
        childRequestId: input.childRequestId,
      };
      const ready = (tx: BetterSqliteTransactionContext) => {
        const current = qualify(tx, origin);
        if (current.executionBudget) ports.assertBudgetReady(tx, current.executionBudget);
        return current;
      };
      await ports.transaction(ready);
      const id = await ports.write(
        input.operation.sessionId,
        `discussion-member:${origin.plan.entryId}:${origin.memberId}`,
        { kind: CLAIM, data: origin as unknown as Json },
      );
      await ports.transaction((tx) => {
        ready(tx);
        const committed = entry(tx, origin.plan.conversationId, id);
        if (
          committed.kind !== CLAIM ||
          nativeSourceHash(committed.data) !== nativeSourceHash(origin) ||
          committed.data.nonce !== nonce
        )
          return fail('member-already-claimed-recovery-required');
      });
      active.set(nonce, origin);
      const token: PiNativeDiscussionClaim = Object.freeze({ kind: 'native-discussion-claim' });
      claims.set(token, origin);
      return token;
    },
  };
  // Legacy receipts predate executionBudget and used the root's authorized manifest.
  // History authenticates their committed plan/claim; execution still calls qualify
  // and continuationFor with every current source, tool and budget guard intact.
  return {
    methods,
    history: readers.history,
    bind(
      token: PiNativeDiscussionClaim,
      sessionId: string,
      requestId: string,
    ): DiscussionClaimOrigin {
      const origin = claims.get(token);
      if (!origin || origin.childSessionId !== sessionId || origin.childRequestId !== requestId)
        return fail('claim-unavailable');
      claims.delete(token);
      return origin;
    },
    qualify(tx: BetterSqliteTransactionContext, origin: DiscussionClaimOrigin) {
      if (
        !active.has(origin.nonce) ||
        nativeSourceHash(active.get(origin.nonce)) !== nativeSourceHash(origin)
      )
        return fail('claim-process-owner-unavailable');
      const claim = submitted(
        tx,
        origin.plan.conversationId,
        `discussion-member:${origin.plan.entryId}:${origin.memberId}`,
      );
      if (claim?.kind !== CLAIM || nativeSourceHash(claim.data) !== nativeSourceHash(origin))
        return fail('member-claim-mismatch');
      return qualify(tx, origin);
    },
  };
}

export function createWorkbenchDiscussionReadSelectors(
  ports: Pick<Ports, 'projectPath' | 'continuation'>,
) {
  const entry = (tx: BetterSqliteTransactionContext, conversationId: string, id: string) => {
    const row = tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE conversation_id=? AND id=?',
      Number(conversationId),
      Number(id),
    );
    if (!row) return fail('entry-unavailable');
    return JSON.parse(row.record);
  };
  const submitted = (
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    requestId: string,
  ) => {
    const row = tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      requestId,
    );
    const record = JSON.parse(row?.record ?? 'null');
    return record?.entry === undefined
      ? undefined
      : entry(tx, conversationId, String(record.entry));
  };
  const read = (tx: BetterSqliteTransactionContext, ref: WorkbenchDiscussionPlanRef) => {
    ref = workbenchDiscussionPlanRefSchema.parse(ref);
    if (ref.projectPath !== ports.projectPath) return fail('foreign-project');
    const record = entry(tx, ref.conversationId, ref.entryId);
    const stored = record.data as Stored;
    if (
      record.kind !== KIND ||
      nativeSourceHash(stored) !== ref.sha256 ||
      stored?.version !== 1 ||
      stored.operation.projectPath !== ref.projectPath ||
      stored.operation.sessionId !== ref.sessionId ||
      stored.root.conversationId !== ref.conversationId ||
      stored.request.id !== ref.id
    )
      return fail('plan-mismatch');
    workbenchDiscussionRequestSchema.parse(stored.request);
    const answer = submitted(tx, ref.conversationId, `discussion-answer:${ref.entryId}`);
    if (
      answer &&
      (answer.kind !== ANSWER || nativeSourceHash(answer.data?.plan) !== nativeSourceHash(ref))
    )
      return fail('answer-mismatch');
    const admission: WorkbenchDiscussionPlan['admission'] =
      stored.request.basis.kind === 'current-author-child-round-action'
        ? 'author-child-round-action'
        : stored.request.basis.kind === 'interpreted-current-author-request'
          ? 'interpreted-current-author-request'
          : answer?.data.answer.index === 0
            ? 'author-candidate'
            : answer
              ? 'declined'
              : 'proposed';
    const claimedMemberIds = stored.members
      .filter(
        (member) =>
          submitted(tx, ref.conversationId, `discussion-member:${ref.entryId}:${member.id}`) !==
          undefined,
      )
      .map((member) => member.id);
    const view: WorkbenchDiscussionPlan = {
      ref,
      topic: stored.request.topic,
      objective: stored.request.objective,
      method: stored.request.method,
      ...(stored.materials ? { materials: [...stored.materials] } : {}),
      readTools: stored.tools.map((tool) => tool.id),
      round: 1,
      maxRounds: stored.request.maxRounds,
      members: stored.request.members.map((member, index) => ({
        id: member.id,
        perspective: member.perspective,
        instruction: member.instruction,
        ...(member.continueFrom ? { continueFrom: member.continueFrom } : {}),
        modelRef: stored.members[index].selection.modelRef,
      })),
      admission,
      claimedMemberIds,
    };
    return { stored, view };
  };
  const continuationBounds = (
    prior: ReturnType<Ports['continuation']>,
    _maxRounds: number,
    tools: readonly PiNativeToolSpec[],
  ) => {
    if (
      tools.some(
        (tool) =>
          !prior.tools.some(
            (source) =>
              source.id === tool.id && nativeSourceHash(source) === nativeSourceHash(tool),
          ),
      )
    )
      return fail('continuation-source-tools-changed');
  };
  const continuationFor = (
    tx: BetterSqliteTransactionContext,
    stored: Stored,
    member: Stored['members'][number],
    _planningBlock?: PiRunBudgetBindingBlock,
  ) => {
    const target = stored.request.members.find((item) => item.id === member.id)?.continueFrom;
    if (!target) {
      if (member.executionBudget) return fail('unexpected-continuation-accounting');
      return undefined;
    }
    const prior = ports.continuation(tx, target);
    continuationBounds(prior, stored.request.maxRounds, stored.tools);
    if (member.executionBudget) {
      if (
        member.executionBudget.bindingHash !== prior.executionBudget.bindingHash ||
        nativeSourceHash(member.executionBudget.operation) !==
          nativeSourceHash(prior.executionBudget.operation) ||
        nativeSourceHash(member.executionBudget.lineage) !==
          nativeSourceHash(prior.executionBudget.lineage)
      )
        return fail('continuation-accounting-changed');
    }
    // Old same-domain plans remain readable; only a newly frozen association can
    // separate planning and execution domains. Generic equality stays intact.
    return {
      target,
      ...(member.executionBudget ? { executionBudget: member.executionBudget } : {}),
    };
  };
  return {
    entry,
    submitted,
    read,
    continuationFor,
    continuationBounds,
    history(tx: BetterSqliteTransactionContext, origin: DiscussionClaimOrigin) {
      const { stored } = read(tx, origin.plan);
      const committed = submitted(
        tx,
        origin.plan.conversationId,
        `discussion-member:${origin.plan.entryId}:${origin.memberId}`,
      );
      if (
        committed?.kind !== CLAIM ||
        nativeSourceHash(committed.data) !== nativeSourceHash(origin) ||
        nativeSourceHash(stored.operation) !== nativeSourceHash(origin.operation)
      )
        return fail('historical-claim-mismatch');
      const member = stored.members.find((item) => item.id === origin.memberId);
      if (!member) return fail('member-unavailable');
      const continuation = member.executionBudget ? continuationFor(tx, stored, member) : undefined;
      return {
        selection: member.selection,
        bindingHash: stored.root.bindingHash,
        ...(continuation?.executionBudget ? { executionBudget: continuation.executionBudget } : {}),
      };
    },
  };
}
