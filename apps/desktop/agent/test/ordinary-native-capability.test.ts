// Caller contract only: public workflow + real preflight parser, mocked native ports.
// No executable lookup, provider dispatch, physical CLI or endpoint qualification.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  creativeBriefSchema,
  slotAssignmentSchema,
  type ModelRef,
  type NativeDialoguePorts,
  type PiNativeTurnInput,
  type SlotAssignment,
} from '@closure/shared-contracts';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { closeDb } from '../src/agent/persistence';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import type { GenerateFn } from '../src/nodes/llm-node';

vi.mock('../src/skill/discovery', () => ({ discoverSkills: vi.fn(async () => []) }));

const http = { keyId: 'TEST-http', modelId: 'TEST-http-primary' };
const cli = { keyId: 'TEST-unused-cli', modelId: 'TEST-cli' };
const judge = { keyId: 'TEST-judge', modelId: 'TEST-preflight' };
const expectedFallbacks = [
  { ref: cli, thinking: { level: 'off' } },
  {
    ref: { keyId: 'TEST-second-http', modelId: 'TEST-backup' },
    thinking: { level: 'custom', custom: 'TEST-native-tier' },
  },
  { ref: { keyId: 'TEST-last-cli', modelId: 'TEST-last' }, thinking: { level: 'low' } },
];
type Entry = 'send' | 'stream';
type Options = {
  primary?: 'http' | 'cli' | 'default';
  capability?: 'ready' | 'false' | 'throws';
  unsupported?: boolean;
  abortInPreflight?: boolean;
  hostDenial?: boolean;
};
const cases: Array<{ projectPath: string; evidence: () => unknown }> = [];

afterEach(() => {
  const failures: unknown[] = [];
  try {
    for (const fixture of cases.splice(0)) {
      try {
        const output = process.env.CALLER_EVIDENCE;
        if (output) {
          mkdirSync(output, { recursive: true });
          writeFileSync(
            path.join(
              output,
              `${expect.getState().currentTestName?.replace(/[^a-zA-Z0-9-]/g, '_')}.json`,
            ),
            JSON.stringify(fixture.evidence(), null, 2),
          );
        }
      } catch (error) {
        failures.push(error);
      }
      try {
        closeDb(fixture.projectPath);
      } catch (error) {
        failures.push(error);
      }
    }
  } finally {
    setTaskSlotResolver(undefined);
    vi.restoreAllMocks();
  }
  if (failures.length)
    throw new AggregateError(failures, 'TEST caller evidence/normal close failures');
});

function fixture(options: Options = {}) {
  const projectPath = mkdtempSync(path.join(os.tmpdir(), 'TEST-ordinary-native-'));
  const seed = path.basename(projectPath);
  writeFileSync(
    path.join(projectPath, 'project.yaml'),
    JSON.stringify({
      meta: { name: seed },
      creative_brief: creativeBriefSchema.parse({ rawRequirement: seed }),
    }),
  );
  const assignment: SlotAssignment = slotAssignmentSchema.parse({
    ...http,
    thinking: 'high',
    fallbacks: [
      { ...cli, thinking: 'off' },
      { keyId: 'TEST-second-http', modelId: 'TEST-backup', thinkingCustom: 'TEST-native-tier' },
      { keyId: 'TEST-last-cli', modelId: 'TEST-last', thinking: 'low' },
    ],
  });
  for (const item of assignment.fallbacks!) Object.freeze(item);
  Object.freeze(assignment.fallbacks);
  Object.freeze(assignment);
  let current: SlotAssignment | undefined =
    options.primary === 'default' ? undefined : options.primary === 'cli' ? { ...cli } : assignment;
  const trace: string[] = [];
  const controller = new AbortController();
  const cause = new Error('TEST configured CLI executable unavailable');
  const generate = vi.fn<GenerateFn>(async (_messages, system, tools, _signal, config) => {
    trace.push('valid-authenticity-preflight');
    expect(system).toContain('真实性预检判断器');
    expect(tools).toEqual([]);
    expect(config?.modelRef).toEqual(judge);
    expect(config?.taskType).toBe('research-precheck');
    expect(config?.fallbacks).toBeUndefined();
    // A mid-preflight settings change must not replace the turn's frozen chain.
    current = { keyId: 'TEST-later-setting', modelId: 'TEST-not-this-turn' };
    if (options.abortInPreflight) controller.abort();
    return {
      content: JSON.stringify({
        suggestions: [
          {
            domain: 'TEST synthetic fixture',
            point: 'TEST response routing',
            covered: true,
            reason: 'TEST synthetic preflight only',
          },
        ],
      }),
      finishReason: 'stop',
    };
  });
  const supportsExternalModel = vi.fn(async (ref?: ModelRef) => {
    trace.push(`physical-capability:${ref?.keyId ?? 'default'}`);
    if (ref?.keyId === cli.keyId || ref?.keyId === 'TEST-last-cli') {
      if (options.capability === 'ready') return true;
      if (options.capability === 'false') return false;
      throw cause;
    }
    return false;
  });
  const supportsNativeModel = vi.fn(async (_ref?: ModelRef) => !options.unsupported);
  const resolveExternalTurnMode = vi.fn(async (ref?: ModelRef) =>
    ref?.keyId === cli.keyId ? ('text-only' as const) : undefined,
  );
  const runNativeTurn = vi.fn(async (input: PiNativeTurnInput) => {
    trace.push('native-main');
    if (options.hostDenial)
      return {
        status: 'error' as const,
        error: 'TEST host selected CLI fallback refused: executable unavailable',
      };
    input.onEvent?.({
      kind: 'assistant',
      messageId: 'TEST-native-main-answer',
      nativeEntryId: 'TEST-native-answer',
      text: 'TEST native main answer',
      toolCalls: [],
    });
    return {
      status: 'completed' as const,
      answerEntryId: 'TEST-native-answer',
      content: 'TEST native main answer',
    };
  });
  const ports: NativeDialoguePorts = {
    isProjectNativeActive: vi.fn(async () => true),
    supportsNativeModel,
    supportsExternalModel,
    resolveExternalTurnMode,
    runNativeTurn,
    runNativeChild: vi.fn(async () => {
      throw new Error('TEST unexpected child');
    }),
    runNativeCard: vi.fn(async () => {
      throw new Error('TEST unexpected card');
    }),
    sealCardRun: vi.fn(async () => {
      throw new Error('TEST unexpected seal');
    }),
    cancelCardRuns: vi.fn(async () => {
      throw new Error('TEST unexpected card cancellation');
    }),
    runNativeOneShot: vi.fn(async () => {
      throw new Error('TEST unexpected one-shot port');
    }),
    cancelNativeRun: vi.fn(async () => {
      throw new Error('TEST unexpected native cancellation');
    }),
    recordExternalTurn: vi.fn(async () => ({ nativeEntryId: 'TEST-external' })),
  };
  setTaskSlotResolver((slot) =>
    slot === 'dialogue' ? current : slot === 'review-judge' ? judge : undefined,
  );
  const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
  const session = runtime.createSession({ agentName: 'writer', projectPath });
  cases.push({
    projectPath,
    evidence: () => ({
      scope:
        'Public ordinary workflow and actual preflight parser; mocked native consumer/capability only; no physical provider/CLI execution',
      options,
      trace,
      preflights: generate.mock.calls.map((args) => ({
        system: args[1],
        tools: args[2].map((tool) => tool.id),
        config: args[4],
      })),
      capabilities: supportsExternalModel.mock.calls,
      nativeCapabilities: supportsNativeModel.mock.calls,
      transportMetadata: resolveExternalTurnMode.mock.calls,
      nativeRequests: runNativeTurn.mock.calls.map(([input]) => input),
      projectPath,
      runState: runtime.getRunState(session.id),
      frozenAssignment: assignment,
    }),
  });
  const invoke = async (entry: Entry) => {
    const input = {
      sessionId: session.id,
      content: 'TEST ordinary author input',
      abortSignal: controller.signal,
    };
    if (entry === 'stream') return runtime.streamMessage({ ...input, sendEvent: vi.fn() });
    return runtime.sendMessage(input);
  };
  return {
    invoke,
    ports,
    runtime,
    session,
    generate,
    runNativeTurn,
    supportsExternalModel,
    supportsNativeModel,
    trace,
    cause,
    assignment,
    controller,
  };
}

it.each(['send', 'stream'] as const)(
  '%s HTTP primary preserves the frozen fallback chain without qualifying unused CLI after valid preflight',
  async (entry) => {
    const test = fixture();
    await test.invoke(entry);
    expect(test.generate).toHaveBeenCalledTimes(1);
    expect(test.supportsExternalModel.mock.calls).toEqual([[http]]);
    expect(test.supportsNativeModel.mock.calls).toEqual([[http]]);
    expect(test.runNativeTurn).toHaveBeenCalledTimes(1);
    const input = test.runNativeTurn.mock.calls[0][0];
    expect(input.modelRef).toEqual(http);
    expect(input.fallbacks).toEqual(expectedFallbacks);
    expect(input.thinkingLevel).toBe('high');
    expect(input.userContent).toContain('TEST ordinary author input');
    expect(input.userContent).toContain('TEST response routing');
    expect(test.trace).toEqual([
      'valid-authenticity-preflight',
      'physical-capability:TEST-http',
      'native-main',
    ]);
    expect(test.runtime.getRunState(test.session.id)?.status).toBe('completed');
  },
);

it('CLI primary still propagates unavailable executable capability after valid preflight', async () => {
  const test = fixture({ primary: 'cli' });
  await expect(test.invoke('stream')).rejects.toBe(test.cause);
  expect(test.generate).toHaveBeenCalledTimes(1);
  expect(test.supportsExternalModel.mock.calls).toEqual([[cli]]);
  expect(test.supportsNativeModel).not.toHaveBeenCalled();
  expect(test.runNativeTurn).not.toHaveBeenCalled();
});

it('CLI primary still refuses a false selected capability without native or legacy dispatch', async () => {
  const test = fixture({ primary: 'cli', capability: 'false' });
  await expect(test.invoke('send')).rejects.toThrow(
    'native-agent-loop:model-unsupported:cli-native-capability-unavailable',
  );
  expect(test.generate).toHaveBeenCalledTimes(1);
  expect(test.supportsExternalModel.mock.calls).toEqual([[cli]]);
  expect(test.supportsNativeModel).not.toHaveBeenCalled();
  expect(test.runNativeTurn).not.toHaveBeenCalled();
});

it('CLI primary with qualified capability retains the selected text-only native path', async () => {
  const test = fixture({ primary: 'cli', capability: 'ready' });
  await test.invoke('stream');
  expect(test.supportsExternalModel.mock.calls).toEqual([[cli]]);
  expect(test.supportsNativeModel).not.toHaveBeenCalled();
  expect(test.runNativeTurn).toHaveBeenCalledTimes(1);
  expect(test.runNativeTurn.mock.calls[0][0]).toMatchObject({
    modelRef: cli,
    externalMode: 'text-only',
    tools: [],
  });
  expect(test.generate).toHaveBeenCalledTimes(1);
});

it('unsupported HTTP primary refuses before native dispatch and never probes unused CLI', async () => {
  const test = fixture({ unsupported: true });
  await expect(test.invoke('stream')).rejects.toThrow(
    'native-agent-loop:model-unsupported:TEST-http:TEST-http-primary',
  );
  expect(test.supportsExternalModel.mock.calls).toEqual([[http]]);
  expect(test.supportsNativeModel.mock.calls).toEqual([[http]]);
  expect(test.runNativeTurn).not.toHaveBeenCalled();
  expect(test.generate).toHaveBeenCalledTimes(1);
});

it('abort during valid preflight prevents main capability qualification and native dispatch', async () => {
  const test = fixture({ abortInPreflight: true });
  await expect(test.invoke('stream')).rejects.toMatchObject({ name: 'AbortError' });
  expect(test.generate).toHaveBeenCalledTimes(1);
  expect(test.supportsExternalModel).not.toHaveBeenCalled();
  expect(test.runNativeTurn).not.toHaveBeenCalled();
});

it('default primary retains undefined capability and absent model and fallback metadata', async () => {
  const test = fixture({ primary: 'default' });
  await test.invoke('send');
  expect(test.supportsExternalModel.mock.calls).toEqual([[undefined]]);
  expect(test.supportsNativeModel.mock.calls).toEqual([[undefined]]);
  const input = test.runNativeTurn.mock.calls[0][0];
  expect(input).not.toHaveProperty('modelRef');
  expect(input).not.toHaveProperty('fallbacks');
  expect(test.generate).toHaveBeenCalledTimes(1);
});

it('selected fallback refusal from the mocked host remains an error without caller replay', async () => {
  const test = fixture({ hostDenial: true });
  await expect(test.invoke('stream')).rejects.toThrow(
    'TEST host selected CLI fallback refused: executable unavailable',
  );
  expect(test.runNativeTurn).toHaveBeenCalledTimes(1);
  expect(test.runNativeTurn.mock.calls[0][0].fallbacks).toEqual(expectedFallbacks);
  expect(test.supportsExternalModel.mock.calls).toEqual([[http]]);
  expect(test.generate).toHaveBeenCalledTimes(1);
  expect(test.runtime.getRunState(test.session.id)?.status).toBe('error');
});
