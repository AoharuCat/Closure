import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdtemp, mkdir, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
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
  EMBEDDING_RUNTIME_ENTRY,
  type EmbeddingRuntimeCatalog,
  type OrtComponentCatalog,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog';
import {
  createTrustedEmbeddingOwner,
  createNodeComponentOwner,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import { createEmbeddingWorkerService } from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { parseWorkerConfiguration } from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { createLocalResources } from '@closure/shell-core/core/localResources';

const hostCalibrated = embeddingRuntimeCatalog()?.checksumCalibrated === true;
const expectedBadCode = hostCalibrated ? 'artifact-invalid' : 'unavailable';

function syntheticCatalog(platform: NodeJS.Platform, arch: string): EmbeddingRuntimeCatalog {
  const body = 'export const env = { version: "4.3.2" };\n';
  const rel = EMBEDDING_RUNTIME_ENTRY;
  return {
    targetKey: `${platform}-${arch}` as EmbeddingRuntimeCatalog['targetKey'],
    platform: platform as EmbeddingRuntimeCatalog['platform'],
    arch: arch as EmbeddingRuntimeCatalog['arch'],
    entry: rel,
    checksumCalibrated: true,
    missingArtifacts: [],
    files: [
      {
        path: rel,
        size: Buffer.byteLength(body),
        sha256: createHash('sha256').update(body).digest('hex'),
      },
    ],
  };
}

function syntheticOrtCatalog(platform: NodeJS.Platform, arch: string): OrtComponentCatalog {
  const body = 'export const env = { versions: { node: "1.31.1" } };\n';
  const rel = 'node_modules/onnxruntime-node/dist/index.js';
  return {
    targetKey: `${platform}-${arch}` as OrtComponentCatalog['targetKey'],
    platform: platform as OrtComponentCatalog['platform'],
    arch: arch as OrtComponentCatalog['arch'],
    entry: rel,
    checksumCalibrated: true,
    missingArtifacts: [],
    files: [
      {
        path: rel,
        size: Buffer.byteLength(body),
        sha256: createHash('sha256').update(body).digest('hex'),
      },
    ],
  };
}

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
  it('refuses a missing declared runtime path with unavailable (not symlink traversal) before importing', async () => {
    const missing = path.resolve('missing-runtime');
    const catalog = syntheticCatalog(process.platform, process.arch);
    const err = await admitEmbeddingRuntime(missing, undefined, { catalog }).catch((e) => e);
    expect(err).toMatchObject({ code: 'unavailable' });
    expect(String(err.message)).toContain('missing');
    expect(String(err.message)).not.toContain('Runtime root traverses a link');

    const worker = createEmbeddingWorkerService({
      kind: 'embedding',
      runtimeDirectory: missing,
      modelDirectory: path.resolve('missing-model'),
    });
    const workerErr = await worker.initialize(new AbortController().signal).catch((e) => e);
    expect(workerErr).toMatchObject({ code: 'unavailable' });
    expect(String((workerErr as Error).message)).not.toContain('Runtime root traverses a link');
  });
  it('still rejects real symlink/junction and non-directory runtime roots as artifact-invalid', async () => {
    const sandbox = await mkdtemp(path.join(tmpdir(), 'closure-owner-link-runtime-'));
    try {
      const target = path.join(sandbox, 'real-runtime');
      const link = path.join(sandbox, 'linked-runtime');
      const fileRoot = path.join(sandbox, 'not-a-dir');
      await mkdir(target, { recursive: true });
      await writeFile(fileRoot, 'not a directory');
      await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      const catalog = syntheticCatalog(process.platform, process.arch);

      const linkErr = await admitEmbeddingRuntime(link, undefined, { catalog }).catch((e) => e);
      expect(linkErr).toMatchObject({
        code: 'artifact-invalid',
        message: 'Runtime root traverses a link',
      });
      const fileErr = await admitEmbeddingRuntime(fileRoot, undefined, { catalog }).catch((e) => e);
      expect(fileErr).toMatchObject({
        code: 'artifact-invalid',
        message: 'Runtime root is not a directory',
      });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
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
  it('refuses missing component bytes with unavailable (not symlink traversal) before granting import', async () => {
    const missing = path.resolve('missing-component');
    const catalog = syntheticOrtCatalog(process.platform, process.arch);
    const err = await admitOrtComponent(missing, undefined, { catalog }).catch((e) => e);
    expect(err).toMatchObject({ code: 'unavailable' });
    expect(String(err.message)).toContain('missing');
    expect(String(err.message)).not.toContain('Runtime root traverses a link');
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
    await expect(owner.open()).rejects.toMatchObject({ code: expectedBadCode });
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
    await expect(owner.open()).rejects.toMatchObject({ code: 'unavailable' });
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
