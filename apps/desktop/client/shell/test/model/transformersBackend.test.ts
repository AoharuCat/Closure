import { it, expect, vi } from 'vitest';
import {
  createTransformersBackend,
  DEFAULT_ONNX_INTRA_OP_THREADS,
  type TransformersModule,
} from '@closure/pi-runtime-host/model/localEmbedding/transformersBackend';
import { createRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import type {
  EmbeddingBackend,
  EmbeddingInput,
  RuntimeBuild,
} from '@closure/pi-runtime-host/model/localEmbedding/types';

const unit = (index: number) => Array.from({ length: 768 }, (_, i) => (i === index ? 1 : 0));
function controlled(
  options: { sessions?: string[]; softTokens?: number; tokenCount?: number } = {},
) {
  const tokenizer = vi.fn((_text: string, opts: Record<string, unknown>) => {
    expect(opts).toEqual({ truncation: false, padding: false });
    return { input_ids: { dims: [1, options.tokenCount ?? 22] } };
  });
  const processor = Object.assign(
    vi.fn(
      async (
        text: string[] | null,
        images: any,
        _audio: null,
        _video: null,
        opts: Record<string, unknown>,
      ) => {
        expect(opts).toEqual({ truncation: false, padding: true });
        const encodedRows = text
          ? text.map((t) => unit(t.startsWith('task: search result | query: ') ? 0 : 1))
          : images.map((sample: any[]) => {
              expect(sample).toHaveLength(1);
              expect(sample[0].channels).toBe(3);
              return unit(sample[0].data[0] === 10 ? 2 : 3);
            });
        return {
          input_ids: { dims: [encodedRows.length, text ? (options.tokenCount ?? 22) : 260] },
          encodedRows,
          ...(text
            ? {}
            : { num_soft_tokens_per_image: encodedRows.map(() => options.softTokens ?? 256) }),
        };
      },
    ),
    { tokenizer, image_processor: { max_soft_tokens: 280 } },
  );
  const model = Object.assign(
    vi.fn(async (input: any) => ({
      sentence_embedding: {
        dims: [input.encodedRows.length, 768],
        tolist: () => input.encodedRows,
      },
    })),
    {
      sessions: Object.fromEntries(
        (options.sessions ?? ['model', 'vision_encoder']).map((key) => [key, {}]),
      ),
      dispose: vi.fn(async () => {}),
    },
  );
  const api = {
    env: {
      version: '4.3.2',
      backends: { onnx: { versions: { node: '1.31.1' } } },
      allowRemoteModels: true,
      allowLocalModels: false,
      useFSCache: true,
      useBrowserCache: true,
    },
    AutoConfig: {
      from_pretrained: vi.fn(async () => ({
        model_type: 'embedding_gemma2',
        vision_config: {},
        audio_config: {},
      })),
    },
    AutoProcessor: { from_pretrained: vi.fn(async () => processor) },
    AutoModel: { from_pretrained: vi.fn(async () => model) },
    RawImage: class {
      constructor(
        readonly data: Uint8Array,
        readonly width: number,
        readonly height: number,
        readonly channels: number,
      ) {}
    },
  };
  return {
    api,
    processor,
    model,
    backend: createTransformersBackend(async () => api as unknown as TransformersModule),
  };
}
// Synthetic host descriptor for controlled module path tests, including unsupported
// native darwin/x64. It confers no real runtime or payload qualification.
const recipe = () => ({
  ...createRecipe({
    mode: 'local',
    selectionRevision: 's1',
    dimension: 768,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      nativePayloadSha256: 'a'.repeat(64),
      provider: 'cpu',
    },
  }),
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: process.platform,
    arch: process.arch,
    nativePayloadSha256: 'a'.repeat(64),
    provider: 'cpu',
  } as RuntimeBuild,
});
const fixtureSelectionBuild = () => ({
  ...recipe().build,
  platform: 'win32' as const,
  arch: 'x64' as const,
});
const image = (kind: 'image' | 'pdf-page', value: number): EmbeddingInput => ({
  kind,
  width: 1,
  height: 1,
  rgb: new Uint8Array([value, 20, 30]),
  source: {
    projectId: 'work-a',
    assetId: 'asset' + value,
    sourceRevision: 'src1',
    ...(kind === 'pdf-page'
      ? { page: { materialId: 'm1', pageNumber: 1, parserRevision: 'p1' } }
      : {}),
  },
});

it('controlled transformer adapter uses exact offline q8 CPU options and audio-disabled official config', async () => {
  const f = controlled();
  const signal = new AbortController().signal;
  const session = await f.backend.load('fixture-directory', recipe(), signal);
  expect(f.api.env).toMatchObject({
    allowRemoteModels: false,
    allowLocalModels: true,
    useFSCache: false,
    useBrowserCache: false,
  });
  expect(session.runtimeBuild).toEqual(recipe().build);
  expect(f.api.AutoConfig.from_pretrained).toHaveBeenCalledWith('fixture-directory', {
    local_files_only: true,
  });
  expect(f.api.AutoModel.from_pretrained).toHaveBeenCalledWith('fixture-directory', {
    local_files_only: true,
    config: { model_type: 'embedding_gemma2', vision_config: {}, audio_config: null },
    device: 'cpu',
    dtype: { model: 'q8', vision_encoder: 'q8' },
    session_options: {
      intraOpNumThreads: DEFAULT_ONNX_INTRA_OP_THREADS,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
      enableMemPattern: false,
    },
  });
  await session.dispose();
  await session.dispose();
  expect(f.model.dispose).toHaveBeenCalledTimes(1);
});
it('controlled transformer adapter preserves mixed batch order and independently nests two RGB page samples', async () => {
  const f = controlled();
  const signal = new AbortController().signal;
  const session = await f.backend.load('fixture-directory', recipe(), signal);
  const result = await session.infer(
    [
      image('image', 10),
      { kind: 'query', text: '灯笼' },
      { kind: 'document', title: '夜航', text: '小林点亮灯笼' },
      image('pdf-page', 11),
      { kind: 'document', title: '', text: '无题正文' },
    ],
    signal,
  );
  expect(result.map((row) => row.indexOf(1))).toEqual([2, 0, 1, 3, 1]);
  expect(f.processor.mock.calls[0][0]).toEqual([
    'task: search result | query: 灯笼',
    'title: 夜航 | text: 小林点亮灯笼',
    'title: none | text: 无题正文',
  ]);
  expect(f.processor.mock.calls[1][1]).toHaveLength(2);
  expect(f.model).toHaveBeenCalledTimes(2);
  await session.dispose();
});
it('controlled tokenizer boundary accepts 8192 and rejects 8193 before any model inference', async () => {
  const signal = new AbortController().signal;
  const okay = controlled({ tokenCount: 8192 });
  const a = await okay.backend.load('fixture', recipe(), signal);
  expect(await a.infer([{ kind: 'query', text: 'boundary' }], signal)).toHaveLength(1);
  await a.dispose();
  const overflow = controlled({ tokenCount: 8193 });
  const b = await overflow.backend.load('fixture', recipe(), signal);
  await expect(b.infer([{ kind: 'query', text: 'overflow' }], signal)).rejects.toMatchObject({
    code: 'invalid-input',
  });
  expect(overflow.model).not.toHaveBeenCalled();
  await b.dispose();
});
it('controlled image token overflow refuses inference and unexpected audio sessions retain a disposable handle', async () => {
  const signal = new AbortController().signal;
  const badImage = controlled({ softTokens: 281 });
  const a = await badImage.backend.load('fixture', recipe(), signal);
  await expect(a.infer([image('image', 10)], signal)).rejects.toMatchObject({
    code: 'invalid-input',
  });
  expect(badImage.model).not.toHaveBeenCalled();
  await a.dispose();
  const audio = controlled({ sessions: ['model', 'vision_encoder', 'audio_encoder'] });
  const b = await audio.backend.load('fixture', recipe(), signal);
  expect(b.qualificationError).toBeInstanceOf(Error);
  await expect(b.infer([{ kind: 'query', text: 'x' }], signal)).rejects.toMatchObject({
    code: 'unavailable',
  });
  await b.dispose();
  expect(audio.model.dispose).toHaveBeenCalledTimes(1);
});
it('controlled preabort and native target mismatch never import transformer modules', async () => {
  const load = vi.fn(async () => controlled().api as unknown as TransformersModule);
  const backend = createTransformersBackend(load);
  const abort = new AbortController();
  abort.abort(new Error('preabort'));
  await expect(backend.load('fixture', recipe(), abort.signal)).rejects.toThrow('preabort');
  await expect(
    backend.load(
      'fixture',
      {
        ...recipe(),
        build: { ...recipe().build, platform: process.platform === 'linux' ? 'win32' : 'linux' },
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'unavailable' });
  expect(load).not.toHaveBeenCalled();
});

it('controlled mixed cancellation refuses image construction and preprocessing after text inference', async () => {
  let finish!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const f = controlled();
  const controller = new AbortController();
  f.model.mockImplementation(async (input: any) => {
    started();
    await gate;
    return {
      sentence_embedding: {
        dims: [input.encodedRows.length, 768],
        tolist: () => input.encodedRows,
      },
    };
  });
  const Original = f.api.RawImage;
  const madeImage = vi.fn();
  f.api.RawImage = class extends Original {
    constructor(...args: ConstructorParameters<typeof Original>) {
      super(...args);
      madeImage();
    }
  };
  const session = await f.backend.load('controlled-fixture', recipe(), controller.signal);
  const work = session.infer([{ kind: 'query', text: 'x' }, image('image', 10)], controller.signal);
  const reason = { cancelled: 'during-text' };
  const rejected = expect(work).rejects.toBe(reason);
  await entered;
  controller.abort(reason);
  finish();
  await rejected;
  expect(f.processor).toHaveBeenCalledTimes(1);
  expect(madeImage).not.toHaveBeenCalled();
  await session.dispose();
});

it('rejects unknown or mismatched observable module versions before any model creation', async () => {
  for (const [transformers, node] of [
    [undefined, '1.31.1'],
    ['4.3.1', '1.31.1'],
    ['4.3.2', undefined],
    ['4.3.2', '1.30.0'],
  ]) {
    const f = controlled();
    const api: TransformersModule = {
      ...f.api,
      env: { ...f.api.env, version: transformers, backends: { onnx: { versions: { node } } } },
    } as unknown as TransformersModule;
    await expect(
      createTransformersBackend(async () => api).load(
        'controlled-fixture',
        recipe(),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(f.api.AutoConfig.from_pretrained).not.toHaveBeenCalled();
    expect(f.api.AutoModel.from_pretrained).not.toHaveBeenCalled();
  }
});

it('real adapter marks a composite-load rejection as requiring a fresh process across reselection and factories', async () => {
  vi.resetModules();
  const { createTransformersBackend: factory } = await import(
    '@closure/pi-runtime-host/model/localEmbedding/transformersBackend'
  );
  const { LocalEmbeddingRuntime } = await import(
    '@closure/pi-runtime-host/model/localEmbedding/runtime'
  );
  const { createLocalResources } = await import('@closure/shell-core/core/localResources');
  const f = controlled();
  f.api.AutoModel.from_pretrained.mockRejectedValue(new Error('controlled partial composite load'));
  const adapter = factory(async () => f.api as unknown as TransformersModule);
  const backend: EmbeddingBackend = {
    load: (directory, _recipe, signal) => adapter.load(directory, recipe(), signal),
  };
  const selected = {
    mode: 'local' as const,
    selectionRevision: 's1',
    dimension: 768 as const,
    build: fixtureSelectionBuild(),
  };
  const runtime = new LocalEmbeddingRuntime({
    directory: 'controlled-fixture-only',
    selection: selected,
    backend,
    resources: createLocalResources(),
    verify: async (directory) => ({ directory, assertUnchanged: async () => {} }),
  });
  const context = {
    projectId: 'work-a',
    requestId: 'r1',
    logicalQueryId: 'q1',
    indexGeneration: 'g1',
    selectionRevision: 's1',
    priority: 'foreground' as const,
  };
  await expect(runtime.embed(context, [{ kind: 'query', text: 'x' }])).rejects.toMatchObject({
    code: 'fresh-process-required',
  });
  expect(runtime.state).toBe('failed');
  await expect(runtime.select({ ...selected, selectionRevision: 's2' })).rejects.toMatchObject({
    code: 'fresh-process-required',
  });
  await expect(
    runtime.embed({ ...context, requestId: 'r2', selectionRevision: 's2' }, [
      { kind: 'query', text: 'x' },
    ]),
  ).rejects.toMatchObject({ code: 'fresh-process-required' });
  await expect(runtime.unload()).rejects.toMatchObject({ code: 'fresh-process-required' });
  const reimport = vi.fn(async () => f.api as unknown as TransformersModule);
  await expect(
    factory(reimport).load('fixture', recipe(), new AbortController().signal),
  ).rejects.toMatchObject({ code: 'fresh-process-required' });
  expect(reimport).not.toHaveBeenCalled();
  expect(f.api.AutoModel.from_pretrained).toHaveBeenCalledTimes(1);
  expect(f.model.dispose).not.toHaveBeenCalled();
});

it('real adapter keeps late composite-load uncertainty after caller cancellation and a waiting selection', async () => {
  vi.resetModules();
  const { createTransformersBackend: factory } = await import(
    '@closure/pi-runtime-host/model/localEmbedding/transformersBackend'
  );
  const { LocalEmbeddingRuntime } = await import(
    '@closure/pi-runtime-host/model/localEmbedding/runtime'
  );
  const { createLocalResources } = await import('@closure/shell-core/core/localResources');
  let reject!: (error: Error) => void;
  let started!: () => void;
  const gate = new Promise<never>((_resolve, no) => {
    reject = no;
  });
  const entered = new Promise<void>((yes) => {
    started = yes;
  });
  const f = controlled();
  f.api.AutoModel.from_pretrained.mockImplementation(async () => {
    started();
    return gate;
  });
  const selected = {
    mode: 'local' as const,
    selectionRevision: 's1',
    dimension: 768 as const,
    build: fixtureSelectionBuild(),
  };
  const adapter = factory(async () => f.api as unknown as TransformersModule);
  const runtime = new LocalEmbeddingRuntime({
    directory: 'controlled-fixture-only',
    selection: selected,
    backend: { load: (directory, _recipe, signal) => adapter.load(directory, recipe(), signal) },
    resources: createLocalResources(),
    verify: async (directory) => ({ directory, assertUnchanged: async () => {} }),
  });
  const cancel = new AbortController();
  const pending = runtime
    .embed(
      {
        projectId: 'work-a',
        requestId: 'r1',
        logicalQueryId: 'q1',
        indexGeneration: 'g1',
        selectionRevision: 's1',
        priority: 'foreground',
        signal: cancel.signal,
      },
      [{ kind: 'query', text: 'x' }],
    )
    .catch((error) => error);
  await entered;
  cancel.abort(new Error('load-caller-left'));
  expect((await pending).message).toBe('load-caller-left');
  const change = runtime.select({ ...selected, selectionRevision: 's2' }).catch((error) => error);
  reject(new Error('controlled partial load failed after cancellation'));
  expect((await change).code).toBe('fresh-process-required');
  expect(runtime.state).toBe('failed');
  expect(runtime.selection).toBe('s1');
  expect(f.api.AutoModel.from_pretrained).toHaveBeenCalledTimes(1);
});

it('separates heterogeneous long+short texts (e.g. craft body + identity), caps image micro-batches, and disposes all intermediate tensors', async () => {
  const disposed: string[] = [];
  const tokenMap = new Map<string, number>([
    ['title: none | text: long-body', 3806],
    ['title: none | text: short-id', 30],
    ['title: none | text: short-id-2', 36],
  ]);
  const tokenizer = vi.fn((text: string) => {
    const len = tokenMap.get(text) ?? 24;
    return {
      input_ids: { dims: [1, len], dispose: () => disposed.push(`tok:${len}`) },
    };
  });
  const processor = Object.assign(
    vi.fn(async (text: string[] | null, images: any) => {
      if (text) {
        const maxLen = Math.max(...text.map((t) => tokenMap.get(t) ?? 24));
        const encodedRows = text.map((t) =>
          unit(t.includes('long-body') ? 0 : t.includes('short-id-2') ? 2 : 1),
        );
        return {
          input_ids: {
            dims: [text.length, maxLen],
            dispose: () => disposed.push(`enc-text:${text.length}x${maxLen}`),
          },
          encodedRows,
        };
      }
      const encodedRows = images.map((sample: any[]) => unit(sample[0].data[0]));
      return {
        input_ids: {
          dims: [images.length, 260],
          dispose: () => disposed.push(`enc-img:${images.length}`),
        },
        encodedRows,
        num_soft_tokens_per_image: images.map(() => 256),
      };
    }),
    { tokenizer, image_processor: { max_soft_tokens: 280 } },
  );
  const model = Object.assign(
    vi.fn(async (input: any) => ({
      sentence_embedding: {
        dims: [input.encodedRows.length, 768],
        tolist: () => input.encodedRows,
        dispose: () => disposed.push(`out:${input.encodedRows.length}`),
      },
    })),
    { sessions: { model: {}, vision_encoder: {} }, dispose: vi.fn(async () => {}) },
  );
  const api = {
    env: {
      version: '4.3.2',
      backends: { onnx: { versions: { node: '1.31.1' } } },
      allowRemoteModels: true,
      allowLocalModels: false,
      useFSCache: true,
      useBrowserCache: true,
    },
    AutoConfig: {
      from_pretrained: vi.fn(async () => ({
        model_type: 'embedding_gemma2',
        vision_config: {},
        audio_config: {},
      })),
    },
    AutoProcessor: { from_pretrained: vi.fn(async () => processor) },
    AutoModel: { from_pretrained: vi.fn(async () => model) },
    RawImage: class {
      constructor(
        readonly data: Uint8Array,
        readonly width: number,
        readonly height: number,
        readonly channels: number,
      ) {}
    },
  };
  const backend = createTransformersBackend(async () => api as unknown as TransformersModule);
  const session = await backend.load('fixture-directory', recipe(), new AbortController().signal);

  const vectors = await session.infer(
    [
      { kind: 'document', title: '', text: 'long-body' },
      { kind: 'document', title: '', text: 'short-id' },
      { kind: 'document', title: '', text: 'short-id-2' },
      image('image', 10),
      image('image', 11),
      image('image', 12),
    ],
    new AbortController().signal,
  );

  // Exact output order preserved across separated text + image micro-batches.
  expect(vectors.map((row) => row.indexOf(1))).toEqual([0, 1, 2, 10, 11, 12]);
  // Text: 3806-token doc runs solo; 30-token & 36-token short docs pack together (never padded to 3806!).
  // Images: 3 images split into micro-batches of 2 + 1.
  expect(
    processor.mock.calls.map((call) => call[0] ?? `img:${(call[1] as unknown[]).length}`),
  ).toEqual([
    ['title: none | text: long-body'],
    ['title: none | text: short-id', 'title: none | text: short-id-2'],
    'img:2',
    'img:1',
  ]);
  expect(model).toHaveBeenCalledTimes(4);
  // Every tokenizer, processor, and model output tensor was explicitly disposed.
  expect(disposed).toEqual([
    'tok:3806',
    'tok:30',
    'tok:36',
    'out:1',
    'enc-text:1x3806',
    'out:2',
    'enc-text:2x36',
    'out:2',
    'enc-img:2',
    'out:1',
    'enc-img:1',
  ]);
  await session.dispose();
});
