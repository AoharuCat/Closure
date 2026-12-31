import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, stat } from 'node:fs/promises';
import { afterAll, expect, it, vi } from 'vitest';
import {
  targets,
  fixtureCatalogs,
  files,
  materialize,
  withTarget,
  entry,
} from './cpuTargetFixtures';
import { createTrustedEmbeddingOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import {
  createEmbeddingWorkerService,
  parseWorkerConfiguration,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { createWorkerEndpoint } from '@closure/pi-runtime-host/model/localEmbedding/owner/worker';
import {
  admitEmbeddingRuntime,
  admitOrtComponent,
  importEmbeddingModule,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';
import type { UtilityLauncher } from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';
import { createLocalResources } from '@closure/shell-core/core/localResources';

const temporary = vi.hoisted(() => ({ roots: [] as string[], failWrite: false }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: async (prefix: string) => {
      const root = await actual.mkdtemp(prefix);
      temporary.roots.push(root);
      return root;
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (temporary.failWrite) {
        temporary.failWrite = false;
        throw new Error('TEST interrupted materialization');
      }
      return actual.writeFile(...args);
    },
  };
});
afterAll(async () => {
  expect(temporary.roots.length).toBeGreaterThan(0);
  for (const root of temporary.roots)
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
});
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog', async () => {
  const fixture = await import('./cpuTargetFixtures');
  return {
    getEmbeddingRuntimeCatalogs: () => fixture.fixtureCatalogs,
    getEmbeddingRuntimeFiles: () => fixture.fixtureCatalogs[0]!.files,
    EMBEDDING_RUNTIME_ENTRY: fixture.entry,
    isRuntimeClosureAvailable: () => true,
    MISSING_EMBEDDING_RUNTIME_ARTIFACTS: [],
    ORT_COMPONENT_ENTRY: 'unused-component-entry',
    getOrtComponentFiles: () => fixture.fixtureCatalogs[0]!.files,
  };
});
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifacts', () => ({
  verifyArtifactsForLoad: async (directory: string) => ({ directory, async assertUnchanged() {} }),
}));

function utility() {
  const handles: Array<{
    closed: boolean;
    messages: unknown[];
    configuration: ReturnType<typeof parseWorkerConfiguration>;
  }> = [];
  const launcher = {
    fork(_worker: string, args: string[]) {
      const configuration = parseWorkerConfiguration(args[0]);
      const handle = Object.assign(new EventEmitter(), {
        closed: false,
        messages: [] as unknown[],
        configuration,
        postMessage(value: unknown) {
          handle.messages.push(value);
          queueMicrotask(() => endpoint.receive(structuredClone(value)));
        },
        kill() {
          throw new Error('TEST unexpected forced retirement');
        },
      });
      const endpoint = createWorkerEndpoint(
        {
          async reply(message) {
            handle.emit('message', structuredClone(message));
          },
          observe(message) {
            handle.emit('message', structuredClone(message));
          },
          fault(error) {
            handle.emit('error', String(error));
          },
          close() {
            handle.closed = true;
            handle.emit('exit', 0);
          },
        },
        createEmbeddingWorkerService(configuration),
      );
      handles.push(handle);
      return handle;
    },
  } as unknown as UtilityLauncher;
  return { launcher, handles };
}
it('admits six fixture CPU targets through the production factory worker load infer and clean close path', async () => {
  for (const target of targets)
    await withTarget(target, async () => {
      const directory = await materialize(target),
        resources = createLocalResources(),
        carrier = utility();
      const owner = createTrustedEmbeddingOwner({
        utility: carrier.launcher,
        resources,
        dimension: 768,
        selectionRevision: 'TEST-target',
        workerEntry: path.resolve('TEST-embeddingUtilityEntry.cjs'),
        runtimeDirectory: directory,
        modelDirectory: path.resolve(directory, 'TEST-model'),
      });
      try {
        const value = await owner.open();
        expect(value.runtime.descriptor.build).toMatchObject({ ...target, provider: 'cpu' });
        const context = {
          projectId: 'TEST-work',
          requestId: 'TEST-load',
          logicalQueryId: 'TEST-query',
          indexGeneration: 'TEST-generation',
          selectionRevision: 'TEST-target',
          priority: 'foreground' as const,
        };
        await value.load(context);
        expect(value.runtime.descriptor.observedRuntime).toMatchObject({
          ...target,
          provider: 'cpu',
        });
        const result = await value.provider.embed({ ...context, requestId: 'TEST-infer' }, [
          { kind: 'query', text: 'TEST query' },
        ]);
        expect(result.vectors[0]).toHaveLength(768);
        expect(result.vectors[0]![0]).toBe(1);
        const module = (await import(pathToFileURL(path.join(directory, entry)).href)) as {
          observations: { loads: Record<string, unknown>[]; disposals: number };
        };
        expect(module.observations.loads).toHaveLength(1);
        expect(module.observations.loads[0]).toMatchObject({
          device: 'cpu',
          dtype: { model: 'q8', vision_encoder: 'q8' },
          local_files_only: true,
        });
        await owner.shutdown();
        expect(carrier.handles).toHaveLength(1);
        expect(carrier.handles[0]!.closed).toBe(true);
        expect(carrier.handles[0]!.configuration.runtimeDirectory).toBe(directory);
        expect(value.broker.evidence).toMatchObject({
          state: 'exited',
          inflight: 0,
          retainedBytes: 0,
          exit: { code: 0, signal: null },
        });
        expect(module.observations.disposals).toBe(1);
      } finally {
        if (owner.residency && !owner.residency.broker.settled) await owner.shutdown();
        resources.seal();
        await resources.drain();
      }
    });
});
it('refuses the other target native paths before granting a capability or starting a utility', async () => {
  const windows = await materialize(targets[0]!);
  for (const target of targets.slice(1))
    await withTarget(target, async () => {
      expect(await readFile(path.join(windows, entry), 'utf8')).toBe(files(target).get(entry));
      expect(
        fixtureCatalogs
          .find((catalog) => catalog.platform === target.platform && catalog.arch === target.arch)!
          .files.find((file) => file.path === entry),
      ).toEqual(fixtureCatalogs[0]!.files.find((file) => file.path === entry));
      const resources = createLocalResources(),
        carrier = utility();
      const owner = createTrustedEmbeddingOwner({
        utility: carrier.launcher,
        resources,
        dimension: 768,
        selectionRevision: 'TEST-target',
        workerEntry: path.resolve('TEST-entry'),
        runtimeDirectory: windows,
        modelDirectory: path.resolve('TEST-model'),
      });
      await expect(owner.open()).rejects.toMatchObject({
        code: 'artifact-invalid',
        message: 'Runtime directory inventory differs from its admitted catalog',
      });
      expect(carrier.handles).toHaveLength(0);
      expect(owner.residency).toBeUndefined();
      resources.seal();
      await resources.drain();
    });
});
it('releases the owned runtime root when materialization fails after mkdtemp', async () => {
  temporary.failWrite = true;
  await expect(materialize(targets[0]!)).rejects.toThrow('TEST interrupted materialization');
  // The registered afterEach performs cleanup; afterAll verifies every actual root is gone.
});
it('keeps component-only diagnostic admission Windows x64 rather than relabelling its bytes', async () => {
  for (const target of targets.slice(1))
    await withTarget(target, async () => {
      await expect(
        admitOrtComponent(path.resolve('TEST-must-not-read-component')),
      ).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringContaining('component'),
      });
    });
});
it('binds a fixture capability to its target catalog and refuses a caller copy before import', async () => {
  await withTarget(targets[0]!, async () => {
    const root = await materialize(targets[0]!),
      capability = await admitEmbeddingRuntime(root);
    expect(capability.entry).toBe(path.join(root, entry));
    expect(capability.build).toMatchObject({ ...targets[0], provider: 'cpu' });
    await expect(importEmbeddingModule({ ...capability })).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(
      fixtureCatalogs[0]!.files.some((row) => row.path.includes('onnxruntime_binding.node')),
    ).toBe(true);
  });
});
