import { EventEmitter } from 'node:events';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  createElectronEmbeddingTransport,
  createNodeComponentTransport,
  type UtilityLauncher,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';
import { RuntimeBroker } from '@closure/pi-runtime-host/model/localEmbedding/owner/broker';
import { ResidencyOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/lifecycle';
import type { TransportEvent } from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: vi.fn() };
});
function nodeFixture() {
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    send() {
      return true;
    },
    kill: vi.fn(() => true),
  });
  vi.mocked(fork).mockReturnValueOnce(child as unknown as ChildProcess);
  const executable = path.resolve('fixed-controlled-node.exe');
  const transport = createNodeComponentTransport(executable, {
    workerEntry: path.resolve('worker.cjs'),
    runtimeDirectory: path.resolve('runtime'),
    modelDirectory: path.resolve('identity.onnx'),
  });
  return { child, executable, transport };
}

it('binds the admitted Electron API while withholding fatal diagnostic reports', () => {
  const child = Object.assign(new EventEmitter(), {
    postMessage() {},
    kill() {
      return true;
    },
  });
  let options: unknown;
  // Explicit controlled port only; production launcher is typed directly from Electron utilityProcess.
  const utility = {
    fork(_entry: string, _args: string[], value: unknown) {
      options = value;
      return child;
    },
  } as unknown as UtilityLauncher;
  const transport = createElectronEmbeddingTransport(utility, {
    workerEntry: path.resolve('worker.cjs'),
    runtimeDirectory: path.resolve('runtime'),
    modelDirectory: path.resolve('model'),
  });
  const events: TransportEvent[] = [];
  transport.listen((event) => events.push(event));
  child.emit('error', 'FatalError', 'private-location', 'private-diagnostic-report');
  expect(options).toMatchObject({ stdio: 'inherit' });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ kind: 'error', error: new Error('Owned utility FatalError') });
  expect(String((events[0] as { error: Error }).error)).not.toContain('private');
  child.emit('exit', 1);
  expect(events[1]).toEqual({ kind: 'exit', evidence: { code: 1, signal: null } });
});
it('settles confirmed never-started handle close separately from actual process exit', async () => {
  const h = nodeFixture();
  const broker = new RuntimeBroker(h.transport, 1);
  const owner = new ResidencyOwner(async (_epoch, retain) => {
    const residency = { broker, async unload() {} };
    retain(residency);
    return residency;
  });
  await owner.open();
  const work = broker.request('initialize', null);
  const rejected = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
  h.child.emit(
    'error',
    Object.assign(new Error('controlled spawn failure'), {
      code: 'ENOENT',
      syscall: 'spawn ' + h.executable,
    }),
  );
  expect(broker.settled).toBe(false);
  expect(broker.evidence.inflight).toBe(1);
  h.child.emit('close', -1, null);
  await rejected;
  expect(broker.evidence).toMatchObject({
    neverStarted: { kind: 'never-started', handleClosed: true, spawnError: 'ENOENT' },
    exit: null,
    inflight: 0,
  });
  await owner.retireFailed();
  expect(h.child.kill).not.toHaveBeenCalled();
});
it('keeps an already spawned child uncertain after error and close without positive exit', async () => {
  const h = nodeFixture();
  const broker = new RuntimeBroker(h.transport, 1);
  h.child.emit('spawn');
  const work = broker.request('initialize', null);
  const rejected = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
  h.child.emit(
    'error',
    Object.assign(new Error('controlled later error'), {
      code: 'ENOENT',
      syscall: 'spawn ' + h.executable,
    }),
  );
  h.child.emit('close', 1, null);
  expect(broker.settled).toBe(false);
  expect(broker.evidence).toMatchObject({ neverStarted: null, exit: null, inflight: 1 });
  const retirement = broker.retireFailed();
  expect(h.child.kill).toHaveBeenCalledTimes(1);
  h.child.emit('exit', 1, null);
  await rejected;
  await retirement;
});
it('does not infer unsuccessful creation from a generic pre-spawn IPC error and close', async () => {
  const h = nodeFixture();
  const broker = new RuntimeBroker(h.transport, 1);
  const work = broker.request('initialize', null);
  const rejected = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
  h.child.emit('error', new Error('controlled generic IPC error'));
  h.child.emit('close', 1, null);
  expect(broker.settled).toBe(false);
  expect(broker.evidence.neverStarted).toBeNull();
  h.child.emit('spawn');
  h.child.emit('exit', 1, null);
  await rejected;
});
