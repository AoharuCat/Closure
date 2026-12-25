import { describe, expect, it } from 'vitest';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { RuntimeBroker } from '@closure/pi-runtime-host/model/localEmbedding/owner/broker';
import { ResidencyOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/lifecycle';
import {
  PROTOCOL,
  routeOf,
  type OwnedTransport,
  type ReplyMessage,
  type TransportEvent,
  type WorkMessage,
  type CancelMessage,
  type ExitCommitMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function controlled(epoch = 1) {
  let sink!: (event: TransportEvent) => void;
  const messages: (WorkMessage | CancelMessage | ExitCommitMessage)[] = [];
  const sent = deferred<void>();
  let retirements = 0;
  let sendFailure = false;
  const port: OwnedTransport = {
    listen(listener) {
      sink = listener;
      return () => {};
    },
    send(message) {
      messages.push(message);
      sent.resolve();
      if (sendFailure) throw new Error('controlled send error');
    },
    retire() {
      ++retirements;
    },
  };
  const broker = new RuntimeBroker(port, epoch);
  function ack(
    index: number,
    patch: Partial<ReplyMessage> = {},
    outcome: ReplyMessage['outcome'] = { ok: true, value: 'settled' },
  ) {
    sink({
      kind: 'message',
      value: { ...routeOf(messages[index]), kind: 'settled', outcome, ...patch },
    });
  }
  return {
    broker,
    messages,
    sent: sent.promise,
    ack,
    event: (event: TransportEvent) => sink(event),
    exit: (code = 0) => sink({ kind: 'exit', evidence: { code, signal: null } }),
    failSend: () => {
      sendFailure = true;
    },
    get retirements() {
      return retirements;
    },
  };
}

describe('controlled physical owner', () => {
  it('correlates only private session epoch and physical operation IDs', async () => {
    const h = controlled(3);
    const work = h.broker.request('infer', []);
    expect(h.messages[0]).toMatchObject({ protocol: PROTOCOL, epoch: 3, physical: 1 });
    expect(h.messages[0]).not.toHaveProperty('logical');
    h.ack(0);
    await expect(work).resolves.toBe('settled');
    expect(h.broker.evidence.inflight).toBe(0);
    h.exit();
  });
  it('assigns distinct monotonically increasing private physical IDs', async () => {
    const h = controlled();
    const first = h.broker.request('infer', []);
    const second = h.broker.request('infer', []);
    expect(h.messages.map((message) => message.physical)).toEqual([1, 2]);
    h.ack(0);
    h.ack(1);
    await first;
    await second;
    h.exit();
  });
  it('keeps cancellation map bytes and physical capacity until real acknowledgment', async () => {
    const h = controlled();
    const resources = createLocalResources();
    const cancel = new AbortController();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const first = resources.runPhysical(
      {
        requestId: 'physical-a',
        resource: 'execute',
        priority: 'foreground',
        signal: cancel.signal,
      },
      (signal) => {
        firstStarted.resolve();
        return h.broker.request('infer', [], signal, 12);
      },
    );
    const rejection = expect(first).rejects.toBe('caller-cancelled');
    await firstStarted.promise;
    cancel.abort('caller-cancelled');
    await rejection;
    const second = resources.runPhysical(
      { requestId: 'physical-b', resource: 'execute', priority: 'foreground' },
      (signal) => {
        secondStarted.resolve();
        return h.broker.request('infer', [], signal);
      },
    );
    resources.seal();
    let drained = false;
    const draining = resources.drain().then(() => {
      drained = true;
    });
    expect(h.messages.map((message) => message.kind)).toEqual(['request', 'cancel']);
    expect(h.broker.evidence).toMatchObject({ inflight: 1, retainedBytes: 12 });
    expect(drained).toBe(false);
    h.ack(0);
    await secondStarted.promise;
    expect(h.messages).toHaveLength(3);
    h.ack(2);
    await second;
    await draining;
    expect(h.broker.evidence.retainedBytes).toBe(0);
    expect(drained).toBe(true);
    h.exit();
  });
  it('bounds the in-flight registry without adding a pending queue', async () => {
    const h = controlled();
    const work = Array.from({ length: 32 }, () => h.broker.request('infer', []));
    await expect(h.broker.request('infer', [])).rejects.toMatchObject({ code: 'invalid-input' });
    expect(h.messages).toHaveLength(32);
    work.forEach((_, index) => h.ack(index));
    await Promise.all(work);
    h.exit();
  });
  it('rejects stale worker sessions while holding current physical work', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.ack(0, { session: 'old-worker' });
    expect(h.broker.evidence).toMatchObject({ state: 'failed', inflight: 1 });
    h.exit(1);
    await outcome;
  });
  it('rejects old residency epochs without accepting their acknowledgment', async () => {
    const h = controlled(2);
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.ack(0, { epoch: 1 });
    expect(h.broker.evidence.inflight).toBe(1);
    h.exit(1);
    await outcome;
  });
  it('rejects a wrong private operation before physical settlement', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.ack(0, { operation: 'dispose' });
    expect(h.broker.evidence.inflight).toBe(1);
    h.exit(1);
    await outcome;
  });
  it('rejects unknown physical acknowledgments without clearing known work', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.ack(0, { physical: 42 });
    expect(h.broker.evidence.inflight).toBe(1);
    h.exit(1);
    await outcome;
  });
  it('retains physical ownership for malformed or unknown outcome acknowledgments', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.ack(
      0,
      {},
      { ok: false, code: 'not-a-protocol-error', message: 'controlled malformed outcome' },
    );
    expect(h.broker.evidence).toMatchObject({ state: 'failed', inflight: 1 });
    h.exit(1);
    await outcome;
  });
  it('rejects duplicate acknowledgments and refuses subsequent admission', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    h.ack(0);
    await work;
    h.ack(0);
    await expect(h.broker.request('infer', [])).rejects.toMatchObject({
      code: 'fresh-process-required',
    });
    h.exit();
  });
  it('releases known physical settlement after an IPC fault without publishing its value', async () => {
    const h = controlled();
    const work = h.broker.request('infer', [], undefined, 12);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.event({ kind: 'error', error: new Error('controlled uncertain IPC') });
    expect(h.broker.evidence).toMatchObject({ inflight: 1, retainedBytes: 12, accepting: false });
    h.ack(0);
    await outcome;
    expect(h.broker.evidence).toMatchObject({ inflight: 0, retainedBytes: 0 });
    h.exit(1);
  });
  it('retains missing acknowledgments until the exact owned handle exits', async () => {
    const h = controlled();
    const work = h.broker.request('infer', [], undefined, 15);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    const retirement = h.broker.retireFailed();
    expect(h.retirements).toBe(1);
    expect(h.broker.evidence).toMatchObject({ inflight: 1, retainedBytes: 15, exit: null });
    h.exit(1);
    await retirement;
    await outcome;
    expect(h.broker.evidence.inflight).toBe(0);
  });
  it('does not convert a send error or kill return into physical completion', async () => {
    const h = controlled();
    h.failSend();
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    expect(h.broker.evidence.inflight).toBe(1);
    const retirement = h.broker.retireFailed();
    expect(h.broker.evidence.exit).toBeNull();
    h.exit(1);
    await retirement;
    await outcome;
  });
  it('keeps IPC errors and unexpected disconnects failed until positive exit', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.event({ kind: 'error', error: new Error('controlled IPC crash') });
    h.event({ kind: 'disconnect' });
    expect(h.broker.evidence).toMatchObject({ state: 'failed', inflight: 1, exit: null });
    h.exit(1);
    await outcome;
  });
  it('observes a crash exit and rejects unsettled physical work', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    const outcome = expect(work).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.exit(7);
    await outcome;
    expect(h.broker.evidence.exit?.code).toBe(7);
  });
  it('retains failed disposal ownership and blocks normal shutdown', async () => {
    const h = controlled();
    const work = h.broker.request('dispose', null);
    const outcome = expect(work).rejects.toMatchObject({ code: 'disposal-failed' });
    h.ack(0, {}, { ok: false, code: 'disposal-failed', message: 'controlled disposal rejected' });
    expect(h.broker.evidence.inflight).toBe(1);
    expect(h.retirements).toBe(1);
    await expect(h.broker.normalShutdown()).rejects.toMatchObject({ code: 'unavailable' });
    expect(h.broker.evidence.exit).toBeNull();
    const retiring = h.broker.retireFailed();
    h.exit(1);
    await retiring;
    await outcome;
  });
  it('requires shutdown acknowledgment followed by actual clean exit', async () => {
    const h = controlled();
    const shutdown = h.broker.normalShutdown();
    let complete = false;
    const completed = shutdown.then(() => {
      complete = true;
    });
    h.ack(0);
    await Promise.resolve();
    expect(h.messages[1].kind).toBe('commit-exit');
    h.event({ kind: 'disconnect' });
    expect(complete).toBe(false);
    expect(h.broker.evidence.exit).toBeNull();
    h.exit();
    await completed;
    expect(h.broker.evidence).toMatchObject({ retirement: 'normal-shutdown', state: 'exited' });
  });
  it('refuses shutdown while physical inference is still held', async () => {
    const h = controlled();
    const work = h.broker.request('infer', []);
    await expect(h.broker.normalShutdown()).rejects.toMatchObject({ code: 'unavailable' });
    expect(h.messages).toHaveLength(1);
    h.ack(0);
    await work;
    h.exit();
  });
  it('creates a fresh residency only after declared retirement and positive exit', async () => {
    const handles: ReturnType<typeof controlled>[] = [];
    const owner = new ResidencyOwner<{ broker: RuntimeBroker; unload(): Promise<void> }>(
      async (epoch, retain) => {
        const h = controlled(epoch);
        handles.push(h);
        const residency = { broker: h.broker, async unload() {} };
        retain(residency);
        return residency;
      },
    );
    const old = await owner.open();
    const retirement = owner.retireFailed();
    await expect(owner.open()).rejects.toMatchObject({ code: 'unavailable' });
    expect(handles[0].retirements).toBe(1);
    expect(old.broker.evidence.exit).toBeNull();
    handles[0].exit(1);
    await retirement;
    const next = await owner.open();
    expect(next).not.toBe(old);
    expect(next.broker.epoch).toBe(2);
    expect(next.broker.session).not.toBe(old.broker.session);
    await expect(old.broker.request('infer', [])).rejects.toMatchObject({
      code: 'fresh-process-required',
    });
    handles[1].exit();
  });
  it('keeps normal unload before shutdown and replacement before exit blocked', async () => {
    const h = controlled();
    const unloaded = deferred<void>();
    const entered = deferred<void>();
    const owner = new ResidencyOwner(async (_epoch, retain) => {
      const residency = {
        broker: h.broker,
        async unload() {
          entered.resolve();
          await unloaded.promise;
        },
      };
      retain(residency);
      return residency;
    });
    await owner.open();
    const closing = owner.shutdown();
    await entered.promise;
    expect(h.messages).toHaveLength(0);
    unloaded.resolve();
    await h.sent;
    expect(h.messages[0].operation).toBe('shutdown');
    h.ack(0);
    await expect(owner.open()).rejects.toMatchObject({ code: 'unavailable' });
    h.exit();
    await closing;
  });
  it('retains a process created during failed initialization for declared retirement', async () => {
    const h = controlled();
    const opened = deferred<void>();
    const owner = new ResidencyOwner(async (_epoch, retain) => {
      const residency = { broker: h.broker, async unload() {} };
      retain(residency);
      opened.resolve();
      await h.broker.request('initialize', null);
      return residency;
    });
    const opening = owner.open();
    const outcome = expect(opening).rejects.toMatchObject({ code: 'fresh-process-required' });
    await opened.promise;
    const retiring = owner.retireFailed();
    expect(h.retirements).toBe(1);
    h.exit(1);
    await retiring;
    await outcome;
  });
  it('holds uncertain construction load capacity bytes and drain until actual retirement exit', async () => {
    const h = controlled();
    const resources = createLocalResources();
    let secondStarted = false;
    let drained = false;
    const first = resources.runPhysical(
      { requestId: 'construction', resource: 'load', priority: 'foreground' },
      () => h.broker.request('load', null, undefined, 24),
    );
    const rejected = expect(first).rejects.toMatchObject({ code: 'fresh-process-required' });
    const second = resources.runPhysical(
      { requestId: 'queued-load', resource: 'load', priority: 'foreground' },
      () => {
        secondStarted = true;
      },
    );
    resources.seal();
    const draining = resources.drain().then(() => {
      drained = true;
    });
    h.ack(
      0,
      {},
      { ok: false, code: 'fresh-process-required', message: 'uncertain composite constructor' },
    );
    expect(h.retirements).toBe(1);
    expect(h.broker.evidence).toMatchObject({ inflight: 1, retainedBytes: 24, exit: null });
    h.ack(0);
    await Promise.resolve();
    expect(secondStarted).toBe(false);
    expect(drained).toBe(false);
    expect(h.broker.evidence.inflight).toBe(1);
    h.exit(1);
    await rejected;
    await second;
    await draining;
    expect(secondStarted).toBe(true);
    expect(drained).toBe(true);
  });
  it('holds failed native disposal capacity bytes and drain until positive exit', async () => {
    const h = controlled();
    const resources = createLocalResources();
    let next = false;
    let drained = false;
    const work = resources.runPhysical(
      { requestId: 'dispose-held', resource: 'load', priority: 'foreground' },
      () => h.broker.request('dispose', null, undefined, 19),
    );
    const rejected = expect(work).rejects.toMatchObject({ code: 'disposal-failed' });
    const queued = resources.runPhysical(
      { requestId: 'after-dispose', resource: 'load', priority: 'foreground' },
      () => {
        next = true;
      },
    );
    resources.seal();
    const drain = resources.drain().then(() => {
      drained = true;
    });
    h.ack(0, {}, { ok: false, code: 'disposal-failed', message: 'owned native session remains' });
    h.ack(0);
    await Promise.resolve();
    expect(h.retirements).toBe(1);
    expect(next).toBe(false);
    expect(drained).toBe(false);
    expect(h.broker.evidence).toMatchObject({ inflight: 1, retainedBytes: 19, exit: null });
    h.exit(1);
    await rejected;
    await queued;
    await drain;
    expect(next).toBe(true);
    expect(drained).toBe(true);
  });
  it('closes initialization admission for ordinary artifact failure and holds through retirement exit', async () => {
    const h = controlled();
    const work = h.broker.request('initialize', null);
    const rejected = expect(work).rejects.toMatchObject({ code: 'artifact-invalid' });
    h.ack(0, {}, { ok: false, code: 'artifact-invalid', message: 'independent admission failed' });
    expect(h.broker.evidence).toMatchObject({
      accepting: false,
      state: 'failed',
      inflight: 1,
      exit: null,
    });
    await expect(h.broker.request('load', null)).rejects.toMatchObject({
      code: 'artifact-invalid',
    });
    expect(h.retirements).toBe(1);
    h.exit(1);
    await rejected;
  });
  it('closes initialization admission for runtime failure before later disposal can enter', async () => {
    const h = controlled();
    const work = h.broker.request('initialize', null);
    const rejected = expect(work).rejects.toMatchObject({ code: 'runtime-failed' });
    h.ack(0, {}, { ok: false, code: 'runtime-failed', message: 'component initialize failed' });
    await expect(h.broker.request('dispose', null)).rejects.toMatchObject({
      code: 'runtime-failed',
    });
    expect(h.messages).toHaveLength(1);
    expect(h.broker.evidence.inflight).toBe(1);
    h.exit(1);
    await rejected;
  });
  it('joins exact retirement during a missing shutdown acknowledgment without overlapping replacement', async () => {
    const h = controlled();
    const owner = new ResidencyOwner(async (_epoch, retain) => {
      const residency = { broker: h.broker, async unload() {} };
      retain(residency);
      return residency;
    });
    await owner.open();
    const closing = owner.shutdown();
    const rejected = expect(closing).rejects.toMatchObject({ code: 'fresh-process-required' });
    await h.sent;
    expect(h.messages[0].operation).toBe('shutdown');
    const retiring = owner.retireFailed();
    const joined = owner.retireFailed();
    let finished = false;
    void retiring.then(() => {
      finished = true;
    });
    expect(h.retirements).toBe(1);
    await expect(owner.open()).rejects.toMatchObject({ code: 'unavailable' });
    expect(finished).toBe(false);
    h.exit(1);
    await rejected;
    await retiring;
    await joined;
  });
  it('retains shutdown generation through both actual exit and deferred unload completion', async () => {
    const h = controlled();
    const held = deferred<void>();
    const entered = deferred<void>();
    const owner = new ResidencyOwner(async (_epoch, retain) => {
      const residency = {
        broker: h.broker,
        async unload() {
          entered.resolve();
          await held.promise;
        },
      };
      retain(residency);
      return residency;
    });
    await owner.open();
    const closing = owner.shutdown();
    const rejected = expect(closing).rejects.toMatchObject({ code: 'unavailable' });
    await entered.promise;
    const retiring = owner.retireFailed();
    let done = false;
    void retiring.then(() => {
      done = true;
    });
    h.exit(1);
    await Promise.resolve();
    expect(done).toBe(false);
    await expect(owner.open()).rejects.toMatchObject({ code: 'unavailable' });
    held.resolve();
    await rejected;
    await retiring;
    expect(h.messages).toHaveLength(0);
  });
  it('retires only the opening generation and never the prior exited residency', async () => {
    const previous = controlled();
    const next = controlled(2);
    const admitted = deferred<void>();
    const entered = deferred<void>();
    const owner = new ResidencyOwner(async (epoch, retain, signal) => {
      if (epoch === 2) {
        entered.resolve();
        await admitted.promise;
        signal.throwIfAborted();
      }
      const residency = { broker: epoch === 1 ? previous.broker : next.broker, async unload() {} };
      retain(residency);
      return residency;
    });
    await owner.open();
    previous.exit(1);
    const opening = owner.open();
    const rejected = expect(opening).rejects.toMatchObject({ code: 'fresh-process-required' });
    await entered.promise;
    const retirement = owner.retireFailed();
    expect(previous.retirements).toBe(0);
    expect(next.retirements).toBe(0);
    await expect(owner.open()).rejects.toMatchObject({ code: 'unavailable' });
    admitted.resolve();
    await rejected;
    await retirement;
    expect(next.retirements).toBe(0);
    expect(owner.residency?.broker).toBe(previous.broker);
  });
  it('cannot publish a residency when retirement races initialization completion', async () => {
    const h = controlled();
    const gate = deferred<void>();
    const entered = deferred<void>();
    const owner = new ResidencyOwner(async (_epoch, retain) => {
      const residency = { broker: h.broker, async unload() {} };
      retain(residency);
      entered.resolve();
      await gate.promise;
      return residency;
    });
    const opening = owner.open();
    const rejected = expect(opening).rejects.toMatchObject({ code: 'fresh-process-required' });
    await entered.promise;
    gate.resolve();
    const retirement = owner.retireFailed();
    expect(h.retirements).toBe(1);
    h.exit(1);
    await rejected;
    await retirement;
  });
  it('retires a late retained opening handle even when its constructor ignored cancellation', async () => {
    const h = controlled();
    const gate = deferred<void>();
    const entered = deferred<void>();
    const owner = new ResidencyOwner(async (_epoch, retain) => {
      entered.resolve();
      await gate.promise;
      const residency = { broker: h.broker, async unload() {} };
      retain(residency);
      return residency;
    });
    const opening = owner.open();
    const rejected = expect(opening).rejects.toMatchObject({ code: 'fresh-process-required' });
    await entered.promise;
    const retirement = owner.retireFailed();
    expect(h.retirements).toBe(0);
    gate.resolve();
    await Promise.resolve();
    expect(h.retirements).toBe(1);
    expect(h.broker.evidence.exit).toBeNull();
    h.exit(1);
    await rejected;
    await retirement;
  });
  it('refuses an already exited residency at the opening return boundary', async () => {
    const h = controlled();
    const owner = new ResidencyOwner(async (_epoch, retain) => {
      const residency = { broker: h.broker, async unload() {} };
      retain(residency);
      h.exit(1);
      return residency;
    });
    await expect(owner.open()).rejects.toMatchObject({ code: 'fresh-process-required' });
    expect(h.broker.evidence.exit?.code).toBe(1);
  });
  it('refuses a clean exit before parent observation and exit commit', async () => {
    const h = controlled();
    const closing = h.broker.normalShutdown();
    const rejected = expect(closing).rejects.toMatchObject({ code: 'fresh-process-required' });
    h.ack(0);
    h.exit();
    await rejected;
    expect(h.messages).toHaveLength(1);
  });
});
