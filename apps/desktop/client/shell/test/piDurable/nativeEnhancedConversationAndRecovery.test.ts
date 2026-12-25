// Consolidated M2b (nativeEnhancedConversation, nativeEnhancedInitialNormalRefusal,
// nativeEnhancedNoEvaluatorAndDirect, nativeEnhancedRecovery): zero mocks; uses SQLite & tmpdir.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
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
import type { EnhancedScope } from '@closure/desktop-agent';
import {
  enhancedGenerationConfigSchema,
  type Json,
  type NativeReadContext,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRef,
  type PiNativeEnhancedGoalRunInput,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import {
  createEnhancedGenerationEngine,
  type EnhancedCandidate,
  type EnhancedRequirementIR,
} from '../../../../agent/src/runtime/enhancedGeneration';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  createNativeEnhancedConversation,
  filterNativeEnhancedConversationContext,
  filterNativeEnhancedConversationHistory,
  type NativeEnhancedConversation,
  type NativeEnhancedConversationDependencies,
  type NativeEnhancedConversationReceipt,
  type NativeEnhancedConversationScope,
  type NativeEnhancedConversationStaged,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { captureNativeEnhancedGeneration } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import {
  runNativeEnhancedGoal,
  type NativeEnhancedGoalHost,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoal';
import {
  installNativeEnhancedGoalSchema,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
  type NativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  nativeEnhancedValidator,
  prepareNativeEnhancedProgram,
  type NativeEnhancedDecide,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedRequirements';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';
import { nativeEnhancedBudgetFailureDimension } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import {
  emptyBudgetUsage,
  multiUnitAdmissionRefusal,
} from '@closure/pi-runtime-host/runtime/piDurable/multiUnitBudget';
import { NativeResearchManifestCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  NO_RETRY_NO_COMPACTION,
  rmBestEffort,
} from './piDurableFixture';

describe('nativeEnhancedConversation', () => {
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
                if (
                  !input ||
                  input.type !== 'input' ||
                  input.entry === undefined ||
                  !input.requestId
                )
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
      const pendingVisibility = await f.helper.readConversationVisibility(
        String(f.conversation.id),
      );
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
      if (result.status !== 'unknown')
        throw new Error('rolled-back publication cannot be confirmed');
      expect(
        result.cause instanceof AggregateError ? result.cause.errors : [result.cause],
      ).toContain(fault);
      expect(submitted).toHaveBeenCalledTimes(1);
      await f.runtime.harness.closed;
      await expect(
        f.helper.publish(publishInput(f, staged), f.conversation, context),
      ).rejects.toThrow('BetterSqliteAdapter is closed');
      expect(submitted).toHaveBeenCalledTimes(1);
      await f.reopen(fault);
      const coldSubmit = vi.spyOn(f.conversation, 'submit');
      expect(
        (await f.helper.publish(publishInput(f, staged), f.conversation, context)).status,
      ).toBe('unknown');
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
      expect(
        (await f.helper.publish(publishInput(f, staged), f.conversation, context)).status,
      ).toBe('confirmed');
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
      expect(
        (await f.helper.publish(publishInput(f, staged), f.conversation, context)).status,
      ).toBe('unknown');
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
});

describe('nativeEnhancedInitialNormalRefusal', () => {
  function createScope(): EnhancedScope {
    const controller = new AbortController();
    return {
      operationId: 'op-initial-refusal',
      requestId: 'req-initial-refusal',
      signal: controller.signal,
    } as EnhancedScope;
  }

  function createInput(): PiNativeEnhancedGoalRunInput {
    return {
      ref: {
        operation: {
          projectPath: 'C:/tmp/test-project',
          sessionId: 'sess-tvd-refusal',
          originalRequestId: 'req-tvd-refusal',
        },
        goalKey: 'goal-tvd-refusal',
      },
      family: 'write',
      role: 'chapter-writer',
      fields: [{ name: 'draft', type: 'string' }],
      materials: [],
      abort: new AbortController().signal,
      validateSource: () => undefined,
    };
  }

  function createHostHarness(options?: { failSaveOnPaused?: boolean }) {
    let stored: { revision: number; state: NativeEnhancedGoalState } | undefined;
    const savedStages: string[] = [];

    const host: NativeEnhancedGoalHost = {
      capture: {
        version: 1,
        config: {
          manualEnabled: true,
          executionMode: 'tvd',
          safetyRefusalFallback: true,
          directModels: [],
          taggedRetry: {
            enabled: true,
            models: [{ keyId: 'k-tagged', modelId: 'tagged-model-1' }],
          },
          tvdModel: {
            mode: 'specific',
            model: { keyId: 'k-tvd', modelId: 'tvd-model-1' },
            models: [],
          },
        },
        evaluator: { keyId: 'k-eval', modelId: 'eval-model-1' },
      } as unknown as NativeEnhancedGoalHost['capture'],
      scope: createScope(),
      sources: [{ kind: 'requirements', id: 'src-1', revision: '1', text: 'Write scene cleanly' }],
      forceEffective: true,
      async read() {
        return stored
          ? { revision: stored.revision, state: structuredClone(stored.state) }
          : undefined;
      },
      async save(state, revision) {
        savedStages.push(state.stage);
        if (options?.failSaveOnPaused && state.stage === 'resource-paused') {
          throw new Error('sqlite-busy-on-catch-save');
        }
        stored = { revision: revision + 1, state: structuredClone(state) };
        return stored.revision;
      },
      async assertCurrent() {},
      async decide() {
        return {
          answers: [{ id: 'goal', type: 'choice', value: 'completed' }],
        } as Awaited<ReturnType<NativeEnhancedGoalHost['decide']>>;
      },
      async propose() {
        return { content: '{}' };
      },
      async solve() {},
      async classify() {
        return { effective: true, pending: false, references: [] };
      },
      isSafetyRefusal(cause) {
        return cause instanceof Error && /PROHIBITED_CONTENT|content_filter/i.test(cause.message);
      },
      stopReason(cause) {
        return {
          kind: 'runtime-error',
          detail: cause instanceof Error ? cause.message : String(cause),
        } as unknown as ReturnType<NativeEnhancedGoalHost['stopReason']>;
      },
    };

    return { host, savedStages };
  }

  describe('nativeEnhancedGoal TVD initial normal refusal & catch save safety', () => {
    it('catches primary-model safety refusal during shouldTryInitialNormal and falls through to taggedRetry instead of pausing', async () => {
      const { host } = createHostHarness();
      const calls: string[] = [];

      const consumer: PiNativeEnhancedGoalConsumer = {
        async normal(req) {
          calls.push(req.strategy);
          if (req.strategy === 'normal') {
            throw new Error('HTTP 400 PROHIBITED_CONTENT');
          }
          return {
            kind: 'candidate',
            data: { draft: 'Recovered by tagged retry model' } as Record<string, Json>,
          };
        },
        async executeTool() {
          return { output: '{}', isError: false };
        },
        async publish({ data }) {
          return { published: true, len: String(data.draft ?? '').length };
        },
        async validatePublished() {
          return true;
        },
      };

      const res = await runNativeEnhancedGoal(createInput(), consumer, host);

      expect(calls).toEqual(['normal', 'tagged']);
      expect(res.view.completed).toBe(true);
      expect(res.view.stage).not.toBe('resource-paused');
      expect(res.data).toEqual({ draft: 'Recovered by tagged retry model' });
    });

    it('preserves original root-cause error when catch-block save() throws a secondary storage error', async () => {
      const { host } = createHostHarness({ failSaveOnPaused: true });
      const originalError = new Error('primary-upstream-timeout-504');
      const consumer: PiNativeEnhancedGoalConsumer = {
        async normal() {
          throw originalError;
        },
        async executeTool() {
          return { output: '{}', isError: false };
        },
        async publish() {
          return {};
        },
        async validatePublished() {
          return true;
        },
      };

      await expect(runNativeEnhancedGoal(createInput(), consumer, host)).rejects.toThrow(
        'primary-upstream-timeout-504',
      );
    });
  });
});

describe('nativeEnhancedNoEvaluatorAndDirect', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'native-enhanced-no-eval-'));
  afterAll(() => rmBestEffort(root));

  let seq = 0;

  function makeGoalInput(
    id: string,
    overrides?: Partial<PiNativeEnhancedGoalRunInput>,
  ): PiNativeEnhancedGoalRunInput {
    return {
      ref: {
        operation: { projectPath: root, sessionId: id, originalRequestId: `req-${id}` },
        goalKey: id,
      },
      family: 'write',
      role: 'writer-draft',
      fields: [
        { name: 'title', type: 'string' },
        { name: 'content', type: 'string' },
      ],
      materials: [],
      abort: new AbortController().signal,
      validateSource: async () => {},
      ...overrides,
    };
  }

  describe('P0-4 Link 1 & 2 & 3: evaluator-less TVD, safetyRefusal fallback, forceDirect', () => {
    it('captureNativeEnhancedGeneration arms tvd without evaluator when direct/tvd models exist', () => {
      const config = enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tvd',
        directModel: { keyId: 'uncensored', modelId: 'direct-1' },
        tvdModel: { mode: 'specific', model: { keyId: 'uncensored', modelId: 'tvd-1' } },
        safetyRefusalFallback: true,
        r18TagDirectTrigger: true,
      });
      const captured = captureNativeEnhancedGeneration({
        enhancedGeneration: config,
        keys: [
          {
            id: 'uncensored',
            name: 'Uncensored',
            protocol: 'openai-compatible',
            apiKey: 'k',
            providerTag: 'unmoderated',
            models: [
              { id: 'direct-1', alias: 'direct-1', capability: 'text', enabled: true },
              { id: 'tvd-1', alias: 'tvd-1', capability: 'text', enabled: true },
            ],
          },
        ],
      });
      expect(captured).toBeDefined();
      expect(captured?.evaluator).toBeUndefined();
      expect(captured?.generators).toHaveLength(2);
    });

    it('runNativeEnhancedGoal auto-degrades to tagged-direct without entering blind TVD when evaluator is unconfigured (0 decide, 0 solve calls)', async () => {
      const id = `no-eval-tvd-${++seq}`;
      const goal = makeGoalInput(id);
      const adapter = BetterSqliteAdapter.open(path.join(root, `${id}.sqlite`));
      await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);

      const capture = {
        version: 1 as const,
        generators: [],
        config: enhancedGenerationConfigSchema.parse({
          manualEnabled: true,
          executionMode: 'tvd',
          tvdModel: { mode: 'specific', model: { keyId: 'uncensored', modelId: 'tvd-1' } },
        }),
      };
      const decide = vi.fn(async () => {
        throw new Error('must not call LLM decide when evaluator is unconfigured');
      });
      const propose = vi.fn(async () => {
        throw new Error('must not call LLM propose when evaluator is unconfigured');
      });
      const solve = vi.fn(async () => {
        throw new Error('must not enter blind TVD solve when evaluator is unconfigured');
      });
      let published = 0;
      const host: NativeEnhancedGoalHost = {
        capture,
        sources: [
          {
            id: 'original-native-input',
            revision: 'rev-1',
            kind: 'requirements',
            text: 'Write chapter 1.',
          },
        ],
        scope: { operationId: 'op-1', requestId: id, signal: goal.abort },
        read: () =>
          adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
        save: (state, expected) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
          ),
        assertCurrent: async () => {},
        decide,
        propose,
        solve,
        directAdmission: async () => 'eligible',
        classify: async () => ({ effective: true, pending: false, references: [] }),
        stopReason: (cause) => ({
          kind: 'host-fault',
          step: cause instanceof Error ? cause.message : String(cause),
        }),
      };
      const strategies: string[] = [];
      const consumer: PiNativeEnhancedGoalConsumer = {
        normal: vi.fn(async (req) => {
          strategies.push(req.strategy);
          return {
            kind: 'candidate' as const,
            data: { title: '第一章', content: '无外部裁判自动降级直出正文。' },
          };
        }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => {
          published += 1;
          return { metadata: { applied: true } };
        },
        validatePublished: async () => published === 1,
      };

      try {
        const result = await runNativeEnhancedGoal(goal, consumer, host);
        expect(result.view.completed).toBe(true);
        expect(result.view.publication).toBe('confirmed');
        expect(strategies).toEqual(['tagged']);
        expect(decide).not.toHaveBeenCalled();
        expect(propose).not.toHaveBeenCalled();
        expect(solve).not.toHaveBeenCalled();
        expect(published).toBe(1);
      } finally {
        await adapter.close();
      }
    });

    it('safetyRefusalFallback switches to direct uncensored model when normal returns { kind: failed, safetyRefusal: true } (never stalls in resource-paused)', async () => {
      const id = `safety-fallback-${++seq}`;
      const goal = makeGoalInput(id);
      const adapter = BetterSqliteAdapter.open(path.join(root, `${id}.sqlite`));
      await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);

      const capture = {
        version: 1 as const,
        generators: [],
        config: enhancedGenerationConfigSchema.parse({
          manualEnabled: false,
          executionMode: 'tvd',
          safetyRefusalFallback: true,
          directModel: { keyId: 'uncensored', modelId: 'direct-1' },
        }),
      };
      let published = 0;
      const strategies: Array<{ strategy: string; hasAttempt: boolean }> = [];
      const host: NativeEnhancedGoalHost = {
        capture,
        sources: [
          {
            id: 'original-native-input',
            revision: 'rev-1',
            kind: 'requirements',
            text: 'Write scene.',
          },
        ],
        scope: { operationId: 'op-2', requestId: id, signal: goal.abort },
        read: () =>
          adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
        save: (state, expected) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
          ),
        assertCurrent: async () => {},
        decide: vi.fn(async () => {
          throw new Error('native-enhanced-evaluator-unconfigured');
        }),
        propose: vi.fn(async () => ({ content: '' })),
        solve: vi.fn(async () => {}),
        classify: async () => ({ effective: false, pending: false, references: [] }),
        isSafetyRefusal: (cause) =>
          typeof cause === 'object' &&
          cause !== null &&
          (cause as { safetyRefusal?: unknown }).safetyRefusal === true,
        directAdmission: async () => 'eligible',
        stopReason: (cause) => ({
          kind: 'host-fault',
          step: cause instanceof Error ? cause.message : String(cause),
        }),
      };
      const consumer: PiNativeEnhancedGoalConsumer = {
        normal: vi.fn(async (req) => {
          strategies.push({ strategy: req.strategy, hasAttempt: Boolean(req.attempt) });
          if (req.strategy === 'normal') return { kind: 'failed' as const, safetyRefusal: true };
          return {
            kind: 'candidate' as const,
            data: { title: '第一章', content: '备选直连模型输出' },
          };
        }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => {
          published += 1;
          return { metadata: { applied: true } };
        },
        validatePublished: async () => published === 1,
      };

      try {
        const result = await runNativeEnhancedGoal(goal, consumer, host);
        expect(result.view.completed).toBe(true);
        expect(result.view.stage).not.toBe('resource-paused');
        expect(strategies).toEqual([
          { strategy: 'normal', hasAttempt: false },
          { strategy: 'tagged', hasAttempt: true },
        ]);
        expect(published).toBe(1);
      } finally {
        await adapter.close();
      }
    });

    it('forceDirect routes directly to directModel without running normal trial first', async () => {
      const id = `force-direct-${++seq}`;
      const goal = makeGoalInput(id, { forceDirect: true });
      const adapter = BetterSqliteAdapter.open(path.join(root, `${id}.sqlite`));
      await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);

      const capture = {
        version: 1 as const,
        generators: [],
        config: enhancedGenerationConfigSchema.parse({
          manualEnabled: false,
          executionMode: 'tvd',
          r18TagDirectTrigger: true,
          directModel: { keyId: 'uncensored', modelId: 'direct-1' },
        }),
      };
      const strategies: string[] = [];
      let published = 0;
      const host: NativeEnhancedGoalHost = {
        capture,
        sources: [
          {
            id: 'original-native-input',
            revision: 'rev-1',
            kind: 'requirements',
            text: 'Write R18 chapter.',
          },
        ],
        scope: { operationId: 'op-3', requestId: id, signal: goal.abort },
        read: () =>
          adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
        save: (state, expected) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
          ),
        assertCurrent: async () => {},
        decide: vi.fn(async () => {
          throw new Error('must not decide');
        }),
        propose: vi.fn(async () => ({ content: '' })),
        solve: vi.fn(async () => {}),
        classify: async () => ({ effective: true, pending: false, references: [] }),
        directAdmission: async () => 'eligible',
        stopReason: () => ({ kind: 'host-fault', step: 'unexpected' }),
      };
      const consumer: PiNativeEnhancedGoalConsumer = {
        normal: vi.fn(async (req) => {
          strategies.push(req.strategy);
          return { kind: 'candidate' as const, data: { title: 'R18章', content: '直连正文' } };
        }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => {
          published += 1;
          return { metadata: { applied: true } };
        },
        validatePublished: async () => published === 1,
      };

      try {
        const result = await runNativeEnhancedGoal(goal, consumer, host);
        expect(result.view.completed).toBe(true);
        expect(strategies).toEqual(['tagged']);
        expect(published).toBe(1);
      } finally {
        await adapter.close();
      }
    });
  });

  describe('NativeResearchManifestCapture archive source detoxification', () => {
    it('chapter-bounded safe reads pass isUnqualifiedSourceCall, while whole-book-author-plan refuses', () => {
      const proj = path.join(root, 'manifest-proj');
      mkdirSync(proj, { recursive: true });
      writeFileSync(
        path.join(proj, 'project.yaml'),
        'meta:\n  id: p1\n  name: test\n  type: novel\n',
      );
      const boundedCtx = {
        projectPath: proj,
        episodeId: 'ep-1',
        h: { kind: 'chapter-bounded' },
        pov: 'author',
        binding: { projectPath: proj, contextSha256: 'abc', sessionId: 's1' },
      } as unknown as NativeReadContext;
      const bookend = {
        original: { projectPath: proj, sessionId: 's1', originalRequestId: 'r1' },
        revisions: {},
        assertCurrent: () => {},
      } as unknown as ConstructorParameters<typeof NativeResearchManifestCapture>[0];

      const bounded = new NativeResearchManifestCapture(bookend, boundedCtx, () => {});
      expect(bounded.isUnqualifiedSourceCall('chapter_read', { chapterId: 'c1' })).toBe(false);
      expect(
        bounded.isUnqualifiedSourceCall('scene_graph_read', {
          chapterTimeHorizon: true,
          timeQuery: 'ep-1',
        }),
      ).toBe(false);
      expect(bounded.isUnqualifiedSourceCall('query_world_state', { subjectId: 'hero' })).toBe(
        false,
      );
      expect(bounded.isUnqualifiedSourceCall('emotion_curve_read', {})).toBe(false);
      expect(bounded.isUnqualifiedSourceCall('scene_graph_read', { authorPlans: true })).toBe(true);

      const wholeBookCtx = {
        ...boundedCtx,
        h: { kind: 'whole-book-author-plan' },
      } as unknown as NativeReadContext;
      const wholeBook = new NativeResearchManifestCapture(bookend, wholeBookCtx, () => {});
      expect(wholeBook.isUnqualifiedSourceCall('chapter_read', { chapterId: 'c1' })).toBe(true);
    });
  });
});

describe('nativeEnhancedRecovery', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'native-enhanced-recovery-'));
  afterAll(() => rmBestEffort(root));
  let ordinal = 0;
  const selection = {
    modelRef: { keyId: 'judge', modelId: 'gemini-decision-1' },
    connection: {
      backend: 'google-decisions' as const,
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
    },
  };
  const capture = {
    version: 1 as const,
    generators: [],
    evaluator: selection,
    config: enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tvd',
      evaluator: selection.modelRef,
    }),
  };
  const sources = [
    {
      id: 'original-native-input',
      revision: 'original-revision',
      kind: 'requirements' as const,
      text: 'Save the complete body saved edit.',
    },
  ];
  const fields = [{ name: 'content', type: 'string' as const }];
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const decide: NativeEnhancedDecide = async (request) => ({
    ...request,
    model: selection.modelRef,
    backend: selection.connection.backend,
    answers: request.questions.map((question) => ({
      id: question.id,
      type: 'choice' as const,
      value: question.id === 'fidelity' ? 'faithful' : 'completed',
    })),
  });
  const input = (id: string): PiNativeEnhancedGoalRunInput => ({
    ref: {
      operation: { projectPath: root, sessionId: id, originalRequestId: 'original' },
      goalKey: id,
    },
    family: 'chat',
    role: 'draft',
    fields,
    materials: [],
    abort: new AbortController().signal,
    validateSource: async () => {},
  });

  describe('native enhanced recovery across persisted step boundaries', () => {
    it('retains an active TVD checkpoint across cooperative batches without requiring Continue', async () => {
      const goal = input(`cooperative-${++ordinal}`),
        adapter = BetterSqliteAdapter.open(path.join(root, `${ordinal}.sqlite`));
      await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
      let solves = 0,
        published = 0;
      const propose = vi.fn(async (prompt: string) => {
        const supplied = JSON.parse(prompt),
          anchor = {
            id: supplied.sources[0].id,
            revision: supplied.sources[0].revision,
            hash: supplied.sources[0].hash,
            locator: `utf16:0:${sources[0]!.text.length}`,
          };
        return {
          content: JSON.stringify({
            version: 'closure-requirements/1',
            revision: 'cooperative-ir',
            sources: supplied.sources.map(
              ({ id, revision, hash }: { id: string; revision: string; hash: string }) => ({
                id,
                revision,
                hash,
              }),
            ),
            requirements: [{ id: 'body', interpretation: 'structured', anchors: [anchor] }],
            fields,
            assertions: [
              {
                id: 'body',
                requirementIds: ['body'],
                anchors: [anchor],
                predicate: { kind: 'equals', path: ['content'], value: 'saved edit' },
              },
            ],
            expression: { op: 'assertion', id: 'body' },
            materials: [],
          }),
        };
      });
      const normal = vi.fn(async () => ({ kind: 'failed' as const }));
      const host: NativeEnhancedGoalHost = {
        capture,
        sources,
        scope: {
          operationId: 'original-operation',
          requestId: goal.ref.goalKey,
          signal: goal.abort,
        },
        read: () =>
          adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
        save: (state, expected) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
          ),
        assertCurrent: async () => {},
        decide,
        propose,
        solve: async (workspace) => {
          const current = await workspace.executeTool('tvd_read_data', {});
          if (!current.ok) throw new Error(current.code);
          const rev = (current.value as { revision: number }).revision;
          const edit = await workspace.executeTool('tvd_write_data', {
            expectedRevision: rev,
            data: { content: ++solves === 12 ? 'saved edit' : `progressive-draft-${solves}` },
          });
          if (!edit.ok) throw new Error(edit.code);
        },
        classify: async () => ({ effective: true, pending: false, references: [] }),
        stopReason: () => ({ kind: 'host-fault', step: 'unexpected-cooperative-failure' }),
      };
      const consumer: PiNativeEnhancedGoalConsumer = {
        normal,
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => {
          published++;
          return { delivered: true };
        },
        validatePublished: async () => published === 1,
      };
      try {
        const first = await runNativeEnhancedGoal(goal, consumer, host);
        expect(first.view).toMatchObject({ completed: false, stage: 'tvd', canContinue: false });
        expect((await host.read())!.state).toMatchObject({
          cooperativeYield: true,
          continueActionIds: [],
        });
        expect((await host.read())!.state.processingReason).toBeUndefined();
        const second = await runNativeEnhancedGoal(goal, consumer, host);
        expect(second.view).toMatchObject({ completed: true, publication: 'confirmed' });
        expect(solves).toBe(12);
        expect(published).toBe(1);
        expect(normal).toHaveBeenCalledTimes(0);
        expect(propose).toHaveBeenCalledTimes(1);
        expect((await host.read())!.state.continueActionIds).toEqual([]);
      } finally {
        await adapter.close();
      }
    });

    it('reopens a genuine workspace edit from SQLite and revalidates the same candidate before publishing', async () => {
      const goal = input(`cold-${++ordinal}`),
        database = path.join(root, `${ordinal}.sqlite`),
        output = path.join(root, `${ordinal}.txt`);
      const originalSha256 = nativeDecisionIdentity({
        sources,
        fields,
        role: goal.role,
        family: goal.family,
        capture,
      });
      let adapter = BetterSqliteAdapter.open(database);
      await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
      let revision = 0;
      const save = async (state: NativeEnhancedGoalState) => {
        revision = await adapter.transactionSyncQueued((tx) =>
          writeNativeEnhancedGoalState(tx, state, revision, Date.now()),
        );
      };
      const program = await prepareNativeEnhancedProgram({
        goalId: goal.ref.goalKey,
        sources,
        fields,
        assertCurrent: async () => {},
        decide,
        propose: async (prompt) => {
          const supplied = JSON.parse(prompt),
            anchor = { ...supplied.sources[0], locator: `utf16:0:${sources[0]!.text.length}` };
          delete anchor.kind;
          delete anchor.text;
          const ir: EnhancedRequirementIR = {
            version: 'closure-requirements/1',
            revision: 'original-ir',
            sources: supplied.sources.map(
              ({ id, revision, hash }: { id: string; revision: string; hash: string }) => ({
                id,
                revision,
                hash,
              }),
            ),
            requirements: [{ id: 'body', interpretation: 'structured', anchors: [anchor] }],
            fields,
            assertions: [
              {
                id: 'body',
                requirementIds: ['body'],
                anchors: [anchor],
                predicate: { kind: 'equals', path: ['content'], value: 'saved edit' },
              },
            ],
            expression: { op: 'assertion', id: 'body' },
            materials: [],
          };
          return JSON.stringify(ir);
        },
      });
      const validator = nativeEnhancedValidator({
        program,
        originalSources: sources,
        qualificationRef: nativeDecisionIdentity(selection),
        decide,
        assertCurrent: async () => {},
      });
      const scope = {
        operationId: 'same-native-operation',
        requestId: goal.ref.goalKey,
        signal: goal.abort,
      };
      const { abort: _abort, validateSource: _validate, ...descriptor } = goal;
      const state: NativeEnhancedGoalState = {
        ref: goal.ref,
        family: goal.family,
        originalSha256,
        completed: false,
        stage: 'tvd',
        effective: true,
        rejectedHashes: [],
        classificationReferences: [],
        normalAttempts: 1,
        initialNormalComplete: true,
        nextTaggedIndex: 0,
        solverAttempts: 1,
        continueActionIds: [],
        publication: { status: 'pending' },
        requirements: program.ir,
        fidelity: program.fidelity,
        input: descriptor,
      };
      let edited: EnhancedCandidate | undefined;
      const engine = createEnhancedGenerationEngine<Json>({
        scope,
        validator,
        host: {
          gate: async () => ({ allowed: true }),
          normal: async () => ({ kind: 'failed' }),
          solve: async (workspace) => {
            const edit = await workspace.executeTool('tvd_write_data', {
              expectedRevision: 0,
              data: { content: 'saved edit' },
            });
            if (!edit.ok) throw new Error(edit.code);
            edited = edit.value as EnhancedCandidate;
            state.pendingTvdData = edited;
            await save(state);
            throw new Error('process-boundary-after-durable-edit');
          },
          readMaterial: async () => {
            throw new Error('no material');
          },
          publish: async () => {
            throw new Error('old process cannot publish');
          },
        },
      });
      await engine.advance();
      await engine.advance();
      state.engine = engine.checkpoint();
      await save(state);
      await engine.advance();
      expect(edited?.data).toEqual({ content: 'saved edit' });
      await adapter.close();
      adapter = BetterSqliteAdapter.open(database);
      try {
        const saved = await adapter.transactionSyncQueued((tx) =>
          readNativeEnhancedGoalState(tx, goal.ref),
        );
        expect(saved!.state.pendingTvdData).toEqual(edited);
        expect(saved!.state.engine!.phase).toBe('solver');
        const judged: unknown[] = [];
        const freshHost: NativeEnhancedGoalHost = {
          capture,
          scope,
          sources,
          read: () =>
            adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
          save: (next, expected) =>
            adapter.transactionSyncQueued((tx) =>
              writeNativeEnhancedGoalState(tx, next, expected, Date.now()),
            ),
          assertCurrent: async () => {},
          decide: async (request) => {
            judged.push(request);
            return decide(request);
          },
          propose: async () => {
            throw new Error('must not recompile');
          },
          solve: async () => {
            throw new Error('must not replace the saved edit');
          },
          classify: async () => ({ effective: true, pending: false, references: [] }),
          stopReason: () => ({ kind: 'host-fault', step: 'unexpected-recovery-failure' }),
        };
        const normal = vi.fn(async () => {
          throw new Error('must not rerun normal');
        });
        const consumer: PiNativeEnhancedGoalConsumer = {
          normal,
          executeTool: async () => {
            throw new Error('no external tool');
          },
          publish: async ({ data, candidateSha256 }) => {
            expect(candidateSha256).toBe(edited!.hash);
            writeFileSync(output, String(data.content));
            return { path: output, sha256: sha(readFileSync(output, 'utf8')) };
          },
          validatePublished: async ({ data, receipt }) =>
            readFileSync(output, 'utf8') === data.content &&
            (receipt as { sha256: string }).sha256 === sha(String(data.content)),
        };
        const result = await runNativeEnhancedGoal(goal, consumer, freshHost);
        expect(result.view).toMatchObject({ completed: true, publication: 'confirmed' });
        expect(result.data).toEqual(edited!.data);
        expect(normal).not.toHaveBeenCalled();
        expect(judged).toHaveLength(2);
        const final = await freshHost.read();
        expect(final!.state.candidate).toEqual(edited);
        expect(final!.state.pendingTvdData).toBeUndefined();
      } finally {
        await adapter.close();
      }
    });

    it('releases a complete non-triggering normal candidate without buying goal judgments', async () => {
      const goal = input(`ordinary-${++ordinal}`),
        database = path.join(root, `${ordinal}.sqlite`),
        adapter = BetterSqliteAdapter.open(database);
      await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
      const ordinaryCapture = {
        ...capture,
        config: enhancedGenerationConfigSchema.parse({
          manualEnabled: false,
          sexAuto: { enabled: true, threshold: 'S4' },
          classifier: selection.modelRef,
          evaluator: selection.modelRef,
        }),
        classifier: selection,
      };
      const paid = vi.fn(decide),
        normal = vi.fn(async () => ({
          kind: 'candidate' as const,
          data: { content: 'ordinary accepted output' },
        }));
      const published: Json[] = [];
      const host: NativeEnhancedGoalHost = {
        capture: ordinaryCapture,
        sources,
        scope: {
          operationId: 'original-operation',
          requestId: goal.ref.goalKey,
          signal: goal.abort,
        },
        read: () =>
          adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
        save: (state, expected) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
          ),
        assertCurrent: async () => {},
        decide: paid,
        propose: async () => {
          throw new Error('not effective');
        },
        solve: async () => {
          throw new Error('not effective');
        },
        classify: async () => ({ effective: false, pending: false, references: [] }),
        stopReason: () => ({ kind: 'host-fault', step: 'unexpected-normal-failure' }),
      };
      try {
        const result = await runNativeEnhancedGoal(
          goal,
          {
            normal,
            executeTool: async () => {
              throw new Error('unused');
            },
            publish: async ({ data }) => {
              published.push(data);
              return { delivered: true };
            },
            validatePublished: async ({ data, receipt }) =>
              published[0] === data && (receipt as { delivered: boolean }).delivered,
          },
          host,
        );
        expect(result.view).toMatchObject({ completed: true, publication: 'confirmed' });
        expect(paid).not.toHaveBeenCalled();
        expect(normal).toHaveBeenCalledTimes(1);
      } finally {
        await adapter.close();
      }
    });
  });

  describe('actual native budget refusal dimensions', () => {
    it.each([
      { tokens: 0 },
      { billableRequests: 0 },
      { decisions: 0 },
      { moneyMicros: { USD: 0 } },
    ])('retains the actual configured dimension: %j', (limits) => {
      const upperBounds = { tokens: 1, billableRequests: 1, decisions: 1, moneyMicros: { USD: 1 } };
      const refusal = multiUnitAdmissionRefusal(
        { version: 1, rootOperationId: 'root', operationId: 'op', cancelGeneration: 0, limits },
        emptyBudgetUsage(),
        { version: 1, upperBounds, provenance: 'fixture' },
      );
      const expected = limits.moneyMicros ? 'money:USD' : Object.keys(limits)[0];
      expect(nativeEnhancedBudgetFailureDimension(refusal!)).toBe(expected);
    });

    it('interprets the legacy domain as token accounting, never as a dimension', () => {
      expect(
        nativeEnhancedBudgetFailureDimension(
          'run-budget-exceeded: domain original-budget consumed 5 + held 6 + request 7 > ceiling 8',
        ),
      ).toBe('tokens');
      expect(
        nativeEnhancedBudgetFailureDimension(
          'run-budget-exceeded:tokens occupied 1 + request 1 > ceiling 1',
        ),
      ).toBe('tokens');
      expect(nativeEnhancedBudgetFailureDimension('a normal host error')).toBeUndefined();
    });
  });
});
