import path from 'node:path';
import { mkdtemp, mkdir, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  admitEmbeddingRuntime,
  admitOrtComponent,
  embeddingRuntimeCatalog,
  importEmbeddingModule,
  importOrtComponent,
  type EmbeddingRuntimeAdmission,
  type OrtComponentAdmission,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';
import {
  createTrustedEmbeddingOwner,
  createNodeComponentOwner,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import { createEmbeddingWorkerService } from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { parseWorkerConfiguration } from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { createLocalResources } from '@closure/shell-core/core/localResources';

const hostCalibrated = embeddingRuntimeCatalog()?.checksumCalibrated === true;
const expectedMissingCode = hostCalibrated ? 'artifact-invalid' : 'unavailable';

describe('closed runtime provenance', () => {
  it('refuses caller-forged embedding and component capabilities before import', async () => {
    await expect(
      importEmbeddingModule({
        entry: 'file:///renderer-native.js',
        nativePayloadSha256: 'a'.repeat(64),
      } as unknown as EmbeddingRuntimeAdmission),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(
      importOrtComponent({ entry: 'file:///renderer-native.js' } as OrtComponentAdmission),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('refuses a missing declared runtime path before importing a partial model', async () => {
    await expect(admitEmbeddingRuntime(path.resolve('missing-runtime'))).rejects.toMatchObject({
      code: expectedMissingCode,
    });
    const worker = createEmbeddingWorkerService({
      kind: 'embedding',
      runtimeDirectory: path.resolve('missing-runtime'),
      modelDirectory: path.resolve('missing-model'),
    });
    await expect(worker.initialize(new AbortController().signal)).rejects.toMatchObject({
      code: expectedMissingCode,
    });
  });
  it('refuses absent catalog members in an ordinary empty runtime before worker import', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'closure-owner-empty-runtime-'));
    try {
      await expect(admitEmbeddingRuntime(directory)).rejects.toMatchObject(
        hostCalibrated
          ? { code: 'artifact-invalid', message: expect.stringContaining('inventory') }
          : { code: 'unavailable' },
      );
      const worker = createEmbeddingWorkerService({
        kind: 'embedding',
        runtimeDirectory: directory,
        modelDirectory: path.resolve('missing-model'),
      });
      await expect(worker.initialize(new AbortController().signal)).rejects.toMatchObject(
        hostCalibrated
          ? { code: 'artifact-invalid', message: expect.stringContaining('inventory') }
          : { code: 'unavailable' },
      );
    } finally {
      await rmdir(directory);
    }
  });
  it('refuses missing component bytes before granting an import capability', async () => {
    await expect(admitOrtComponent(path.resolve('missing-component'))).rejects.toMatchObject({
      code: expectedMissingCode,
    });
  });
  it('refuses bad component provenance before creating a child or importing its entry', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'closure-owner-bad-runtime-'));
    const entry = path.join(directory, 'node_modules/onnxruntime-node/dist/index.js');
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, 'throw new Error("Unadmitted entry must never execute");\n');
    const owner = createNodeComponentOwner(
      process.execPath,
      {
        runtimeDirectory: directory,
        workerEntry: 'unreachable-worker',
        modelDirectory: 'unreachable-model',
      },
      createLocalResources(),
    );
    await expect(owner.open()).rejects.toMatchObject({ code: expectedMissingCode });
    expect(owner.residency).toBeUndefined();
  });
  it('does not create any utility or runtime residency when the declared runtime path is missing', async () => {
    let spawns = 0;
    const owner = createTrustedEmbeddingOwner({
      utility: {
        fork() {
          ++spawns;
          throw new Error('unexpected import/spawn');
        },
      },
      resources: createLocalResources(),
      dimension: 768,
      selectionRevision: 'selected',
      workerEntry: path.resolve('embeddingUtilityEntry.cjs'),
      runtimeDirectory: path.resolve('missing-runtime'),
      modelDirectory: path.resolve('missing-model'),
    });
    await expect(owner.open()).rejects.toMatchObject({ code: expectedMissingCode });
    expect(spawns).toBe(0);
    expect(owner.residency).toBeUndefined();
    expect(owner.residency?.runtime.descriptor.observedRuntime ?? null).toBeNull();
  });
  it('refuses worker configuration that depends on a child working directory', () => {
    expect(() =>
      parseWorkerConfiguration(
        JSON.stringify({
          kind: 'embedding',
          runtimeDirectory: 'relative',
          modelDirectory: path.resolve('model'),
        }),
      ),
    ).toThrow();
    expect(() =>
      parseWorkerConfiguration(
        JSON.stringify({
          kind: 'embedding',
          runtimeDirectory: path.resolve('runtime'),
          modelDirectory: 'relative',
        }),
      ),
    ).toThrow();
  });
});
