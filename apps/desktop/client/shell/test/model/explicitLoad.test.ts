// The additive entry shares the original load lifecycle; backend and verifier are controlled here.
import { expect, it, vi } from 'vitest';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { LocalEmbeddingRuntime } from '@closure/pi-runtime-host/model/localEmbedding/runtime';
import type {
  BackendSession,
  EmbeddingRequestContext,
  LocalEmbeddingSelection,
} from '@closure/pi-runtime-host/model/localEmbedding/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
const selection: LocalEmbeddingSelection = {
  mode: 'local',
  dimension: 768,
  selectionRevision: 'selected',
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
    provider: 'cpu',
    nativePayloadSha256: 'a'.repeat(64),
  },
};
const context = (
  id: string,
  projectId = 'project',
  signal?: AbortSignal,
): EmbeddingRequestContext => ({
  projectId,
  requestId: id,
  logicalQueryId: id,
  indexGeneration: 'generation',
  selectionRevision: 'selected',
  priority: 'foreground',
  signal,
});
function fixture() {
  const gate = deferred<BackendSession>(),
    entered = deferred<void>();
  const session: BackendSession = { infer: vi.fn(async () => []), dispose: vi.fn(async () => {}) };
  const load = vi.fn(async () => {
    entered.resolve();
    return gate.promise;
  });
  const resources = createLocalResources();
  const runtime = new LocalEmbeddingRuntime({
    directory: 'controlled-explicit-load',
    selection,
    backend: { load },
    resources,
    verify: async (directory) => ({ directory, assertUnchanged: async () => {} }),
  });
  return { runtime, resources, session, load, gate, entered };
}
it('explicit preparation shares physical load and isolates project cancellation', async () => {
  const f = fixture();
  const one = f.runtime.prepareLoad(context('one')).catch((error) => error);
  const two = f.runtime.prepareLoad(context('two', 'other'));
  await f.entered.promise;
  f.runtime.cancelProject('project', new Error('project-closed'));
  expect((await one).message).toBe('project-closed');
  f.gate.resolve(f.session);
  await two;
  expect(f.load).toHaveBeenCalledTimes(1);
  expect(f.session.infer).not.toHaveBeenCalled();
  expect(f.runtime.state).toBe('ready');
  await f.runtime.unload();
  f.resources.seal();
  await f.resources.drain();
});
it('explicit preparation refuses duplicate identity and aborted or stale contexts', async () => {
  const f = fixture(),
    abort = new AbortController();
  abort.abort(new Error('cancelled'));
  await expect(f.runtime.prepareLoad(context('aborted', 'project', abort.signal))).rejects.toThrow(
    'cancelled',
  );
  await expect(
    f.runtime.prepareLoad({ ...context('stale'), selectionRevision: 'other' }),
  ).rejects.toMatchObject({ code: 'selection-changed' });
  const one = f.runtime.prepareLoad(context('duplicate'));
  await f.entered.promise;
  await expect(f.runtime.prepareLoad(context('duplicate'))).rejects.toMatchObject({
    code: 'invalid-input',
  });
  f.gate.resolve(f.session);
  await one;
  await f.runtime.unload();
  f.resources.seal();
  await f.resources.drain();
});
it('explicit preparation unload waits for cancelled physical load settlement', async () => {
  const f = fixture(),
    abort = new AbortController();
  const loading = f.runtime
    .prepareLoad(context('load', 'project', abort.signal))
    .catch((error) => error);
  await f.entered.promise;
  abort.abort(new Error('cancelled'));
  expect((await loading).message).toBe('cancelled');
  const unloading = f.runtime.unload();
  expect(f.session.dispose).not.toHaveBeenCalled();
  f.gate.resolve(f.session);
  await unloading;
  expect(f.session.dispose).toHaveBeenCalledTimes(1);
  expect(f.session.infer).not.toHaveBeenCalled();
  f.resources.seal();
  await f.resources.drain();
});
