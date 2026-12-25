import { describe, expect, it, vi } from 'vitest';
import {
  createLocalResources,
  LocalResourceAdmissionError,
  type LocalResource,
  type LocalResourcePriority,
} from '@closure/shell-core/core/localResources';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function request(
  requestId: string,
  resource: LocalResource = 'execute',
  priority: LocalResourcePriority = 'foreground',
  signal?: AbortSignal,
) {
  return { requestId, resource, priority, signal };
}

describe('local physical resources', () => {
  it('preserves a preaborted reason without dispatch or identity retention', async () => {
    const owner = createLocalResources();
    const controller = new AbortController();
    const reason = { cancelled: 'before admission' };
    controller.abort(reason);
    const physical = vi.fn();
    await expect(
      owner.runPhysical(request('same', 'load', 'foreground', controller.signal), physical),
    ).rejects.toBe(reason);
    expect(physical).not.toHaveBeenCalled();
    await expect(owner.runPhysical(request('same', 'load'), () => 7)).resolves.toBe(7);
    await owner.drain();
  });

  it('preserves the default AbortSignal reason', async () => {
    const owner = createLocalResources();
    const controller = new AbortController();
    controller.abort();
    await expect(
      owner.runPhysical(request('preabort', 'execute', 'foreground', controller.signal), () => {
        throw new Error('must not dispatch');
      }),
    ).rejects.toBe(controller.signal.reason);
  });

  it.each([
    ['download', 4],
    ['load', 4],
    ['execute', 32],
  ] as const)(
    'bounds %s pending work at %i in addition to its one physical slot',
    async (resource, cap) => {
      const owner = createLocalResources();
      const gate = deferred<string>();
      const starts: string[] = [];
      const first = owner.runPhysical(request('running', resource), () => {
        starts.push('running');
        return gate.promise;
      });
      const pending = Array.from({ length: cap }, (_, index) =>
        owner.runPhysical(
          request(`queued-${index}`, resource, index % 2 ? 'foreground' : 'background'),
          () => {
            starts.push(`queued-${index}`);
            return 'queued';
          },
        ),
      );
      const overflow = vi.fn();
      const refused = owner.runPhysical(request('overflow', resource), overflow);
      await expect(refused).rejects.toBeInstanceOf(LocalResourceAdmissionError);
      await expect(refused).rejects.toMatchObject({ code: 'full', retryable: true });
      expect(overflow).not.toHaveBeenCalled();
      expect(starts).toEqual(['running']);
      gate.resolve('first');
      await Promise.all([first, ...pending]);
      expect(starts).toHaveLength(cap + 1);
      await expect(owner.runPhysical(request('overflow', resource), () => 'retry')).resolves.toBe(
        'retry',
      );
      await owner.drain();
    },
  );

  it('keeps each resource class independent with a private owned signal', async () => {
    const owner = createLocalResources();
    const gate = deferred<void>();
    const caller = new AbortController();
    const signals: AbortSignal[] = [];
    const tasks = (['download', 'load', 'execute'] as const).map((resource) =>
      owner.runPhysical(request(resource, resource, 'foreground', caller.signal), (signal) => {
        signals.push(signal);
        return gate.promise;
      }),
    );
    expect(signals).toHaveLength(3);
    expect(new Set(signals).size).toBe(3);
    expect(signals).not.toContain(caller.signal);
    gate.resolve();
    await Promise.all(tasks);
    await owner.drain();
  });

  it('runs FIFO within priorities and gives waiting background work each fifth start', async () => {
    const owner = createLocalResources();
    const gate = deferred<void>();
    const first = owner.runPhysical(request('blocker'), () => gate.promise);
    const starts: string[] = [];
    const jobs: Promise<void>[] = [];
    for (const id of ['b1', 'f1', 'f2', 'f3', 'f4', 'f5', 'b2', 'f6', 'f7', 'f8', 'f9', 'b3']) {
      jobs.push(
        owner.runPhysical(
          request(id, 'execute', id.startsWith('b') ? 'background' : 'foreground'),
          () => {
            starts.push(id);
          },
        ),
      );
    }
    gate.resolve();
    await Promise.all([first, ...jobs]);
    expect(starts).toEqual([
      'f1',
      'f2',
      'f3',
      'f4',
      'b1',
      'f5',
      'f6',
      'f7',
      'f8',
      'b2',
      'f9',
      'b3',
    ]);
  });

  it('does not count foreground starts before a background item was waiting', async () => {
    const owner = createLocalResources();
    for (let i = 0; i < 5; i++) await owner.runPhysical(request(`early-${i}`), () => i);
    const gate = deferred<void>();
    const running = owner.runPhysical(request('blocker'), () => gate.promise);
    const order: string[] = [];
    const background = owner.runPhysical(request('background', 'execute', 'background'), () => {
      order.push('b');
    });
    const foreground = Array.from({ length: 5 }, (_, i) =>
      owner.runPhysical(request(`f-${i}`), () => {
        order.push(`f${i}`);
      }),
    );
    gate.resolve();
    await Promise.all([running, background, ...foreground]);
    expect(order).toEqual(['f0', 'f1', 'f2', 'f3', 'b', 'f4']);
  });

  it('has a separate fairness streak in each resource class', async () => {
    const owner = createLocalResources();
    const gate = deferred<void>();
    const tasks: Promise<unknown>[] = [
      owner.runPhysical(request('execute-blocker'), () => gate.promise),
    ];
    const order: string[] = [];
    tasks.push(
      owner.runPhysical(request('execute-bg', 'execute', 'background'), () => {
        order.push('eb');
      }),
    );
    for (let i = 0; i < 4; i++) tasks.push(owner.runPhysical(request(`execute-${i}`), () => i));
    const load = deferred<void>();
    tasks.push(owner.runPhysical(request('load-blocker', 'load'), () => load.promise));
    tasks.push(
      owner.runPhysical(request('load-bg', 'load', 'background'), () => {
        order.push('lb');
      }),
    );
    tasks.push(
      owner.runPhysical(request('load-fg', 'load'), () => {
        order.push('lf');
      }),
    );
    gate.resolve();
    // The load class is still held independently as the execute class drains.
    await owner.runPhysical(request('execute-tail'), () => {
      order.push('et');
    });
    load.resolve();
    await Promise.all(tasks);
    expect(order).toEqual(['eb', 'et', 'lf', 'lb']);
  });

  it('removes queued cancellation, frees its identity and never dispatches it', async () => {
    const owner = createLocalResources();
    const gate = deferred<void>();
    const first = owner.runPhysical(request('first', 'load'), () => gate.promise);
    const caller = new AbortController();
    const physical = vi.fn();
    const cancelled = owner.runPhysical(
      request('queued', 'load', 'background', caller.signal),
      physical,
    );
    const reason = new Error('queued cancelled');
    const rejected = expect(cancelled).rejects.toBe(reason);
    caller.abort(reason);
    await rejected;
    const replacement = owner.runPhysical(request('queued', 'load'), () => 'replacement');
    gate.resolve();
    await first;
    await expect(replacement).resolves.toBe('replacement');
    expect(physical).not.toHaveBeenCalled();
    await owner.drain();
  });

  it('queued cancellation immediately restores pending capacity', async () => {
    const owner = createLocalResources();
    const gate = deferred<void>();
    const tasks: Promise<unknown>[] = [
      owner.runPhysical(request('first', 'download'), () => gate.promise),
    ];
    const caller = new AbortController();
    const cancelled = owner.runPhysical(
      request('cancel', 'download', 'foreground', caller.signal),
      vi.fn(),
    );
    const rejection = expect(cancelled).rejects.toBe('gone');
    for (let i = 0; i < 3; i++)
      tasks.push(owner.runPhysical(request(`q${i}`, 'download'), () => i));
    caller.abort('gone');
    await rejection;
    tasks.push(owner.runPhysical(request('new', 'download'), () => 'admitted'));
    gate.resolve();
    await Promise.all(tasks);
  });

  it('refuses duplicate queued and running identities across resource classes', async () => {
    const owner = createLocalResources();
    const gate = deferred<void>();
    const first = owner.runPhysical(request('active', 'load'), () => gate.promise);
    const queued = owner.runPhysical(request('queued', 'load'), () => 2);
    for (const id of ['active', 'queued']) {
      await expect(owner.runPhysical(request(id, 'download'), vi.fn())).rejects.toMatchObject({
        code: 'duplicate',
        retryable: false,
      });
    }
    gate.resolve();
    await Promise.all([first, queued]);
    for (const id of ['active', 'queued'])
      await expect(owner.runPhysical(request(id), () => 3)).resolves.toBe(3);
  });

  it.each(['resolve', 'reject'] as const)(
    'caller cancellation keeps capacity, identity and drain until late physical %s',
    async (outcome) => {
      const owner = createLocalResources();
      const gate = deferred<string>();
      const caller = new AbortController();
      const reason = { projectClosed: true };
      let ownedSignal!: AbortSignal;
      const running = owner.runPhysical(
        request('running', 'load', 'foreground', caller.signal),
        (signal) => {
          ownedSignal = signal;
          return gate.promise;
        },
      );
      const rejection = expect(running).rejects.toBe(reason);
      caller.abort(reason);
      await rejection;
      expect(ownedSignal.aborted).toBe(true);
      expect(ownedSignal.reason).toBe(reason);
      const next = vi.fn(() => 'next');
      const queued = Array.from({ length: 4 }, (_, i) =>
        owner.runPhysical(request(`q${i}`, 'load'), next),
      );
      await expect(owner.runPhysical(request('overflow', 'load'), vi.fn())).rejects.toMatchObject({
        code: 'full',
      });
      await expect(owner.runPhysical(request('running', 'execute'), vi.fn())).rejects.toMatchObject(
        { code: 'duplicate' },
      );
      const drained = vi.fn();
      const drain = owner.drain().then(drained);
      expect(next).not.toHaveBeenCalled();
      expect(drained).not.toHaveBeenCalled();
      if (outcome === 'resolve') gate.resolve('late');
      else gate.reject(new Error('late physical failure'));
      await Promise.all(queued);
      await drain;
      expect(next).toHaveBeenCalledTimes(4);
      expect(drained).toHaveBeenCalledTimes(1);
      await expect(owner.runPhysical(request('running', 'load'), () => 'reused')).resolves.toBe(
        'reused',
      );
    },
  );

  it.each(['throw', 'reject'] as const)('releases exactly once after physical %s', async (mode) => {
    const owner = createLocalResources();
    const failure = new Error(mode);
    const failed = owner.runPhysical(request('failure'), () => {
      if (mode === 'throw') throw failure;
      return Promise.reject(failure);
    });
    const nextGate = deferred<void>();
    const next = vi.fn(() => nextGate.promise);
    const second = owner.runPhysical(request('next'), next);
    const tail = vi.fn(() => 'tail');
    const third = owner.runPhysical(request('tail'), tail);
    await expect(failed).rejects.toBe(failure);
    expect(next).toHaveBeenCalledTimes(1);
    expect(tail).not.toHaveBeenCalled();
    nextGate.resolve();
    await Promise.all([second, third]);
    expect(tail).toHaveBeenCalledTimes(1);
    await owner.drain();
  });

  it('seal is idempotent and still runs previously accepted queues', async () => {
    const owner = createLocalResources();
    const gate = deferred<void>();
    const first = owner.runPhysical(request('first'), () => gate.promise);
    const queued = owner.runPhysical(request('queued'), () => 'accepted');
    owner.seal();
    owner.seal();
    const refused = vi.fn();
    await expect(owner.runPhysical(request('late'), refused)).rejects.toMatchObject({
      code: 'sealed',
      retryable: false,
    });
    gate.resolve();
    await expect(queued).resolves.toBe('accepted');
    await first;
    await owner.drain();
    expect(refused).not.toHaveBeenCalled();
    await expect(owner.runPhysical(request('after-drain'), refused)).rejects.toMatchObject({
      code: 'sealed',
    });
  });

  it('supports concurrent/repeated drains, includes new accepted work and does not seal', async () => {
    const owner = createLocalResources();
    await owner.drain();
    const firstGate = deferred<void>();
    const nextGate = deferred<void>();
    const nextStarted = deferred<void>();
    const first = owner.runPhysical(request('first'), () => firstGate.promise);
    const drained = vi.fn();
    const drainA = owner.drain().then(drained);
    const drainB = owner.drain();
    const second = owner.runPhysical(request('second'), () => {
      nextStarted.resolve();
      return nextGate.promise;
    });
    firstGate.resolve();
    await nextStarted.promise;
    expect(drained).not.toHaveBeenCalled();
    nextGate.resolve();
    await Promise.all([first, second, drainA, drainB]);
    expect(drained).toHaveBeenCalledTimes(1);
    await owner.drain();
    await expect(owner.runPhysical(request('still-open'), () => 9)).resolves.toBe(9);
  });

  it.each(['success', 'failure', 'queued-abort', 'running-abort'] as const)(
    'detaches the caller abort listener exactly once on %s',
    async (mode) => {
      const owner = createLocalResources();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const gate = deferred<void>();
      const blocker =
        mode === 'queued-abort'
          ? owner.runPhysical(request('blocker'), () => gate.promise)
          : undefined;
      const physical = vi.fn(() => gate.promise);
      const result = owner.runPhysical(
        request('tested', 'execute', 'foreground', controller.signal),
        physical,
      );
      const error = new Error(mode);
      if (mode.endsWith('abort')) {
        const rejected = expect(result).rejects.toBe(error);
        controller.abort(error);
        await rejected;
        gate.resolve();
      } else if (mode === 'failure') {
        const rejected = expect(result).rejects.toBe(error);
        gate.reject(error);
        await rejected;
      } else {
        gate.resolve();
        await result;
      }
      await blocker;
      await owner.drain();
      expect(add).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0][1]).toBe(add.mock.calls[0][1]);
      if (mode === 'queued-abort') expect(physical).not.toHaveBeenCalled();
      add.mockRestore();
      remove.mockRestore();
    },
  );

  it('does not abort a physically completed callback when its caller aborts later', async () => {
    const owner = createLocalResources();
    const controller = new AbortController();
    let owned!: AbortSignal;
    await owner.runPhysical(
      request('done', 'execute', 'foreground', controller.signal),
      (signal) => {
        owned = signal;
        return 1;
      },
    );
    controller.abort('late caller');
    expect(owned.aborted).toBe(false);
    await owner.drain();
  });
});
