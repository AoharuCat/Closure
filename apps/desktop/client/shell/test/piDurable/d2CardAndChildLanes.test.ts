// Consolidated M4 (d2CardRuns, d2CardTaskBinding, d2ChildLanes): zero mocks; uses d2CardHarness.
import { afterAll, describe, expect, it } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import type {
  PiNativeChildInput,
  PiNativeChildResult,
  PiNativeToolCall,
  PiNativeToolExecute,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
  type GatewayDispatchFn,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { finiteHttpModelResolver } from './finiteModelResolver';
import {
  delay,
  makeTempDirFactory,
  requireAbortedCard,
  requireCompletedCard,
  requireErrorCard,
  rmBestEffort,
  withCardHost,
  type CardEnv,
} from './d2CardHarness';
function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`i03 fixture: ${label} did not settle within ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

describe('d2CardRuns', () => {
  const MODEL_KEY = 'd2-card';
  const MODEL_ID = 'd2-card-model';
  const MODEL_REF = { keyId: MODEL_KEY, modelId: MODEL_ID } as const;
  const unusedExecute: PiNativeToolExecute = async () => ({
    output: 'd2-card fixture: no tools expected',
  });
  const cleanupDirs: string[] = [];
  afterAll(() => {
    for (const dir of cleanupDirs) rmBestEffort(dir);
  });
  const runWithHost = (fn: (env: CardEnv) => Promise<void>) =>
    withCardHost(
      {
        prefix: 'd2-card-runs-',
        modelRef: MODEL_REF,
        defaultCardId: 'card-alpha',
        defaultBudgetLineage: 'bl-alpha',
        label: 'd2-card fixture',
        cleanupDirs,
        unusedExecute,
      },
      fn,
    );

  describe('MR-3 D2 card run binding (gateway-dispatch injected host)', () => {
    it('first run completes on the background lane with typed run record; sealCardRun stores once', async () => {
      await runWithHost(async ({ host, projectPath, script, runCard }) => {
        const events: Parameters<NonNullable<Parameters<typeof runCard>[0]['onEvent']>>[0][] = [];
        const first = requireCompletedCard(
          await runCard({
            commandId: 'cmd-a1',
            content: 'A-ONE [cmd-a1]',
            inputRevision: 0,
            budgetLineage: 'bl-a',
            onEvent: (event) => events.push(event),
          }),
        );
        expect(first.content).toBe('model-answer:cmd-a1');
        expect(first.run).toEqual(
          expect.objectContaining({
            cardId: 'card-alpha',
            commandId: 'cmd-a1',
            inputRevision: 0,
            attempt: 1,
            ownerEpoch: 1,
            budgetLineage: 'bl-a',
            status: 'completed',
          }),
        );
        expect(first.run.runId).toBeTruthy();
        expect(first.run.conversationId).toBeTruthy();
        expect(typeof first.run.nativeTaskId).toBe('string');
        expect(first.run.sealedResult).toBeUndefined();
        expect(script.calls.length).toBe(1);
        expect(script.calls[0]?.payload.request.lane).toBe('background');
        expect(script.calls[0]?.payload.ref.keyId).toBe(MODEL_KEY);
        expect(script.calls[0]?.payload.ref.modelId).toBe(MODEL_ID);
        expect(
          events.some(
            (event) => event.kind === 'assistant' && event.text === 'model-answer:cmd-a1',
          ),
        ).toBe(true);
        const sealed = { content: 'SEALED-A1', review: 'approved', hash: 'sha256:deadbeef' };
        await expect(host.ports.sealCardRun(projectPath, first.run.runId, sealed)).resolves.toBe(
          true,
        );
        await expect(
          host.ports.sealCardRun(projectPath, first.run.runId, { content: 'MUTATED-A1' }),
        ).resolves.toBe(false);
      });
    });

    it('sealed replay is idempotent: same command returns the sealed content with zero new generation', async () => {
      await runWithHost(async ({ host, projectPath, script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({ commandId: 'cmd-b1', content: 'B-ONE [cmd-b1]', inputRevision: 0 }),
        );
        expect(first.content).toBe('model-answer:cmd-b1');
        await expect(
          host.ports.sealCardRun(projectPath, first.run.runId, {
            content: 'SEALED-B1',
            hash: 'sha256:b1',
          }),
        ).resolves.toBe(true);

        const replay = requireCompletedCard(
          await runCard({ commandId: 'cmd-b1', content: 'B-ONE [cmd-b1]', inputRevision: 0 }),
        );
        expect(replay.content).toBe('SEALED-B1');
        expect(replay.run.runId).toBe(first.run.runId);
        expect(replay.run.status).toBe('completed');
        expect(replay.run.sealedResult).toEqual({ content: 'SEALED-B1', hash: 'sha256:b1' });
        expect(script.calls.length).toBe(1);

        const changed = requireErrorCard(
          await runCard({ commandId: 'cmd-b1', content: 'B-CHANGED [cmd-b1]', inputRevision: 0 }),
        );
        expect(changed.error).toBe(
          'card command cmd-b1 payload conflict with recorded run; use a new commandId/inputRevision',
        );
        expect(changed.run.runId).toBe(first.run.runId);
        expect(script.calls.length).toBe(1);
      });
    });

    it('same commandId with changed payload before seal is a typed conflict: no new run, no model call', async () => {
      await runWithHost(async ({ script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({ commandId: 'cmd-c1', content: 'C-ONE [cmd-c1]', inputRevision: 0 }),
        );
        expect(script.calls.length).toBe(1);

        const conflict = requireErrorCard(
          await runCard({ commandId: 'cmd-c1', content: 'C-CHANGED [cmd-c1]', inputRevision: 0 }),
        );
        expect(conflict.error).toBe(
          'card command cmd-c1 payload conflict with recorded run; use a new commandId/inputRevision',
        );
        expect(conflict.run.runId).toBe(first.run.runId);
        expect(conflict.run.status).toBe('completed');
        expect(script.calls.length).toBe(1);

        const unsealedReplay = requireErrorCard(
          await runCard({ commandId: 'cmd-c1', content: 'C-ONE [cmd-c1]', inputRevision: 0 }),
        );
        expect(unsealedReplay.error).toBe(
          'card command cmd-c1 already completed; follow-ups need a new commandId/inputRevision',
        );
        expect(script.calls.length).toBe(1);
      });
    });

    it('follow-up with new commandId runs on the same card conversation with history and budget lineage', async () => {
      await runWithHost(async ({ script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({
            commandId: 'cmd-d1',
            content: 'D-ONE [cmd-d1]',
            inputRevision: 0,
            budgetLineage: 'bl-d',
          }),
        );
        const second = requireCompletedCard(
          await runCard({
            commandId: 'cmd-d2',
            content: 'D-TWO [cmd-d2]',
            inputRevision: 1,
            budgetLineage: 'bl-d',
          }),
        );
        expect(second.content).toBe('model-answer:cmd-d2');
        expect(second.run.conversationId).toBe(first.run.conversationId);
        expect(second.run.runId).not.toBe(first.run.runId);
        expect(second.run.inputRevision).toBe(1);
        expect(second.run.attempt).toBe(1);
        expect(second.run.ownerEpoch).toBe(2);
        expect(second.run.budgetLineage).toBe('bl-d');
        expect(typeof first.run.nativeTaskId).toBe('string');
        expect(typeof second.run.nativeTaskId).toBe('string');
        expect(second.run.nativeTaskId).not.toBe(first.run.nativeTaskId);
        expect(script.calls.length).toBe(2);
        const secondCall = script.calls[1];
        expect(secondCall?.lastUser).toContain('D-TWO [cmd-d2]');
        expect(secondCall?.transcript).toContain('D-ONE [cmd-d1]');
        expect(secondCall?.transcript).toContain('model-answer:cmd-d1');
      });
    });

    it('second run on a busy card conversation is rejected typed (conversation-busy) without a model call', async () => {
      await runWithHost(async ({ script, runCard }) => {
        const gate = script.gateFor('cmd-e1');
        const slowPromise = runCard({
          commandId: 'cmd-e1',
          content: 'E-ONE [cmd-e1]',
          inputRevision: 0,
        });
        await gate.entered;

        const second = requireErrorCard(
          await runCard({ commandId: 'cmd-e2', content: 'E-TWO [cmd-e2]', inputRevision: 1 }),
        );
        expect(second.error).toBe('conversation-busy');
        expect(second.run.commandId).toBe('cmd-e2');
        expect(second.run.status).toBe('failed');
        expect(script.calls.length).toBe(1);

        gate.release();
        const slow = requireCompletedCard(await slowPromise);
        expect(slow.content).toBe('model-answer:cmd-e1');
        expect(slow.run.commandId).toBe('cmd-e1');
        expect(script.calls.length).toBe(1);
      });
    });

    it('cancelCardRuns: stale ownerEpoch refuses without cancelling; current epoch aborts the running run', async () => {
      await runWithHost(async ({ host, projectPath, script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({ commandId: 'cmd-f1', content: 'F-ONE [cmd-f1]', inputRevision: 0 }),
        );
        expect(first.run.ownerEpoch).toBe(1);

        const gate2 = script.gateFor('cmd-f2');
        const slow2 = runCard({ commandId: 'cmd-f2', content: 'F-TWO [cmd-f2]', inputRevision: 1 });
        await gate2.entered;
        const stale = await host.ports.cancelCardRuns({
          cardId: 'card-alpha',
          projectPath,
          ownerEpoch: 0,
        });
        expect(stale).toEqual({ status: 'stale-owner', currentOwnerEpoch: 2 });
        gate2.release();
        const second = requireCompletedCard(await slow2);
        expect(second.content).toBe('model-answer:cmd-f2');

        const gate3 = script.gateFor('cmd-f3');
        const slow3 = runCard({
          commandId: 'cmd-f3',
          content: 'F-THREE [cmd-f3]',
          inputRevision: 2,
        });
        await gate3.entered;
        const cancel = await host.ports.cancelCardRuns({
          cardId: 'card-alpha',
          projectPath,
          ownerEpoch: 3,
        });
        if (cancel.status !== 'cancelled') {
          throw new Error(`expected cancelled, got: ${JSON.stringify(cancel)}`);
        }
        expect(cancel.cancelledConversations).toEqual([first.run.conversationId]);

        const aborted = await slow3;
        if (aborted.status !== 'aborted') {
          throw new Error(`expected aborted card run, got: ${JSON.stringify(aborted)}`);
        }
        expect(aborted.run.runId).not.toBe(first.run.runId);
        expect(aborted.run.status).toBe('aborted');
        expect(typeof aborted.run.nativeTaskId).toBe('string');
        gate3.release();

        const replayAborted = requireErrorCard(
          await runCard({ commandId: 'cmd-f3', content: 'F-THREE [cmd-f3]', inputRevision: 2 }),
        );
        expect(replayAborted.error).toBe(
          'card command cmd-f3 already aborted; follow-ups need a new commandId/inputRevision',
        );
        expect(script.calls.length).toBe(3);
      });
    });

    it('sealed immutability: a later follow-up does not mutate the original sealed run', async () => {
      await runWithHost(async ({ host, projectPath, script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({ commandId: 'cmd-g1', content: 'G-ONE [cmd-g1]', inputRevision: 0 }),
        );
        await expect(
          host.ports.sealCardRun(projectPath, first.run.runId, { content: 'SEALED-G1' }),
        ).resolves.toBe(true);

        const second = requireCompletedCard(
          await runCard({ commandId: 'cmd-g2', content: 'G-TWO [cmd-g2]', inputRevision: 1 }),
        );
        expect(second.content).toBe('model-answer:cmd-g2');
        await expect(
          host.ports.sealCardRun(projectPath, second.run.runId, { content: 'SEALED-G2' }),
        ).resolves.toBe(true);

        const replayFirst = requireCompletedCard(
          await runCard({ commandId: 'cmd-g1', content: 'G-ONE [cmd-g1]', inputRevision: 0 }),
        );
        expect(replayFirst.content).toBe('SEALED-G1');
        expect(replayFirst.run.runId).toBe(first.run.runId);
        expect(replayFirst.run.sealedResult).toEqual({ content: 'SEALED-G1' });

        const replaySecond = requireCompletedCard(
          await runCard({ commandId: 'cmd-g2', content: 'G-TWO [cmd-g2]', inputRevision: 1 }),
        );
        expect(replaySecond.content).toBe('SEALED-G2');
        expect(replaySecond.run.runId).toBe(second.run.runId);

        expect(script.calls.length).toBe(2);
      });
    });
  });
});

describe('d2CardTaskBinding', () => {
  const MODEL_REF = { keyId: 'i03-card', modelId: 'i03-card-model' } as const;
  const STUB_USAGE = { promptTokens: 10, completionTokens: 5, totalTokens: 15 } as const;
  const unusedExecute: PiNativeToolExecute = async () => ({
    output: 'i03 fixture: no tools expected',
  });
  const cleanupDirs: string[] = [];
  afterAll(() => {
    for (const dir of cleanupDirs) rmBestEffort(dir);
  });
  const runWithHost = (fn: (env: CardEnv) => Promise<void>) =>
    withCardHost(
      {
        prefix: 'i03-card-binding-',
        modelRef: MODEL_REF,
        defaultCardId: 'card-i03',
        defaultBudgetLineage: 'bl-i03',
        label: 'i03 fixture',
        cleanupDirs,
        unusedExecute,
        stubUsage: STUB_USAGE,
      },
      fn,
    );

  describe('MR-3 D2 i03: coordinator-owned card task binding, owner fence, budget lineage', () => {
    it('1. each accepted run gets a fresh native coordinator task: persisted, non-empty, distinct nativeTaskId; follow-up bumps ownerEpoch', async () => {
      await runWithHost(async ({ script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({ commandId: 'cmd-i1a', content: 'I1-A [cmd-i1a]', inputRevision: 0 }),
        );
        expect(first.content).toBe('model-answer:cmd-i1a');
        expect(typeof first.run.nativeTaskId).toBe('string');
        expect((first.run.nativeTaskId ?? '').length).toBeGreaterThan(0);
        expect(first.run.ownerEpoch).toBe(1);

        const second = requireCompletedCard(
          await runCard({ commandId: 'cmd-i1b', content: 'I1-B [cmd-i1b]', inputRevision: 1 }),
        );
        expect(second.content).toBe('model-answer:cmd-i1b');
        expect(typeof second.run.nativeTaskId).toBe('string');
        expect((second.run.nativeTaskId ?? '').length).toBeGreaterThan(0);
        expect(second.run.nativeTaskId).not.toBe(first.run.nativeTaskId);
        expect(second.run.ownerEpoch).toBe(2);
        expect(second.run.runId).not.toBe(first.run.runId);
        expect(second.run.conversationId).toBe(first.run.conversationId);
        expect(script.calls.length).toBe(2);
      });
    });

    it('2. in-flight identical replay joins the same run: no busy, no conflict, zero new generation, same runId and content', async () => {
      await runWithHost(async ({ script, runCard }) => {
        const gate = script.gateFor('cmd-i2');
        const firstPromise = runCard({
          commandId: 'cmd-i2',
          content: 'I2-ONE [cmd-i2]',
          inputRevision: 0,
        });
        await gate.entered;
        expect(script.calls.length).toBe(1);

        const replayPromise = runCard({
          commandId: 'cmd-i2',
          content: 'I2-ONE [cmd-i2]',
          inputRevision: 0,
        });
        await delay(75);
        expect(script.calls.length).toBe(1);

        gate.release();
        const [first, replay] = await Promise.all([firstPromise, replayPromise]);
        const firstDone = requireCompletedCard(first);
        const replayDone = requireCompletedCard(replay);
        expect(replayDone.run.runId).toBe(firstDone.run.runId);
        expect(replayDone.run.nativeTaskId).toBe(firstDone.run.nativeTaskId);
        expect(replayDone.run.ownerEpoch).toBe(firstDone.run.ownerEpoch);
        expect(firstDone.content).toBe('model-answer:cmd-i2');
        expect(replayDone.content).toBe(firstDone.content);
        expect(script.calls.length).toBe(1);
      });
    });

    it('3. changed payload against a running run is a typed payload conflict: zero new dispatch, in-flight run completes', async () => {
      await runWithHost(async ({ script, runCard }) => {
        const gate = script.gateFor('cmd-i3');
        const firstPromise = runCard({
          commandId: 'cmd-i3',
          content: 'I3-ONE [cmd-i3]',
          inputRevision: 0,
        });
        await gate.entered;
        expect(script.calls.length).toBe(1);

        const conflict = requireErrorCard(
          await runCard({ commandId: 'cmd-i3', content: 'I3-CHANGED [cmd-i3]', inputRevision: 0 }),
        );
        expect(conflict.error).toBe(
          'card command cmd-i3 payload conflict with recorded run; use a new commandId/inputRevision',
        );
        expect(conflict.run.status).toBe('running');
        expect(conflict.run.commandId).toBe('cmd-i3');
        expect(script.calls.length).toBe(1);

        gate.release();
        const first = requireCompletedCard(await firstPromise);
        expect(first.content).toBe('model-answer:cmd-i3');
        expect(conflict.run.runId).toBe(first.run.runId);
        expect(script.calls.length).toBe(1);
      });
    });

    it('4. owner fence: stale epoch refuses (run completes); current epoch aborts; follow-up at next epoch completes; aborted replay never re-executes', async () => {
      await runWithHost(async ({ host, projectPath, script, runCard }) => {
        const cardId = 'card-i03';
        const gateA = script.gateFor('cmd-i4a');
        const promiseA = runCard({
          commandId: 'cmd-i4a',
          content: 'I4-A [cmd-i4a]',
          inputRevision: 0,
        });
        await gateA.entered;
        const stale = await host.ports.cancelCardRuns({ cardId, projectPath, ownerEpoch: 0 });
        expect(stale).toEqual({ status: 'stale-owner', currentOwnerEpoch: 1 });
        expect(script.calls.length).toBe(1);
        gateA.release();
        const runA = requireCompletedCard(await promiseA);
        expect(runA.content).toBe('model-answer:cmd-i4a');

        const gateB = script.gateFor('cmd-i4b');
        const promiseB = runCard({
          commandId: 'cmd-i4b',
          content: 'I4-B [cmd-i4b]',
          inputRevision: 1,
        });
        await gateB.entered;
        const cancel = await host.ports.cancelCardRuns({ cardId, projectPath, ownerEpoch: 2 });
        if (cancel.status !== 'cancelled') {
          throw new Error(`expected cancelled, got: ${JSON.stringify(cancel)}`);
        }
        expect(cancel.cancelledConversations).toEqual([runA.run.conversationId]);
        const abortedB = requireAbortedCard(await promiseB);
        expect(abortedB.run.status).toBe('aborted');
        expect(abortedB.run.runId).not.toBe(runA.run.runId);
        expect(typeof abortedB.run.nativeTaskId).toBe('string');
        gateB.release();

        const runC = requireCompletedCard(
          await withDeadline(
            runCard({ commandId: 'cmd-i4c', content: 'I4-C [cmd-i4c]', inputRevision: 2 }),
            5_000,
            'follow-up run cmd-i4c after cancelCardRuns',
          ),
        );
        expect(runC.content).toBe('model-answer:cmd-i4c');
        expect(runC.run.ownerEpoch).toBe(3);
        expect(runC.run.conversationId).toBe(runA.run.conversationId);
        expect(runC.run.nativeTaskId).not.toBe(runA.run.nativeTaskId);
        expect(runC.run.nativeTaskId).not.toBe(abortedB.run.nativeTaskId);

        const replayB = requireErrorCard(
          await runCard({ commandId: 'cmd-i4b', content: 'I4-B [cmd-i4b]', inputRevision: 1 }),
        );
        expect(replayB.error).toBe(
          'card command cmd-i4b already aborted; follow-ups need a new commandId/inputRevision',
        );
        expect(replayB.run.runId).toBe(abortedB.run.runId);
        expect(replayB.run.status).toBe('aborted');
        expect(script.calls.length).toBe(3);
      });
    });

    it('5. late-result fencing: aborted run row stays aborted; sibling completed run row untouched', async () => {
      await runWithHost(async ({ host, projectPath, script, runCard }) => {
        const cardId = 'card-i03';
        const gateA = script.gateFor('cmd-i5a');
        const promiseA = runCard({
          commandId: 'cmd-i5a',
          content: 'I5-A [cmd-i5a]',
          inputRevision: 0,
        });
        await gateA.entered;
        const cancel = await host.ports.cancelCardRuns({ cardId, projectPath, ownerEpoch: 1 });
        if (cancel.status !== 'cancelled') {
          throw new Error(`expected cancelled, got: ${JSON.stringify(cancel)}`);
        }
        const abortedA = requireAbortedCard(await promiseA);
        expect(abortedA.run.status).toBe('aborted');
        gateA.release();

        const runB = requireCompletedCard(
          await withDeadline(
            runCard({ commandId: 'cmd-i5b', content: 'I5-B [cmd-i5b]', inputRevision: 1 }),
            5_000,
            'follow-up run cmd-i5b after cancelCardRuns',
          ),
        );
        expect(runB.content).toBe('model-answer:cmd-i5b');
        expect(runB.content).toBe('model-answer:cmd-i5b');

        const replayA = requireErrorCard(
          await runCard({ commandId: 'cmd-i5a', content: 'I5-A [cmd-i5a]', inputRevision: 0 }),
        );
        expect(replayA.error).toBe(
          'card command cmd-i5a already aborted; follow-ups need a new commandId/inputRevision',
        );
        expect(replayA.run.runId).toBe(abortedA.run.runId);
        expect(replayA.run.status).toBe('aborted');
        expect(replayA.run.nativeTaskId).toBe(abortedA.run.nativeTaskId);

        const replayB = requireErrorCard(
          await runCard({ commandId: 'cmd-i5b', content: 'I5-B [cmd-i5b]', inputRevision: 1 }),
        );
        expect(replayB.error).toBe(
          'card command cmd-i5b already completed; follow-ups need a new commandId/inputRevision',
        );
        expect(replayB.run.runId).toBe(runB.run.runId);
        expect(replayB.run.status).toBe('completed');
        expect(replayB.run.nativeTaskId).toBe(runB.run.nativeTaskId);

        expect(script.calls.length).toBe(2);
      });
    });

    it('6. cumulative budget lineage: record carries the exact sum of settled attempts for the card conversation', async () => {
      await runWithHost(async ({ script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({ commandId: 'cmd-i6a', content: 'I6-A [cmd-i6a]', inputRevision: 0 }),
        );
        expect(first.run.cumulativeUsage).toEqual({
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        });

        const second = requireCompletedCard(
          await runCard({ commandId: 'cmd-i6b', content: 'I6-B [cmd-i6b]', inputRevision: 1 }),
        );
        expect(second.content).toBe('model-answer:cmd-i6b');
        expect(second.run.conversationId).toBe(first.run.conversationId);
        expect(second.run.budgetLineage).toBe(first.run.budgetLineage);
        expect(second.run.cumulativeUsage).toEqual({
          promptTokens: 20,
          completionTokens: 10,
          totalTokens: 30,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        });
        expect(script.calls.length).toBe(2);
      });
    });

    it('7. cancel with nothing running is an empty cancelled result; sealed replay stays idempotent', async () => {
      await runWithHost(async ({ host, projectPath, script, runCard }) => {
        const first = requireCompletedCard(
          await runCard({ commandId: 'cmd-i7a', content: 'I7-A [cmd-i7a]', inputRevision: 0 }),
        );
        expect(first.content).toBe('model-answer:cmd-i7a');
        await expect(
          host.ports.sealCardRun(projectPath, first.run.runId, {
            content: 'SEALED-I7A',
            hash: 'sha256:i7a',
          }),
        ).resolves.toBe(true);

        const cancel = await host.ports.cancelCardRuns({
          cardId: 'card-i03',
          projectPath,
          ownerEpoch: 1,
        });
        expect(cancel).toEqual({ status: 'cancelled', cancelledConversations: [] });

        const replay = requireCompletedCard(
          await runCard({ commandId: 'cmd-i7a', content: 'I7-A [cmd-i7a]', inputRevision: 0 }),
        );
        expect(replay.content).toBe('SEALED-I7A');
        expect(replay.run.runId).toBe(first.run.runId);
        expect(replay.run.status).toBe('completed');
        expect(replay.run.sealedResult).toEqual({ content: 'SEALED-I7A', hash: 'sha256:i7a' });
        expect(script.calls.length).toBe(1);
      });
    });
  });
});

describe('d2ChildLanes', () => {
  const tempDirs: string[] = [];
  const makeTempDir = makeTempDirFactory(tempDirs);

  afterAll(() => {
    _setModelConfigDirForTest(null);
    for (const dir of tempDirs) rmBestEffort(dir);
  });

  const modelConfigDir = makeTempDir('d2c-modelcfg-');
  _setModelConfigDirForTest(modelConfigDir);

  interface CapturedDispatch {
    readonly prompt: string;
    readonly joined: string;
    readonly toolNames: string[];
    readonly hasToolResult: boolean;
    readonly keyId: string;
    readonly modelId: string;
    readonly lane: string | undefined;
  }

  type Responder = (
    info: CapturedDispatch,
    call: GatewayDispatchCall,
  ) => TextGenerationResponse | Promise<TextGenerationResponse>;

  function makeScript(): {
    readonly gatewayDispatch: GatewayDispatchFn;
    readonly calls: CapturedDispatch[];
    route(prompt: string, responder: Responder): void;
  } {
    const calls: CapturedDispatch[] = [];
    const routes = new Map<string, Responder>();
    const gatewayDispatch: GatewayDispatchFn = async (call) => {
      await delay(25);
      const messages = call.payload.request.messages;
      let prompt = '';
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (
          message !== undefined &&
          message.role === 'user' &&
          typeof message.content === 'string'
        ) {
          prompt = message.content;
          break;
        }
      }
      const info: CapturedDispatch = {
        prompt,
        joined: messages
          .map((message) =>
            typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
          )
          .join('\n'),
        toolNames: (call.payload.request.tools ?? []).map((t) => t.function.name),
        hasToolResult: messages.some((message) => message.role === 'tool'),
        keyId: call.payload.ref.keyId,
        modelId: call.payload.ref.modelId,
        lane: call.payload.request.lane,
      };
      calls.push(info);
      const responder = routes.get(prompt);
      if (responder === undefined) {
        throw new Error(`d2c fixture: unscripted dispatch (prompt=${JSON.stringify(prompt)})`);
      }
      return await responder(info, call);
    };
    return {
      gatewayDispatch,
      calls,
      route(prompt: string, responder: Responder): void {
        routes.set(prompt, responder);
      },
    };
  }

  const say = (call: GatewayDispatchCall, text: string): TextGenerationResponse => ({
    model: call.payload.request.model,
    text,
    finishReason: 'stop',
  });

  const invokeTool = (
    call: GatewayDispatchCall,
    id: string,
    name: string,
    args: Record<string, unknown>,
  ): TextGenerationResponse => ({
    model: call.payload.request.model,
    text: '',
    toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
  });

  const tool = (id: string): PiNativeToolSpec => ({
    id,
    description: `d2c fixture tool ${id}`,
    parametersJson: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  });

  const noopExecute: PiNativeToolExecute = async () => ({ output: 'd2c-noop-tool-output' });

  function recordingExecute(log: PiNativeToolCall[]): PiNativeToolExecute {
    return async (call) => {
      log.push(call);
      const result: PiNativeToolExecutionResult = { output: `tool-out:${call.toolName}` };
      return result;
    };
  }

  type ChildOverrides = {
    childSessionId: string;
    taskPrompt: string;
    requestId: string;
  } & Partial<Omit<PiNativeChildInput, 'childSessionId' | 'taskPrompt' | 'requestId'>>;

  function childInput(projectPath: string, overrides: ChildOverrides): PiNativeChildInput {
    return {
      parentSessionId: 'd2c-parent-1',
      projectPath,
      role: 'researcher',
      systemPrompt: 'd2c default system prompt',
      tools: [],
      modelRef: { keyId: 'd2c-key', modelId: 'd2c-model' },
      permissionMode: 'edit',
      abort: new AbortController().signal,
      ...overrides,
    };
  }

  async function openHost(
    projectPath: string,
    gatewayDispatch: GatewayDispatchFn,
  ): Promise<{ host: ClosureDialogueHost; logs: string[] }> {
    const logs: string[] = [];
    const host = await openClosureDialogueHost({
      resolveExternalModel: finiteHttpModelResolver([
        { keyId: 'd2c-key', modelId: 'd2c-model' },
        { keyId: 'd2c-research', modelId: 'model-x' },
        { keyId: 'd2c-write', modelId: 'model-y' },
      ]),
      projectPath,
      gateway: createGatewayModels({
        gatewayDispatch,
        log: (message) => logs.push(`[gateway] ${message}`),
      }),
      log: (message) => logs.push(message),
    });
    return { host, logs };
  }

  function expectCompleted(result: PiNativeChildResult): {
    content: string;
    nativeConversationId: string;
  } {
    if (result.status !== 'completed') {
      throw new Error(`expected completed child result, got ${JSON.stringify(result)}`);
    }
    return result;
  }

  describe('D2 child lanes (isolation / cancel) through openClosureDialogueHost.runNativeChild', () => {
    it('two children in one host keep independent conversations; re-dispatching a child continues only its own history', async () => {
      const dir = makeTempDir('d2c-iso-');
      const script = makeScript();
      script.route('task-a-1', (_info, call) => say(call, 'answer-a-1'));
      script.route('task-b-1', (_info, call) => say(call, 'answer-b-1'));
      script.route('task-a-2', (_info, call) => say(call, 'answer-a-2'));
      const { host } = await openHost(dir, script.gatewayDispatch);
      try {
        const [a1, b1] = await Promise.all([
          host.ports.runNativeChild(
            childInput(dir, {
              childSessionId: 'child-a',
              taskPrompt: 'task-a-1',
              requestId: 'd2c-a-1',
              systemPrompt: 'd2c-sys-a',
            }),
            noopExecute,
          ),
          host.ports.runNativeChild(
            childInput(dir, {
              childSessionId: 'child-b',
              taskPrompt: 'task-b-1',
              requestId: 'd2c-b-1',
              systemPrompt: 'd2c-sys-b',
            }),
            noopExecute,
          ),
        ]);
        const firstA = expectCompleted(a1);
        const firstB = expectCompleted(b1);
        expect(firstA.content).toBe('answer-a-1');
        expect(firstB.content).toBe('answer-b-1');
        expect(firstA.nativeConversationId).toMatch(/^\d+$/);
        expect(firstB.nativeConversationId).toMatch(/^\d+$/);
        expect(firstA.nativeConversationId).not.toBe(firstB.nativeConversationId);

        const secondA = expectCompleted(
          await host.ports.runNativeChild(
            childInput(dir, {
              childSessionId: 'child-a',
              taskPrompt: 'task-a-2',
              requestId: 'd2c-a-2',
              systemPrompt: 'd2c-sys-a',
            }),
            noopExecute,
          ),
        );
        expect(secondA.nativeConversationId).toBe(firstA.nativeConversationId);
        expect(secondA.content).toBe('answer-a-2');

        const a2Call = script.calls.find((captured) => captured.prompt === 'task-a-2');
        expect(a2Call).toBeDefined();
        expect(a2Call?.joined).toContain('d2c-sys-a');
        expect(a2Call?.joined).toContain('task-a-1');
        expect(a2Call?.joined).toContain('answer-a-1');
        expect(a2Call?.joined).toContain('task-a-2');
        expect(a2Call?.joined).not.toContain('task-b-1');
        expect(a2Call?.joined).not.toContain('answer-b-1');
        expect(a2Call?.joined).not.toContain('d2c-sys-b');
        const b1Call = script.calls.find((captured) => captured.prompt === 'task-b-1');
        expect(b1Call).toBeDefined();
        expect(b1Call?.joined).toContain('d2c-sys-b');
        expect(b1Call?.joined).not.toContain('task-a-1');
        expect(b1Call?.joined).not.toContain('answer-a-1');
        expect(b1Call?.joined).not.toContain('d2c-sys-a');
        expect(script.calls.length).toBe(3);
        for (const captured of script.calls) {
          expect(captured.lane).toBe('background');
          expect(captured.keyId).toBe('d2c-key');
          expect(captured.modelId).toBe('d2c-model');
        }
      } finally {
        await host.close();
      }
    });

    it('per-child modelRef/tools/role/permissionMode: executeTool sees only the declared tools; dispatch carries per-child ref and background lane', async () => {
      const dir = makeTempDir('d2c-tools-');
      const script = makeScript();
      const toolCallsA: PiNativeToolCall[] = [];
      const toolCallsB: PiNativeToolCall[] = [];
      script.route('task-tools-a', (info, call) =>
        info.hasToolResult
          ? say(call, 'answer-tools-a')
          : invokeTool(call, 'call-t1-a', 't1', { query: 'alpha' }),
      );
      script.route('task-tools-b', (info, call) =>
        info.hasToolResult
          ? say(call, 'answer-tools-b')
          : invokeTool(call, 'call-t2-b', 't2', { query: 'beta' }),
      );
      const { host } = await openHost(dir, script.gatewayDispatch);
      try {
        const a = expectCompleted(
          await host.ports.runNativeChild(
            childInput(dir, {
              childSessionId: 'child-t-a',
              taskPrompt: 'task-tools-a',
              requestId: 'd2c-t-a-1',
              role: 'researcher',
              permissionMode: 'edit',
              systemPrompt: 'd2c-sys-tools-a',
              modelRef: { keyId: 'd2c-research', modelId: 'model-x' },
              tools: [tool('t1')],
            }),
            recordingExecute(toolCallsA),
          ),
        );
        const b = expectCompleted(
          await host.ports.runNativeChild(
            childInput(dir, {
              childSessionId: 'child-t-b',
              taskPrompt: 'task-tools-b',
              requestId: 'd2c-t-b-1',
              role: 'writer',
              permissionMode: 'plan',
              systemPrompt: 'd2c-sys-tools-b',
              modelRef: { keyId: 'd2c-write', modelId: 'model-y' },
              tools: [tool('t2')],
            }),
            recordingExecute(toolCallsB),
          ),
        );
        expect(a.nativeConversationId).not.toBe(b.nativeConversationId);

        expect(toolCallsA.map((call) => call.toolName)).toEqual(['t1']);
        expect(toolCallsB.map((call) => call.toolName)).toEqual(['t2']);
        expect(toolCallsA[0]?.args).toEqual({ query: 'alpha' });
        expect(toolCallsB[0]?.args).toEqual({ query: 'beta' });

        const aCalls = script.calls.filter((captured) => captured.prompt === 'task-tools-a');
        const bCalls = script.calls.filter((captured) => captured.prompt === 'task-tools-b');
        expect(aCalls.length).toBe(2);
        expect(bCalls.length).toBe(2);
        for (const captured of aCalls) {
          expect(captured.keyId).toBe('d2c-research');
          expect(captured.modelId).toBe('model-x');
          expect(captured.lane).toBe('background');
          expect(captured.toolNames).toEqual(['t1']);
        }
        for (const captured of bCalls) {
          expect(captured.keyId).toBe('d2c-write');
          expect(captured.modelId).toBe('model-y');
          expect(captured.lane).toBe('background');
          expect(captured.toolNames).toEqual(['t2']);
        }
        const aSecond = aCalls.find((captured) => captured.hasToolResult);
        const bSecond = bCalls.find((captured) => captured.hasToolResult);
        expect(aSecond?.joined).toContain('tool-out:t1');
        expect(aSecond?.joined).not.toContain('tool-out:t2');
        expect(bSecond?.joined).toContain('tool-out:t2');
        expect(bSecond?.joined).not.toContain('tool-out:t1');
      } finally {
        await host.close();
      }
    });

    it('aborting one child returns typed aborted; siblings in the same host still complete; a completed child conversation is reusable', async () => {
      const dir = makeTempDir('d2c-cancel-');
      const script = makeScript();
      let releaseSlow: ((error: Error) => void) | undefined;
      let signalEntered: (() => void) | undefined;
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve;
      });
      script.route(
        'task-slow',
        (_info, _call) =>
          new Promise<TextGenerationResponse>((_resolve, reject) => {
            releaseSlow = reject;
            signalEntered?.();
          }),
      );
      script.route('task-after', (_info, call) => say(call, 'answer-after'));
      script.route('task-after-2', (_info, call) => say(call, 'answer-after-2'));
      const { host } = await openHost(dir, script.gatewayDispatch);
      try {
        const slowController = new AbortController();
        const slowRun = host.ports.runNativeChild(
          childInput(dir, {
            childSessionId: 'child-slow',
            taskPrompt: 'task-slow',
            requestId: 'd2c-slow-1',
            abort: slowController.signal,
          }),
          noopExecute,
        );
        await entered;
        slowController.abort();
        releaseSlow?.(new Error('d2c fixture: provider aborted by test'));
        const aborted = await slowRun;
        expect(aborted).toEqual({ status: 'aborted' });

        const after = expectCompleted(
          await host.ports.runNativeChild(
            childInput(dir, {
              childSessionId: 'child-after',
              taskPrompt: 'task-after',
              requestId: 'd2c-after-1',
            }),
            noopExecute,
          ),
        );

        const after2 = expectCompleted(
          await host.ports.runNativeChild(
            childInput(dir, {
              childSessionId: 'child-after',
              taskPrompt: 'task-after-2',
              requestId: 'd2c-after-2',
            }),
            noopExecute,
          ),
        );
        expect(after2.nativeConversationId).toBe(after.nativeConversationId);
        const after2Call = script.calls.find((captured) => captured.prompt === 'task-after-2');
        expect(after2Call?.joined).toContain('task-after');
        expect(after2Call?.joined).toContain('answer-after');
        expect(after2Call?.joined).not.toContain('task-slow');
      } finally {
        await host.close();
      }
    });

    it('rejects cross-project calls; a second host on a different projectPath works independently', async () => {
      const dirA = makeTempDir('d2c-proj-a-');
      const dirB = makeTempDir('d2c-proj-b-');
      const scriptA = makeScript();
      scriptA.route('task-proj-a', (_info, call) => say(call, 'answer-proj-a'));
      const scriptB = makeScript();
      scriptB.route('task-proj-b', (_info, call) => say(call, 'answer-proj-b'));
      const { host: hostA } = await openHost(dirA, scriptA.gatewayDispatch);
      let hostB: ClosureDialogueHost | undefined;
      try {
        await expect(
          hostA.ports.runNativeChild(
            childInput(dirB, {
              childSessionId: 'child-xproject',
              taskPrompt: 'task-proj-a',
              requestId: 'd2c-x-1',
            }),
            noopExecute,
          ),
        ).rejects.toThrow(/refusing cross-project call/);
        hostB = (await openHost(dirB, scriptB.gatewayDispatch)).host;
        expectCompleted(
          await hostB.ports.runNativeChild(
            childInput(dirB, {
              childSessionId: 'child-proj-b',
              taskPrompt: 'task-proj-b',
              requestId: 'd2c-pb-1',
            }),
            noopExecute,
          ),
        );
        expectCompleted(
          await hostA.ports.runNativeChild(
            childInput(dirA, {
              childSessionId: 'child-proj-a',
              taskPrompt: 'task-proj-a',
              requestId: 'd2c-pa-1',
            }),
            noopExecute,
          ),
        );
        expect(scriptA.calls.length).toBe(1);
        expect(scriptB.calls.length).toBe(1);
      } finally {
        await hostA.close();
        if (hostB !== undefined) await hostB.close();
      }
    });
  });
});
