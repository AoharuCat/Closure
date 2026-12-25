import { it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

it('detects an earlier file changing during later hashing and after a verified artifact checkpoint', async () => {
  // Tiny controlled catalog exercises real filesystem/hash/bookend code, not model qualification.
  const root = await mkdtemp(path.join(tmpdir(), 'task9-bookends-'));
  await mkdir(path.join(root, 'onnx'));
  const files = ['README.md', 'onnx/data'].map((name) => ({
    path: name,
    size: 4,
    sha256: createHash('sha256').update('good').digest('hex'),
  }));
  for (const file of files) await writeFile(path.join(root, file.path), 'good');
  vi.resetModules();
  vi.doMock('@closure/storage-engine/model/localEmbedding/catalog', () => ({
    ARTIFACT_FILES: files,
  }));
  let mutateDuringHash = true;
  vi.doMock('node:fs', async (original) => ({
    ...(await original<typeof import('node:fs')>()),
    createReadStream: (file: string, options: Parameters<typeof createReadStream>[1]) =>
      (async function* () {
        if (file.endsWith(path.join('onnx', 'data')) && mutateDuringHash)
          await writeFile(path.join(root, 'README.md'), 'evil');
        yield* createReadStream(file, options);
      })(),
  }));
  try {
    const { verifyArtifactsForLoad } = await import('@closure/pi-runtime-host/model/localEmbedding/artifacts');
    await expect(verifyArtifactsForLoad(root)).rejects.toMatchObject({ code: 'artifact-invalid' });
    mutateDuringHash = false;
    await writeFile(path.join(root, 'README.md'), 'good');
    const verified = await verifyArtifactsForLoad(root);
    await writeFile(path.join(root, 'README.md'), 'evil');
    await expect(verified.assertUnchanged()).rejects.toMatchObject({ code: 'artifact-invalid' });
  } finally {
    vi.doUnmock('node:fs');
    vi.doUnmock('../../main/model/localEmbedding/catalog');
    vi.resetModules();
  }
});
