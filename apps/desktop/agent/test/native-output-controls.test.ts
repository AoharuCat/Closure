import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  NativeDialoguePorts,
  PiNativeTurnEvent,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { RuntimeStreamEvent as AgentStreamEvent } from '../src/types';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { closeDb, loadMessagesFromFile } from '../src/agent/persistence';
import { getBgTaskRegistry } from '../src/runtime/bgTasks';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../client/shell/main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createEmptyProjectDocument, saveProject } from '../../client/shell/main/sync';
import { rmBestEffort } from './rmBestEffort';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')
    >();
  return {
    ...actual,
    resolveModel: (ref: { keyId: string; modelId: string }) => {
      const selected =
        ref.keyId === 'default' && ref.modelId === 'default'
          ? { keyId: 'native-output-fixture', modelId: 'native-output-model' }
          : ref;
      if (selected.keyId !== 'native-output-fixture' || selected.modelId !== 'native-output-model')
        throw new Error('foreign offline native model');
      return {
        ...selected,
        protocol: 'openai-compatible',
        capability: 'text',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'synthetic-never-dispatched',
      };
    },
  };
});
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../src/skill/discovery', () => ({ discoverSkills: async () => [] }));

const observations = vi.hoisted(() => ({
  batches: [] as unknown[],
  snapshots: [] as unknown[],
  results: [] as unknown[],
  dispatches: [] as unknown[],
  logs: [] as string[],
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) =>
      actual.openClosurePiDurableRuntime({
        ...options,
        settings: {
          ...options.settings,
          retry: options.settings?.retry ?? {
            enabled: true,
            maxRetries: 1,
            baseDelayMs: 1,
            maxDelayMs: 5,
          },
        },
      }),
  };
});
vi.mock('@earendil-works/pi-durable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-durable')>();
  return {
    ...actual,
    watchEvents: async (...args: Parameters<typeof actual.watchEvents>) => {
      const stream = await actual.watchEvents(...args);
      observations.snapshots.push(structuredClone(stream.snapshot));
      return {
        ...stream,
        start: (listener: Parameters<typeof stream.start>[0]) =>
          stream.start(async (batch, context) => {
            observations.batches.push(structuredClone(batch));
            return listener(batch, context);
          }),
      };
    },
  };
});

const modelRef = { keyId: 'native-output-fixture', modelId: 'native-output-model' };
const response = (text: string): TextGenerationResponse => ({
  model: modelRef.modelId,
  text,
  finishReason: 'stop',
  usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
});

describe('installed native output controls with an offline gateway transport', () => {
  let projectPath: string;
  let host: ClosureDialogueHost | undefined;
  let snapshot: () => unknown;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(tmpdir(), 'native-output-controls-'));
    saveProject(projectPath, createEmptyProjectDocument('NativeOutput', 'novel'));
    setTaskSlotResolver((slot) => (slot === 'dialogue' ? modelRef : undefined));
    observations.batches.length = 0;
    observations.snapshots.length = 0;
    observations.results.length = 0;
    observations.dispatches.length = 0;
    observations.logs.length = 0;
    snapshot = () => ({});
  });

  afterEach(async () => {
    const beforeClose = structuredClone(snapshot());
    await host?.close();
    writeFileSync(
      path.join(tmpdir(), `native-output-observations-${randomUUID()}.json`),
      JSON.stringify(
        {
          projectPath,
          publicSnapshots: observations.snapshots,
          publicBatches: observations.batches,
          nativeResults: observations.results,
          dispatches: observations.dispatches,
          hostLogs: observations.logs,
          beforeClose,
          state: snapshot(),
        },
        null,
        2,
      ),
    );
    host = undefined;
    setTaskSlotResolver(undefined);
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  async function runtimeFor(
    dispatch: (
      call: GatewayDispatchCall,
      events: PiNativeTurnEvent[],
    ) => Promise<TextGenerationResponse>,
  ) {
    const nativeEvents: PiNativeTurnEvent[] = [];
    host = await openClosureDialogueHost({
      projectPath,
      gateway: createGatewayModels({
        gatewayDispatch: (call) => {
          observations.dispatches.push({
            responseMode: call.responseMode,
            lane: call.payload.request.lane,
            signalAvailable: call.signal !== undefined,
          });
          return dispatch(call, nativeEvents);
        },
      }),
      log: (message) => observations.logs.push(message),
    });
    const ports = host.ports;
    // The shell assembly resolves a concrete default before calling the host. This fixture supplies
    // one explicit offline default at that same port seam, without altering native events/results.
    const nativeDialogue: NativeDialoguePorts = {
      ...ports,
      runNativeTurn: (input, executeTool) =>
        ports
          .runNativeTurn(
            {
              ...input,
              modelRef: input.modelRef ?? modelRef,
              onEvent: (event) => {
                nativeEvents.push(event);
                input.onEvent(event);
              },
            },
            executeTool,
          )
          .then((result) => {
            observations.results.push({ lane: 'session', sessionId: input.sessionId, result });
            return result;
          }),
      runNativeChild: (input, executeTool) =>
        ports
          .runNativeChild(
            {
              ...input,
              modelRef: input.modelRef ?? modelRef,
              onEvent: (event) => {
                nativeEvents.push(event);
                input.onEvent?.(event);
              },
            },
            executeTool,
          )
          .then((result) => {
            observations.results.push({ lane: 'child', sessionId: input.childSessionId, result });
            return result;
          }),
    };
    const runtimeEvents: AgentStreamEvent[] = [];
    const runtime = createWorkflowRuntime({
      nativeDialogue,
      generate: async () => {
        throw new Error('Unexpected separate one-shot generation');
      },
      onRuntimeEvent: (_sessionId, event) => runtimeEvents.push(event),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });
    snapshot = () => ({
      sessionStatus: session.status,
      messages: session.messages,
      nativeEvents,
      runtimeEvents,
    });
    return { runtime, session, runtimeEvents, nativeEvents };
  }

  async function beginStream(call: GatewayDispatchCall, events: PiNativeTurnEvent[]) {
    expect(call.responseMode).toBe('stream');
    expect(call.onDelta).toBeTypeOf('function');
    call.onDelta?.({ type: 'text', delta: '' });
    // Native progress is throttled. Hold this offline transport until its actual start is observed,
    // then send updates separately so cancellation tests exercise the genuine delta seam.
    await vi.waitFor(
      () => expect(events.some((event) => event.kind === 'assistant_start')).toBe(true),
      { timeout: 30_000 },
    );
  }

  async function awaitPublicUpdate(events: AgentStreamEvent[]) {
    await vi.waitFor(() => expect(events.some((event) => event.type === 'delta')).toBe(true), {
      timeout: 10_000,
    });
  }

  it('keeps the observed delta identity on the committed assistant projection', async () => {
    const { runtime, session } = await runtimeFor(async (call, nativeEvents) => {
      await beginStream(call, nativeEvents);
      call.onDelta?.({ type: 'text', delta: 'native answer' });
      await vi.waitFor(
        () =>
          expect(
            nativeEvents.some((event) => event.kind === 'delta' && event.text === 'native answer'),
          ).toBe(true),
        { timeout: 30_000 },
      );
      return response('native answer');
    });
    const events: AgentStreamEvent[] = [];
    await runtime.streamMessage({
      sessionId: session.id,
      content: 'answer',
      abortSignal: new AbortController().signal,
      sendEvent: (event) => events.push(event),
    });
    const delta = events.find((event) => event.type === 'delta');
    const assistant = session.messages.find((message) => message.role === 'assistant');
    expect(delta?.type).toBe('delta');
    expect(assistant?.id).toBe(delta?.type === 'delta' ? delta.data.messageId : undefined);
    expect(assistant?.nativeEntryId).toEqual(expect.any(String));
    expect(assistant?.kind).toBeUndefined();
    expect(session.status).toBe('completed');
  });

  it('preserves only pre-cancel text/reasoning as an observed partial, before aborted done', async () => {
    const controller = new AbortController();
    const { runtime, session } = await runtimeFor(async (call, nativeEvents) => {
      await beginStream(call, nativeEvents);
      call.onDelta?.({ type: 'reasoning', delta: 'observed reasoning' });
      call.onDelta?.({ type: 'text', delta: 'observed partial' });
      return new Promise<never>((_resolve, reject) => {
        call.signal?.addEventListener(
          'abort',
          () => reject(new Error('offline transport stopped')),
          { once: true },
        );
      });
    });
    const events: AgentStreamEvent[] = [];
    const pending = runtime.streamMessage({
      sessionId: session.id,
      content: 'long answer',
      abortSignal: controller.signal,
      sendEvent: (event) => events.push(event),
    });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await awaitPublicUpdate(events);
    controller.abort();
    await assertion;
    const partial = loadMessagesFromFile(projectPath, session.id).find(
      (message) => message.kind === 'aborted_partial',
    );
    expect(partial).toMatchObject({ content: 'observed partial', reasoning: 'observed reasoning' });
    expect(partial?.nativeEntryId).toBeUndefined();
    expect(events.findIndex((event) => event.type === 'assistant')).toBeLessThan(
      events.findIndex((event) => event.type === 'done'),
    );
    expect(events.find((event) => event.type === 'done')).toMatchObject({
      data: { status: 'aborted' },
    });
    expect(session.status).toBe('aborted');
    expect(runtime.getRunState(session.id)?.status).toBe('aborted');
  });

  it('maps a cancelled installed native background child to aborted and retains its observed partial', async () => {
    let calls = 0;
    const { runtime, session, runtimeEvents, nativeEvents } = await runtimeFor(async (call) => {
      if (calls++ === 0) return response('admitted native parent');
      call.onDelta?.({ type: 'text', delta: 'child partial' });
      return new Promise<never>((_resolve, reject) => {
        call.signal?.addEventListener('abort', () => reject(new Error('offline child stopped')), {
          once: true,
        });
      });
    });
    await runtime.sendMessage({
      sessionId: session.id,
      content: 'admit native parent',
      abortSignal: new AbortController().signal,
    });
    expect(session.messages.find((message) => message.role === 'assistant')?.nativeEntryId).toEqual(
      expect.any(String),
    );
    nativeEvents.length = 0;
    observations.batches.length = 0;
    const handle = runtime.runSubagentBackground(session.id, 'researcher', 'long research');
    snapshot = () => ({
      parent: session.messages,
      nativeEvents,
      runtimeEvents,
      childRun: runtime.getRunState(handle.childSessionId),
      child: runtime.getSession(handle.childSessionId),
      background: getBgTaskRegistry().get(handle.taskId),
    });
    try {
      await vi.waitFor(() => expect(calls).toBe(2), { timeout: 30_000 });
      await vi.waitFor(
        () => expect(JSON.stringify(nativeEvents)).toContain('"text":"child partial"'),
        { timeout: 30_000 },
      );
      expect(getBgTaskRegistry().cancel(handle.taskId)).toEqual({ ok: true });
      await vi.waitFor(
        () => expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('aborted'),
        { timeout: 30_000 },
      );
      expect(runtime.getRunState(handle.childSessionId)?.status).toBe('aborted');
      const partial = loadMessagesFromFile(projectPath, handle.childSessionId).find(
        (message) => message.kind === 'aborted_partial',
      );
      expect(partial?.content).toBe('child partial');
      expect(partial?.nativeEntryId).toBeUndefined();
      expect(session.messages.some((message) => message.content === 'child partial')).toBe(false);
    } finally {
      getBgTaskRegistry().cancel(handle.taskId);
      await vi.waitFor(
        () => expect(getBgTaskRegistry().get(handle.taskId)?.status).not.toBe('running'),
        { timeout: 30_000 },
      );
    }
  });

  it('does not let a genuine late offline response revive a cancelled leader answer', async () => {
    let release: ((value: TextGenerationResponse) => void) | undefined;
    const controller = new AbortController();
    const { runtime, session } = await runtimeFor(async (call, nativeEvents) => {
      await beginStream(call, nativeEvents);
      call.onDelta?.({ type: 'text', delta: 'before cancel' });
      return new Promise<TextGenerationResponse>((resolve) => {
        release = resolve;
      });
    });
    const events: AgentStreamEvent[] = [];
    const pending = runtime.streamMessage({
      sessionId: session.id,
      content: 'late request',
      abortSignal: controller.signal,
      sendEvent: (event) => events.push(event),
    });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(events.some((event) => event.type === 'delta')).toBe(true), {
      timeout: 30_000,
    });
    controller.abort();
    release!(response('late native answer'));
    await assertion;
    expect(session.status).toBe('aborted');
    expect(session.messages.some((message) => message.content === 'late native answer')).toBe(
      false,
    );
    expect(events.filter((event) => event.type === 'assistant')).toHaveLength(1);
    expect(session.messages.find((message) => message.kind === 'aborted_partial')?.content).toBe(
      'before cancel',
    );
  });

  it('preserves a genuine native provider timeout as an error even when its text mentions abort', async () => {
    const { runtime, session } = await runtimeFor(async () => {
      throw new Error('timeout: upstream aborted request');
    });
    const events: AgentStreamEvent[] = [];
    await expect(
      runtime.streamMessage({
        sessionId: session.id,
        content: 'failing request',
        abortSignal: new AbortController().signal,
        sendEvent: (event) => events.push(event),
      }),
    ).rejects.toThrow();
    expect(session.status).toBe('error');
    expect(runtime.getRunState(session.id)?.status).toBe('error');
    expect(events.some((event) => event.type === 'error')).toBe(true);
    expect(events.some((event) => event.type === 'done')).toBe(false);
    expect(session.messages.some((message) => message.kind === 'aborted_partial')).toBe(false);
  });
});
