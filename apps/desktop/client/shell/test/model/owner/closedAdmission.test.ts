import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile, mkdir, lstat } from 'node:fs/promises';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  admitOrtComponent,
  importOrtComponent,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';

// Private fixed catalog replacement only. Synthetic native.node is never imported/executed.
const fixture = vi.hoisted(() => ({
  entry: 'globalThis.__ownerRejectedEntry = true; export const controlled = true;\n',
  native: 'fixed synthetic native bytes',
  link: '',
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog', async () => {
  const { createHash } = await import('node:crypto');
  const row = (name: string, value: string) =>
    Object.freeze({
      path: name,
      size: Buffer.byteLength(value),
      sha256: createHash('sha256').update(value).digest('hex'),
    });
  return {
    getEmbeddingRuntimeCatalogs: () => [],
    EMBEDDING_RUNTIME_ENTRY: 'unavailable',
    getEmbeddingRuntimeFiles: () => [],
    MISSING_EMBEDDING_RUNTIME_ARTIFACTS: [],
    isRuntimeClosureAvailable: () => false,
    ORT_COMPONENT_ENTRY: 'entry.mjs',
    getOrtComponentFiles: () =>
      Object.freeze([row('entry.mjs', fixture.entry), row('native.node', fixture.native)]),
  };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: vi.fn(async (...args: Parameters<typeof actual.lstat>) => {
      const value = await actual.lstat(...args);
      if (String(args[0]) !== fixture.link) return value;
      return new Proxy(value, {
        get(target, key) {
          if (key === 'isSymbolicLink') return () => true;
          return Reflect.get(target, key);
        },
      });
    }),
  };
});
const marker = globalThis as typeof globalThis & { __ownerRejectedEntry?: boolean };
let root: string;
beforeEach(async () => {
  fixture.link = '';
  marker.__ownerRejectedEntry = false;
  vi.mocked(lstat).mockClear();
  root = await mkdtemp(path.join(tmpdir(), 'owner-closed-catalog-'));
  await writeFile(path.join(root, 'entry.mjs'), fixture.entry);
  await writeFile(path.join(root, 'native.node'), fixture.native);
});
const winX64 = { platform: 'win32', arch: 'x64' } as const;
it('admits and imports the intact fixed controlled catalog as a discriminating positive fixture', async () => {
  const capability = await admitOrtComponent(root, undefined, winX64);
  expect(marker.__ownerRejectedEntry).toBe(false);
  await expect(importOrtComponent(capability)).resolves.toMatchObject({ controlled: true });
  expect(marker.__ownerRejectedEntry).toBe(true);
});
it('rejects same size hash corruption before the controlled entry can execute', async () => {
  await writeFile(path.join(root, 'entry.mjs'), fixture.entry.replace('true', 'null'));
  await expect(admitOrtComponent(root, undefined, winX64)).rejects.toMatchObject({
    code: 'artifact-invalid',
    message: expect.stringContaining('hash differs'),
  });
  expect(marker.__ownerRejectedEntry).toBe(false);
});
it('refuses an unexpected closed inventory member before entry execution', async () => {
  await writeFile(path.join(root, 'unexpected.js'), 'throw new Error("never execute");');
  await expect(admitOrtComponent(root, undefined, winX64)).rejects.toMatchObject({
    code: 'artifact-invalid',
    message: expect.stringContaining('inventory'),
  });
  expect(marker.__ownerRejectedEntry).toBe(false);
});
it('refuses a nonordinary catalog entry using a controlled link identity event', async () => {
  fixture.link = path.join(root, 'native.node');
  await expect(admitOrtComponent(root, undefined, winX64)).rejects.toMatchObject({
    code: 'artifact-invalid',
    message: expect.stringContaining('size/type'),
  });
  expect(marker.__ownerRejectedEntry).toBe(false);
});
it('refuses a directory substituted for an expected ordinary catalog file', async () => {
  const other = await mkdtemp(path.join(tmpdir(), 'owner-closed-nonordinary-'));
  await writeFile(path.join(other, 'entry.mjs'), fixture.entry);
  await mkdir(path.join(other, 'native.node'));
  await expect(admitOrtComponent(other, undefined, winX64)).rejects.toMatchObject({
    code: 'artifact-invalid',
    message: expect.stringContaining('type/link'),
  });
  expect(marker.__ownerRejectedEntry).toBe(false);
});
it('refuses mutation after admission before fixed entry import with no entry execution', async () => {
  const capability = await admitOrtComponent(root, undefined, winX64);
  await writeFile(path.join(root, 'entry.mjs'), fixture.entry.replace('true', 'null'));
  await expect(importOrtComponent(capability)).rejects.toMatchObject({
    code: 'artifact-invalid',
    message: expect.stringContaining('changed'),
  });
  expect(marker.__ownerRejectedEntry).toBe(false);
});
