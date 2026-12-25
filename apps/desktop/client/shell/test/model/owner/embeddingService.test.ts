import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEmbeddingWorkerService } from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { createRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import {
  LocalEmbeddingError,
  type EmbeddingInput,
  type RuntimeBuild,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import {
  PROTOCOL,
  type ObservationPayload,
  type WorkMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';

// Fixed module-boundary fixtures only. No real Transformers/native/model import is qualified.
const controls = vi.hoisted(() => ({
  calls: [] as unknown[],
  loadError: undefined as unknown,
  disposeError: undefined as unknown,
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
    provider: 'cpu',
    nativePayloadSha256: 'a'.repeat(64),
  } as RuntimeBuild,
  module: Object.freeze({ controlled: true }),
  capability: Object.freeze({ controlled: 'opaque fixture' }),
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/admission', () => ({
  async admitEmbeddingRuntime(directory: string, signal: AbortSignal) {
    controls.calls.push(['admit', directory, signal]);
    return { ...controls.capability, build: controls.build };
  },
  async importEmbeddingModule(capability: unknown, signal: AbortSignal) {
    controls.calls.push(['import', capability, signal]);
    return controls.module;
  },
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/transformersBackend', () => ({
  createTransformersBackend(importer: () => Promise<unknown>) {
    controls.calls.push(['backend']);
    return {
      async load(directory: string, recipe: unknown, signal: AbortSignal) {
        controls.calls.push(['module', await importer()], ['load', directory, recipe, signal]);
        if (controls.loadError) throw controls.loadError;
        return {
          runtimeBuild: controls.build,
          async infer(inputs: unknown, ownedSignal: AbortSignal) {
            controls.calls.push(['infer', inputs, ownedSignal]);
            return [[1, 0]];
          },
          async dispose() {
            controls.calls.push(['dispose']);
            if (controls.disposeError) throw controls.disposeError;
          },
        };
      },
    };
  },
}));
const observe = vi.fn<(value: ObservationPayload) => void>();
afterEach(() => {
  expect(observe).not.toHaveBeenCalled();
});
beforeEach(() => {
  observe.mockClear();
  controls.calls = [];
  controls.loadError = undefined;
  controls.disposeError = undefined;
});
const config = {
  kind: 'embedding' as const,
  runtimeDirectory: path.resolve('fixed-runtime'),
  modelDirectory: path.resolve('fixed-model'),
};
const recipe = () =>
  createRecipe({
    mode: 'local',
    dimension: 128,
    selectionRevision: 'fixture',
    build: controls.build,
  });
const request: WorkMessage = {
  protocol: PROTOCOL,
  session: 'controlled-service',
  epoch: 1,
  physical: 1,
  operation: 'load',
  kind: 'request',
  payload: null,
};
const signal = () => new AbortController().signal;
it('independently admits and wires the fixed imported module into embedding backend load', async () => {
  const service = createEmbeddingWorkerService(config);
  const owned = signal();
  await service.initialize(owned);
  expect(controls.calls.slice(0, 3)).toEqual([
    ['admit', config.runtimeDirectory, owned],
    ['import', expect.objectContaining(controls.capability), owned],
    ['backend'],
  ]);
  await expect(
    service.perform(
      'load',
      { directory: config.modelDirectory, recipe: recipe() },
      request,
      owned,
      observe,
    ),
  ).resolves.toEqual({ runtimeBuild: controls.build });
  expect(controls.calls).toContainEqual(['module', controls.module]);
  expect(controls.calls).toContainEqual(['load', config.modelDirectory, recipe(), owned]);
  await service.dispose();
});
it('refuses embedding recipes and relative or mismatched model roots before backend work', async () => {
  const service = createEmbeddingWorkerService(config);
  await service.initialize(signal());
  for (const payload of [
    { directory: 'relative', recipe: recipe() },
    { directory: path.resolve('other-model'), recipe: recipe() },
    {
      directory: config.modelDirectory,
      recipe: { ...recipe(), revision: 'invented', dimension: 127 },
    },
  ]) {
    await expect(
      service.perform('load', payload, request, signal(), observe),
    ).rejects.toBeInstanceOf(LocalEmbeddingError);
  }
  await expect(
    service.perform(
      'load',
      { directory: config.modelDirectory, recipe: { ...recipe(), unexpected: true } },
      request,
      signal(),
      observe,
    ),
  ).rejects.toMatchObject({ code: 'artifact-invalid' });
  expect(controls.calls.some((call) => Array.isArray(call) && call[0] === 'load')).toBe(false);
});
it('forwards private inputs and owned signal and disposes a retained embedding session once', async () => {
  const service = createEmbeddingWorkerService(config);
  await service.initialize(signal());
  await service.perform(
    'load',
    { directory: config.modelDirectory, recipe: recipe() },
    request,
    signal(),
    observe,
  );
  const inputs: EmbeddingInput[] = [{ kind: 'query', text: 'controlled' }];
  const owned = signal();
  await expect(service.perform('infer', inputs, request, owned, observe)).resolves.toEqual([
    [1, 0],
  ]);
  expect(controls.calls).toContainEqual(['infer', inputs, owned]);
  await expect(
    service.perform(
      'load',
      { directory: config.modelDirectory, recipe: recipe() },
      request,
      signal(),
      observe,
    ),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  await service.perform('dispose', null, request, signal(), observe);
  await service.dispose();
  expect(
    controls.calls.filter((call) => Array.isArray(call) && call[0] === 'dispose'),
  ).toHaveLength(1);
  await expect(service.perform('infer', inputs, request, signal(), observe)).rejects.toMatchObject({
    code: 'unavailable',
  });
});
it('retains failed embedding disposal and reports typed physical uncertainty', async () => {
  const service = createEmbeddingWorkerService(config);
  await service.initialize(signal());
  await service.perform(
    'load',
    { directory: config.modelDirectory, recipe: recipe() },
    request,
    signal(),
    observe,
  );
  controls.disposeError = new Error('controlled native dispose failure');
  await expect(service.perform('dispose', null, request, signal(), observe)).rejects.toMatchObject({
    code: 'disposal-failed',
  });
  await expect(
    service.perform(
      'load',
      { directory: config.modelDirectory, recipe: recipe() },
      request,
      signal(),
      observe,
    ),
  ).rejects.toMatchObject({ code: 'invalid-input' });
});
it('propagates native composite construction failure without fabricating a loaded embedding session', async () => {
  const service = createEmbeddingWorkerService(config);
  await service.initialize(signal());
  controls.loadError = new LocalEmbeddingError(
    'fresh-process-required',
    'controlled unreachable native construction',
  );
  await expect(
    service.perform(
      'load',
      { directory: config.modelDirectory, recipe: recipe() },
      request,
      signal(),
      observe,
    ),
  ).rejects.toBe(controls.loadError);
  await expect(
    service.perform('infer', [{ kind: 'query', text: 'x' }], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'unavailable' });
  expect(
    controls.calls.filter((call) => Array.isArray(call) && call[0] === 'dispose'),
  ).toHaveLength(0);
});
