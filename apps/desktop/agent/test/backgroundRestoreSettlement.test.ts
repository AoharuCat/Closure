import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { createWorkflowRuntime, _setAuthorProfilePathForTest } from '../src/runtime/workflow';
import { createSubagentRuntime } from '../src/runtime/subagent';
import { createPermissionService } from '../src/runtime/permission';
import {
  BgTaskRegistry,
  BG_TASK_TIMEOUT_MS,
  getBgTaskRegistry,
  loadBgTaskRecords,
  saveBgTaskRecords,
} from '../src/runtime/bgTasks';
import {
  appendMessageToFile,
  closeDb,
  loadMessagesFromFile,
  loadSessionMeta,
  sealProjectPersistence,
  withProjectPersistenceAdmission,
} from '../src/agent/persistence';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

const fault = vi.hoisted(() => ({ file: '' }));
vi.mock('@closure/shared-contracts/fs/atomicWrite', async (original) => {
  const actual = await original<typeof import('@closure/shared-contracts/fs/atomicWrite')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (args[0] === fault.file) throw new Error('actual-registry-persistence-failure');
      return actual.atomicWriteFileSync(...args);
    },
  };
});
vi.mock('../src/skill/discovery', () => ({ discoverSkills: vi.fn(async () => []) }));
const retained: string[] = [];
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-settlement-'));
  retained.push(dir);
  return dir;
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const msg = (id: string) => ({ id, role: 'user' as const, content: id, createdAt: 1 });
afterEach(() => {
  fault.file = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  getBgTaskRegistry().__clearForTest();
  for (const dir of retained.splice(0)) {
    closeDb(dir);
    rmBestEffort(dir);
  }
  _setAuthorProfilePathForTest(null);
});

describe('actual accepted background settlement resources', () => {
  it('joins a child that outlives its parent through status, registry and awaited wake persistence; refuses new writers', async () => {
    const a = project(),
      b = project(),
      entered = deferred(),
      model = deferred(),
      wake = deferred(),
      wakeDone = deferred();
    _setAuthorProfilePathForTest(path.join(a, 'author-profile.md'));
    const generate = vi.fn(async () => {
      entered.resolve();
      await model.promise;
      return { content: 'actual child answer', finishReason: 'stop' as const };
    });
    const runtime = createWorkflowRuntime({
      generate,
      nativeDialogue: {
        ...scriptedNativePorts(generate),
        readNativeWorkbenchPolicy: async () => 'discussion',
      },
    });
    const parent = runtime.createSession({
      agentName: 'writer',
      projectPath: a,
      mode: 'discussion',
    });
    const notify = vi.spyOn(runtime, 'notifyLeaderEvent').mockImplementation(async () => {
      expect(loadBgTaskRecords(a)?.[0].status).toBe('completed');
      wake.resolve();
      await wakeDone.promise;
      appendMessageToFile(a, parent.id, msg('actual-wake-finally'));
      return true;
    });
    const handle = await withProjectPersistenceAdmission(a, async () =>
      runtime.runSubagentBackground(parent.id, 'researcher', 'retained child', { notify: 'wake' }),
    );
    await vi.waitFor(() => expect(generate).toHaveBeenCalled(), { timeout: 10_000 });
    await entered.promise;
    const hold = sealProjectPersistence(a);
    let done = false;
    const drain = hold.drain().then(() => {
      done = true;
    });
    expect(() => runtime.runSubagentBackground(parent.id, 'researcher', 'new')).toThrow(
      'project-restore-in-progress',
    );
    expect(() => appendMessageToFile(a, parent.id, msg('unrelated-late'))).toThrow(
      'project-restore-in-progress',
    );
    appendMessageToFile(b, 'other', msg('other-project-continues'));
    expect(done).toBe(false);
    model.resolve();
    await wake.promise;
    expect(runtime.getSession(handle.childSessionId)?.status).toBe('completed');
    expect(loadSessionMeta(a, handle.childSessionId)?.status).toBe('completed');
    expect(loadMessagesFromFile(a, handle.childSessionId).map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(done).toBe(false);
    wakeDone.resolve();
    await drain;
    hold.assertSealed();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(loadMessagesFromFile(a, parent.id).map((message) => message.id)).toEqual([
      'actual-wake-finally',
    ]);
    expect(loadMessagesFromFile(b, 'other')).toHaveLength(1);
    hold.release();
  });

  it('retains the actual independent child abort/status finally after its parent admission has ended', async () => {
    const a = project(),
      entered = deferred(),
      leave = deferred();
    const runtime = createWorkflowRuntime();
    const parent = runtime.createSession({ agentName: 'writer', projectPath: a });
    const subagents = createSubagentRuntime({
      runtime,
      narrowPermission: () => createPermissionService({ rules: [] }),
    });
    const handle = await withProjectPersistenceAdmission(a, async () =>
      subagents.dispatchBackground({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'abort later',
        signal: new AbortController().signal,
        complete: async ({ session }) => {
          entered.resolve();
          await leave.promise;
          appendMessageToFile(a, session.id, msg('accepted-abort-tail'));
          throw new DOMException('actual abort', 'AbortError');
        },
      }),
    );
    await entered.promise;
    const hold = sealProjectPersistence(a);
    const drain = hold.drain();
    leave.resolve();
    expect(await handle.outcome).toEqual({ status: 'aborted' });
    await drain;
    expect(loadSessionMeta(a, handle.childSessionId)?.status).toBe('aborted');
    expect(loadMessagesFromFile(a, handle.childSessionId)[0].id).toBe('accepted-abort-tail');
    hold.release();
  });

  it('does not use watchdog terminal status as a replacement for joining the original outcome', async () => {
    vi.useFakeTimers();
    const a = project(),
      outcome = deferred<{ status: 'completed'; content: string }>();
    const registry = new BgTaskRegistry();
    const handle = registry.dispatchBg({
      projectPath: a,
      parentSessionId: 'parent',
      role: 'worker',
      prompt: 'late',
      notify: 'silent',
      start: () => ({ childSessionId: 'child', outcome: outcome.promise }),
    });
    const hold = sealProjectPersistence(a);
    let done = false;
    const drain = hold.drain().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS);
    expect(registry.get(handle.taskId)?.status).toBe('failed');
    expect(done).toBe(false);
    outcome.resolve({ status: 'completed', content: 'late actual result' });
    await drain;
    expect(loadBgTaskRecords(a)?.[0].result?.content).toBe('late actual result');
    expect(registry.get(handle.taskId)?.status).toBe('completed');
    hold.release();
    registry.__clearForTest();
  });

  it('surfaces actual final registry persistence failure to the restore drain, retaining the previous durable row', async () => {
    const a = project(),
      outcome = deferred<{ status: 'completed'; content: string }>(),
      notified = vi.fn(async () => {}),
      registry = new BgTaskRegistry();
    registry.dispatchBg({
      projectPath: a,
      parentSessionId: 'parent',
      role: 'worker',
      prompt: 'disk failure',
      notify: 'wake',
      start: () => ({ childSessionId: 'child', outcome: outcome.promise }),
      onSettled: notified,
    });
    const file = path.join(a, WORKSPACE_DIRECTORY_NAME, 'bg-tasks.json'),
      before = fs.readFileSync(file),
      hold = sealProjectPersistence(a);
    const drain = hold.drain();
    fault.file = file;
    outcome.resolve({ status: 'completed', content: 'real answer' });
    await expect(drain).rejects.toThrow('restore-persistence-drain-failed');
    hold.assertSealed();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(loadBgTaskRecords(a)?.[0].status).toBe('running');
    expect(notified).not.toHaveBeenCalled();
    registry.__clearForTest();
  });

  it('joins and reports a failed actual notification tail after preserving the completed registry result', async () => {
    const a = project(),
      outcome = deferred<{ status: 'completed'; content: string }>(),
      registry = new BgTaskRegistry();
    registry.dispatchBg({
      projectPath: a,
      parentSessionId: 'parent',
      role: 'worker',
      prompt: 'wake failure',
      notify: 'wake',
      start: () => ({ childSessionId: 'child', outcome: outcome.promise }),
      onSettled: async () => {
        appendMessageToFile(a, 'parent', msg('partial-wake'));
        throw new Error('actual-wake-tail-failure');
      },
    });
    const hold = sealProjectPersistence(a),
      drain = hold.drain();
    outcome.resolve({ status: 'completed', content: 'retained answer' });
    await expect(drain).rejects.toThrow('restore-persistence-drain-failed');
    expect(loadBgTaskRecords(a)?.[0].result?.content).toBe('retained answer');
    expect(loadMessagesFromFile(a, 'parent')[0].id).toBe('partial-wake');
    hold.assertSealed();
    registry.__clearForTest();
  });

  it('guards direct registry persistence and cold reconciliation before changing accepted data', async () => {
    const a = project(),
      registry = new BgTaskRegistry();
    saveBgTaskRecords(a, []);
    const file = path.join(a, WORKSPACE_DIRECTORY_NAME, 'bg-tasks.json'),
      before = fs.readFileSync(file),
      hold = sealProjectPersistence(a);
    expect(() => saveBgTaskRecords(a, [])).toThrow('project-restore-in-progress');
    expect(() => registry.reconcileInterrupted(a)).toThrow('project-restore-in-progress');
    expect(fs.readFileSync(file)).toEqual(before);
    await hold.drain();
    hold.release();
    registry.__clearForTest();
  });
});
