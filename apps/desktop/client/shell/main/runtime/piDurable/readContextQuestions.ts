import type { EntryDraft } from '@earendil-works/pi-durable';
import {
  buildNativeReadContext,
  narrowReadContext,
  orderedEpisodeWitness,
  planAutoCreateChapter,
  readContextChoiceSchema,
  readContextQuestionRefSchema,
  resolveChapterIdForEpisode,
  sameReadOrdinalDomain,
} from '@closure/shared-contracts';
import type {
  NativeReadContext,
  NativeReadContextQuestion,
  NativeReadContextQuestionInput,
  NativeReadContextQuestionAnswer,
  NativeReadContextResolution,
  PiNativeOperationRef,
  PiNativeLiveToolOccurrence,
  ReadContextQuestionRef,
  ReadOrdinalDomainOptions,
  WorkbenchAuthority,
} from '@closure/shared-contracts';
import { readPackageBOrdinalDomainRegistrations } from '../../narrativeTime/packageBOrdinalDomains';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { ReadContextProjectFacts } from './readContextProjectFacts';
import type { NativeLiveToolProducer } from './nativeOriginalRequestWitness';
import { qualifyNativeAcceptedToolProducer } from './nativeOriginalRequestWitness';
import { nativeSourceHash, nativeSourceJson } from './nativeOperationTool';

export const READ_QUESTION_KIND = 'closure.read-context-question';
export const READ_ANSWER_KIND = 'closure.read-context-answer';
const fail = (reason: string): never => {
  throw new Error(`read-context-${reason}`);
};
export interface ReadQuestionRoot {
  conversationId: string;
  workId: string;
  bindingHash: string;
  input: { entryId: string; sha256: string };
  originalInputEntryId: number;
  producer?: NativeLiveToolProducer;
  preparedOrigin?: unknown;
}
interface Stored {
  version: 1;
  operation: PiNativeOperationRef;
  occurrence?: PiNativeLiveToolOccurrence;
  manual?: import('@closure/shared-contracts').PiNativeManualChapterAuthorRef;
  params: unknown;
  questionId: string;
  root: ReadQuestionRoot;
  factsHash: string;
  manualCreatedFactsHash?: string;
  contexts: NativeReadContext[];
  choices: NativeReadContextQuestion['choices'];
  candidates: NativeReadContextQuestion['candidates'];
  ordinalDomains?: ReadOrdinalDomainOptions;
}
/** Recovered answers refer to a frozen native question, never a rebuilt model selection. */
export function readRecoveredReadContext(
  tx: BetterSqliteTransactionContext,
  input: {
    projectPath: string;
    sessionId: string;
    conversationId: string;
    reference: import('@closure/shared-contracts').PiNativeRecoveredAuthorQuestion;
  },
) {
  const chosen = input.reference.readContext;
  if (!chosen) return undefined;
  const ref = readContextQuestionRefSchema.parse(chosen.question);
  const row = record(tx, 'entries', Number(ref.entryId));
  const stored = row?.data as Stored;
  if (
    ref.projectPath !== input.projectPath ||
    ref.sessionId !== input.sessionId ||
    ref.conversationId !== input.conversationId ||
    row?.kind !== READ_QUESTION_KIND ||
    String(row.conversationId) !== input.conversationId ||
    nativeSourceHash(stored) !== ref.sha256 ||
    stored?.version !== 1 ||
    stored.questionId !== ref.questionId ||
    stored.operation.projectPath !== input.projectPath ||
    stored.operation.sessionId !== input.sessionId ||
    stored.manual ||
    String(stored.root.producer?.toolTaskId) !== input.reference.originalToolTaskId ||
    stored.occurrence?.sourceMessageId !== `pi@${input.reference.sourceAssistantEntryId}` ||
    stored.occurrence.callId !== input.reference.toolCallId ||
    chosen.answer.kind !== 'candidate' ||
    !Number.isSafeInteger(chosen.answer.index) ||
    stored.candidates[chosen.answer.index]?.headline !== chosen.answer.text
  )
    return fail('recovery-question-mismatch');
  const original = JSON.parse(
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      input.conversationId,
      stored.operation.originalRequestId,
    )?.binding_json ?? 'null',
  );
  const originalInput = record(tx, 'entries', Number(stored.root.input.entryId));
  if (
    nativeSourceHash(original) !== stored.root.bindingHash ||
    nativeSourceHash(originalInput) !== stored.root.input.sha256
  )
    return fail('original-input-changed');
  return {
    context: structuredClone(stored.contexts[chosen.answer.index]),
    factsHash: stored.factsHash,
    question: ref,
  };
}
interface Ports {
  projectPath: string;
  facts: () => ReadContextProjectFacts | undefined;
  transaction: <T>(fn: (tx: BetterSqliteTransactionContext) => T) => Promise<T>;
  write: (sessionId: string, requestId: string, entry: EntryDraft) => Promise<string>;
  capture: (
    tx: BetterSqliteTransactionContext,
    input: NativeReadContextQuestionInput,
  ) => ReadQuestionRoot;
  manual: (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
  ) => {
    root: ReadQuestionRoot;
    author: import('@closure/shared-contracts').PiNativeManualChapterAuthorRef;
    request: import('@closure/shared-contracts').PiNativeManualChapterInput;
    chapterId: string;
    createPlan?: import('@closure/shared-contracts').AutoCreateChapterPlan;
  };
  current: (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    occurrence?: PiNativeLiveToolOccurrence,
  ) => {
    conversationId: string;
    workId: string;
    bindingHash: string;
    input: { entryId: string; sha256: string };
    ancestors: readonly PiNativeOperationRef[];
    ancestorOccurrences?: readonly {
      operation: PiNativeOperationRef;
      occurrence: PiNativeLiveToolOccurrence;
    }[];
    recovery?: ReturnType<typeof readRecoveredReadContext>;
  };
  validateSource: (
    operation: PiNativeOperationRef,
    occurrence?: PiNativeLiveToolOccurrence,
  ) => Promise<void>;
  matchesConfirmedCreatedChapter?: (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    storedFactsHash: string,
    currentFacts: ReadContextProjectFacts,
  ) => boolean;
  readWorkbenchInTx?: (
    tx: BetterSqliteTransactionContext,
    conversationId: string,
  ) => WorkbenchAuthority | undefined;
}
const record = (
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks' | 'submissions',
  id: number,
): any => {
  const row = tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id);
  return row ? JSON.parse(row.record) : undefined;
};
const submission = (
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  requestId: string,
): any => {
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(conversationId),
    requestId,
  );
  return row ? JSON.parse(row.record) : undefined;
};

const RAW_ID_LIKE_RE =
  /^(?:ep|episode|ch|chapter|char|character|card|subj|subject)[-_:]?[0-9a-f-]{3,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatEpisodeDisplayLabel(facts: ReadContextProjectFacts, episodeId: string): string {
  const target = facts.episodeOutlines?.find((episode) => episode.id === episodeId);
  const cleanTitle = target?.title?.trim();
  if (cleanTitle) {
    if (/^(?:第\s*\d+|chapter\s+\d+|ep(?:isode)?\s*\d+)/i.test(cleanTitle)) {
      return cleanTitle;
    }
    return target && typeof target.index === 'number'
      ? `第 ${target.index + 1} 章《${cleanTitle}》`
      : cleanTitle;
  }
  if (target && typeof target.index === 'number') {
    return `第 ${target.index + 1} 章`;
  }
  return RAW_ID_LIKE_RE.test(episodeId.trim()) ? '当前目标章节' : episodeId;
}

function formatCharacterSubjectDisplayLabel(
  facts: ReadContextProjectFacts,
  characterSubjectId: string | undefined,
): string {
  const raw = typeof characterSubjectId === 'string' ? characterSubjectId.trim() : '';
  if (!raw) return '指定人物';
  const matched = facts.characterSubjects?.find(
    (item) => item.subjectId === raw || item.cardId === raw,
  );
  const candidate = matched?.cardId && !RAW_ID_LIKE_RE.test(matched.cardId) ? matched.cardId : raw;
  return RAW_ID_LIKE_RE.test(candidate) ? '已选定人物' : candidate;
}

/** Native question and answer entries supply provenance; there is no extra grant or raw store. */
export function createReadContextQuestions(ports: Ports) {
  // The registration is reopened at every native read/answer bookend. A saved
  // choice or UI metadata echo cannot register a domain or renew its source.
  const assertOrdinalContext = (context: NativeReadContext) => {
    if (context.t.kind !== 'actual-ordinal-bound') return;
    const bound = context.t;
    const current = readPackageBOrdinalDomainRegistrations(ports.projectPath);
    if (!current.registrations.some((ref) => sameReadOrdinalDomain(ref, bound.ordinalDomainRef)))
      return fail('source-changed');
    current.assertSourcesCurrent();
  };
  const read = (tx: BetterSqliteTransactionContext, raw: ReadContextQuestionRef) => {
    const ref = readContextQuestionRefSchema.parse(raw);
    if (ref.projectPath !== ports.projectPath) return fail('wrong-project');
    const row = record(tx, 'entries', Number(ref.entryId));
    const stored = row?.data as Stored;
    if (
      row?.kind !== READ_QUESTION_KIND ||
      String(row.conversationId) !== ref.conversationId ||
      nativeSourceHash(stored) !== ref.sha256 ||
      stored?.version !== 1 ||
      stored.questionId !== ref.questionId ||
      stored.operation.sessionId !== ref.sessionId ||
      stored.operation.projectPath !== ports.projectPath ||
      stored.root.conversationId !== ref.conversationId
    )
      return fail('question-mismatch');
    return stored;
  };
  const assertFacts = (
    tx: BetterSqliteTransactionContext,
    stored: Stored,
    confirmedManualSource = false,
  ) => {
    const facts = ports.facts();
    const currentHash = facts ? nativeSourceHash(facts) : undefined;
    if (
      currentHash !== stored.factsHash &&
      !(confirmedManualSource && stored.manual && stored.manualCreatedFactsHash === currentHash) &&
      !(
        facts &&
        !stored.manual &&
        ports.matchesConfirmedCreatedChapter?.(tx, stored.operation, stored.factsHash, facts)
      )
    )
      return fail('source-changed');
  };
  const qualify = (
    tx: BetterSqliteTransactionContext,
    stored: Stored,
    consumer?: PiNativeLiveToolOccurrence,
    liveQuestion = false,
    confirmedManualSource = false,
    qualifiedCurrent?: ReturnType<Ports['current']>,
  ) => {
    assertFacts(tx, stored, confirmedManualSource);
    if (stored.manual) {
      const actual = ports.manual(tx, stored.operation);
      if (
        nativeSourceHash(actual.author) !== nativeSourceHash(stored.manual) ||
        nativeSourceHash(actual.root) !== nativeSourceHash(stored.root) ||
        nativeSourceHash(actual.request) !== nativeSourceHash(stored.params)
      )
        return fail('manual-original-changed');
      return actual.root;
    }
    const current = qualifiedCurrent ?? ports.current(tx, stored.operation, consumer);
    if (
      current.conversationId !== stored.root.conversationId ||
      current.workId !== stored.root.workId ||
      current.bindingHash !== stored.root.bindingHash ||
      nativeSourceHash(current.input) !== nativeSourceHash(stored.root.input)
    )
      return fail('original-input-changed');
    if (liveQuestion) {
      const live = ports.capture(tx, {
        operation: stored.operation,
        toolOccurrence: stored.occurrence!,
        params: stored.params,
        questionId: stored.questionId,
        choices: stored.choices,
      });
      if (nativeSourceHash(live) !== nativeSourceHash(stored.root)) return fail('producer-changed');
    } else {
      const p = stored.root.producer;
      if (!p || !stored.occurrence) return fail('producer-unavailable');
      const tool = record(tx, 'tasks', p.toolTaskId);
      const result = record(tx, 'entries', tool?.state?.outcome?.result?.entryId);
      const accepted = qualifyNativeAcceptedToolProducer(
        {
          conversationId: current.conversationId,
          originalRequestId: stored.operation.originalRequestId,
          occurrence: stored.occurrence,
          submissionId: p.submissionId,
          inputEntryId: stored.root.originalInputEntryId,
          taskId: p.taskId,
          toolTaskId: p.toolTaskId,
          paramsHash: p.paramsHash!,
          callArgumentsHash: p.callArgumentsHash!,
          preparedOrigin: stored.root.preparedOrigin,
          submission: record(tx, 'submissions', p.submissionId),
          inputEntry: record(tx, 'entries', stored.root.originalInputEntryId),
          assistant: record(tx, 'entries', Number(stored.occurrence.sourceMessageId.slice(3))),
          generation: record(tx, 'tasks', p.taskId),
          tool,
          result,
        },
        { tx, projectPath: ports.projectPath },
      );
      if (
        nativeSourceHash(accepted.workbenchInputs ?? null) !==
        nativeSourceHash(p.workbenchInputs ?? null)
      )
        return fail('producer-changed');
    }
    return current;
  };
  async function publish(
    input: NativeReadContextQuestionInput,
  ): Promise<NativeReadContextQuestion> {
    if (
      input.operation.projectPath !== ports.projectPath ||
      !['ask_author', 'workbench_request_execution'].includes(input.toolOccurrence.toolName) ||
      !input.questionId ||
      input.questionId.length > 256 ||
      input.choices.length < 1 ||
      input.choices.length > 5
    )
      return fail('question-invalid');
    const choices = input.choices.map((choice) => readContextChoiceSchema.parse(choice));
    const params = input.params as {
      readContextChoices?: unknown;
      readContextChoice?: unknown;
    } | null;
    const originalChoices =
      input.toolOccurrence.toolName === 'ask_author'
        ? params?.readContextChoices
        : [params?.readContextChoice];
    if (
      !Array.isArray(originalChoices) ||
      nativeSourceHash(originalChoices.map((choice) => readContextChoiceSchema.parse(choice))) !==
        nativeSourceHash(choices)
    )
      return fail('question-operand-mismatch');
    const facts = ports.facts();
    if (!facts) return fail('source-unavailable');
    await ports.validateSource(input.operation, input.toolOccurrence);
    // Explicit actual-time operands are supported on the genuine ask_author
    // route. Legacy choices acquire neither a registration prerequisite nor a
    // point inferred from their old numeric record-order ceiling.
    const hasOrdinal = choices.some((choice) => choice.selection.ordinalDomainRef !== undefined);
    if (hasOrdinal && input.toolOccurrence.toolName !== 'ask_author')
      return fail('question-invalid');
    const ordinal = hasOrdinal
      ? readPackageBOrdinalDomainRegistrations(ports.projectPath)
      : undefined;
    const stored = await ports.transaction((tx) => {
      const root = ports.capture(tx, input);
      ordinal?.assertSourcesCurrent();
      const contexts = choices.map((choice) => {
        const buildInput = {
          selection: choice.selection,
          projectPath: ports.projectPath,
          sessionId: input.operation.sessionId,
          workId: root.workId,
          originalRequestId: input.operation.originalRequestId,
          targetEpisodeId: choice.episodeId,
          episodeOutlines: facts.episodeOutlines,
          novelChapters: facts.novelChapters,
          characterCardIds: facts.characterCardIds,
          characterSubjects: facts.characterSubjects,
          storyTimeEndByEpisode: [],
          ordinalDomainRegistrations: ordinal?.registrations,
          provenance: {
            source: 'native-question' as const,
            questionEntryId: 'pending',
            answerEntryId: 'pending',
          },
          hash: nativeSourceHash,
        };
        let built = buildNativeReadContext(buildInput);
        // 0-chapter / uncreated target chapter: resolve its canonical planned stem via planAutoCreateChapter
        // (matching publishManual) instead of deadlocking with chapter-unresolved when the episode exists in episode_outlines.
        if (
          !built.ok &&
          built.reason === 'chapter-unresolved' &&
          choice.selection.hBoundary === 'target-chapter'
        ) {
          const autoPlan = planAutoCreateChapter({
            episodeOutlines: facts.episodeOutlines,
            novelChapters: facts.novelChapters,
            episodeId: choice.episodeId,
          });
          if (autoPlan) {
            built = buildNativeReadContext({ ...buildInput, directChapterId: autoPlan.stem });
          }
        }
        if (!built.ok) {
          if (built.reason === 'unknown-episode') {
            const validIds = (facts.episodeOutlines ?? [])
              .map((ep) => `${ep.id}${ep.title ? `(${ep.title})` : ''}`)
              .slice(0, 12);
            throw new Error(
              `read-context-unknown-episode: "${choice.episodeId}" not found in episode_outlines [${validIds.join(', ')}]`,
            );
          }
          return fail(built.reason);
        }
        return built.context;
      });
      const candidates = contexts.map((context, index) => {
        const choice = choices[index];
        const episodeLabel = formatEpisodeDisplayLabel(facts, choice.episodeId);
        const mode =
          choice.selection.pov === 'author'
            ? '作者参考'
            : choice.selection.pov === 'reader'
              ? '读者已知'
              : '指定人物视角';
        let time = '未绑定实际认知时间';
        if (context.t.kind === 'ordinal-bound')
          time = `旧版来源记录顺序上限 ${context.t.ceiling}（仅表示记录排序，未绑定实际认知时间）`;
        if (context.t.kind === 'actual-ordinal-bound') {
          const bound = context.t;
          const option =
            ordinal?.metadata.status === 'available'
              ? ordinal.metadata.options.find((item) =>
                  sameReadOrdinalDomain(item.ref, bound.ordinalDomainRef),
                )
              : undefined;
          if (!option) return fail('source-changed');
          time = `认知时间：${option.label} ${bound.point} ${option.unit}（登记修订 ${bound.ordinalDomainRef.revision}）`;
        }
        return {
          headline: `${index + 1}. ${choice.selection.hBoundary === 'whole-book-author-plan' ? '全书作者规划' : mode}`,
          detail: `目标：${episodeLabel}。${choice.selection.pov === 'character' ? `人物：${formatCharacterSubjectDisplayLabel(facts, choice.selection.characterSubjectId)}。` : ''}${choice.selection.hBoundary === 'whole-book-author-plan' ? '可参考全书；计划和推测仍是计划和推测。' : `仅目标章之前的正文${choice.selection.pov === 'author' ? '，以及目标章修改前的参考原文' : ''}。`}${time}`,
        };
      });
      return {
        version: 1,
        operation: structuredClone(input.operation),
        occurrence: structuredClone(input.toolOccurrence),
        params: input.params,
        questionId: input.questionId,
        root,
        factsHash: nativeSourceHash(facts),
        contexts,
        choices,
        candidates,
        ...(ordinal ? { ordinalDomains: ordinal.metadata } : {}),
      } satisfies Stored;
    });
    const id = await ports.write(
      input.operation.sessionId,
      `read-context-question:${stored.root.producer!.toolTaskId}`,
      { kind: READ_QUESTION_KIND, data: nativeSourceJson(stored) },
    );
    const ref = {
      projectPath: ports.projectPath,
      sessionId: input.operation.sessionId,
      conversationId: stored.root.conversationId,
      entryId: id,
      questionId: input.questionId,
      sha256: nativeSourceHash(stored),
    };
    await ports.transaction((tx) => {
      const current = read(tx, ref);
      qualify(tx, current, input.toolOccurrence, true);
      current.contexts.forEach(assertOrdinalContext);
    });
    return {
      ref,
      question: '本次查询和写作按哪个阅读范围准备依据？',
      choices,
      candidates: stored.candidates,
      ...(stored.ordinalDomains ? { ordinalDomains: stored.ordinalDomains } : {}),
    };
  }
  async function publishManual(
    operation: PiNativeOperationRef,
    questionId: string,
  ): Promise<NativeReadContextQuestion> {
    await ports.validateSource(operation);
    const facts = ports.facts();
    if (!facts) return fail('source-unavailable');
    const stored = await ports.transaction((tx) => {
      const actual = ports.manual(tx, operation);
      // This is a proposal, never authority from an absent operand. Only the displayed
      // candidate's committed author answer makes it consumable.
      const choice = readContextChoiceSchema.parse({
        episodeId: actual.request.episodeId,
        selection: actual.request.readContext ?? {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'author',
        },
      });
      const built = buildNativeReadContext({
        selection: choice.selection,
        projectPath: ports.projectPath,
        sessionId: operation.sessionId,
        workId: actual.root.workId,
        originalRequestId: operation.originalRequestId,
        targetEpisodeId: choice.episodeId,
        directChapterId: actual.chapterId,
        episodeOutlines: facts.episodeOutlines,
        novelChapters: facts.novelChapters,
        characterCardIds: facts.characterCardIds,
        characterSubjects: facts.characterSubjects,
        storyTimeEndByEpisode: [],
        provenance: {
          source: 'native-question',
          questionEntryId: 'pending',
          answerEntryId: 'pending',
        },
        hash: nativeSourceHash,
      });
      if (!built.ok) return fail(built.reason);
      const episodeLabel = formatEpisodeDisplayLabel(facts, choice.episodeId);
      const mode =
        choice.selection.pov === 'author'
          ? '作者参考'
          : choice.selection.pov === 'reader'
            ? '读者已知'
            : `人物：${formatCharacterSubjectDisplayLabel(facts, choice.selection.characterSubjectId)}`;
      const candidates = [
        {
          headline: '按列明的阅读范围准备本章',
          detail: `目标：${episodeLabel}；视角：${mode}。${choice.selection.hBoundary === 'whole-book-author-plan' ? '参考全书作者规划，计划仍是计划。' : `仅目标章之前正文${choice.selection.pov === 'author' ? '及目标章修改前的参考原文' : ''}。`}${choice.selection.storyTime === undefined ? '故事时间未知，不读取时态事实。' : `故事时间不晚于 ${choice.selection.storyTime}。`}`,
        },
      ];
      return {
        version: 1,
        operation,
        manual: actual.author,
        params: actual.request,
        questionId,
        root: actual.root,
        factsHash: nativeSourceHash(facts),
        // Freeze the one already-captured target materialization. Only resolveManual,
        // after existing native source receipts validate the actual mutation, may use it.
        ...(actual.createPlan
          ? {
              manualCreatedFactsHash: nativeSourceHash({
                ...facts,
                novelChapters: [
                  ...(facts.novelChapters ?? []),
                  { id: actual.chapterId, sort_order: actual.createPlan.episodeIndex },
                ].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
              }),
            }
          : {}),
        contexts: [built.context],
        choices: [choice],
        candidates,
      } satisfies Stored;
    });
    const id = await ports.write(
      operation.sessionId,
      `read-context-manual-question:${operation.originalRequestId}`,
      { kind: READ_QUESTION_KIND, data: nativeSourceJson(stored) },
    );
    const ref = {
      projectPath: ports.projectPath,
      sessionId: operation.sessionId,
      conversationId: stored.root.conversationId,
      entryId: id,
      questionId,
      sha256: nativeSourceHash(stored),
    };
    await ports.transaction((tx) => qualify(tx, read(tx, ref)));
    return {
      ref,
      question: '本章将使用以下阅读范围准备依据',
      choices: stored.choices,
      candidates: stored.candidates,
    };
  }
  async function resolveManual(input: {
    author: import('@closure/shared-contracts').PiNativeManualChapterAuthorRef;
    episodeId?: string;
    expectedContextSha256?: string;
  }): Promise<NativeReadContextResolution> {
    try {
      await ports.validateSource(input.author.operation);
      return await ports.transaction((tx) => {
        const actual = ports.manual(tx, input.author.operation);
        if (nativeSourceHash(actual.author) !== nativeSourceHash(input.author))
          return fail('manual-original-changed');
        const submitted = submission(
          tx,
          actual.root.conversationId,
          `read-context-manual-question:${input.author.operation.originalRequestId}`,
        );
        if (submitted?.entry === undefined)
          return { status: 'unavailable', reason: 'legacy-missing-evidence' };
        const entry = record(tx, 'entries', submitted.entry);
        const stored = entry?.data as Stored;
        if (!stored?.manual) return fail('manual-question-required');
        const ref = {
          projectPath: ports.projectPath,
          sessionId: input.author.operation.sessionId,
          conversationId: actual.root.conversationId,
          entryId: String(entry.id),
          questionId: stored.questionId,
          sha256: nativeSourceHash(stored),
        };
        read(tx, ref);
        qualify(tx, stored, undefined, false, true);
        const committed = submission(
          tx,
          actual.root.conversationId,
          `read-context-answer:${entry.id}`,
        );
        if (committed?.entry === undefined)
          return { status: 'unavailable', reason: 'legacy-missing-evidence' };
        const answer = record(tx, 'entries', committed.entry);
        if (
          answer?.kind !== READ_ANSWER_KIND ||
          nativeSourceHash(answer.data?.question) !== nativeSourceHash(ref) ||
          answer.data.answer?.kind !== 'candidate' ||
          answer.data.answer.index !== 0 ||
          answer.data.answer.text !== stored.candidates[0].headline
        )
          return fail('answer-mismatch');
        const context = structuredClone(stored.contexts[0]);
        context.provenance = {
          source: 'native-question',
          questionEntryId: ref.entryId,
          answerEntryId: String(answer.id),
        };
        context.binding = {
          originalBindingHash: stored.root.bindingHash,
          inputEntryId: stored.root.input.entryId,
          inputSha256: stored.root.input.sha256,
          sourceWitnessSha256: stored.factsHash,
          question: ref,
          answerEntryId: String(answer.id),
        };
        const { contextSha256: _old, ...content } = context;
        context.contextSha256 = nativeSourceHash(content);
        if (input.episodeId && input.episodeId !== context.target.episodeId)
          return { status: 'unavailable', reason: 'scope-widened' };
        if (input.expectedContextSha256 && input.expectedContextSha256 !== context.contextSha256)
          return {
            status: 'unavailable',
            reason: 'source-changed',
            detail: 'read-context-source-changed',
          };
        return { status: 'qualified', context };
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        status: 'unavailable',
        reason: detail.includes('source-changed') ? 'source-changed' : 'manual-not-current',
        detail,
      };
    }
  }
  async function answer(input: NativeReadContextQuestionAnswer): Promise<void> {
    if (input.projectPath !== ports.projectPath || input.sessionId !== input.ref.sessionId)
      return fail('wrong-project');
    const stored = await ports.transaction((tx) => read(tx, input.ref));
    if (
      input.answer.kind !== 'candidate' ||
      !Number.isInteger(input.answer.index) ||
      stored.candidates[input.answer.index]?.headline !== input.answer.text
    )
      return fail('exact-candidate-required');
    await ports.validateSource(stored.operation, stored.occurrence);
    await ports.transaction((tx) => {
      qualify(tx, stored, stored.occurrence, true);
      assertOrdinalContext(stored.contexts[input.answer.index]);
    });
    const data = { question: input.ref, answer: input.answer };
    const id = await ports.write(input.sessionId, `read-context-answer:${input.ref.entryId}`, {
      kind: READ_ANSWER_KIND,
      data: nativeSourceJson(data),
    });
    await ports.transaction((tx) => {
      qualify(tx, stored, stored.occurrence, true);
      assertOrdinalContext(stored.contexts[input.answer.index]);
      const row = record(tx, 'entries', Number(id));
      if (row?.kind !== READ_ANSWER_KIND || nativeSourceHash(row.data) !== nativeSourceHash(data))
        return fail('answer-conflict');
    });
  }
  const selected = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    current: ReturnType<Ports['current']>,
    occurrence?: PiNativeLiveToolOccurrence,
    reuseCurrent = false,
  ): NativeReadContext | undefined => {
    const rows = tx.allSync<{ record: string }>(
      "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? AND json_extract(record,'$.data.operation.originalRequestId')=? ORDER BY id DESC LIMIT 100",
      Number(current.conversationId),
      READ_QUESTION_KIND,
      operation.originalRequestId,
    );
    for (const row of rows) {
      const q = JSON.parse(row.record);
      const stored = q.data as Stored;
      const answerSubmission = submission(
        tx,
        current.conversationId,
        `read-context-answer:${q.id}`,
      );
      if (answerSubmission?.entry === undefined) continue;
      const answered = record(tx, 'entries', answerSubmission.entry);
      const ref = {
        projectPath: ports.projectPath,
        sessionId: operation.sessionId,
        conversationId: current.conversationId,
        entryId: String(q.id),
        questionId: stored.questionId,
        sha256: nativeSourceHash(stored),
      };
      read(tx, ref);
      // Reuse only the exact single-chain Sync operation already qualified in this tx.
      const qualifiedCurrent =
        reuseCurrent &&
        stored.operation.projectPath === operation.projectPath &&
        stored.operation.sessionId === operation.sessionId &&
        stored.operation.originalRequestId === operation.originalRequestId
          ? current
          : undefined;
      qualify(tx, stored, occurrence, false, false, qualifiedCurrent);
      if (
        answered?.kind !== READ_ANSWER_KIND ||
        nativeSourceHash(answered.data?.question) !== nativeSourceHash(ref)
      )
        return fail('answer-mismatch');
      const index = answered.data.answer?.index;
      if (
        answered.data.answer?.kind !== 'candidate' ||
        !Number.isInteger(index) ||
        stored.candidates[index]?.headline !== answered.data.answer?.text
      )
        return fail('answer-mismatch');
      if (stored.occurrence?.toolName === 'ask_author') {
        const task = record(tx, 'tasks', stored.root.producer!.toolTaskId);
        const result = record(tx, 'entries', task.state.outcome.result.entryId);
        const message = result.model.find(
          (value: { role?: string; toolCallId?: string }) =>
            value.role === 'toolResult' && value.toolCallId === stored.occurrence!.callId,
        );
        if (
          nativeSourceHash(message?.details?.authorAnswer ?? null) !==
          nativeSourceHash(answered.data.answer)
        )
          return fail('answer-result-mismatch');
      }

      const context = structuredClone(stored.contexts[index]);
      assertOrdinalContext(context);
      // Recovery retains the previous author's bound until a genuine newer
      // choice narrows it. A new question must not implicitly widen that bound.
      if (current.recovery && !narrowReadContext(current.recovery.context, context).ok)
        return fail('scope-widened');
      context.provenance = {
        source: 'native-question',
        questionEntryId: ref.entryId,
        answerEntryId: String(answered.id),
      };
      context.binding = {
        originalBindingHash: stored.root.bindingHash,
        inputEntryId: stored.root.input.entryId,
        inputSha256: stored.root.input.sha256,
        sourceWitnessSha256: stored.factsHash,
        question: ref,
        answerEntryId: String(answered.id),
      };
      const { contextSha256: _old, ...content } = context;
      context.contextSha256 = nativeSourceHash(content);
      return context;
    }
    // An actual newer author answer takes precedence; recovery is only fallback.
    if (current.recovery) {
      if (nativeSourceHash(ports.facts()) !== current.recovery.factsHash)
        return fail('source-changed');
      const context = structuredClone(current.recovery.context);
      assertOrdinalContext(context);
      context.sessionId = operation.sessionId;
      context.originalRequestId = operation.originalRequestId;
      context.provenance = {
        source: 'native-question',
        questionEntryId: current.recovery.question.entryId,
        answerEntryId: current.input.entryId,
      };
      context.binding = {
        originalBindingHash: current.bindingHash,
        inputEntryId: current.input.entryId,
        inputSha256: current.input.sha256,
        sourceWitnessSha256: current.recovery.factsHash,
        question: current.recovery.question,
        answerEntryId: current.input.entryId,
      };
      const { contextSha256: _old, ...content } = context;
      context.contextSha256 = nativeSourceHash(content);
      return context;
    }
    return undefined;
  };
  type ResolveInput = {
    operation: PiNativeOperationRef;
    toolOccurrence?: PiNativeLiveToolOccurrence;
    episodeId?: string;
    expectedContextSha256?: string;
  };
  const unavailable = (error: unknown): NativeReadContextResolution => {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'unavailable',
      reason: message.includes('source-changed')
        ? 'source-changed'
        : message.includes('original-input-changed')
          ? 'original-input-changed'
          : message.includes('scope-widened')
            ? 'scope-widened'
            : 'producer-unavailable',
      detail: message,
    };
  };
  /**
   * Read active, non-revoked workbench `execution` authority for the current
   * conversation/session/workId, strictly honoring task-scoped termination.
   */
  const readActiveExecutionGrant = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    selectedCurrent: ReturnType<Ports['current']>,
    requireChapterTools: boolean,
  ): WorkbenchAuthority | undefined => {
    if (selectedCurrent.recovery) return undefined;
    const wb = ports.readWorkbenchInTx?.(tx, selectedCurrent.conversationId);
    if (!wb || wb.state !== 'execution' || !wb.grant || wb.grant.revokedAtMs !== undefined)
      return undefined;
    if (wb.workId !== selectedCurrent.workId || wb.sessionId !== operation.sessionId)
      return undefined;
    if (
      wb.grant.scope.termination.kind === 'task' &&
      wb.grant.scope.taskId !== operation.originalRequestId
    )
      return undefined;
    if (requireChapterTools) {
      const chapterTools = ['write_chapter', 'chapter_write', 'accept_chapter_candidate'];
      if (!wb.grant.scope.toolIds.some((toolId) => chapterTools.includes(toolId))) return undefined;
    }
    return wb;
  };

  /**
   * Checks whether every episode strictly before `targetIdx` already has a registered
   * chapter in `facts.novelChapters` (so advancing to `targetIdx` never skips ahead into
   * unwritten future chapters).
   */
  const allPriorEpisodesHaveChapters = (
    facts: ReadContextProjectFacts,
    orderedEpisodeIds: readonly string[],
    targetIdx: number,
  ): boolean => {
    const chapters = facts.novelChapters ?? [];
    for (let k = 0; k < targetIdx; k++) {
      if (
        resolveChapterIdForEpisode(facts.episodeOutlines, chapters, orderedEpisodeIds[k]!) ===
        undefined
      ) {
        return false;
      }
    }
    return true;
  };

  type AuthorExecutionContinuationResult =
    | { kind: 'context'; context: NativeReadContext }
    | { kind: 'blocked' }
    | { kind: 'no-history' };

  /**
   * Returns true if the conversation already has any committed answer to a
   * `READ_QUESTION_KIND` entry (including manual questions). Used to ensure
   * `firstChapterExecutionFallback` never fires once the author has answered
   * any explicit read-context question in this conversation.
   */
  const hasAnyAnsweredReadQuestion = (
    tx: BetterSqliteTransactionContext,
    conversationId: string,
  ): boolean => {
    const rows = tx.allSync<{ record: string }>(
      "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? ORDER BY id DESC",
      Number(conversationId),
      READ_QUESTION_KIND,
    );
    for (const row of rows) {
      const q = JSON.parse(row.record);
      const answerSubmission = submission(tx, conversationId, `read-context-answer:${q.id}`);
      if (answerSubmission?.entry === undefined) continue;
      const answered = record(tx, 'entries', answerSubmission.entry);
      if (answered?.kind === READ_ANSWER_KIND) return true;
    }
    return false;
  };

  /**
   * P0-06 safe session continuation for an active authorized `execution` session:
   * When the author ALREADY answered a genuine read-context question in this conversation
   * choosing `pov === 'author'` (either `whole-book-author-plan`, or `target-chapter`
   * staying on the same chapter or sequentially advancing to the next chapter whose prior
   * chapters have landed), rebuilds the readContext fresh against live `facts` whenever
   * `factsHash` moved due to valid writes in the session (new character card / outline /
   * landed chapter) or when entering the next sequential chapter.
   *
   * Returns a tri-state result:
   * - `{ kind: 'context', context }`: latest answered question qualifies for safe continuation.
   * - `{ kind: 'blocked' }`: execution grant missing OR an answered read-context question
   *   (including `stored.manual`) exists and does NOT qualify; caller MUST NOT fall back to
   *   `firstChapterExecutionFallback`.
   * - `{ kind: 'no-history' }`: active execution grant exists and zero `READ_QUESTION_KIND`
   *   questions have been answered in this conversation.
   *
   * FAIL-CLOSED REDLINES (100% preserved):
   * - Non-author POV (`character` / `reader`) NEVER auto-continues; returns `{ kind: 'blocked' }`.
   * - Ordinal-domain choices (`ordinalDomainRef`) NEVER bypass strict source pinning.
   * - Manual chapter questions (`stored.manual`) and recovery bounds (`current.recovery`)
   *   NEVER bypass strict pinning and NEVER get skipped to fall back to older answers.
   * - In `target-chapter` mode, future unwritten chapters (`targetIdx > priorIdx + 1` or
   *   any missing prior chapter `< targetIdx`) NEVER open; `buildNativeReadContext` always
   *   enforces `h: { kind: 'chapter-bounded', targetOrdinal: targetIdx }`.
   */
  const authorExecutionSessionContinuation = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    selectedCurrent: ReturnType<Ports['current']>,
    requestedEpisodeId?: string,
    options?: { requireExecutionGrant?: boolean },
  ): AuthorExecutionContinuationResult => {
    if (selectedCurrent.recovery) return { kind: 'blocked' };
    const requireExecutionGrant = options?.requireExecutionGrant !== false;
    const wb = readActiveExecutionGrant(tx, operation, selectedCurrent, false);
    if (requireExecutionGrant && !wb) return { kind: 'blocked' };
    const facts = ports.facts();
    if (!facts) return { kind: 'blocked' };
    const rows = tx.allSync<{ record: string }>(
      "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? ORDER BY id DESC",
      Number(selectedCurrent.conversationId),
      READ_QUESTION_KIND,
    );
    for (const row of rows) {
      const q = JSON.parse(row.record);
      const answerSubmission = submission(
        tx,
        selectedCurrent.conversationId,
        `read-context-answer:${q.id}`,
      );
      if (answerSubmission?.entry === undefined) continue;
      const answered = record(tx, 'entries', answerSubmission.entry);
      if (answered?.kind !== READ_ANSWER_KIND) continue;

      // Once any answered READ_QUESTION_KIND entry exists (including `stored.manual`),
      // this conversation has explicit author read-context history and MUST NEVER
      // skip past it or fall back to `firstChapterExecutionFallback`.
      const stored = q.data as Stored | undefined;
      if (!stored || stored.version !== 1 || stored.manual) return { kind: 'blocked' };
      // BUG-P1-02: In discussion mode (no active execution grant), allow retaining an explicit
      // author-POV reading scope across turns (e.g. after a transient upstream 400 error) ONLY
      // when project facts have not drifted since the author answered.
      if (!wb && nativeSourceHash(facts) !== stored.factsHash) return { kind: 'blocked' };
      if (
        stored.operation.projectPath !== ports.projectPath ||
        stored.operation.sessionId !== operation.sessionId ||
        stored.root.conversationId !== selectedCurrent.conversationId
      )
        return { kind: 'blocked' };
      const ref = {
        projectPath: ports.projectPath,
        sessionId: operation.sessionId,
        conversationId: selectedCurrent.conversationId,
        entryId: String(q.id),
        questionId: stored.questionId,
        sha256: nativeSourceHash(stored),
      };
      if (nativeSourceHash(answered.data?.question) !== nativeSourceHash(ref))
        return { kind: 'blocked' };
      const index = answered.data.answer?.index;
      if (
        answered.data.answer?.kind !== 'candidate' ||
        !Number.isInteger(index) ||
        stored.candidates[index]?.headline !== answered.data.answer?.text
      )
        return { kind: 'blocked' };
      if (stored.occurrence?.toolName === 'ask_author' && stored.root.producer) {
        const task = record(tx, 'tasks', stored.root.producer.toolTaskId);
        const result = record(tx, 'entries', task?.state?.outcome?.result?.entryId);
        const message = result?.model?.find(
          (value: { role?: string; toolCallId?: string }) =>
            value.role === 'toolResult' && value.toolCallId === stored.occurrence!.callId,
        );
        if (
          nativeSourceHash(message?.details?.authorAnswer ?? null) !==
          nativeSourceHash(answered.data.answer)
        )
          return { kind: 'blocked' };
      }
      const choice = stored.choices[index];
      if (!choice) return { kind: 'blocked' };
      // Fail-closed redline: if the author's latest explicit selection in this session is
      // non-author POV (`character` / `reader`) or uses an explicit ordinal domain, never
      // silently widen or refresh it.
      if (choice.selection.pov !== 'author' || choice.selection.ordinalDomainRef !== undefined)
        return { kind: 'blocked' };

      const targetEpisodeId = requestedEpisodeId ?? choice.episodeId;
      const witness = orderedEpisodeWitness(facts.episodeOutlines, nativeSourceHash);
      if (!witness || witness.orderedEpisodeIds.length === 0) return { kind: 'blocked' };
      const targetIdx = witness.orderedEpisodeIds.indexOf(targetEpisodeId);
      if (targetIdx < 0) return { kind: 'blocked' };

      if (choice.selection.hBoundary === 'target-chapter') {
        const priorIdx = witness.orderedEpisodeIds.indexOf(choice.episodeId);
        if (priorIdx < 0) return { kind: 'blocked' };
        // P1-3 (P0-06 Fail-Closed): In discussion mode without an execution grant (`!wb`),
        // only allow reusing the same/earlier chapter (`targetIdx <= priorIdx`); never silently
        // expand the reading horizon by +1 without re-asking the author.
        if (!wb && targetIdx > priorIdx) return { kind: 'blocked' };
        // Allow same/earlier chapter OR sequential next chapter (+1) only when all prior chapters exist.
        if (targetIdx > priorIdx + 1) return { kind: 'blocked' };
        if (
          targetIdx === priorIdx + 1 &&
          !allPriorEpisodesHaveChapters(facts, witness.orderedEpisodeIds, targetIdx)
        )
          return { kind: 'blocked' };
      } else if (choice.selection.hBoundary !== 'whole-book-author-plan') {
        return { kind: 'blocked' };
      }

      const chapters = facts.novelChapters ?? [];
      const existingChapterId = resolveChapterIdForEpisode(
        facts.episodeOutlines,
        chapters,
        targetEpisodeId,
      );
      const directChapterId =
        existingChapterId ??
        planAutoCreateChapter({
          episodeOutlines: facts.episodeOutlines,
          novelChapters: chapters,
          episodeId: targetEpisodeId,
        })?.stem;
      const selection = {
        version: 1 as const,
        hBoundary: choice.selection.hBoundary,
        pov: 'author' as const,
        ...(choice.selection.storyTime !== undefined
          ? { storyTime: choice.selection.storyTime }
          : {}),
      };
      const built = buildNativeReadContext({
        selection,
        projectPath: ports.projectPath,
        sessionId: operation.sessionId,
        workId: selectedCurrent.workId,
        originalRequestId: operation.originalRequestId,
        targetEpisodeId,
        ...(directChapterId ? { directChapterId } : {}),
        episodeOutlines: facts.episodeOutlines,
        novelChapters: facts.novelChapters,
        characterCardIds: facts.characterCardIds,
        characterSubjects: facts.characterSubjects,
        storyTimeEndByEpisode: [],
        provenance: {
          source: 'native-question',
          questionEntryId: ref.entryId,
          answerEntryId: String(answered.id),
        },
        hash: nativeSourceHash,
      });
      if (!built.ok) return { kind: 'blocked' };
      const context = structuredClone(built.context);
      context.binding = {
        originalBindingHash: selectedCurrent.bindingHash,
        inputEntryId: selectedCurrent.input.entryId,
        inputSha256: selectedCurrent.input.sha256,
        sourceWitnessSha256: nativeSourceHash(facts),
        question: ref,
        answerEntryId: String(answered.id),
      };
      const { contextSha256: _old, ...content } = context;
      context.contextSha256 = nativeSourceHash(content);
      return { kind: 'context', context };
    }
    return { kind: 'no-history' };
  };

  /**
   * Graceful sequential-chapter readContext initialization under an active, non-revoked
   * author workbench execution grant with chapter-writing tools.
   * Fail-closed invariants preserved:
   * - Only applies when zero read-context questions were answered in this conversation and no recovery bound exists;
   * - Requires an active native workbench `execution` grant with chapter-writing tools;
   * - Requires every episode strictly prior to `targetOrdinal` to already have a landed chapter
   *   (so on a 0-chapter book only ordinal 0 passes while ordinal 1+ fails closed; once chapter 1
   *   is landed, sequential progression to chapter 2 passes with strict `chapter-bounded` scope);
   * - Always binds `pov: 'author'` and `hBoundary: 'target-chapter'` (never leaks future chapters);
   * - Keeps `t` as `unknown` (author-story-time-unspecified) so no unverified story-time world reads occur.
   */
  const firstChapterExecutionFallback = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    selectedCurrent: ReturnType<Ports['current']>,
    requestedEpisodeId?: string,
  ): NativeReadContext | undefined => {
    const wb = readActiveExecutionGrant(tx, operation, selectedCurrent, true);
    if (!wb) return undefined;
    if (hasAnyAnsweredReadQuestion(tx, selectedCurrent.conversationId)) return undefined;
    const facts = ports.facts();
    if (!facts) return undefined;
    const witness = orderedEpisodeWitness(facts.episodeOutlines, nativeSourceHash);
    if (!witness || witness.orderedEpisodeIds.length === 0) return undefined;
    const chapters = facts.novelChapters ?? [];
    const firstEpisodeId = witness.orderedEpisodeIds[0]!;
    const targetEpisodeId =
      requestedEpisodeId ?? (chapters.length <= 1 ? firstEpisodeId : undefined);
    if (!targetEpisodeId) return undefined;
    const targetIdx = witness.orderedEpisodeIds.indexOf(targetEpisodeId);
    if (targetIdx < 0) return undefined;
    if (!allPriorEpisodesHaveChapters(facts, witness.orderedEpisodeIds, targetIdx))
      return undefined;
    const existingChapterId = resolveChapterIdForEpisode(
      facts.episodeOutlines,
      chapters,
      targetEpisodeId,
    );
    const directChapterId =
      existingChapterId ??
      planAutoCreateChapter({
        episodeOutlines: facts.episodeOutlines,
        novelChapters: chapters,
        episodeId: targetEpisodeId,
      })?.stem;
    if (!directChapterId) return undefined;
    const built = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      projectPath: ports.projectPath,
      sessionId: operation.sessionId,
      workId: selectedCurrent.workId,
      originalRequestId: operation.originalRequestId,
      targetEpisodeId,
      directChapterId,
      episodeOutlines: facts.episodeOutlines,
      novelChapters: facts.novelChapters,
      characterCardIds: facts.characterCardIds,
      characterSubjects: facts.characterSubjects,
      storyTimeEndByEpisode: [],
      provenance: {
        source: 'workbench-answer',
        questionEntryId: wb.grant!.questionEntryId,
        answerEntryId: wb.grant!.answerEntryId,
        grantedAtMs: wb.grant!.grantedAtMs,
      },
      hash: nativeSourceHash,
    });
    return built.ok ? built.context : undefined;
  };
  /** Synchronous read half for a caller's existing native transaction. The caller
   * performs async source validation first; this rechecks current native facts,
   * every ancestor, accepted question/answer proofs and the pinned scope in tx. */
  function resolveInTx(
    tx: BetterSqliteTransactionContext,
    input: ResolveInput,
  ): NativeReadContextResolution {
    try {
      const current = ports.current(tx, input.operation, input.toolOccurrence);
      const chain = [...current.ancestors].reverse();
      let context: NativeReadContext | undefined;
      let rootOperation: PiNativeOperationRef | undefined;
      let rootCurrent: ReturnType<Ports['current']> | undefined;
      for (let i = 0; i < chain.length; i++) {
        const operation = chain[i]!;
        const occurrence =
          nativeSourceHash(operation) === nativeSourceHash(input.operation)
            ? input.toolOccurrence
            : current.ancestorOccurrences?.find(
                (item) => nativeSourceHash(item.operation) === nativeSourceHash(operation),
              )?.occurrence;
        const reuseCurrent =
          chain.length === 1 &&
          input.toolOccurrence !== undefined &&
          (input.toolOccurrence.toolName === 'atlas_sync_propose' ||
            input.toolOccurrence.toolName === 'atlas_sync_review' ||
            input.toolOccurrence.toolName === 'atlas_sync_apply') &&
          operation.projectPath === input.operation.projectPath &&
          operation.sessionId === input.operation.sessionId &&
          operation.originalRequestId === input.operation.originalRequestId;
        const selectedCurrent = reuseCurrent ? current : ports.current(tx, operation, occurrence);
        if (i === 0) {
          rootOperation = operation;
          rootCurrent = selectedCurrent;
        }
        let own: NativeReadContext | undefined;
        try {
          own = selected(tx, operation, selectedCurrent, occurrence, reuseCurrent);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (
            i === 0 &&
            !context &&
            msg.includes('source-changed') &&
            !input.expectedContextSha256
          ) {
            const continuation = authorExecutionSessionContinuation(
              tx,
              operation,
              selectedCurrent,
              input.episodeId,
            );
            if (continuation.kind === 'context') own = continuation.context;
          }
          if (!own) throw error;
        }
        if (!own && !context && i === 0) {
          const continuation = authorExecutionSessionContinuation(
            tx,
            operation,
            selectedCurrent,
            input.episodeId,
            { requireExecutionGrant: false },
          );
          if (continuation.kind === 'context') {
            own = continuation.context;
          } else if (continuation.kind === 'no-history') {
            own = firstChapterExecutionFallback(tx, operation, selectedCurrent, input.episodeId);
          }
        }
        if (own) {
          if (context && !narrowReadContext(context, own).ok)
            return { status: 'unavailable', reason: 'scope-widened' };
          context = own;
        } else if (!context) return { status: 'unavailable', reason: 'ancestor-unavailable' };
      }
      if (!context) return { status: 'unavailable', reason: 'legacy-missing-evidence' };
      // A model target can narrow a bound, but cannot establish another target's pre-edit privilege.
      // Exception (P0-06): under an active execution session where the author already selected
      // `author` POV (`whole-book-author-plan`, or sequential next-chapter `target-chapter` with
      // all prior chapters landed), allow safe retargeting at root level without reprompting.
      if (input.episodeId && input.episodeId !== context.target.episodeId) {
        const continuation =
          chain.length === 1 && rootOperation && rootCurrent && !input.expectedContextSha256
            ? authorExecutionSessionContinuation(tx, rootOperation, rootCurrent, input.episodeId)
            : undefined;
        const retargeted = continuation?.kind === 'context' ? continuation.context : undefined;
        if (!retargeted || retargeted.target.episodeId !== input.episodeId) {
          return { status: 'unavailable', reason: 'scope-widened' };
        }
        context = retargeted;
      }
      if (input.expectedContextSha256 && input.expectedContextSha256 !== context.contextSha256)
        return {
          status: 'unavailable',
          reason: 'source-changed',
          detail: 'read-context-source-changed',
        };
      return { status: 'qualified', context };
    } catch (error) {
      return unavailable(error);
    }
  }
  async function resolve(input: ResolveInput): Promise<NativeReadContextResolution> {
    try {
      await ports.validateSource(input.operation, input.toolOccurrence);
      return await ports.transaction((tx) => resolveInTx(tx, input));
    } catch (error) {
      return unavailable(error);
    }
  }
  async function pending(
    sessionId: string,
    questionId: string,
  ): Promise<NativeReadContextQuestion> {
    return ports.transaction((tx) => {
      const maps = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
        ports.projectPath,
        sessionId,
      );
      if (maps.length !== 1) return fail('session-unavailable');
      const rows = tx.allSync<{ record: string }>(
        "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? AND json_extract(record,'$.data.questionId')=? LIMIT 2",
        Number(maps[0].conversation_id),
        READ_QUESTION_KIND,
        questionId,
      );
      const entry = rows.length === 1 ? JSON.parse(rows[0].record) : undefined;
      if (entry?.kind !== READ_QUESTION_KIND) return fail('question-unavailable');
      const stored = entry.data as Stored;
      const ref = {
        projectPath: ports.projectPath,
        sessionId,
        conversationId: maps[0].conversation_id,
        entryId: String(entry.id),
        questionId,
        sha256: nativeSourceHash(stored),
      };
      read(tx, ref);
      qualify(tx, stored, stored.occurrence, true);
      stored.contexts.forEach(assertOrdinalContext);
      return {
        ref,
        question: '本次查询和写作的阅读范围',
        choices: stored.choices,
        candidates: stored.candidates,
        ...(stored.ordinalDomains ? { ordinalDomains: stored.ordinalDomains } : {}),
      };
    });
  }
  return { publish, publishManual, resolveManual, answer, resolve, resolveInTx, pending };
}
