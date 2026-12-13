import { expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyGteArtifacts } from '../main/model/localReranker/artifacts';
import { createVerifiedGteBackend } from '../main/model/localReranker/backend';
import {
  loadGteSession,
  type GteOrtModule,
  type GteTokenizerModule,
} from '../main/model/localReranker/gteBackend';
import { LocalRerankerProvider } from '../main/model/localReranker/provider';
import { createLocalResources } from '../main/runtime/localResources';
import type { RerankIdentity, RerankTrace } from '../main/model/localReranker/types';
import { rerankCandidates } from '../main/db/closureRerank';
vi.mock('../main/ipc/modelGatewayIpc', () => ({ resolveRerankModel: () => null }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: () => {} }) }));
const identity: RerankIdentity = {
  projectId: 'A',
  requestId: 'r',
  logicalQueryId: 'q',
  selectionRevision: 'v1',
  priority: 'foreground',
};

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  readFile: vi.fn(),
}));
vi.mock('../main/model/localReranker/artifacts', () => ({ verifyGteArtifacts: vi.fn() }));

type NativeSession = Awaited<ReturnType<GteOrtModule['InferenceSession']['create']>>;
type NativeTensor = InstanceType<GteOrtModule['Tensor']>;
type Tokenizer = Awaited<ReturnType<GteTokenizerModule['AutoTokenizer']['from_pretrained']>>;
type Encoded = ReturnType<Tokenizer>;

// These small module doubles exercise the adapter, never a tokenizer/model installation.
function encoded(rows = 1, width = 5, type: 'int64' | 'int32' = 'int64'): Encoded {
  const values = Array.from({ length: rows * width }, (_, index) => index + 1);
  const token = () => ({
    type,
    dims: [rows, width],
    data: type === 'int64' ? BigInt64Array.from(values, BigInt) : Int32Array.from(values),
  });
  return { input_ids: token(), attention_mask: token(), token_type_ids: token() };
}

function fixture(type: 'int64' | 'int32' = 'int64') {
  const feeds: NativeTensor[] = [];
  const outputs: (NativeTensor & {
    dispose: ReturnType<typeof vi.fn<() => void | Promise<void>>>;
  })[] = [];
  class Tensor implements NativeTensor {
    readonly data: ArrayLike<number>;
    readonly dispose = vi.fn<() => void | Promise<void>>();
    constructor(
      readonly type: 'int64' | 'int32',
      data: BigInt64Array | Int32Array,
      readonly dims: number[],
    ) {
      // ORT input storage includes bigint; the adapter's output-facing interface uses numbers.
      this.data = data as unknown as ArrayLike<number>;
      feeds.push(this);
    }
  }
  const output = (values: number[], dims = [values.length, 1], outputType = 'float32') => {
    const tensor = {
      type: outputType,
      data: Float32Array.from(values),
      dims,
      dispose: vi.fn<() => void | Promise<void>>(),
    };
    outputs.push(tensor);
    return tensor;
  };
  const tokenize = vi.fn<Tokenizer>((text) =>
    encoded(Array.isArray(text) ? text.length : 1, 5, type),
  );
  const fromPretrained = vi.fn<GteTokenizerModule['AutoTokenizer']['from_pretrained']>(
    async () => tokenize,
  );
  const run = vi.fn<NativeSession['run']>(async (values) => ({
    logits: output(Array.from({ length: values.input_ids.dims[0] }, (_, index) => index + 0.25)),
  }));
  const release = vi.fn<NativeSession['release']>(async () => {});
  const native: NativeSession = {
    inputNames: Object.freeze(['input_ids', 'attention_mask', 'token_type_ids']),
    outputNames: Object.freeze(['logits']),
    inputMetadata: Object.freeze(
      ['input_ids', 'attention_mask', 'token_type_ids'].map((name) => ({
        name,
        isTensor: true,
        type,
      })),
    ),
    run,
    release,
  };
  const create = vi.fn<GteOrtModule['InferenceSession']['create']>(async () => native);
  const interrupt = vi.fn<(reason: unknown) => Promise<void>>(async () => {});
  const transformers: GteTokenizerModule = {
    env: { allowRemoteModels: true, allowLocalModels: false, useFSCache: true },
    AutoTokenizer: { from_pretrained: fromPretrained },
  };
  const input: Parameters<typeof loadGteSession>[0] = {
    directory: path.resolve('controlled-gte-fixture'),
    graph: Uint8Array.of(8, 1),
    fingerprint: 'controlled-gte-q8',
    transformers,
    ort: { Tensor, InferenceSession: { create } },
    interrupt,
    signal: new AbortController().signal,
  };
  return {
    input,
    native,
    tokenize,
    fromPretrained,
    create,
    run,
    release,
    interrupt,
    feeds,
    outputs,
    output,
    load: () => loadGteSession(input),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

it('loads the tokenizer offline and counts untruncated tokens with bounded CPU options', async () => {
  const f = fixture();
  f.fromPretrained.mockImplementationOnce(async () => {
    expect(f.input.transformers.env).toEqual({
      allowRemoteModels: false,
      allowLocalModels: true,
      useFSCache: false,
    });
    return f.tokenize;
  });
  const session = await f.load();
  expect(f.fromPretrained).toHaveBeenCalledWith(f.input.directory, { local_files_only: true });
  expect(f.create).toHaveBeenCalledWith(f.input.graph, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    executionMode: 'sequential',
  });
  expect(session.fingerprint).toBe(f.input.fingerprint);
  f.tokenize.mockReturnValueOnce(encoded(1, 7)).mockReturnValueOnce(encoded(1, 11));
  expect(await session.tokenizer.count('繁體專名')).toBe(7);
  expect(await session.tokenizer.countPair('原查詢', '完整證據')).toBe(11);
  expect(f.tokenize.mock.calls).toEqual([
    [
      '繁體專名',
      {
        add_special_tokens: false,
        padding: false,
        truncation: false,
        return_tensor: true,
        return_token_type_ids: true,
      },
    ],
    [
      '原查詢',
      {
        text_pair: '完整證據',
        padding: false,
        truncation: false,
        return_tensor: true,
        return_token_type_ids: true,
      },
    ],
  ]);
  expect(f.run).not.toHaveBeenCalled();
  await session.dispose();
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('feeds actual int64 metadata and preserves duplicate pair alignment and raw logits', async () => {
  const f = fixture();
  const tokens = encoded(4);
  f.tokenize.mockImplementationOnce((_text, options) => {
    // The real XLM-R tokenizer omits this required graph feed unless requested.
    if (options.return_token_type_ids !== true) delete tokens.token_type_ids;
    return tokens;
  });
  f.run.mockResolvedValueOnce({ logits: f.output([-4, 0, -4, 2.75]) });
  const session = await f.load();
  const documents = Object.freeze(['相同證據', '另一頁', '相同證據', '末段']);
  expect(await session.score('繁體專名', documents, f.input.signal)).toEqual([-4, 0, -4, 2.75]);
  expect(f.tokenize).toHaveBeenCalledExactlyOnceWith(
    ['繁體專名', '繁體專名', '繁體專名', '繁體專名'],
    {
      text_pair: [...documents],
      padding: true,
      truncation: false,
      return_tensor: true,
      return_token_type_ids: true,
    },
  );
  const submitted = f.run.mock.calls[0][0];
  expect(Object.keys(submitted)).toEqual(['input_ids', 'attention_mask', 'token_type_ids']);
  for (const name of f.native.inputNames) {
    expect(submitted[name]).toMatchObject({ type: 'int64', dims: [4, 5] });
    expect(submitted[name].data).toBe(tokens[name].data);
    expect(submitted[name].data).toBeInstanceOf(BigInt64Array);
  }
  for (const tensor of [...f.feeds, ...f.outputs]) expect(tensor.dispose).toHaveBeenCalledTimes(1);
  expect(f.release).not.toHaveBeenCalled();
  await session.dispose();
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('accepts int32 feeds and vector logits without inventing optional graph inputs', async () => {
  const f = fixture('int32');
  f.native.inputNames = Object.freeze(['input_ids']);
  f.native.inputMetadata = Object.freeze([{ name: 'input_ids', isTensor: true, type: 'int32' }]);
  f.run.mockResolvedValueOnce({ logits: f.output([-2.5, 8], [2]) });
  const session = await f.load();
  expect(await session.score('q', ['first', 'second'], f.input.signal)).toEqual([-2.5, 8]);
  expect(Object.keys(f.run.mock.calls[0][0])).toEqual(['input_ids']);
  expect(f.feeds[0].type).toBe('int32');
  expect(f.feeds[0].data).toBeInstanceOf(Int32Array);
  await session.dispose();
});

it('rejects empty or oversized batches and pair budgets before native dispatch', async () => {
  const f = fixture();
  const session = await f.load();
  for (const documents of [[], ['a', 'b', 'c', 'd', 'e']]) {
    await expect(session.score('q', documents, f.input.signal)).rejects.toThrow('GTE batch');
  }
  expect(f.tokenize).not.toHaveBeenCalled();
  for (const tokens of [encoded(1, 0), encoded(1, 513), encoded(2, 5)]) {
    f.tokenize.mockReturnValueOnce(tokens);
    await expect(session.score('q', ['a'], f.input.signal)).rejects.toThrow(
      'explicit token budget',
    );
  }
  expect(f.run).not.toHaveBeenCalled();
  expect(f.feeds).toHaveLength(0);
  f.tokenize.mockReturnValueOnce(encoded(1, 512));
  expect(await session.score('q', ['a'], f.input.signal)).toEqual([0.25]);
  await session.dispose();
});

it('fails closed on unsupported or duplicate actual graph metadata and releases the session', async () => {
  const invalid: ((native: NativeSession) => void)[] = [
    (native) => {
      native.inputNames = ['attention_mask'];
    },
    (native) => {
      native.inputNames = [...native.inputNames, 'position_ids'];
    },
    (native) => {
      native.outputNames = ['scores'];
    },
    (native) => {
      native.outputNames = ['logits', 'hidden_state'];
    },
    (native) => {
      native.inputMetadata = native.inputMetadata.slice(1);
    },
    (native) => {
      native.inputMetadata = native.inputMetadata.map((meta) => ({ ...meta, isTensor: false }));
    },
    (native) => {
      native.inputMetadata = native.inputMetadata.map((meta) => ({ ...meta, type: 'float32' }));
    },
    (native) => {
      native.inputMetadata = native.inputMetadata.map((meta) => ({ ...meta, name: 'unknown' }));
    },
    (native) => {
      native.inputMetadata = [
        native.inputMetadata[0],
        native.inputMetadata[0],
        native.inputMetadata[2],
      ];
    },
  ];
  for (const mutate of invalid) {
    const f = fixture();
    mutate(f.native);
    await expect(f.load()).rejects.toThrow('Unsupported actual GTE graph signature');
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.tokenize).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  }
});

it('rejects missing mismatched or malformed required feeds and cleans partial allocations', async () => {
  const invalid: ((tokens: Encoded) => void)[] = [
    (tokens) => {
      delete tokens.attention_mask;
    },
    (tokens) => {
      delete tokens.token_type_ids;
    },
    (tokens) => {
      tokens.attention_mask = encoded(1, 5, 'int32').attention_mask;
    },
    (tokens) => {
      tokens.attention_mask.dims = [1, 4];
    },
    (tokens) => {
      tokens.attention_mask.data = new BigInt64Array(4);
    },
  ];
  for (const mutate of invalid) {
    const f = fixture();
    const tokens = encoded();
    mutate(tokens);
    f.tokenize.mockReturnValueOnce(tokens);
    const session = await f.load();
    await expect(session.score('q', ['a'], f.input.signal)).rejects.toThrow(
      'required actual graph feed',
    );
    expect(f.run).not.toHaveBeenCalled();
    expect(f.feeds.length).toBeGreaterThan(0);
    for (const tensor of f.feeds) expect(tensor.dispose).toHaveBeenCalledTimes(1);
    await session.dispose();
  }
});

it('rejects missing logits wrong counts classifier matrices and non-float32 outputs', async () => {
  const invalid: ((f: ReturnType<typeof fixture>) => Record<string, NativeTensor>)[] = [
    (f) => ({ scores: f.output([1, 2]) }),
    (f) => ({ logits: f.output([1], [2, 1]) }),
    (f) => ({ logits: f.output([1, 2, 3], [2, 1]) }),
    (f) => ({ logits: f.output([1, 2, 3, 4], [2, 2]) }),
    (f) => ({ logits: f.output([1, 2], [1, 2]) }),
    (f) => ({ logits: f.output([1, 2], [2, 1, 1]) }),
    (f) => ({ logits: f.output([1, 2], [3]) }),
    (f) => ({ logits: f.output([1, 2], [2], 'float64') }),
  ];
  for (const makeOutput of invalid) {
    const f = fixture();
    f.run.mockResolvedValueOnce(makeOutput(f));
    const session = await f.load();
    await expect(session.score('q', ['a', 'b'], f.input.signal)).rejects.toThrow(
      'Invalid GTE logit count/shape',
    );
    for (const tensor of [...f.feeds, ...f.outputs])
      expect(tensor.dispose).toHaveBeenCalledTimes(1);
    await session.dispose();
  }
});

it('rejects every non-finite raw logit and disposes both input and output tensors', async () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    const f = fixture();
    f.run.mockResolvedValueOnce({ logits: f.output([1, value]) });
    const session = await f.load();
    await expect(session.score('q', ['a', 'b'], f.input.signal)).rejects.toThrow(
      'Non-finite GTE logits',
    );
    for (const tensor of [...f.feeds, ...f.outputs])
      expect(tensor.dispose).toHaveBeenCalledTimes(1);
    await session.dispose();
  }
});

it('propagates native execution failure and disposes feeds before explicit release', async () => {
  const f = fixture();
  const failure = new Error('controlled native run failed');
  f.run.mockRejectedValueOnce(failure);
  const session = await f.load();
  await expect(session.score('q', ['a'], f.input.signal)).rejects.toBe(failure);
  expect(f.feeds).toHaveLength(3);
  for (const tensor of f.feeds) expect(tensor.dispose).toHaveBeenCalledTimes(1);
  expect(f.release).not.toHaveBeenCalled();
  await session.dispose();
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('surfaces tensor disposal and release failures without reusing a poisoned session', async () => {
  const f = fixture();
  const disposalFailure = new Error('controlled tensor disposal failed');
  const tensor = f.output([1]);
  tensor.dispose.mockImplementation(() => {
    throw disposalFailure;
  });
  const releaseFailure = new Error('controlled session release failed');
  f.release.mockRejectedValueOnce(releaseFailure);
  const acknowledgement = deferred<void>();
  f.interrupt.mockReturnValueOnce(acknowledgement.promise);
  f.run.mockResolvedValueOnce({ logits: tensor });
  const session = await f.load();
  const scoring = session.score('q', ['a'], f.input.signal);
  const failed = expect(scoring).rejects.toMatchObject({ message: 'GTE tensor disposal failed' });
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
  expect(f.release).toHaveBeenCalledTimes(1);
  acknowledgement.resolve();
  await failed;
  await expect(session.score('q', ['b'], f.input.signal)).rejects.toMatchObject({
    message: 'GTE tensor disposal failed',
  });
  expect(f.run).toHaveBeenCalledTimes(1);
  for (const feed of f.feeds) expect(feed.dispose).toHaveBeenCalledTimes(1);
  await expect(session.dispose()).rejects.toMatchObject({ message: 'GTE physical cleanup failed' });
  await expect(session.dispose()).rejects.toMatchObject({ message: 'GTE physical cleanup failed' });
  expect(tensor.dispose).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('interrupts the exact worker on cancellation and retains tensors until native settlement', async () => {
  const f = fixture();
  const gate = deferred<Record<string, NativeTensor>>();
  f.run.mockReturnValueOnce(gate.promise);
  const session = await f.load();
  const controller = new AbortController();
  const failure = new Error('controlled author cancellation');
  const acknowledgement = deferred<void>();
  f.interrupt.mockReturnValueOnce(acknowledgement.promise);
  let settled = false;
  const pending = session.score('q', ['a', 'b'], controller.signal);
  const observed = pending.then(
    (scores) => {
      settled = true;
      return scores;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  expect(f.run).toHaveBeenCalledTimes(1);
  controller.abort(failure);
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledExactlyOnceWith(failure));
  await Promise.resolve();
  expect(settled).toBe(false);
  for (const tensor of f.feeds) expect(tensor.dispose).not.toHaveBeenCalled();
  expect(f.release).not.toHaveBeenCalled();
  acknowledgement.resolve();
  expect(await observed).toBe(failure);
  for (const tensor of f.feeds) expect(tensor.dispose).not.toHaveBeenCalled();
  expect(f.release).not.toHaveBeenCalled();
  await session.dispose();
  expect(f.release).not.toHaveBeenCalled();
  await expect(session.score('q', ['a'], new AbortController().signal)).rejects.toBe(failure);
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.interrupt).toHaveBeenCalledTimes(1);
});

it('composes verified graph loading with both artifact checkpoints and failure cleanup', async () => {
  const verify = vi.mocked(verifyGteArtifacts);
  const read = vi.mocked(readFile);
  for (const stage of ['verify', 'before-load', 'after-load', 'success']) {
    verify.mockReset();
    read.mockReset();
    const f = fixture();
    const failure = new Error(`controlled ${stage} failure`);
    const events: string[] = [];
    const directory = path.resolve('verified-gte-fixture');
    const graph = Buffer.from(f.input.graph);
    const unchanged = vi.fn(async () => {
      events.push('unchanged');
      if (
        stage === 'before-load' ||
        (stage === 'after-load' && events.filter((event) => event === 'unchanged').length === 2)
      ) {
        throw failure;
      }
    });
    verify.mockImplementation(async () => {
      events.push('verify');
      if (stage === 'verify') throw failure;
      return { directory, fingerprint: 'verified-q8-revision', assertUnchanged: unchanged };
    });
    read.mockImplementation(async () => {
      events.push('read');
      return graph;
    });
    f.fromPretrained.mockImplementationOnce(async () => {
      events.push('tokenizer');
      return f.tokenize;
    });
    f.create.mockImplementationOnce(async () => {
      events.push('ort');
      return f.native;
    });
    const backend = createVerifiedGteBackend({
      directory: f.input.directory,
      transformers: f.input.transformers,
      ort: f.input.ort,
      interrupt: f.interrupt,
    });
    if (stage !== 'success') {
      await expect(backend.load(f.input.signal)).rejects.toBe(failure);
      expect(f.release).toHaveBeenCalledTimes(stage === 'after-load' ? 1 : 0);
      expect(f.create).toHaveBeenCalledTimes(stage === 'after-load' ? 1 : 0);
      expect(events).toEqual(
        stage === 'verify'
          ? ['verify']
          : stage === 'before-load'
            ? ['verify', 'read', 'unchanged']
            : ['verify', 'read', 'unchanged', 'tokenizer', 'ort', 'unchanged'],
      );
      continue;
    }
    const session = await backend.load(f.input.signal);
    expect(events).toEqual(['verify', 'read', 'unchanged', 'tokenizer', 'ort', 'unchanged']);
    expect(verify).toHaveBeenCalledWith(f.input.directory, f.input.signal);
    expect(read).toHaveBeenCalledWith(path.join(directory, 'onnx/model_quantized.onnx'), {
      signal: f.input.signal,
    });
    expect(f.fromPretrained).toHaveBeenCalledWith(directory, { local_files_only: true });
    expect(f.create.mock.calls[0][0]).toBe(graph);
    expect(session.fingerprint).toBe('verified-q8-revision');
    await expect(backend.load(f.input.signal)).rejects.toThrow(
      'previous session requires disposal',
    );
    expect(verify).toHaveBeenCalledTimes(1);
    await session.dispose();
    const reloaded = await backend.load(f.input.signal);
    expect(verify).toHaveBeenCalledTimes(2);
    await reloaded.dispose();
    expect(f.release).toHaveBeenCalledTimes(2);
  }
});
it('D4 initialization cancellation holds the real load lane until exact worker termination is acknowledged', async () => {
  for (const phase of ['tokenizer', 'native']) {
    const f = fixture();
    const tokenizerGate = deferred<Tokenizer>();
    const nativeGate = deferred<NativeSession>();
    const acknowledgement = deferred<void>();
    const entered = deferred<void>();
    if (phase === 'tokenizer')
      f.fromPretrained.mockImplementationOnce(() => {
        entered.resolve();
        return tokenizerGate.promise;
      });
    else
      f.create.mockImplementationOnce(() => {
        entered.resolve();
        return nativeGate.promise;
      });
    f.interrupt.mockReturnValueOnce(acknowledgement.promise);
    const resources = createLocalResources();
    const controller = new AbortController();
    const provider = new LocalRerankerProvider(
      { load: (signal) => loadGteSession({ ...f.input, signal }) },
      resources,
      'v1',
    );
    const pending = provider.prepare({ ...identity, signal: controller.signal });
    await entered.promise;
    controller.abort(new Error('cancel-init'));
    await expect(pending).rejects.toThrow('cancel-init');
    await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
    let retired = false;
    const unload = provider.unload().then(() => {
      retired = true;
    });
    const next = vi.fn(async () => {});
    const following = resources.runPhysical(
      { requestId: 'following', resource: 'load', priority: 'foreground' },
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(retired).toBe(false);
    expect(f.release).not.toHaveBeenCalled();
    acknowledgement.resolve();
    await unload;
    await following;
    expect(retired).toBe(true);
    expect(next).toHaveBeenCalledTimes(1);
    if (phase === 'tokenizer') {
      tokenizerGate.resolve(f.tokenize);
      expect(f.create).not.toHaveBeenCalled();
    } else nativeGate.resolve(f.native);
    await expect(provider.prepare(identity)).rejects.toThrow('Reranker selection changed');
  }
});
it('D4 pending native scoring retains execute ownership and unload until physical completion', async () => {
  const f = fixture();
  const nativeGate = deferred<Record<string, NativeTensor>>();
  const acknowledgement = deferred<void>();
  f.run.mockReturnValueOnce(nativeGate.promise);
  f.interrupt.mockReturnValueOnce(acknowledgement.promise);
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    { load: (signal) => loadGteSession({ ...f.input, signal }) },
    resources,
    'v1',
  );
  const pending = provider.score(identity, 'q', ['a']);
  const rejected = expect(pending).rejects.toThrow('Reranker unloaded');
  await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
  let retired = false;
  const unload = provider.unload().then(() => {
    retired = true;
  });
  const next = vi.fn(async () => {});
  const following = resources.runPhysical(
    { requestId: 'next-score', resource: 'execute', priority: 'foreground' },
    next,
  );
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
  expect(retired).toBe(false);
  expect(next).not.toHaveBeenCalled();
  expect(f.release).not.toHaveBeenCalled();
  acknowledgement.resolve();
  await rejected;
  await unload;
  await following;
  expect(next).toHaveBeenCalledTimes(1);
  expect(retired).toBe(true);
  expect(f.run).toHaveBeenCalledTimes(1);
  await expect(provider.score(identity, 'q', ['b'])).rejects.toThrow('Reranker selection changed');
});
it('D4 pending tensor cleanup retains the exact physical operation until termination acknowledgement', async () => {
  const f = fixture();
  const tensor = f.output([1]);
  const cleanup = deferred<void>();
  const entered = deferred<void>();
  tensor.dispose.mockImplementationOnce(() => {
    entered.resolve();
    return cleanup.promise;
  });
  f.run.mockResolvedValueOnce({ logits: tensor });
  const acknowledgement = deferred<void>();
  f.interrupt.mockReturnValueOnce(acknowledgement.promise);
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    { load: (signal) => loadGteSession({ ...f.input, signal }) },
    resources,
    'v1',
  );
  const pending = provider.score(identity, 'q', ['a']);
  const rejected = expect(pending).rejects.toThrow('Reranker unloaded');
  await entered.promise;
  let retired = false;
  const unload = provider.unload().then(() => {
    retired = true;
  });
  const next = vi.fn(async () => {});
  const following = resources.runPhysical(
    { requestId: 'after-cleanup', resource: 'execute', priority: 'foreground' },
    next,
  );
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
  expect(retired).toBe(false);
  expect(next).not.toHaveBeenCalled();
  acknowledgement.resolve();
  await rejected;
  await unload;
  await following;
  expect(tensor.dispose).toHaveBeenCalledTimes(1);
  expect(f.release).not.toHaveBeenCalled();
});
it('D4 graph validation release failure retains the load lane and failed retirement until confirmed exit', async () => {
  const f = fixture();
  f.native.outputNames = ['unsupported'];
  const releaseFailure = new Error('release failed');
  f.release.mockRejectedValueOnce(releaseFailure);
  const acknowledgement = deferred<void>();
  f.interrupt.mockReturnValueOnce(acknowledgement.promise);
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    { load: (signal) => loadGteSession({ ...f.input, signal }) },
    resources,
    'v1',
  );
  const pending = provider.prepare(identity);
  const rejected = expect(pending).rejects.toThrow('Reranker unloaded');
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
  const unload = provider.unload();
  const unloadFailure = expect(unload).rejects.toMatchObject({
    message: 'GTE initialization cleanup failed',
  });
  const next = vi.fn(async () => {});
  const following = resources.runPhysical(
    { requestId: 'after-invalid-init', resource: 'load', priority: 'foreground' },
    next,
  );
  expect(next).not.toHaveBeenCalled();
  acknowledgement.resolve();
  await rejected;
  await unloadFailure;
  await following;
  expect(provider.unload()).toBe(unload);
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.interrupt).toHaveBeenCalledTimes(1);
});
it('D4 pending native release cannot complete unload or release the load lane early', async () => {
  const f = fixture();
  const release = deferred<void>();
  const entered = deferred<void>();
  f.release.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    { load: (signal) => loadGteSession({ ...f.input, signal }) },
    resources,
    'v1',
  );
  await provider.prepare(identity);
  let retired = false;
  const unload = provider.unload().then(() => {
    retired = true;
  });
  await entered.promise;
  const next = vi.fn(async () => {});
  const following = resources.runPhysical(
    { requestId: 'after-release', resource: 'load', priority: 'foreground' },
    next,
  );
  expect(retired).toBe(false);
  expect(next).not.toHaveBeenCalled();
  release.resolve();
  await unload;
  await following;
  expect(retired).toBe(true);
  expect(next).toHaveBeenCalledTimes(1);
  expect(f.interrupt).not.toHaveBeenCalled();
});
it('D4 post-verification failure retains hidden cleanup and reports failed unload after exact exit', async () => {
  const f = fixture();
  const verify = vi.mocked(verifyGteArtifacts);
  const read = vi.mocked(readFile);
  verify.mockReset();
  read.mockReset();
  const unchanged = vi.fn(async () => {});
  unchanged.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('changed after load'));
  verify.mockResolvedValue({
    directory: f.input.directory,
    fingerprint: 'verified',
    assertUnchanged: unchanged,
  });
  read.mockResolvedValue(Buffer.from(f.input.graph));
  f.release.mockRejectedValueOnce(new Error('hidden release failed'));
  const acknowledgement = deferred<void>();
  f.interrupt.mockReturnValueOnce(acknowledgement.promise);
  const backend = createVerifiedGteBackend({
    directory: f.input.directory,
    transformers: f.input.transformers,
    ort: f.input.ort,
    interrupt: f.interrupt,
  });
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(backend, resources, 'v1');
  const pending = provider.prepare(identity);
  const rejected = expect(pending).rejects.toThrow('Reranker unloaded');
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
  const unload = provider.unload();
  const unloadFailure = expect(unload).rejects.toMatchObject({
    message: 'GTE post-verification cleanup failed',
  });
  const next = vi.fn(async () => {});
  const following = resources.runPhysical(
    { requestId: 'after-post-check', resource: 'load', priority: 'foreground' },
    next,
  );
  expect(next).not.toHaveBeenCalled();
  acknowledgement.resolve();
  await rejected;
  await unloadFailure;
  await following;
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.interrupt).toHaveBeenCalledTimes(1);
  await expect(backend.load(new AbortController().signal)).rejects.toThrow(
    'exact worker requires replacement',
  );
});
it('D4 missing feeds never report native dispatch and invalid logits report their raw length', async () => {
  const missing = fixture();
  const encodedMissing = encoded();
  delete encodedMissing.attention_mask;
  missing.tokenize.mockReturnValueOnce(encodedMissing);
  const session = await missing.load();
  const observation = { onDispatch: vi.fn(), onReturned: vi.fn() };
  await expect(session.score('q', ['a'], missing.input.signal, observation)).rejects.toThrow(
    'required actual graph feed',
  );
  expect(observation.onDispatch).not.toHaveBeenCalled();
  expect(observation.onReturned).not.toHaveBeenCalled();
  await session.dispose();
  for (const values of [[1], [1, 2, 3], [1, NaN]]) {
    const f = fixture();
    f.run.mockResolvedValueOnce({ logits: f.output(values) });
    const native = await f.load();
    const seen = { onDispatch: vi.fn(), onReturned: vi.fn() };
    await expect(native.score('q', ['a', 'b'], f.input.signal, seen)).rejects.toThrow();
    expect(seen.onDispatch).toHaveBeenCalledTimes(1);
    expect(seen.onReturned).toHaveBeenCalledExactlyOnceWith(values.length);
    await native.dispose();
  }
});
it('D4 actual native boundary observations propagate raw invalid score count to the stage trace', async () => {
  const f = fixture();
  f.run.mockResolvedValueOnce({ logits: f.output([1, 2]) });
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    { load: (signal) => loadGteSession({ ...f.input, signal }) },
    resources,
    'v1',
  );
  const traces: RerankTrace[] = [];
  const items = ['a', 'b', 'c'].map((id) => ({ id, bodyText: id }));
  const evidence = items.map((item) => ({
    candidateId: item.id,
    sourceRevision: 'r1',
    textKind: 'text' as const,
    body: item.bodyText,
  }));
  expect(
    await rerankCandidates('q', items, 3, {
      identity,
      evidence,
      local: { provider, context: identity },
      onTrace: (t) => traces.push(t),
    }),
  ).toEqual(items);
  expect(traces[0]).toMatchObject({
    reason: 'invalid-scores',
    submittedPairs: 3,
    returnedScores: 2,
  });
  await provider.unload();
});
it('D4 failed tensor cleanup holds execute ownership through native release and acknowledged exit', async () => {
  const f = fixture();
  const tensor = f.output([1]);
  tensor.dispose.mockImplementation(() => {
    throw new Error('tensor cleanup failed');
  });
  f.run.mockResolvedValueOnce({ logits: tensor });
  const acknowledgement = deferred<void>();
  f.interrupt.mockReturnValueOnce(acknowledgement.promise);
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    { load: (signal) => loadGteSession({ ...f.input, signal }) },
    resources,
    'v1',
  );
  const pending = provider.score(identity, 'q', ['a']);
  const rejected = expect(pending).rejects.toThrow('Reranker unloaded');
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
  expect(f.release).toHaveBeenCalledTimes(1);
  const unload = provider.unload();
  const failed = expect(unload).rejects.toThrow('GTE physical cleanup failed');
  const next = vi.fn(async () => {});
  const following = resources.runPhysical(
    { requestId: 'after-failed-tensor', resource: 'execute', priority: 'foreground' },
    next,
  );
  expect(next).not.toHaveBeenCalled();
  acknowledgement.resolve();
  await rejected;
  await failed;
  await following;
  expect(tensor.dispose).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledTimes(1);
});
it('D4 a rejected termination request cannot release a pending native operation', async () => {
  const f = fixture();
  const gate = deferred<Record<string, NativeTensor>>();
  f.run.mockReturnValueOnce(gate.promise);
  f.interrupt.mockRejectedValueOnce(new Error('termination not confirmed'));
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    { load: (signal) => loadGteSession({ ...f.input, signal }) },
    resources,
    'v1',
  );
  const controller = new AbortController();
  const pending = provider.score({ ...identity, signal: controller.signal }, 'q', ['a']);
  const failed = expect(pending).rejects.toThrow('cancel-native');
  await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
  controller.abort(new Error('cancel-native'));
  await vi.waitFor(() => expect(f.interrupt).toHaveBeenCalledTimes(1));
  let retired = false;
  const unload = provider.unload().then(() => {
    retired = true;
  });
  const next = vi.fn(async () => {});
  const following = resources.runPhysical(
    { requestId: 'after-refused-stop', resource: 'execute', priority: 'foreground' },
    next,
  );
  expect(retired).toBe(false);
  expect(next).not.toHaveBeenCalled();
  gate.resolve({ logits: f.output([9]) });
  await failed;
  await unload;
  await following;
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(retired).toBe(true);
});
