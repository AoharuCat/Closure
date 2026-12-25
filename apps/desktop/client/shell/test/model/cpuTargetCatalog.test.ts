import { createHash } from 'node:crypto';
import path from 'node:path';
import { expect, it } from 'vitest';
import { targets, fixtureCatalogs, withTarget, entry } from './cpuTargetFixtures';
import {
  getEmbeddingRuntimeFiles,
  getOrtComponentFiles,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog';
import { embeddingRuntimeCatalog } from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';
import { createTrustedEmbeddingOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import { createRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createTransformersBackend } from '@closure/pi-runtime-host/model/localEmbedding/transformersBackend';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import type { RuntimeBuild } from '@closure/pi-runtime-host/model/localEmbedding/types';

const native = (files: readonly { path: string }[]) =>
  files.filter((file) => /(?:\.node|\.dll|\.so(?:\.\d+)*|\.dylib)$/i.test(file.path));
it('selects exactly the six closed CPU targets without reusing Windows inventories for foreign targets', () => {
  const embeddingFiles = getEmbeddingRuntimeFiles();
  for (const target of targets) {
    const catalog = embeddingRuntimeCatalog(target.platform, target.arch)!;
    expect(catalog).toMatchObject({ ...target, entry });
    expect(Object.isFrozen(catalog)).toBe(true);
    if (target.platform === 'win32' && target.arch === 'x64') {
      expect(catalog.files).toBe(embeddingFiles);
      expect(catalog.files).toHaveLength(2972);
      expect(catalog.missingArtifacts).toEqual([]);
    } else {
      expect(catalog.files).toEqual([]);
      expect(catalog.missingArtifacts.length).toBeGreaterThan(0);
      expect(catalog.missingArtifacts.map((item) => item.name).join(' ')).toContain(
        target.platform,
      );
      expect(catalog.files).not.toBe(embeddingFiles);
    }
  }
  expect(embeddingRuntimeCatalog('freebsd', 'x64')).toBeUndefined();
  expect(embeddingRuntimeCatalog('win32', 'ia32')).toBeUndefined();
});
it('preserves the admitted Windows native aggregate component inventory and recorded recipe identity', () => {
  expect(getOrtComponentFiles()).toHaveLength(233);
  const payload = native(getEmbeddingRuntimeFiles());
  expect(payload).toHaveLength(7);
  const nativePayloadSha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  expect(nativePayloadSha256).toBe(
    '52f055e43b4c3ee72f63c90d24becd93d14788c0fb94e77b7af1808a2471bbb9',
  );
  expect(
    createRecipe({
      mode: 'local',
      dimension: 768,
      selectionRevision: 'TEST-preserved',
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        provider: 'cpu',
        nativePayloadSha256,
      },
    }).id,
  ).toBe('fe2795d3e437be3381b38c6a60f11448955a60cd745db87e5306c0c67ac3d86f');
});
it('names each unqualified production target before filesystem admission or utility creation', async () => {
  for (const target of targets.slice(1))
    await withTarget(target, async () => {
      let spawns = 0;
      const resources = createLocalResources();
      const owner = createTrustedEmbeddingOwner({
        utility: {
          fork() {
            spawns++;
            throw new Error('TEST unexpected utility');
          },
        },
        resources,
        dimension: 768,
        selectionRevision: 'TEST-unqualified',
        workerEntry: path.resolve('TEST-worker'),
        runtimeDirectory: path.resolve('TEST-no-runtime-read'),
        modelDirectory: path.resolve('TEST-no-model-read'),
      });
      await expect(owner.open()).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringContaining(target.platform + '/' + target.arch),
      });
      expect(owner.residency).toBeUndefined();
      expect(spawns).toBe(0);
      resources.seal();
      await resources.drain();
    });
});
it('describes all six qualified fixture CPU builds but rejects non-CPU and mismatched backend targets', async () => {
  for (const target of targets)
    await withTarget(target, async () => {
      const files = fixtureCatalogs.find(
        (catalog) => catalog.platform === target.platform && catalog.arch === target.arch,
      )!.files;
      const build: RuntimeBuild = {
        ...target,
        provider: 'cpu',
        transformers: '4.3.2',
        ort: '1.31.1',
        nativePayloadSha256: createHash('sha256')
          .update(JSON.stringify(native(files)))
          .digest('hex'),
      };
      const recipe = createRecipe({
        mode: 'local',
        dimension: 768,
        selectionRevision: 'TEST-qualified-descriptor',
        build,
      });
      expect(recipe.build).toEqual(build);
      expect(() =>
        createRecipe({
          mode: 'local',
          dimension: 768,
          selectionRevision: 'TEST-invalid',
          build: { ...build, provider: 'cuda' as 'cpu' },
        }),
      ).toThrow();
      let imports = 0;
      const backend = createTransformersBackend(async () => {
        imports++;
        throw new Error('TEST must refuse before import');
      });
      await expect(
        backend.load(
          'TEST-unused-model',
          { ...recipe, build: { ...build, arch: target.arch === 'x64' ? 'arm64' : 'x64' } },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'unavailable' });
      expect(imports).toBe(0);
      await expect(
        backend.load(
          'TEST-unused-model',
          {
            ...recipe,
            build: { ...build, platform: target.platform === 'win32' ? 'linux' : 'win32' },
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'unavailable' });
      expect(imports).toBe(0);
    });
});
