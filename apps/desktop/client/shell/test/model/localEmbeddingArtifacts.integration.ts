import { it, expect } from 'vitest';
import path from 'node:path';
import { verifyArtifactDirectory } from '@closure/pi-runtime-host/model/localEmbedding/artifacts';

// Explicitly provisioned by the task's focused config; not ordinary *.test.ts discovery.
it('verifies the admitted existing complete model without redownloading', async () => {
  const root = process.env.TASK9_ARTIFACT_ROOT;
  expect(root).toBeTruthy();
  expect(await verifyArtifactDirectory(root!)).toBe(path.resolve(root!));
});
