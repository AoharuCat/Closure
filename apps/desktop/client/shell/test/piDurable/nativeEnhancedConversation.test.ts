import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxThinking, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import {
  defineExtension,
  GenerationTask,
  hook,
  type Conversation,
  type ConversationId,
  type EntryId,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import type { PiNativeEnhancedGoalRef, PiNativeOperationRef } from '@closure/shared-contracts';
import { canonicalJsonHash } from '../../main/runtime/storeRuntimeCore';
import {
  createNativeEnhancedConversation,
  filterNativeEnhancedConversationContext,
  filterNativeEnhancedConversationHistory,
  type NativeEnhancedConversation,
  type NativeEnhancedConversationDependencies,
  type NativeEnhancedConversationScope,
  type NativeEnhancedConversationStaged,
  type NativeEnhancedConversationReceipt,
} from '../../main/runtime/piDurable/nativeEnhancedConversation';
import {
  installNativeEnhancedGoalSchema,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
  type NativeEnhancedGoalState,
} from '../../main/runtime/piDurable/nativeEnhancedGoalStore';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '../../main/runtime/piDurable/factory';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  NO_RETRY_NO_COMPACTION,
  rmBestEffort,
} from './piDurableFixture';

const dir = makeTempDir('native-enhanced-conversation-');
const context = BACKGROUND_CONTEXT;
const opened = new Set<Fixture>();
let serial = 0;
afterAll(() => rmBestEffort(dir));
afterEach(async () => {
  for (const fixture of opened) await fixture.close();
  vi.restoreAllMocks();
});

type Fixture = {
  runtime: ClosurePiDurableRuntime;
  helper: NativeEnhancedConversation;
  conversation: Conversation;
  operation: PiNativeOperationRef;
  ref: PiNativeEnhancedGoalRef;
  effects: number;
  pending: NativeEnhancedConversationScope[];
  answer(
    requestId?: string,
    text?: string,
    tools?: boolean,
  ): Promise<NativeEnhancedConversationStaged>;
  recordGoal(
    staged: NativeEnhancedConversationStaged,
    receipt: NativeEnhancedConversationReceipt,
    completed: boolean,
  ): Promise<void>;
  reopen(expectedDrainFailure?: Error): Promise<void>;
  close(): Promise<void>;
};
async function fixture(origin: 'singleton' | 'generic' = 'singleton'): Promise<Fixture> {
  const projectPath = join(dir, String(++serial)),
    dbPath = dbPathIn(dir, `conversation-${serial}.sqlite`);
  mkdirSync(projectPath);
  const models = makeFauxModels();
  let nowMs = Date.now();
  const runtimeOptions = {
    dbPath,
    projectPath,
    models: models.models,
    actor: 'conversation-owner',
    ownerId: 'test-owner-a',
    settings: NO_RETRY_NO_COMPACTION,
    context,
    now: () => nowMs,
    leaseDurationMs: 60_000,
  };
  let runtime = await openClosurePiDurableRuntime({ ...runtimeOptions, openMode: 'create' });
  const readTool: ToolRegistration = {
    name: 'read_note',
    description: 'Read this genuine original input row',
    parameters: obj({}),
    replay: 'safe',
    async execute() {
      f.effects++;
      const count = await runtime.adapter.transactionSyncQueued(
        (tx) =>
          tx.getSync<{ n: number }>(
            'SELECT COUNT(*) AS n FROM submissions WHERE conversation_id=?',
            Number(conversation.id),
          )!.n,
      );
      return { output: [{ type: 'text', text: `actual submissions ${count}` }] };
    },
  };
  let conversation = await runtime.harness.createConversation(
    {
      ownership: { kind: 'ownerless' },
      agent: { model: fauxModelRef(models.faux), tools: [readTool] },
    },
    context,
  );
  const operation = { projectPath, sessionId: `session-${serial}`, originalRequestId: 'normal' };
  const ref = { operation, goalKey: 'dialogue-answer' };
  runtime.authority.setAuthority({
    scope: 'conversation',
    scopeId: String(conversation.id),
    actor: 'conversation-owner',
    projectPath,
    permissions: ['*'],
    role: 'chat',
    model: fauxModelRef(models.faux),
    revisions: {
      'fixture.original-root': JSON.stringify(operation),
      'closure.turn-controls': JSON.stringify({ version: 1 }),
    },
  });
  await runtime.adapter.transactionSyncQueued((tx) =>
    tx.runSync(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session',?,?,1)",
      projectPath,
      operation.sessionId,
      String(conversation.id),
    ),
  );
  let helper: NativeEnhancedConversation;
  const f: Fixture = {
    runtime,
    helper: undefined!,
    conversation,
    operation,
    ref,
    effects: 0,
    pending: [],
    async answer(requestId = 'normal', text = 'private candidate', tools = false) {
      const response = fauxAssistantMessage([
        fauxThinking('private final thinking'),
        fauxText(text),
      ]);
      models.faux.setResponses(
        tools
          ? [
              fauxAssistantMessage(
                [
                  fauxThinking('private tool thinking'),
                  fauxText('private tool preface'),
                  fauxToolCall('read_note', {}, { id: 'real-read' }),
                ],
                { stopReason: 'toolUse' },
              ),
              response,
            ]
          : [response],
      );
      const submitted = await conversation.submit(
        { type: 'input', requestId, content: `author input ${requestId}` },
        context,
      );
      const result = await submitted.wait(context);
      if (result.status !== 'done') {
        const facts = await runtime.adapter.transactionSyncQueued((tx) => ({
          tasks: tx
            .allSync<{ record: string }>(
              'SELECT record FROM tasks WHERE conversation_id=? ORDER BY id',
              Number(conversation.id),
            )
            .map((row) => JSON.parse(row.record)),
          attempts: tx.allSync(
            'SELECT attempt_id,task_id,phase,status,denial_reason,outcome_json FROM closure_pi_attempts WHERE conversation_id=? ORDER BY rowid',
            String(conversation.id),
          ),
          boundaries: tx.allSync(
            'SELECT kind,action,reason FROM closure_pi_boundary WHERE conversation_id=?',
            String(conversation.id),
          ),
        }));
        throw new Error(
          `actual Pi answer did not complete: ${JSON.stringify({ result, providerCalls: models.faux.state.callCount, ...facts })}`,
        );
      }
      return helper.stage({ ref, operation: { ...operation, originalRequestId: requestId } });
    },
    async recordGoal(staged, receipt, completed) {
      await runtime.adapter.transactionSyncQueued((tx) => {
        const current = readNativeEnhancedGoalState(tx, ref);
        const state: NativeEnhancedGoalState = {
          ...(current?.state ?? {
            ref,
            family: 'chat',
            originalSha256: canonicalJsonHash(operation),
            effective: true,
            rejectedHashes: [],
            classificationReferences: [],
            normalAttempts: 1,
            solverAttempts: 0,
            continueActionIds: [],
          }),
          completed,
          stage: 'validating',
          candidate: {
            id: String(staged.answerEntryId),
            revision: (current?.state.candidate?.revision ?? 0) + 1,
            hash: staged.candidateSha256,
            data: staged.data,
          },
          publication: { status: 'confirmed', receipt },
        };
        writeNativeEnhancedGoalState(tx, state, current?.revision ?? 0, Date.now());
      });
    },
    async reopen(expectedDrainFailure) {
      helper.release();
      if (expectedDrainFailure) {
        const end = await runtime.harness.closed;
        expect(end).toMatchObject({ kind: 'failed', error: expectedDrainFailure });
        await expect(runtime.close()).rejects.toMatchObject({
          errors: expect.arrayContaining([expectedDrainFailure]),
        });
        // A failed native drain retains its real owner lease. The original
        // factory may take over only after that lease expires, never by clearing it.
        nowMs += runtimeOptions.leaseDurationMs + 1;
      } else await runtime.close();
      runtime = await openClosurePiDurableRuntime(runtimeOptions);
      conversation = (await runtime.harness.conversation(
        f.conversation.id as ConversationId,
        context,
      ))!;
      await install();
      f.runtime = runtime;
      f.conversation = conversation;
      f.helper = helper;
    },
    async close() {
      if (!opened.delete(f)) return;
      helper.release();
      await runtime.close();
    },
  };
  const dependencies = (): NativeEnhancedConversationDependencies => ({
    transactionSyncQueued: (read) => runtime.adapter.transactionSyncQueued(read),
    appendBeforeCommitHook: (hook) => runtime.adapter.appendBeforeCommitHook(hook),
    qualifyInTx(tx, actual) {
      const maps = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
        actual.projectPath,
        actual.sessionId,
      );
      if (maps.length !== 1) throw new Error('fixture-real-operation-unavailable');
      const conversationId = maps[0].conversation_id;
      const source = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        actual.originalRequestId,
      );
      if (!source) throw new Error('fixture-real-original-unavailable');
      const binding = JSON.parse(source.binding_json);
      const verdict = runtime.authority.adjudicateInTx(tx, 'conversation', conversationId, {
        actor: 'conversation-owner',
        expectedProjectPath: actual.projectPath,
        expectedInputRevision: binding.authority.inputRevision,
        permissions: binding.authority.permissions,
        expectedRole: binding.authority.role,
        expectedModel: binding.authority.model,
        expectedRevisions: binding.authority.revisions,
      });
      if (!verdict.ok) throw new Error(`fixture-real-authority-${verdict.code}`);
      return {
        conversationId,
        rootOperation: JSON.parse(
          binding.authority.revisions['fixture.original-root'],
        ) as PiNativeOperationRef,
      };
    },
    releasedCandidateInTx(tx, goal) {
      const state = readNativeEnhancedGoalState(tx, goal)?.state;
      return state?.completed === true && state.publication.status === 'confirmed'
        ? state.candidate?.hash
        : undefined;
    },
  });
  async function install() {
    await runtime.adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
    helper = await createNativeEnhancedConversation(dependencies());
    runtime.registry.install(
      defineExtension({
        name: 'fixture.native-conversation-read',
        tools: [readTool],
        hooks: [
          hook(GenerationTask, {
            async beforeRequest(_request, api, current) {
              const input = (
                await runtime.storage.scanSubmissions(
                  { conversationId: conversation.id },
                  100,
                  undefined,
                  current,
                )
              ).items.find((item) => item.type === 'input' && item.status === 'placed');
              if (!input || input.type !== 'input' || input.entry === undefined || !input.requestId)
                throw new Error('fixture-actual-input-unavailable');
              if (origin === 'generic') {
                const actual = runtime.authority.adjudicateMirror(
                  'conversation',
                  String(conversation.id),
                  { actor: 'conversation-owner', expectedProjectPath: projectPath },
                );
                if (!actual.ok) throw new Error(`fixture-generic-authority-${actual.code}`);
                await api.memo(
                  'closure.preparation-origin',
                  {
                    kind: 'generic',
                    version: 1,
                    conversationId: Number(conversation.id),
                    taskId: Number(api.taskId),
                    inputs: [Number(input.id)],
                    authority: JSON.parse(JSON.stringify(actual.binding)),
                  },
                  current,
                );
              } else {
                await api.memo(
                  'closure.preparation-origin',
                  {
                    version: 1,
                    conversationId: Number(conversation.id),
                    taskId: Number(api.taskId),
                    submissionId: Number(input.id),
                    requestId: input.requestId,
                    inputEntryId: Number(input.entry),
                  },
                  current,
                );
              }
              const scope = await runtime.adapter.transactionSyncQueued((tx) =>
                helper.admitInTx(tx, {
                  ref,
                  operation: { ...operation, originalRequestId: input.requestId! },
                }),
              );
              f.pending.push(scope);
            },
          }),
        ],
      }),
    );
  }
  await install();
  f.helper = helper!;
  opened.add(f);
  return f;
}
const publishInput = (f: Fixture, staged: NativeEnhancedConversationStaged) => ({
  ref: f.ref,
  data: staged.data,
  candidateSha256: staged.candidateSha256,
  message: staged.message,
});
const formalCount = (f: Fixture) =>
  f.runtime.adapter.transactionSyncQueued(
    (tx) =>
      tx.getSync<{ n: number }>(
        "SELECT COUNT(*) AS n FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.enhanced-answer'",
        Number(f.conversation.id),
      )!.n,
  );

describe('native enhanced conversation staging and genuine Pi publication', () => {
  it('keeps the real normal entries private, publishes one actual write, and filters by entry/contribution identity after reopen', async () => {
    const f = await fixture(),
      staged = await f.answer('normal', 'same bytes', true);
    expect(f.effects).toBe(1);
    expect(f.pending[0]).toMatchObject({ ref: f.ref, operation: f.operation, status: 'pending' });
    expect(f.pending[0].taskIds).toHaveLength(1);
    const visibility = await f.helper.readConversationVisibility(String(f.conversation.id));
    expect(visibility.scopes).toEqual([
      expect.objectContaining({
        ref: f.ref,
        status: 'confirmed',
        entryIds: expect.arrayContaining([staged.answerEntryId]),
      }),
    ]);
    expect(visibility.scopes[0].taskIds).toHaveLength(2);
    expect(visibility.privateEntries).toHaveLength(2);
    const before = await f.conversation.context(context);
    const published = await f.helper.publish(publishInput(f, staged), f.conversation, context);
    expect(published.status).toBe('confirmed');
    if (published.status !== 'confirmed') throw new Error('real publication missing');
    expect(await formalCount(f)).toBe(1);
    expect(await f.helper.publish(publishInput(f, staged), f.conversation, context)).toEqual(
      published,
    );
    expect(await formalCount(f)).toBe(1);
    const native = (await f.runtime.storage.entry(published.receipt.entryId as EntryId, context))
      ?.entry;
    expect(native?.kind).toBe('closure.enhanced-answer');
    expect(native?.data).toMatchObject({ candidateSha256: staged.candidateSha256, ref: f.ref });
    expect(native?.model).toEqual([staged.message]);
    expect(before.entries.some((entry) => Number(entry.id) === staged.answerEntryId)).toBe(true);
    // The genuine write effect is confirmed, but no goal decision has released it.
    await f.recordGoal(staged, published.receipt, false);
    const held = await f.helper.readConversationVisibility(String(f.conversation.id));
    expect(held.publications).toEqual([
      expect.objectContaining({ entryId: published.receipt.entryId, status: 'confirmed' }),
    ]);
    const heldView = await f.conversation.context(context);
    expect(
      filterNativeEnhancedConversationContext(heldView, held).messages.some(
        (message) =>
          message.role === 'assistant' && message.content.some((part) => part.type === 'text'),
      ),
    ).toBe(false);
    expect(
      filterNativeEnhancedConversationHistory(heldView.entries, held).some(
        (entry) => Number(entry.id) === published.receipt.entryId,
      ),
    ).toBe(false);
    await f.recordGoal(staged, published.receipt, true);
    await f.reopen();
    expect(
      await f.helper.readPublication({
        ref: f.ref,
        candidateSha256: staged.candidateSha256,
        receipt: published.receipt,
      }),
    ).toEqual(published);
    const coldVisibility = await f.helper.readConversationVisibility(String(f.conversation.id));
    expect(coldVisibility.publications[0].status).toBe('released');
    const coldView = await f.conversation.context(context);
    const filtered = filterNativeEnhancedConversationContext(coldView, coldVisibility);
    expect(
      filtered.messages.filter(
        (message) =>
          message.role === 'assistant' && message.content.some((part) => part.type === 'text'),
      ),
    ).toEqual([staged.message]);
    expect(JSON.stringify(filtered)).not.toContain('private final thinking');
    expect(JSON.stringify(filtered)).not.toContain('private tool thinking');
    expect(JSON.stringify(filtered)).not.toContain('private tool preface');
    expect(
      filtered.messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.some((part) => part.type === 'toolCall' && part.id === 'real-read'),
      ),
    ).toBe(true);
    expect(
      filtered.messages.some(
        (message) => message.role === 'toolResult' && message.toolCallId === 'real-read',
      ),
    ).toBe(true);
    const raw = filterNativeEnhancedConversationHistory(coldView.entries, coldVisibility);
    expect(raw.some((entry) => Number(entry.id) === staged.answerEntryId)).toBe(false);
    expect(raw.some((entry) => Number(entry.id) === published.receipt.entryId)).toBe(true);
    expect(JSON.stringify(raw)).not.toContain('private final thinking');
    expect(f.effects).toBe(1);
  });

  it('uses the latest receipt for a further real native revision and preserves the prior effect without replaying tools', async () => {
    const f = await fixture('generic'),
      first = await f.answer();
    const original = await f.helper.publish(publishInput(f, first), f.conversation, context);
    if (original.status !== 'confirmed') throw new Error('first publication missing');
    await f.recordGoal(first, original.receipt, false);
    expect(
      await f.helper.preparePublishedRevision({
        ref: f.ref,
        candidateSha256: first.candidateSha256,
        receipt: original.receipt,
      }),
    ).toBe(true);
    const second = await f.answer('revision', 'actual revised answer');
    await expect(
      f.helper.publish(publishInput(f, second), f.conversation, context),
    ).rejects.toThrow('previous-publication-mismatch');
    const revised = await f.helper.publish(
      { ...publishInput(f, second), previousReceipt: original.receipt },
      f.conversation,
      context,
    );
    expect(revised.status).toBe('confirmed');
    if (revised.status !== 'confirmed') throw new Error('revised publication missing');
    await f.recordGoal(second, revised.receipt, false);
    const pendingView = await f.conversation.context(context);
    const pendingVisibility = await f.helper.readConversationVisibility(String(f.conversation.id));
    expect(pendingVisibility.publications.map((item) => item.status)).toEqual([
      'confirmed',
      'confirmed',
    ]);
    expect(
      filterNativeEnhancedConversationContext(pendingView, pendingVisibility).messages.filter(
        (message) => message.role === 'assistant',
      ),
    ).toEqual([]);
    await f.recordGoal(second, revised.receipt, true);
    await f.reopen();
    const finalView = await f.conversation.context(context);
    const visibility = await f.helper.readConversationVisibility(String(f.conversation.id));
    expect(visibility.publications.map((item) => item.status)).toEqual(['confirmed', 'released']);
    expect(
      filterNativeEnhancedConversationContext(finalView, visibility).messages.filter(
        (message) => message.role === 'assistant',
      ),
    ).toEqual([second.message]);
    const history = filterNativeEnhancedConversationHistory(finalView.entries, visibility);
    expect(history.some((entry) => Number(entry.id) === original.receipt.entryId)).toBe(false);
    expect(history.some((entry) => Number(entry.id) === revised.receipt.entryId)).toBe(true);
    expect(await formalCount(f)).toBe(2);
    expect(
      await f.helper.readPublication({
        ref: f.ref,
        candidateSha256: first.candidateSha256,
        receipt: original.receipt,
      }),
    ).toEqual(original);
    expect(
      await f.helper.preparePublishedRevision({
        ref: f.ref,
        candidateSha256: first.candidateSha256,
        receipt: original.receipt,
      }),
    ).toBe(false);
    expect(f.effects).toBe(0);
  });

  it('leaves a rolled-back native write unknown and never submits it again, including after SQLite reopen', async () => {
    const f = await fixture(),
      staged = await f.answer();
    const fault = new Error('real write COMMIT failure');
    let commits = 0;
    f.runtime.adapter.setCommitPhaseFaultInjector(() => (++commits === 2 ? fault : undefined));
    const submitted = vi.spyOn(f.conversation, 'submit');
    const result = await f.helper.publish(publishInput(f, staged), f.conversation, context);
    f.runtime.adapter.setCommitPhaseFaultInjector(undefined);
    expect(result.status).toBe('unknown');
    if (result.status !== 'unknown') throw new Error('rolled-back publication cannot be confirmed');
    expect(result.cause instanceof AggregateError ? result.cause.errors : [result.cause]).toContain(
      fault,
    );
    expect(submitted).toHaveBeenCalledTimes(1);
    await f.runtime.harness.closed;
    await expect(
      f.helper.publish(publishInput(f, staged), f.conversation, context),
    ).rejects.toThrow('BetterSqliteAdapter is closed');
    expect(submitted).toHaveBeenCalledTimes(1);
    await f.reopen(fault);
    const coldSubmit = vi.spyOn(f.conversation, 'submit');
    expect((await f.helper.publish(publishInput(f, staged), f.conversation, context)).status).toBe(
      'unknown',
    );
    expect(coldSubmit).not.toHaveBeenCalled();
    expect(await formalCount(f)).toBe(0);
  });

  it('reconciles a lost COMMIT acknowledgement after reopen only from its atomic actual write marker', async () => {
    const f = await fixture(),
      staged = await f.answer();
    const fault = new Error('lost genuine COMMIT acknowledgement');
    let commits = 0;
    f.runtime.adapter.setCommitFaultInjector(() => (++commits === 2 ? fault : undefined));
    const result = await f.helper.publish(publishInput(f, staged), f.conversation, context);
    f.runtime.adapter.setCommitFaultInjector(undefined);
    if (result.status === 'unknown')
      expect(
        result.cause instanceof AggregateError ? result.cause.errors : [result.cause],
      ).toContain(fault);
    await f.reopen(fault);
    const calls = vi.spyOn(f.conversation, 'submit');
    const recovered = await f.helper.readPublication({
      ref: f.ref,
      candidateSha256: staged.candidateSha256,
    });
    expect(recovered.status).toBe('confirmed');
    expect(await formalCount(f)).toBe(1);
    if (result.status === 'confirmed') expect(recovered).toEqual(result);
    expect(await f.helper.publish(publishInput(f, staged), f.conversation, context)).toEqual(
      recovered,
    );
    expect(calls).not.toHaveBeenCalled();
  });

  it('never adopts a text-equal native entry whose publication marker is missing', async () => {
    const f = await fixture(),
      staged = await f.answer();
    expect((await f.helper.publish(publishInput(f, staged), f.conversation, context)).status).toBe(
      'confirmed',
    );
    f.helper.release();
    await f.runtime.adapter.transactionSyncQueued((tx) =>
      tx.runSync(
        "UPDATE closure_pi_enhanced_conversation_publications SET status='dispatching',receipt_json=NULL",
      ),
    );
    await f.reopen();
    const calls = vi.spyOn(f.conversation, 'submit');
    expect(
      (await f.helper.readPublication({ ref: f.ref, candidateSha256: staged.candidateSha256 }))
        .status,
    ).toBe('unknown');
    expect((await f.helper.publish(publishInput(f, staged), f.conversation, context)).status).toBe(
      'unknown',
    );
    expect(calls).not.toHaveBeenCalled();
    expect(await formalCount(f)).toBe(1);
    expect(
      (await f.helper.readPublication({ ref: f.ref, candidateSha256: staged.candidateSha256 }))
        .status,
    ).toBe('unknown');
    const visibility = await f.helper.readConversationVisibility(String(f.conversation.id));
    expect(visibility.publications[0].status).toBe('pending');
    const view = await f.conversation.context(context);
    expect(
      filterNativeEnhancedConversationHistory(view.entries, visibility).some(
        (entry) => entry.kind === 'closure.enhanced-answer',
      ),
    ).toBe(false);
  });

  it('rejects wrong candidate hashes, forged receipts, raw entry changes and cloned flat context identities', async () => {
    const f = await fixture(),
      staged = await f.answer();
    await expect(
      f.helper.publish(
        { ...publishInput(f, staged), candidateSha256: canonicalJsonHash({ content: 'other' }) },
        f.conversation,
        context,
      ),
    ).rejects.toThrow('candidate-message-mismatch');
    const visibility = await f.helper.readVisibility({ operation: f.operation });
    const view = await f.conversation.context(context);
    expect(() =>
      filterNativeEnhancedConversationContext(JSON.parse(JSON.stringify(view)), visibility),
    ).toThrow('private-contribution-replaced');
    const changed = view.entries.map((entry) =>
      Number(entry.id) === staged.answerEntryId ? { ...entry, data: { forged: true } } : entry,
    );
    expect(() => filterNativeEnhancedConversationHistory(changed, visibility)).toThrow(
      'private-entry-mismatch',
    );
    const published = await f.helper.publish(publishInput(f, staged), f.conversation, context);
    if (published.status !== 'confirmed') throw new Error('real publication missing');
    await expect(
      f.helper.readPublication({
        ref: f.ref,
        candidateSha256: staged.candidateSha256,
        receipt: { ...published.receipt, entryId: staged.answerEntryId },
      }),
    ).rejects.toThrow('receipt-mismatch');
    expect(await formalCount(f)).toBe(1);
  });
});
