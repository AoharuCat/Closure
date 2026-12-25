import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkerEndpoint,
  type WorkerService,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/worker';
import {
  PROTOCOL,
  routeOf,
  type ObservationMessage,
  type ReplyMessage,
  type WorkMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';
import { LocalEmbeddingError } from '@closure/pi-runtime-host/model/localEmbedding/types';

const observe = vi.fn<(message: ObservationMessage) => void>();
beforeEach(() => {
  observe.mockClear();
});
afterEach(() => {
  expect(observe).not.toHaveBeenCalled();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function request(physical: number, operation: WorkMessage['operation'] = 'infer'): WorkMessage {
  return {
    protocol: PROTOCOL,
    session: 'controlled-worker',
    epoch: 1,
    physical,
    operation,
    kind: 'request',
    payload: [],
  };
}
function harness(overrides: Partial<WorkerService> = {}) {
  const replies: ReplyMessage[] = [];
  const faults: unknown[] = [];
  const order: string[] = [];
  let next = deferred<ReplyMessage>();
  const service: WorkerService = {
    async initialize() {
      return null;
    },
    async perform() {
      return 'value';
    },
    async dispose() {},
    ...overrides,
  };
  const endpoint = createWorkerEndpoint(
    {
      observe,
      async reply(message) {
        replies.push(message);
        order.push('ack:' + message.operation);
        next.resolve(message);
        next = deferred();
      },
      fault: (error) => {
        faults.push(error);
      },
      close: () => {
        order.push('close');
      },
    },
    service,
  );
  const send = async (message: WorkMessage) => {
    const reply = next.promise;
    endpoint.receive(message);
    return reply;
  };
  return {
    endpoint,
    send,
    replies,
    faults,
    order,
    async initialize() {
      await send(request(1, 'initialize'));
    },
  };
}
describe('controlled worker endpoint', () => {
  it('does not acknowledge canceled physical work before the operation settles', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    let signal: AbortSignal | undefined;
    const h = harness({
      async perform(_operation, _payload, _request, ownedSignal) {
        signal = ownedSignal;
        entered.resolve();
        await gate.promise;
        ownedSignal.throwIfAborted();
        return null;
      },
    });
    await h.initialize();
    const message = request(2);
    const reply = h.send(message);
    await entered.promise;
    h.endpoint.receive({ ...routeOf(message), kind: 'cancel' });
    expect(signal?.aborted).toBe(true);
    expect(h.replies).toHaveLength(1);
    gate.resolve();
    expect((await reply).outcome).toMatchObject({ ok: false, code: 'selection-changed' });
  });
  it('tolerates cancellation after physical settlement before parent acknowledgment delivery', async () => {
    const replyStarted = deferred<void>();
    const deliverReply = deferred<void>();
    const initialized = deferred<void>();
    const subsequent = deferred<void>();
    const faults: unknown[] = [];
    let calls = 0;
    const endpoint = createWorkerEndpoint(
      {
        observe,
        async reply(message) {
          if (message.operation === 'initialize') initialized.resolve();
          else if (message.physical === 2) {
            replyStarted.resolve();
            await deliverReply.promise;
          } else subsequent.resolve();
        },
        fault(error) {
          faults.push(error);
        },
        close() {},
      },
      {
        async initialize() {
          return null;
        },
        async perform() {
          ++calls;
          return null;
        },
        async dispose() {},
      },
    );
    endpoint.receive(request(1, 'initialize'));
    await initialized.promise;
    endpoint.receive(request(2));
    await replyStarted.promise;
    // Physical completion is known to the worker; the parent still owns the
    // pending call and can send this cancellation before observing its reply.
    endpoint.receive({ ...routeOf(request(2)), kind: 'cancel' });
    expect(faults).toHaveLength(0);
    deliverReply.resolve();
    endpoint.receive(request(3));
    await subsequent.promise;
    expect(calls).toBe(2);
    expect(faults).toHaveLength(0);
    endpoint.receive({ ...routeOf(request(2)), session: 'other-residency', kind: 'cancel' });
    expect(faults).toHaveLength(1);
  });
  it('refuses gaps in the issued physical prefix before starting work', async () => {
    let calls = 0;
    const h = harness({
      async perform() {
        ++calls;
        return null;
      },
    });
    await h.initialize();
    h.endpoint.receive(request(3));
    expect(h.faults).toHaveLength(1);
    expect(calls).toBe(0);
    h.endpoint.receive({ ...routeOf(request(2)), kind: 'cancel' });
    expect(h.faults).toHaveLength(2);
    expect(h.replies).toHaveLength(1);
  });
  it('rejects duplicate private physical IDs without starting a second operation', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    let calls = 0;
    const h = harness({
      async perform() {
        ++calls;
        entered.resolve();
        await gate.promise;
        return null;
      },
    });
    await h.initialize();
    const message = request(2);
    const reply = h.send(message);
    await entered.promise;
    h.endpoint.receive(message);
    expect(h.faults).toHaveLength(1);
    expect(calls).toBe(1);
    gate.resolve();
    await reply;
  });
  it('rejects old workers epochs and unknown cancels', async () => {
    const h = harness();
    await h.initialize();
    h.endpoint.receive({ ...request(2), epoch: 2 });
    h.endpoint.receive({ ...routeOf(request(99)), kind: 'cancel' });
    expect(h.faults).toHaveLength(2);
    expect(h.replies).toHaveLength(1);
  });
  it('orders physical disposal then shutdown acknowledgment then close', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = harness({
      async dispose() {
        h.order.push('dispose');
        entered.resolve();
        await gate.promise;
        h.order.push('disposed');
      },
    });
    await h.initialize();
    const shutting = h.send(request(2, 'shutdown'));
    await entered.promise;
    expect(h.order).toEqual(['ack:initialize', 'dispose']);
    gate.resolve();
    await shutting;
    await Promise.resolve();
    expect(h.order).toEqual(['ack:initialize', 'dispose', 'disposed', 'ack:shutdown']);
    h.endpoint.receive({ ...routeOf(request(2, 'shutdown')), kind: 'commit-exit' });
    expect(h.order.at(-1)).toBe('close');
  });
  it('retains failed disposal and never closes on a failed shutdown', async () => {
    const h = harness({
      async dispose() {
        throw new LocalEmbeddingError('disposal-failed', 'controlled retained handle');
      },
    });
    await h.initialize();
    const reply = await h.send(request(2, 'shutdown'));
    expect(reply.outcome).toMatchObject({ ok: false, code: 'disposal-failed' });
    expect(h.order).not.toContain('close');
  });
  it('refuses shutdown while a native operation remains physically active', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = harness({
      async perform() {
        entered.resolve();
        await gate.promise;
        return null;
      },
    });
    await h.initialize();
    const work = h.send(request(2));
    await entered.promise;
    h.endpoint.receive(request(3, 'shutdown'));
    expect(h.faults).toHaveLength(1);
    expect(h.order).not.toContain('close');
    gate.resolve();
    await work;
  });
  it('does not reopen admission after a protocol fault during initialization', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    let calls = 0;
    const h = harness({
      async initialize() {
        entered.resolve();
        await gate.promise;
        return null;
      },
      async perform() {
        ++calls;
        return null;
      },
    });
    const initializing = h.send(request(1, 'initialize'));
    await entered.promise;
    h.endpoint.receive({ ...request(2), session: 'old-worker' });
    gate.resolve();
    await initializing;
    h.endpoint.receive(request(3));
    expect(h.faults).toHaveLength(2);
    expect(calls).toBe(0);
  });
  it('requires an exact shutdown route for the parent exit commit', async () => {
    const h = harness();
    await h.initialize();
    await h.send(request(2, 'shutdown'));
    h.endpoint.receive({ ...routeOf(request(2, 'shutdown')), epoch: 9, kind: 'commit-exit' });
    expect(h.faults).toHaveLength(1);
    expect(h.order).not.toContain('close');
  });
  it('refuses an exit commit while physical disposal is incomplete', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = harness({
      async dispose() {
        entered.resolve();
        await gate.promise;
      },
    });
    await h.initialize();
    const reply = h.send(request(2, 'shutdown'));
    await entered.promise;
    h.endpoint.receive({ ...routeOf(request(2, 'shutdown')), kind: 'commit-exit' });
    expect(h.faults).toHaveLength(1);
    expect(h.order).not.toContain('close');
    gate.resolve();
    await reply;
    expect(h.order).not.toContain('close');
  });
});
