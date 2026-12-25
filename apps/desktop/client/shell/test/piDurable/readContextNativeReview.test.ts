import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  episodeOutlinesSchema,
  type ModelRef,
  type NativeReadContextQuestion,
  type NativeReadContextResolution,
  type PiNativeOperationRef,
  type PiNativeToolCall,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';

const factsHook = vi.hoisted(() => ({
  file: '',
  opened: 0,
  onOpen: undefined as undefined | ((count: number) => void),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (
      file: Parameters<typeof actual.openSync>[0],
      flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2],
    ) => {
      if (String(file) === factsHook.file && flags === 'r') factsHook.onOpen?.(++factsHook.opened);
      return actual.openSync(file, flags, mode);
    },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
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
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import Database from 'better-sqlite3';

const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  factsHook.onOpen = undefined;
  factsHook.file = '';
  factsHook.opened = 0;
  while (hosts.length) await hosts.pop()!.close();
});
const tools: PiNativeToolSpec[] = [
  {
    id: 'ask_author',
    description: 'Choose exact reading scope',
    parametersJson: { type: 'object' },
  },
  {
    id: 'query_story',
    description: 'Read the qualified scope',
    parametersJson: { type: 'object' },
  },
  {
    id: 'execute_prompt',
    description: 'Run a genuine descendant',
    parametersJson: { type: 'object' },
  },
];
const occurrence = (call: PiNativeToolCall) => ({
  kind: 'live-tool' as const,
  sourceMessageId: call.sourceMessageId,
  callId: call.callId,
  callIndex: call.callIndex,
  toolName: call.toolName,
});
const params = (time: number) => ({
  question: 'Use the earlier reader window?',
  readContextChoices: [
    {
      episodeId: 'ep-b',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'reader' as const,
        storyTime: time,
      },
    },
  ],
});
interface Step {
  name: string;
  args: unknown;
}
interface Frame {
  steps: Step[];
  index: number;
}
async function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'native-reading-review-'));
  allowPath(root);
  const doc = createEmptyProjectDocument('Native review');
  doc.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'ep-a', index: 0, title: 'Earlier', chapterId: 'first' },
    { id: 'ep-b', index: 7, title: 'Target', chapterId: 'target' },
  ]);
  doc.novel = {
    chapters: [
      { id: 'first', title: 'Earlier', sort_order: 0, sections: [] },
      { id: 'target', title: 'Target', sort_order: 1, sections: [] },
    ],
  };
  saveProject(root, doc);
  mkdirSync(path.join(root, 'chapters'));
  writeFileSync(path.join(root, 'chapters/first.md'), 'Actual earlier source.');
  const frames: Frame[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      const frame = frames.at(-1);
      if (!frame) throw new Error('unowned model frame');
      const step = frame.steps[frame.index++];
      return {
        model: 'bounded',
        text: 'Owned finite response',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        finishReason: step ? 'tool_use' : 'stop',
        ...(step
          ? {
              toolCalls: [
                {
                  id: `call-${frames.length}-${frame.index}`,
                  name: step.name,
                  arguments: JSON.stringify(step.args),
                },
              ],
            }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'native-review',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  gateway.setModelHardLimits('default', 'default', {
    version: 1,
    provenance: 'native-review',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  const operation = { projectPath: root, sessionId: 'root', originalRequestId: 'root-original' };
  const capture = captureNativeAuthorOperation(
    {
      projectPath: root,
      permissionMode: 'discussion',
      tools,
      roleToolCandidates: { 'skill-instruction': tools },
    },
    { planId: 'owned' },
    () => ({ ceilingTokens: 1000000 }),
  );
  async function frame<T>(steps: Step[], run: () => Promise<T>) {
    frames.push({ steps, index: 0 });
    try {
      return await run();
    } finally {
      frames.pop();
    }
  }
  const run = (
    steps: Step[],
    execute: (
      call: PiNativeToolCall,
    ) => Promise<{ output: string; metadata?: Record<string, unknown>; isError?: boolean }>,
  ) =>
    frame(steps, () =>
      host.ports.runNativeTurn(
        {
          ...operation,
          requestId: operation.originalRequestId,
          userContent: 'Choose only the real earlier source.',
          permissionMode: 'discussion',
          modelRef: { keyId: 'owned', modelId: 'bounded' },
          tools,
          operationCapture: capture,
          runPlan: { planId: 'owned' },
          maxRounds: steps.length + 1,
          abort: new AbortController().signal,
          onEvent: () => undefined,
        },
        execute,
      ),
    );
  const publish = async (op: PiNativeOperationRef, call: PiNativeToolCall) =>
    host.ports.publishNativeReadContextQuestion!({
      operation: op,
      toolOccurrence: occurrence(call),
      params: call.args,
      questionId: `read-context:${op.sessionId}:${call.callId}`,
      choices: (call.args as ReturnType<typeof params>).readContextChoices,
    });
  const answer = async (op: PiNativeOperationRef, question: NativeReadContextQuestion) => {
    const value = { kind: 'candidate' as const, index: 0, text: question.candidates[0].headline };
    await host.ports.answerNativeReadContextQuestion!({
      projectPath: root,
      sessionId: op.sessionId,
      ref: question.ref,
      answer: value,
    });
    return { output: 'Exact author answer', metadata: { authorAnswer: value } };
  };
  const read = (op: PiNativeOperationRef, call?: PiNativeToolCall) =>
    host.ports.readNativeReadContext!({
      ...op,
      source: 'ordinary',
      episodeId: 'ep-b',
      ...(call ? { toolOccurrence: occurrence(call) } : {}),
    });
  const drift = () => {
    const file = path.join(root, 'project.yaml');
    writeFileSync(file, readFileSync(file, 'utf8').replace('index: 0', 'index: 4'));
  };
  return { root, host, operation, frame, run, publish, answer, read, drift };
}

it.each([
  'multi-narrow',
  'middle-narrow-leaf-inherit',
  'leaf-widen',
  'ancestor-source-drift',
  'ancestor-cancel',
] as const)(
  'three genuine native levels: %s',
  async (scenario) => {
    const f = await setup();
    let reachedLeaf = false;
    let final: NativeReadContextResolution | undefined;
    let ready!: () => void;
    const leafReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let release!: () => void;
    const leafRelease = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function execute(
      op: PiNativeOperationRef,
      level: number,
      call: PiNativeToolCall,
    ): Promise<{ output: string; metadata?: Record<string, unknown> }> {
      if (call.toolName === 'ask_author') return f.answer(op, await f.publish(op, call));
      if (call.toolName === 'execute_prompt') {
        const child = {
          projectPath: f.root,
          sessionId: `child-${level + 1}`,
          originalRequestId: `child-original-${level + 1}`,
        };
        const time = level === 0 ? 6 : scenario === 'leaf-widen' ? 8 : 4;
        const steps = [
          ...(level === 1 && scenario === 'middle-narrow-leaf-inherit'
            ? []
            : [{ name: 'ask_author', args: params(time) }]),
          { name: level === 0 ? 'execute_prompt' : 'query_story', args: { query: 'earlier' } },
        ];
        await f.frame(steps, () =>
          f.host.ports.runNativeChild(
            {
              childSessionId: child.sessionId,
              parentSessionId: op.sessionId,
              projectPath: f.root,
              requestId: child.originalRequestId,
              role: 'skill-instruction',
              systemPrompt: 'Preserve every ancestor reading bound.',
              taskPrompt: 'Read the real earlier source.',
              tools,
              toolCandidates: tools,
              resolveTools: () => tools,
              permissionMode: 'discussion',
              maxRounds: 3,
              abort: new AbortController().signal,
              operation: {
                ref: op,
                role: 'skill-instruction',
                source: 'skill-instruction',
                invocationKey: `review-child-${level}`,
                attempt: 1,
                localRoot: true,
                toolOccurrence: occurrence(call),
              },
            },
            (next) => execute(child, level + 1, next),
          ),
        );
        return { output: 'Descendant finished' };
      }
      reachedLeaf = true;
      final = await f.read(op, call);
      if (scenario === 'leaf-widen') {
        expect(final).toMatchObject({ status: 'unavailable', reason: 'scope-widened' });
        return { output: JSON.stringify(final) };
      }
      expect(final, JSON.stringify(final)).toMatchObject({
        status: 'qualified',
        context: {
          t: { kind: 'ordinal-bound', ceiling: scenario === 'middle-narrow-leaf-inherit' ? 6 : 4 },
          sessionId: scenario === 'middle-narrow-leaf-inherit' ? 'child-1' : op.sessionId,
        },
      });
      if (scenario === 'ancestor-source-drift') f.drift();
      if (scenario === 'ancestor-cancel') {
        // The human cancellation comes from outside the tool it aborts. Keep the
        // genuine leaf current until the external caller observes root revocation.
        ready();
        await leafRelease;
      }
      if (scenario === 'ancestor-source-drift' || scenario === 'ancestor-cancel') {
        final = await f.read(op, call);
        expect(final).toMatchObject({ status: 'unavailable' });
      }
      return { output: JSON.stringify(final) };
    }
    const running = f.run(
      [
        { name: 'ask_author', args: params(9) },
        { name: 'execute_prompt', args: { task: 'middle' } },
      ],
      (call) => execute(f.operation, 0, call),
    );
    if (scenario === 'ancestor-cancel') {
      await leafReady;
      const db = new Database(path.join(f.root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      const readGeneration = () =>
        (
          db
            .prepare(`SELECT cancel_generation FROM closure_pi_authority WHERE scope='conversation'
      AND scope_id=(SELECT conversation_id FROM closure_pi_session_map WHERE business_id=? AND project_path=? AND map_kind='session')`)
            .get(f.operation.sessionId, f.root) as { cancel_generation: number }
        ).cancel_generation;
      const originalGeneration = readGeneration();
      const cancellation = f.host.ports.cancelNativeOperation!({
        operation: f.operation,
        reason: 'Actual author revokes the root',
      });
      try {
        // Observe actual committed authority, not elapsed time or a fake validator.
        await vi.waitFor(() => expect(readGeneration()).toBeGreaterThan(originalGeneration), {
          timeout: 10000,
        });
      } finally {
        db.close();
        release();
      }
      const cancelled = await cancellation;
      expect(cancelled.cancelledConversations.length).toBeGreaterThanOrEqual(3);
    }
    await running;
    expect(reachedLeaf).toBe(true);
    expect(final).toBeDefined();
  },
  30000,
);

it.each([
  'publication-window',
  'answer-precommit-window',
  'answer-postcommit-window',
  'selection-window',
] as const)(
  'real source drift during native qualification: %s',
  async (scenario) => {
    const f = await setup();
    let rejected = false;
    let final: NativeReadContextResolution | undefined;
    const arm = (open: number) => {
      factsHook.file = path.join(realpathSync.native(path.resolve(f.root)), 'project.yaml');
      factsHook.opened = 0;
      factsHook.onOpen = (count) => {
        if (count === open) {
          factsHook.onOpen = undefined;
          f.drift();
        }
      };
    };
    await f.run(
      [
        { name: 'ask_author', args: params(9) },
        { name: 'query_story', args: { query: 'earlier' } },
      ],
      async (call) => {
        if (call.toolName === 'ask_author') {
          if (scenario === 'publication-window') arm(2); // initial captured facts precede validation/capture; publication must requalify them.
          try {
            const question = await f.publish(f.operation, call);
            if (scenario === 'answer-precommit-window') arm(1);
            if (scenario === 'answer-postcommit-window') arm(3); // precheck and its real live capture read twice; the third read follows the answer write.
            return await f.answer(f.operation, question);
          } catch (error) {
            expect(String(error)).toContain('source-changed');
            rejected = true;
            return {
              output: 'The source changed before the decision was reusable.',
              metadata: { authorAnswer: { kind: 'aborted' } },
            };
          } finally {
            factsHook.onOpen = undefined;
          }
        }
        if (scenario === 'selection-window') arm(1); // queued selected() reads facts after actual host source validation.
        final = await f.read(f.operation, call);
        factsHook.onOpen = undefined;
        expect(final, JSON.stringify(final)).toMatchObject({
          status: 'unavailable',
          reason: 'source-changed',
        });
        return { output: JSON.stringify(final) };
      },
    );
    expect(final).toBeDefined();
    expect(rejected).toBe(scenario !== 'selection-window');
    expect(await f.read(f.operation)).toMatchObject({ status: 'unavailable' });
  },
  30000,
);
