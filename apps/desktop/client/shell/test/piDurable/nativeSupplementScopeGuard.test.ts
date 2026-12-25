// Bounded native protocol fixtures, not HTTP/physical dispatch qualification.
import { afterAll, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
// Resolve the existing shared setup's DB close target while ordinary module
// evaluation is active, then explicitly join the same close at suite teardown.
import { closeDb } from '@closure/storage-engine/db';
afterAll(() => closeDb());
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  HookApi,
  Storage,
  Harness,
  EntryRecord,
  TaskRecord,
} from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord/json';
import {
  qualifyNativeToolInputScope,
  qualifyNativeToolErrorRequest,
  observeNativeToolErrorRound,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeToolRoundEvidence';
import { classifyNativeToolErrorSuffix } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';
import type { WorkbenchInputOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';

type Fault =
  | 'empty'
  | 'duplicate'
  | 'missing-root'
  | 'foreign-submission'
  | 'missing-origin'
  | 'foreign-task'
  | 'input-order'
  | 'live-change'
  | 'foreign-memo'
  | 'equal-entries'
  | 'descending-entries';
type NativeTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
const copy = <T>(value: T): T => structuredClone(value);
function fixture(fault?: Fault, multi = false) {
  const inputs = fault === 'empty' ? [] : fault === 'duplicate' ? [1, 1] : multi ? [1, 3] : [1];
  const submission =
    fault === 'missing-root'
      ? undefined
      : {
          id: 1,
          type: 'input',
          status: 'placed',
          conversationId: 1,
          entry: 2,
          requestId: fault === 'foreign-submission' ? 'foreign' : 'original',
        };
  const origin: WorkbenchInputOrigin = {
    version: 1,
    kind: 'workbench-input',
    conversationId: '1',
    taskId: '10',
    originalRequestId: 'original',
    bindingHash: '0'.repeat(64),
    rootEntryId: 2,
    rootEntryHash: '1'.repeat(64),
    inputs: [
      {
        submissionId: 1,
        requestId: 'original',
        entryId: 2,
        entryHash: '1'.repeat(64),
        supplement: false,
      },
      {
        submissionId: 3,
        requestId: 'workbench-input:owned',
        entryId: 4,
        entryHash: '2'.repeat(64),
        supplement: true,
        acceptanceEntryId: 5,
        acceptanceEntryHash: '3'.repeat(64),
      },
    ],
  };
  if (fault === 'foreign-task') origin.taskId = '11';
  if (fault === 'input-order') origin.inputs.reverse();
  if (fault === 'equal-entries') origin.inputs[1].entryId = 2;
  if (fault === 'descending-entries') origin.inputs[1].entryId = 1;
  const live: {
    run: { taskId: number; inputs: number[] };
    tools?: Array<{ status: string; entry: number }>;
  } = { run: { taskId: 10, inputs } };
  let snapshots = 0,
    writes = 0,
    qualifications = 0;
  let memo: unknown = fault === 'foreign-memo' ? { version: 1, taskId: 999 } : undefined;
  let collision: unknown, onQualification: ((count: number) => void | Promise<void>) | undefined;
  const root = {
    id: 2,
    conversationId: 1,
    kind: 'pi.user',
    model: [{ role: 'user', content: 'root', timestamp: 0 }],
  } as unknown as EntryRecord;
  let entries: EntryRecord[] = [root];
  let generation = {
    id: 10,
    kind: 'pi.generation',
    conversationId: 1,
    abortRequested: false,
    state: { status: 'running', checkpoint: { phase: 'request', attempt: 1, cutoff: 4 } },
  } as unknown as NativeTask;
  const tasks = new Map<number, NativeTask>();
  const api = {
    conversationId: 1,
    taskId: 10,
    snapshot: async () => {
      snapshots++;
      return copy({
        ...live,
        run: {
          ...live.run,
          inputs: fault === 'live-change' && snapshots > 1 ? [1, 3] : live.run.inputs,
        },
      });
    },
    // Production memo is immutable first-writer-wins, including a competing writer.
    memo: async (_name: string, value: unknown, context?: unknown) => {
      if (context !== undefined) {
        writes++;
        if (memo === undefined) memo = copy(collision ?? value);
      }
      return copy(memo);
    },
  } as unknown as HookApi;
  const storage = {
    submission: async () => copy(submission),
    submissionByRequest: async () => copy(submission),
    scanEntries: async () => ({ items: copy(entries), next: undefined }),
    task: async (id: number) => copy(tasks.get(id) ?? generation),
  } as unknown as Storage;
  const harness = { getTask: async () => copy(generation) } as unknown as Harness;
  const qualifyInputs = async () => {
    await onQualification?.(++qualifications);
    return fault === 'missing-origin' ? undefined : copy(origin);
  };
  return {
    input: {
      storage,
      harness,
      api,
      context: BACKGROUND_CONTEXT,
      requestId: 'original',
      qualifyInputs,
    },
    origin,
    live,
    tasks,
    writes: () => writes,
    value: () => copy(memo),
    collide: (winner: unknown) => {
      collision = winner;
    },
    seed: (value: unknown) => {
      if (memo !== undefined && JSON.stringify(memo) !== JSON.stringify(value))
        throw new Error('TEST immutable memo already exists');
      memo ??= copy(value);
    },
    setEntries: (value: EntryRecord[]) => {
      entries = value;
    },
    setGeneration: (value: NativeTask) => {
      generation = value;
    },
    onQualification: (fn: (count: number) => void | Promise<void>) => {
      qualifications = 0;
      onQualification = fn;
    },
    toolRows: () => {
      const assistant = {
        id: 6,
        conversationId: 1,
        byTaskId: 10,
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            stopReason: 'toolUse',
            content: [{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }],
          },
        ],
      } as unknown as EntryRecord;
      const result = {
        id: 7,
        conversationId: 1,
        byTaskId: 11,
        kind: 'pi.tool-result',
        model: [
          { role: 'toolResult', toolCallId: 'call', toolName: 'read', isError: false, content: [] },
        ],
      } as unknown as EntryRecord;
      generation = {
        id: 10,
        kind: 'pi.generation',
        conversationId: 1,
        abortRequested: false,
        state: {
          status: 'waiting',
          checkpoint: { phase: 'tools', assistant: 6, tools: [11], pending: [] },
        },
      } as unknown as NativeTask;
      tasks.set(10, generation);
      tasks.set(11, {
        id: 11,
        kind: 'pi.tool',
        conversationId: 1,
        owner: 10,
        abortRequested: false,
        input: { assistant: 6, callId: 'call' },
        state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 7 } } },
      } as unknown as NativeTask);
      entries = [
        result,
        assistant,
        ...(multi
          ? [
              {
                id: 4,
                conversationId: 1,
                kind: 'closure.workbench-input',
                model: [{ role: 'user', content: 'supplement' }],
              } as unknown as EntryRecord,
            ]
          : []),
        root,
      ];
      live.tools = [{ status: 'done', entry: 7 }];
      return { assistant, result, root };
    },
  };
}
it.each([
  'empty',
  'duplicate',
  'missing-root',
  'foreign-submission',
  'missing-origin',
  'foreign-task',
  'input-order',
  'live-change',
  'foreign-memo',
] as const)(
  'bounded native input protocol rejects %s without writing a task-origin witness',
  async (fault) => {
    const f = fixture(fault, ['missing-origin', 'foreign-task', 'input-order'].includes(fault));
    await expect(qualifyNativeToolInputScope(f.input)).rejects.toThrow('tool-error-rounds:');
    expect(f.writes()).toBe(0);
  },
);
it('bounded original input protocol retains its existing memo shape', async () => {
  const f = fixture(),
    scope = await qualifyNativeToolInputScope(f.input);
  expect(scope.candidate).toEqual({
    version: 1,
    conversationId: 1,
    submissionId: 1,
    requestId: 'original',
    inputEntryId: 2,
    taskId: 10,
  });
  expect(f.value()).toBeUndefined();
  expect(f.writes()).toBe(0);
});
it('bounded multi-input protocol binds ordered proof and the latest admitted boundary', async () => {
  const f = fixture(undefined, true),
    scope = await qualifyNativeToolInputScope(f.input);
  expect(scope.candidate.inputEntryId).toBe(2);
  expect(scope.candidate.boundaryEntryId).toBe(4);
  expect(scope.candidate.submissionId).toBe(1);
  expect(scope.inputOrigin?.inputs.map((item) => item.submissionId)).toEqual([1, 3]);
  expect(f.value()).toBeUndefined();
  expect(f.writes()).toBe(0);
});
it.each(['equal-entries', 'descending-entries'] as const)(
  'bounded entry ordering independently rejects %s after matching submission IDs',
  async (fault) => {
    const f = fixture(fault, true);
    expect(f.origin.inputs.map((item) => item.submissionId)).toEqual(f.live.run.inputs);
    await expect(qualifyNativeToolInputScope(f.input)).rejects.toThrow(
      'workbench-input-origin-unsupported',
    );
    expect(f.writes()).toBe(0);
  },
);
it('failed request qualification cannot manufacture a retry witness', async () => {
  const f = fixture();
  const failed = {
    id: 3,
    conversationId: 1,
    byTaskId: 10,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', stopReason: 'error', content: [] }],
  } as unknown as EntryRecord;
  const root = {
    id: 2,
    conversationId: 1,
    kind: 'pi.user',
    model: [{ role: 'user', content: 'root' }],
  } as unknown as EntryRecord;
  f.setEntries([failed, root]);
  await expect(qualifyNativeToolErrorRequest(f.input)).rejects.toThrow(
    'prepared-predecessor-witness-unsupported',
  );
  expect(f.value()).toBeUndefined();
  expect(f.writes()).toBe(0);
  f.setGeneration({
    id: 10,
    kind: 'pi.generation',
    conversationId: 1,
    abortRequested: false,
    state: { status: 'running', checkpoint: { phase: 'request', attempt: 2, cutoff: 4 } },
  } as unknown as NativeTask);
  await expect(qualifyNativeToolErrorRequest(f.input)).rejects.toThrow(
    'prepared-predecessor-witness-unsupported',
  );
  expect(f.value()).toBeUndefined();
});
it('fully qualified request commits one immutable witness and never overwrites a collision winner', async () => {
  const good = fixture();
  await qualifyNativeToolErrorRequest(good.input);
  expect(good.writes()).toBe(1);
  expect(good.value()).toMatchObject({ requestId: 'original', taskId: 10, inputEntryId: 2 });
  const raced = fixture(),
    winner = {
      version: 1,
      conversationId: 1,
      submissionId: 999,
      requestId: 'foreign',
      inputEntryId: 999,
      taskId: 10,
    };
  raced.collide(winner);
  await expect(qualifyNativeToolErrorRequest(raced.input)).rejects.toThrow(
    'task-origin-memo-mismatch',
  );
  expect(raced.value()).toEqual(winner);
  expect(raced.writes()).toBe(1);
});
it('request refuses a different qualified input set after its history read without committing', async () => {
  const f = fixture(undefined, true);
  vi.spyOn(f.input.storage, 'scanEntries').mockImplementation(async () => {
    f.live.run.inputs[1] = 4;
    f.origin.inputs[1].submissionId = 4;
    f.origin.inputs[1].entryId = 3;
    return {
      items: [
        { id: 4, conversationId: 1, kind: 'closure.workbench-input' } as unknown as EntryRecord,
      ],
      next: undefined,
    };
  });
  await expect(qualifyNativeToolErrorRequest(f.input)).rejects.toThrow(
    'run-changed-during-observation',
  );
  expect(f.writes()).toBe(0);
  expect(f.value()).toBeUndefined();
});
it('after-tools observation requires an already qualified immutable request witness', async () => {
  const f = fixture();
  f.toolRows();
  await expect(
    observeNativeToolErrorRound({
      ...f.input,
      assistant: 6 as never,
      results: [7 as never],
      previousRounds: [],
    }),
  ).rejects.toThrow('qualified-request-witness-missing');
  expect(f.writes()).toBe(0);
});
it('after-tools final slot check detects a change during delayed origin revalidation', async () => {
  const f = fixture(undefined, true);
  const candidate = (await qualifyNativeToolInputScope(f.input)).candidate;
  f.seed(candidate);
  f.toolRows();
  f.onQualification(async (count) => {
    if (count === 2) {
      await Promise.resolve();
      f.live.tools![0].entry = 999;
    }
  });
  await expect(
    observeNativeToolErrorRound({
      ...f.input,
      assistant: 6 as never,
      results: [7 as never],
      previousRounds: [],
    }),
  ).rejects.toThrow('run-changed-during-observation');
  expect(f.value()).toEqual(candidate);
});
it('unrelated terminal natural answer cannot bound the original tool-error suffix', () => {
  const f = fixture(undefined, true),
    { assistant, result, root } = f.toolRows();
  (result.model![0] as { isError: boolean }).isError = true;
  const unrelated = {
    id: 3,
    conversationId: 1,
    byTaskId: 12,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', stopReason: 'stop', content: [] }],
  } as unknown as EntryRecord;
  const task = {
    id: 12,
    kind: 'pi.generation',
    conversationId: 1,
    abortRequested: false,
    state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 3 } } },
  } as unknown as NativeTask;
  f.tasks.set(12, task);
  const scope = {
    conversationId: 1,
    submissionId: 1,
    requestId: 'original',
    inputEntryId: 2,
    boundaryEntryId: 4,
    inputOrigin: f.origin,
    taskId: 10,
    assistantId: 6,
    resultEntryIds: [7],
  };
  const verdict = classifyNativeToolErrorSuffix({
    scope,
    entries: [result, assistant, unrelated, root],
    tasks: f.tasks,
    witnessedRounds: new Map([[10, scope]]),
    completeToInput: true,
    naturalAnswerIds: new Set(),
  });
  expect(verdict.kind).toBe('unsupported');
});
