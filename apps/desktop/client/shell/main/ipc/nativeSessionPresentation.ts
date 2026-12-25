import { realKeyIdOf, reportedModelIdentityOf } from '@closure/pi-runtime-host/runtime/piDurable/providerIdentity';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type {
  AgentMessageNativeOutcome,
  PiNativeSessionHistoryInput,
  PiNativeSessionHistoryResult,
} from '@closure/shared-contracts';
import { readContextChoiceSchema, readOrdinalDomainOptionsSchema } from '@closure/shared-contracts';
import type { WorkflowRuntime } from '@closure/desktop-agent';
type PendingQuestionState = ReturnType<WorkflowRuntime['listPendingQuestions']>[number];

type SessionSource = {
  id: string;
  projectPath: string;
  messages: readonly {
    role: string;
    content?: string;
    reasoning?: string;
    nativeEntryId?: string;
    toolCalls?: readonly { id: string; name: string; arguments: string }[];
    toolResults?: readonly {
      toolCallId: string;
      toolName: string;
      isError?: boolean;
      metadata?: Record<string, unknown>;
    }[];
  }[];
  pendingQuestions?: readonly PendingQuestionState[];
};

type ModelProvenance = { keyId: string; modelId: string; reportedModelIds?: readonly string[] };
type SessionPresentation<T extends SessionSource> = Omit<T, 'messages' | 'pendingQuestions'> & {
  messages: Array<
    T['messages'][number] & {
      nativeOutcome?: AgentMessageNativeOutcome;
      generatedBy?: ModelProvenance;
    }
  >;
  pendingQuestions?: PendingQuestionState[];
};

const HISTORY_PAGE_LIMIT = 100;
const HISTORY_PAGE_CAP = 10;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Passive question reconstruction only; native admission independently proves every locator on Submit. */
function interruptedQuestions(
  session: SessionSource,
  entries: Map<string, Readonly<Record<string, unknown>>>,
  conversationId: string,
): PendingQuestionState[] {
  const newestUser = Math.max(
    0,
    ...[...entries]
      .filter(
        ([, raw]) =>
          Array.isArray(raw.model) &&
          raw.model.some((model) => object(model) && model.role === 'user'),
      )
      .map(([id]) => Number(id)),
  );
  const questions: PendingQuestionState[] = [];
  for (const [resultEntryId, raw] of entries) {
    const result = Array.isArray(raw.model) ? raw.model[0] : undefined;
    const task = raw.presentationTask;
    if (
      !object(result) ||
      result.role !== 'toolResult' ||
      result.toolName !== 'ask_author' ||
      result.isError !== true ||
      !object(task) ||
      task.kind !== 'pi.tool' ||
      task.abortRequested !== false ||
      String(task.conversationId) !== conversationId ||
      !object(task.input) ||
      !object(task.state) ||
      task.state.status !== 'terminal' ||
      !object(task.state.outcome) ||
      task.state.outcome.status !== 'failed' ||
      !object(task.state.outcome.error) ||
      task.state.outcome.error.message !==
        'Tool ask_author was interrupted and may have partially run' ||
      !object(task.state.outcome.result) ||
      String(task.state.outcome.result.entryId) !== resultEntryId ||
      (object(result.details) && result.details.authorAnswer !== undefined)
    )
      continue;
    const sourceAssistantEntryId = String(task.input.assistant);
    if (
      Number(sourceAssistantEntryId) < newestUser ||
      typeof task.input.callId !== 'string' ||
      task.input.callId !== result.toolCallId
    )
      continue;
    const callId = task.input.callId;
    const source = entries.get(sourceAssistantEntryId);
    const assistant = Array.isArray(source?.model) ? source.model[0] : undefined;
    if (
      !object(assistant) ||
      assistant.role !== 'assistant' ||
      String(source?.conversationId) !== conversationId ||
      source?.byTaskId !== task.owner ||
      !Array.isArray(assistant.content)
    )
      continue;
    const calls = assistant.content.filter(
      (part) =>
        object(part) &&
        part.type === 'toolCall' &&
        part.name === 'ask_author' &&
        part.id === callId,
    );
    if (
      calls.length !== 1 ||
      !object(calls[0]) ||
      !object(calls[0].arguments) ||
      typeof calls[0].arguments.question !== 'string' ||
      !calls[0].arguments.question.trim()
    )
      continue;
    let candidates = calls[0].arguments.candidates;
    let readContextQuestion: import('@closure/shared-contracts').ReadContextQuestionRef | undefined;
    let readContextChoices: PendingQuestionState['readContextChoices'];
    let ordinalDomains: PendingQuestionState['ordinalDomains'];
    if (calls[0].arguments.readContextChoices !== undefined) {
      const matches = [...entries].filter(
        ([, entry]) =>
          entry.kind === 'closure.read-context-question' &&
          object(entry.data) &&
          object(entry.data.root) &&
          object(entry.data.root.producer) &&
          String(entry.data.root.producer.toolTaskId) === String(task.id) &&
          object(entry.data.occurrence) &&
          entry.data.occurrence.sourceMessageId === `pi@${sourceAssistantEntryId}` &&
          entry.data.occurrence.callId === callId,
      );
      if (matches.length !== 1) continue;
      const [entryId, entry] = matches[0];
      const data = entry.data as Record<string, unknown>;
      if (
        nativeSourceHash(data.params) !== nativeSourceHash(calls[0].arguments) ||
        typeof data.questionId !== 'string'
      )
        continue;
      const choices = readContextChoiceSchema.array().min(1).max(5).safeParse(data.choices);
      const domains = readOrdinalDomainOptionsSchema.optional().safeParse(data.ordinalDomains);
      if (!choices.success || !domains.success) continue;
      readContextChoices = structuredClone(
        data.choices,
      ) as PendingQuestionState['readContextChoices'];
      if (data.ordinalDomains !== undefined)
        ordinalDomains = structuredClone(
          data.ordinalDomains,
        ) as PendingQuestionState['ordinalDomains'];
      candidates = data.candidates;
      readContextQuestion = {
        projectPath: session.projectPath,
        sessionId: session.id,
        conversationId,
        entryId,
        questionId: data.questionId,
        sha256: nativeSourceHash(data),
      };
    }
    if (
      candidates !== undefined &&
      (!Array.isArray(candidates) ||
        !candidates.length ||
        candidates.some(
          (candidate) =>
            !object(candidate) ||
            typeof candidate.headline !== 'string' ||
            !candidate.headline.trim(),
        ))
    )
      continue;
    const reference = {
      sourceAssistantEntryId,
      toolCallId: callId,
      originalToolTaskId: String(task.id),
      resultEntryId,
    };
    questions.push({
      sessionId: session.id,
      questionId: `native-recovery:${task.id}:${resultEntryId}`,
      question: calls[0].arguments.question,
      ...(candidates === undefined
        ? {}
        : { candidates: structuredClone(candidates) as PendingQuestionState['candidates'] }),
      projectPath: session.projectPath,
      ...(readContextQuestion ? { readContextQuestion } : {}),
      ...(readContextChoices === undefined ? {} : { readContextChoices }),
      ...(ordinalDomains === undefined ? {} : { ordinalDomains }),
      createdAt: typeof assistant.timestamp === 'number' ? assistant.timestamp : 0,
      nativeRecovery: { kind: 'interrupted-native-question', reference },
    });
  }
  return questions;
}

const OVERFLOW_COMPACTION_SIGNAL_RE =
  /(?:cli-acp-input-transfer-unqualified|native\s+compaction\s+required|cli-acp-context-reset|request_too_large)/i;

function parsePositiveEntryId(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function hasEmptyRawAssistantContent(model: Record<string, unknown>): boolean {
  if (!Array.isArray(model.content)) return false;
  return model.content.every((part) => {
    if (!object(part)) return false;
    if (part.type === 'text') return typeof part.text === 'string' && part.text.trim().length === 0;
    if (part.type === 'thinking')
      return typeof part.thinking === 'string' && part.thinking.trim().length === 0;
    return false;
  });
}

function isEmptyAssistantViewMessage(message: SessionSource['messages'][number]): boolean {
  const hasContent = typeof message.content === 'string' && message.content.trim().length > 0;
  const hasReasoning = typeof message.reasoning === 'string' && message.reasoning.trim().length > 0;
  const hasToolCalls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
  return !hasContent && !hasReasoning && !hasToolCalls;
}

/**
 * Identifies synthetic/intermediate empty `pi.assistant` error audit entries that were
 * already superseded by either:
 * 1. The owning `pi.generation` task completing on a strictly later `result.entryId`, or
 * 2. A subsequent `pi.compaction` entry in the same `conversationId` when the error is
 *    an overflow-compaction trigger signal.
 *
 * Unrecovered terminal failures (no later completed `result.entryId` and no subsequent
 * overflow compaction recovery) MUST return `false` so `nativeOutcome: failed` is preserved.
 */
function isSupersededCompactionAuditEntry(
  entryId: string,
  raw: Readonly<Record<string, unknown>>,
  entries: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  witnessedConversationId: string | undefined,
): boolean {
  if (raw.kind !== undefined && raw.kind !== 'pi.assistant') return false;
  const model = Array.isArray(raw.model) ? (raw.model[0] as unknown) : undefined;
  if (!object(model) || model.role !== 'assistant' || model.stopReason !== 'error') return false;
  if (!hasEmptyRawAssistantContent(model)) return false;

  const entryNum = parsePositiveEntryId(entryId);
  const task = raw.presentationTask;
  if (
    object(task) &&
    task.kind === 'pi.generation' &&
    task.abortRequested !== true &&
    (raw.byTaskId === undefined ||
      task.id === undefined ||
      String(task.id) === String(raw.byTaskId)) &&
    (raw.conversationId === undefined ||
      task.conversationId === undefined ||
      String(task.conversationId) === String(raw.conversationId)) &&
    object(task.state) &&
    task.state.status === 'terminal' &&
    object(task.state.outcome) &&
    task.state.outcome.status === 'completed' &&
    object(task.state.outcome.result)
  ) {
    const resultEntryId = task.state.outcome.result.entryId;
    const resultNum = parsePositiveEntryId(resultEntryId);
    if (resultNum !== undefined && entryNum !== undefined) {
      if (resultNum > entryNum) return true;
    } else if (
      typeof resultEntryId === 'string' &&
      resultEntryId.length > 0 &&
      resultEntryId !== entryId
    ) {
      return true;
    }
  }

  const errorMessage = typeof model.errorMessage === 'string' ? model.errorMessage : '';
  if (entryNum !== undefined && OVERFLOW_COMPACTION_SIGNAL_RE.test(errorMessage)) {
    const entryConvId =
      raw.conversationId !== undefined ? String(raw.conversationId) : witnessedConversationId;
    for (const [candidateId, candidateRaw] of entries) {
      if (candidateRaw.kind !== 'pi.compaction') continue;
      const candidateNum = parsePositiveEntryId(candidateId);
      if (candidateNum === undefined || candidateNum <= entryNum) continue;
      const candidateConvId =
        candidateRaw.conversationId !== undefined
          ? String(candidateRaw.conversationId)
          : witnessedConversationId;
      if (
        entryConvId !== undefined &&
        candidateConvId !== undefined &&
        candidateConvId !== entryConvId
      )
        continue;
      const compTask = candidateRaw.presentationTask;
      if (object(compTask)) {
        if (compTask.kind !== undefined && compTask.kind !== 'pi.compaction') continue;
        if (
          object(compTask.state) &&
          compTask.state.status === 'terminal' &&
          object(compTask.state.outcome) &&
          compTask.state.outcome.status !== 'completed'
        ) {
          continue;
        }
      }
      return true;
    }
  }

  return false;
}

function assistantOutcome(
  raw: Readonly<Record<string, unknown>>,
): AgentMessageNativeOutcome | undefined {
  const model = Array.isArray(raw.model) ? (raw.model[0] as unknown) : undefined;
  if (
    model === null ||
    typeof model !== 'object' ||
    !('role' in model) ||
    model.role !== 'assistant' ||
    !('stopReason' in model)
  )
    return { status: 'unavailable', reason: 'entry-invalid' };
  const stopReason = model.stopReason;
  if (stopReason === 'error' || stopReason === 'aborted') {
    const errorMessage =
      'errorMessage' in model && typeof model.errorMessage === 'string'
        ? model.errorMessage
        : undefined;
    return {
      status: stopReason === 'error' ? 'failed' : 'aborted',
      ...(errorMessage ? { errorMessage } : {}),
    };
  }
  if (stopReason === 'stop' || stopReason === 'length' || stopReason === 'toolUse')
    return undefined;
  return { status: 'unavailable', reason: 'entry-invalid' };
}

function backfillPresentResultSummaries(messages: SessionSource['messages']): void {
  const succeededPresentResultIds = new Set<string>();
  const succeededPresentResultSummaries = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'tool' || !Array.isArray(message.toolResults)) continue;
    for (const tr of message.toolResults) {
      if (tr.toolName === 'present_result' && tr.isError !== true) {
        succeededPresentResultIds.add(tr.toolCallId);
        const metaSummary = (tr.metadata?.presentResult as { summary?: unknown } | undefined)
          ?.summary;
        if (typeof metaSummary === 'string' && metaSummary.trim().length > 0) {
          succeededPresentResultSummaries.set(tr.toolCallId, metaSummary.trim());
        }
      }
    }
  }
  for (const message of messages) {
    if (
      message.role !== 'assistant' ||
      typeof message.content !== 'string' ||
      message.content.trim().length > 0 ||
      !Array.isArray(message.toolCalls)
    )
      continue;
    for (const tc of message.toolCalls) {
      if (tc.name !== 'present_result' || !succeededPresentResultIds.has(tc.id)) continue;
      const fromMeta = succeededPresentResultSummaries.get(tc.id);
      if (fromMeta) {
        (message as { content: string }).content = fromMeta;
        break;
      }
      try {
        const parsed = JSON.parse(tc.arguments) as { summary?: unknown };
        if (typeof parsed?.summary === 'string' && parsed.summary.trim().length > 0) {
          (message as { content: string }).content = parsed.summary.trim();
          break;
        }
      } catch {
        // Ignore malformed arguments.
      }
    }
  }
}

/** Exact native anchors enrich a detached view; cached transcripts and authority remain untouched. */
export async function enrichNativeSessionPresentation<T extends SessionSource>(
  session: T,
  readHistory:
    | ((input: PiNativeSessionHistoryInput) => Promise<PiNativeSessionHistoryResult>)
    | undefined,
): Promise<SessionPresentation<T>> {
  const view: SessionPresentation<T> = {
    ...structuredClone(session),
    messages: [...structuredClone(session.messages)],
    ...(session.pendingQuestions === undefined
      ? {}
      : { pendingQuestions: [...structuredClone(session.pendingQuestions)] }),
  };
  backfillPresentResultSummaries(view.messages);
  const targets = new Set(
    view.messages
      .filter(
        (message) =>
          message.role === 'assistant' &&
          typeof message.nativeEntryId === 'string' &&
          message.nativeEntryId.length > 0,
      )
      .map((message) => message.nativeEntryId!),
  );
  if (targets.size === 0) return view;
  const outcomes = new Map<string, AgentMessageNativeOutcome | undefined>();
  const provenance = new Map<string, ModelProvenance | undefined>();
  const entries = new Map<string, Readonly<Record<string, unknown>>>();
  let witnessedConversationId: string | undefined;
  let unavailable: AgentMessageNativeOutcome = {
    status: 'unavailable',
    reason: 'history-unavailable',
  };
  if (readHistory !== undefined) {
    let conversationId: string | undefined;
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (let pageIndex = 0; pageIndex < HISTORY_PAGE_CAP; pageIndex += 1) {
      let page: PiNativeSessionHistoryResult;
      try {
        page = await readHistory({
          projectPath: view.projectPath,
          sessionId: view.id,
          limit: HISTORY_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        });
      } catch {
        outcomes.clear();
        provenance.clear();
        entries.clear();
        unavailable = { status: 'unavailable', reason: 'history-unavailable' };
        break;
      }
      if (page.status !== 'ok') {
        outcomes.clear();
        provenance.clear();
        entries.clear();
        unavailable = { status: 'unavailable', reason: 'history-unavailable' };
        break;
      }
      if (
        page.sessionId !== view.id ||
        !page.conversationId ||
        page.entries.length > HISTORY_PAGE_LIMIT ||
        (conversationId !== undefined && page.conversationId !== conversationId)
      ) {
        outcomes.clear();
        provenance.clear();
        entries.clear();
        unavailable = { status: 'unavailable', reason: 'witness-mismatch' };
        break;
      }
      conversationId = page.conversationId;
      witnessedConversationId = conversationId;
      for (const entry of page.entries) {
        entries.set(entry.entryId, entry.raw);
        if (targets.has(entry.entryId)) {
          outcomes.set(entry.entryId, assistantOutcome(entry.raw));
          const model = Array.isArray(entry.raw.model) ? entry.raw.model[0] : undefined;
          if (
            model?.role === 'assistant' &&
            typeof model.provider === 'string' &&
            model.provider &&
            typeof model.model === 'string' &&
            model.model
          ) {
            const identity = reportedModelIdentityOf(model);
            provenance.set(entry.entryId, {
              keyId: realKeyIdOf(model.provider),
              modelId: model.model,
              ...(identity === undefined ? {} : { reportedModelIds: identity.reportedModelIds }),
            });
          } else provenance.set(entry.entryId, undefined);
        }
      }
      if (outcomes.size === targets.size) break;
      if (page.nextCursor === undefined) {
        unavailable = { status: 'unavailable', reason: 'entry-missing' };
        break;
      }
      if (!page.nextCursor || cursors.has(page.nextCursor)) {
        outcomes.clear();
        provenance.clear();
        entries.clear();
        unavailable = { status: 'unavailable', reason: 'witness-mismatch' };
        break;
      }
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
      unavailable = { status: 'unavailable', reason: 'window-exhausted' };
    }
  }
  const supersededAuditEntryIds = new Set<string>();
  for (const entryId of targets) {
    if (!outcomes.has(entryId)) continue;
    const raw = entries.get(entryId);
    if (
      raw !== undefined &&
      isSupersededCompactionAuditEntry(entryId, raw, entries, witnessedConversationId)
    ) {
      supersededAuditEntryIds.add(entryId);
      outcomes.set(entryId, undefined);
    }
  }
  const recovered =
    witnessedConversationId === undefined
      ? []
      : interruptedQuestions(view, entries, witnessedConversationId);
  const existing =
    view.pendingQuestions?.filter((question) => question.nativeRecovery === undefined) ?? [];
  if (existing.length || recovered.length) view.pendingQuestions = [...existing, ...recovered];
  else delete view.pendingQuestions;
  for (const message of view.messages) {
    if (message.role !== 'assistant' || !targets.has(message.nativeEntryId ?? '')) continue;
    const outcome = outcomes.has(message.nativeEntryId!)
      ? outcomes.get(message.nativeEntryId!)
      : unavailable;
    const identity = provenance.get(message.nativeEntryId!);
    if (identity) {
      const previous = 'generatedBy' in message ? message.generatedBy : undefined;
      message.generatedBy =
        previous?.keyId === identity.keyId && previous.modelId === identity.modelId
          ? { ...previous, ...identity }
          : identity;
    } else delete message.generatedBy;
    if (outcome === undefined) delete message.nativeOutcome;
    else message.nativeOutcome = outcome;
  }
  if (supersededAuditEntryIds.size > 0) {
    view.messages = view.messages.filter(
      (message) =>
        !(
          message.role === 'assistant' &&
          typeof message.nativeEntryId === 'string' &&
          supersededAuditEntryIds.has(message.nativeEntryId) &&
          message.nativeOutcome === undefined &&
          isEmptyAssistantViewMessage(message)
        ),
    );
  }
  return view;
}
