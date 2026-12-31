import { expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { episodeOutlinesSchema } from '@closure/shared-contracts';
import type {
  ModelRef,
  PiNativeOperationRef,
  PiNativeToolCall,
  PiNativeToolSpec,
  NativeReadContextQuestion,
} from '@closure/shared-contracts';
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://reentry.invalid/v1',
      apiKey: 'fixture',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeSourceBasis } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const occurrence = (call: PiNativeToolCall) => ({
  kind: 'live-tool' as const,
  sourceMessageId: call.sourceMessageId,
  callId: call.callId,
  callIndex: call.callIndex,
  toolName: call.toolName,
});

it.each(['source-drift', 'revocation', 'cancellation'] as const)(
  'keeps exact active reentry bounded and ended-child callbacks fenced before %s',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'source-reentry-'));
    allowPath(root);
    mkdirSync(path.join(root, 'settings'));
    writeFileSync(path.join(root, 'settings/style.md'), 'Original bounded style.');
    const doc = createEmptyProjectDocument('Source reentry');
    doc.meta.id = 'source-reentry-work';
    doc.episode_outlines = episodeOutlinesSchema.parse([{ id: 'ep', index: 0, title: 'Target' }]);
    doc.novel = { chapters: [{ id: 'chapter', title: 'Target', sort_order: 0, sections: [] }] };
    saveProject(root, doc);
    const model = { keyId: 'fixture', modelId: 'bounded' };
    const ask: PiNativeToolSpec = {
      id: 'ask_author',
      description: 'Exact scope',
      parametersJson: { type: 'object' },
    };
    const execute: PiNativeToolSpec = {
      id: 'execute_prompt',
      description: 'Owned child',
      parametersJson: { type: 'object' },
    };
    const read: PiNativeToolSpec = {
      id: 'query_story',
      description: 'Hold actual child',
      parametersJson: { type: 'object' },
    };
    const choices = [
      {
        episodeId: 'ep',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
        },
      },
    ];
    const params = { question: 'Use this exact scope?', readContextChoices: choices };
    const counts: Record<string, number> = { parent: 0, A: 0, B: 0 };
    const readyA = deferred(),
      readyB = deferred(),
      releaseChildren = deferred(),
      outerHeld = deferred(),
      releaseOuter = deferred(),
      lateWake = deferred();
    let late: Promise<unknown> | undefined;
    let mode: 'plain' | 'cross' | 'inside-B' | 'error' = 'plain';
    let callsA = 0,
      callsB = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        await currentNativePreparationContext()?.assertCurrent();
        const text = JSON.stringify(call.payload.request.messages);
        const who = text.includes('CHILD_A') ? 'A' : text.includes('CHILD_B') ? 'B' : 'parent';
        const n = ++counts[who];
        const tool =
          who === 'parent'
            ? n === 1
              ? ask
              : n === 2
                ? execute
                : undefined
            : n === 1
              ? read
              : undefined;
        return {
          model: 'bounded',
          text: 'Owned bounded response',
          finishReason: tool ? 'tool_use' : 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          ...(tool
            ? {
                toolCalls: [
                  {
                    id: `${who}-${n}`,
                    name: tool.id,
                    arguments: JSON.stringify(tool === ask ? params : {}),
                  },
                ],
              }
            : {}),
        };
      },
    });
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'actual-source-reentry-test',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    gateway.setModelHardLimits('default', 'default', {
      version: 1,
      provenance: 'actual-source-reentry-test',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    const original = { projectPath: root, sessionId: 'parent', originalRequestId: 'original' };
    const a = { projectPath: root, sessionId: 'A', originalRequestId: 'child-A' },
      b = { projectPath: root, sessionId: 'B', originalRequestId: 'child-B' };
    const resolve = (operation: PiNativeOperationRef) =>
      host.ports.readNativeReadContext!({ ...operation, source: 'ordinary', episodeId: 'ep' });
    const validator = await createNativeChapterSourceValidator({
      projectPath: root,
      basis: captureNativeSourceBasis(root),
      readOriginalSourceRevisions: (input) => host.ports.readNativeOperationSourceRevisions!(input),
      readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
    });
    const validateA = async () => {
      callsA++;
      await validator.validateSource();
      if (mode === 'error') throw new Error('deliberate-source-check-error');
      if (mode === 'cross') {
        mode = 'inside-B';
        expect((await resolve(b)).status).toBe('qualified');
        outerHeld.resolve();
        await releaseOuter.promise;
      }
    };
    const validateB = async () => {
      callsB++;
      await validator.validateSource();
      if (mode === 'inside-B') {
        expect((await resolve(a)).status).toBe('qualified');
        late = lateWake.promise.then(() => resolve(a));
      }
    };
    const capture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode: 'discussion',
        tools: [ask, execute],
        roleToolCandidates: { 'skill-instruction': [read] },
      },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1000000 }),
    );
    const abort = new AbortController();
    let children: Promise<unknown>[] = [];
    let childResults: unknown;
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'parent',
        requestId: 'original',
        modelRef: model,
        userContent: 'Use the exact target scope.',
        tools: [ask, execute],
        permissionMode: 'discussion',
        maxRounds: 4,
        operationCapture: capture,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        if (call.toolName === 'ask_author') {
          const q = await host.ports.publishNativeReadContextQuestion!({
            operation: original,
            toolOccurrence: occurrence(call),
            params: call.args,
            questionId: 'read-context:reentry',
            choices: choices as NativeReadContextQuestion['choices'],
          });
          const answer = { kind: 'candidate' as const, index: 0, text: q.candidates[0].headline };
          await host.ports.answerNativeReadContextQuestion!({
            projectPath: root,
            sessionId: 'parent',
            ref: q.ref,
            answer,
          });
          return { output: 'Exact scope selected', metadata: { authorAnswer: answer } };
        }
        children = (
          [
            ['A', a, validateA, readyA],
            ['B', b, validateB, readyB],
          ] as const
        ).map(([id, operation, validate, ready]) =>
          host.ports.runNativeChild(
            {
              projectPath: root,
              childSessionId: id,
              parentSessionId: 'parent',
              requestId: operation.originalRequestId,
              role: 'skill-instruction',
              systemPrompt: `CHILD_${id}`,
              taskPrompt: 'Use bounded context.',
              tools: [read],
              toolCandidates: [read],
              resolveTools: () => [read],
              permissionMode: 'discussion',
              maxRounds: 2,
              abort: abort.signal,
              operation: {
                ref: original,
                role: 'skill-instruction',
                source: 'skill-instruction',
                invocationKey: `owned-${id}`,
                attempt: 1,
                localRoot: true,
                toolOccurrence: occurrence(call),
                validateSource: validate,
              },
            },
            async () => {
              ready.resolve();
              await releaseChildren.promise;
              return { output: 'Bounded read complete' };
            },
          ),
        );
        childResults = await Promise.all(children);
        return { output: 'Both owned children complete' };
      },
    );
    try {
      await Promise.race([
        Promise.all([readyA.promise, readyB.promise]),
        run.then((result) => {
          throw new Error(`children not ready:${JSON.stringify({ result, childResults })}`);
        }),
      ]);
      // A -> B -> A reentry calls each genuine source validator once.
      const beforeA = callsA,
        beforeB = callsB;
      mode = 'cross';
      const outer = resolve(a);
      await outerHeld.promise;
      expect(callsA - beforeA).toBe(1);
      expect(callsB - beforeB).toBe(1);
      // B ended, A remains active: B's inherited callback must not borrow A.
      mode = 'plain';
      lateWake.resolve();
      expect(((await late) as { status: string }).status).toBe('qualified');
      expect(callsA - beforeA).toBe(2);
      releaseOuter.resolve();
      expect((await outer).status).toBe('qualified');
      const independentBefore = callsA;
      expect(
        (await Promise.all([resolve(a), resolve(a)])).every((r) => r.status === 'qualified'),
      ).toBe(true);
      expect(callsA - independentBefore).toBe(2);
      mode = 'error';
      expect((await resolve(a)).status).toBe('unavailable');
      mode = 'plain';
      const afterError = callsA;
      expect((await resolve(a)).status).toBe('qualified');
      expect(callsA).toBe(afterError + 1);
      expect((await resolve(a)).status).toBe('qualified');
      if (scenario === 'source-drift')
        writeFileSync(path.join(root, 'settings/style.md'), 'Changed after frozen source.');
      else if (scenario === 'revocation') revokePath(root);
      else {
        abort.abort();
        releaseChildren.resolve();
        await Promise.allSettled([run, ...children]);
      }
      expect((await resolve(a)).status).toBe('unavailable');
    } finally {
      mode = 'plain';
      releaseOuter.resolve();
      lateWake.resolve();
      releaseChildren.resolve();
      abort.abort();
      await Promise.allSettled([run, ...children]);
      await host.close();
      closeDb();
    }
  },
  60000,
);
