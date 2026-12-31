import path from 'node:path';
import { mkdtemp, readFile, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOrtComponentService } from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import {
  PROTOCOL,
  type ObservationPayload,
  type WorkMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';

const controls = vi.hoisted(() => ({
  fixture: '',
  creates: 0,
  runs: 0,
  tensors: 0,
  releases: 0,
  cleaned: [] as string[],
  fail: '',
  data: [3],
  dims: [1],
  reads: [] as number[],
  grow: false,
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(async (filename: string, flags: string) => {
      const file = await actual.open(filename, flags);
      const read = file.read.bind(file);
      file.read = (async (...args: unknown[]) => {
        controls.reads.push(args[2] as number);
        if (controls.grow) {
          controls.grow = false;
          await actual.appendFile(filename, Buffer.alloc(4096));
        }
        return Reflect.apply(read, file, args);
      }) as typeof file.read;
      return file;
    }),
  };
});
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/admission', () => ({
  async admitOrtComponent() {
    return { nativePayloadSha256: 'controlled-only' };
  },
  async importOrtComponent() {
    const tensor = (name: string, data: number[], dims: number[]) => ({
      data,
      dims,
      dispose() {
        controls.cleaned.push(name);
        if (controls.fail === name) throw new Error('controlled tensor cleanup');
      },
    });
    return {
      default: {
        env: { versions: { node: '1.31.1', common: '1.31.1' } },
        Tensor: class {
          data: Float32Array;
          dims: number[];
          constructor(_type: string, data: Float32Array, dims: number[]) {
            ++controls.tensors;
            this.data = data;
            this.dims = dims;
          }
          dispose() {
            controls.cleaned.push('input');
            if (controls.fail === 'input') throw new Error('controlled input cleanup');
          }
        },
        InferenceSession: {
          async create() {
            ++controls.creates;
            return {
              inputNames: ['x'],
              outputNames: ['y'],
              async run() {
                ++controls.runs;
                const y = tensor('y', controls.data, controls.dims);
                return { y, alias: y, other: tensor('other', [9], [1]) };
              },
              async release() {
                ++controls.releases;
              },
            };
          },
        },
      },
    };
  },
}));
const observe = vi.fn<(value: ObservationPayload) => void>();
afterEach(() => {
  expect(observe).not.toHaveBeenCalled();
});
const IDENTITY_ONNX_FIXTURE_BYTES = Buffer.from(
  'CAkSMENsb3N1cmUgaXNvbGF0ZWQgc3RhbmRhcmQtcG5wbSB0cmFuc3BvcnQgZml4dHVyZTpLChAKAXgSAXkiCElkZW50aXR5EhVpZGVudGl0eS1zZXNzaW9uLW9ubHlaDwoBeBIKCggIARIECgIIAWIPCgF5EgoKCAgBEgQKAggBQgQKABAN',
  'base64',
);

beforeEach(async () => {
  controls.creates = controls.runs = controls.tensors = controls.releases = 0;
  controls.cleaned = [];
  controls.fail = '';
  controls.data = [3];
  controls.dims = [1];
  controls.reads = [];
  controls.grow = false;
  vi.mocked(open).mockClear();
  observe.mockClear();
  const root = await mkdtemp(path.join(tmpdir(), 'owner-component-fixture-'));
  controls.fixture = path.join(root, 'identity.onnx');
  await writeFile(controls.fixture, IDENTITY_ONNX_FIXTURE_BYTES);
});
function service() {
  return createOrtComponentService({
    kind: 'ort-component',
    runtimeDirectory: path.resolve('controlled-runtime'),
    modelDirectory: controls.fixture,
  });
}
const signal = () => new AbortController().signal;
const request: WorkMessage = {
  protocol: PROTOCOL,
  session: 'controlled-component',
  epoch: 1,
  physical: 1,
  operation: 'component-infer',
  kind: 'request',
  payload: null,
};
it('attempts all distinct owned tensor cleanups when input disposal throws and latches uncertainty', async () => {
  const current = service();
  await current.initialize(signal());
  controls.fail = 'input';
  await expect(
    current.perform('component-infer', [3], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'disposal-failed' });
  expect(controls.cleaned).toEqual(['input', 'y', 'other']);
  await expect(current.dispose()).rejects.toMatchObject({ code: 'disposal-failed' });
  await expect(
    current.perform('component-infer', [3], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'disposal-failed' });
  expect(controls.cleaned).toEqual(['input', 'y', 'other']);
  expect(controls.runs).toBe(1);
  expect(controls.releases).toBe(0);
});
it('attempts remaining output cleanup after an output disposal fails without double disposing aliases', async () => {
  const current = service();
  await current.initialize(signal());
  controls.fail = 'y';
  await expect(
    current.perform('component-infer', [3], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'disposal-failed' });
  expect(controls.cleaned).toEqual(['input', 'y', 'other']);
});
it('refuses float32 overflow before tensor construction or inference', async () => {
  const current = service();
  await current.initialize(signal());
  await expect(
    current.perform('component-infer', [Number.MAX_VALUE], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  expect(controls.tensors).toBe(0);
  expect(controls.runs).toBe(0);
  await current.dispose();
});
it('rejects nonfinite component output while cleaning every owned tensor', async () => {
  const current = service();
  await current.initialize(signal());
  controls.data = [Infinity];
  await expect(
    current.perform('component-infer', [1], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'invalid-vector' });
  expect(controls.cleaned).toEqual(['input', 'y', 'other']);
  await current.dispose();
});
it('requires exact component output count and shape before returning embedding false data', async () => {
  const current = service();
  await current.initialize(signal());
  controls.data = [1, 2];
  await expect(
    current.perform('component-infer', [1], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'invalid-vector' });
  controls.data = [3];
  controls.dims = [2];
  await expect(
    current.perform('component-infer', [1], request, signal(), observe),
  ).rejects.toMatchObject({ code: 'invalid-vector' });
  controls.dims = [1];
  await expect(
    current.perform('component-infer', [1], request, signal(), observe),
  ).resolves.toEqual({ kind: 'ort-component', values: [3], embedding: false });
  await current.dispose();
});
it('refuses an oversized Identity file before opening or native session allocation', async () => {
  await writeFile(controls.fixture, Buffer.alloc(65536));
  const current = service();
  await expect(current.initialize(signal())).rejects.toMatchObject({ code: 'artifact-invalid' });
  expect(open).not.toHaveBeenCalled();
  expect(controls.creates).toBe(0);
});
it('bounds the read to136 bytes even if Identity grows after the ordinary file size check', async () => {
  controls.grow = true;
  const current = service();
  await expect(current.initialize(signal())).rejects.toMatchObject({ code: 'artifact-invalid' });
  expect(controls.reads).toEqual([136]);
  expect(controls.creates).toBe(0);
});
it('reads the admitted135 byte Identity with bounded EOF and identity bookends before construction', async () => {
  const current = service();
  await current.initialize(signal());
  expect(controls.reads).toEqual([136, 1]);
  expect(controls.creates).toBe(1);
  await current.dispose();
  expect(controls.releases).toBe(1);
});
