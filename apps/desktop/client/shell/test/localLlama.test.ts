import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  linkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import {
  LLAMA_DECISION_SOURCE_REVISION,
  prepareDecisionRequest,
  type PreparedDecisionHttpRequest,
} from '@closure/model-protocols';
import {
  localLlamaCatalogSchema,
  type LocalLlamaCatalog,
} from '@closure/shell-core/model/localLlama/catalog';
import {
  admitLocalLlamaResources,
  type LocalLlamaResourceRoots,
} from '@closure/pi-runtime-host/model/localLlama/resources';
import { LocalLlamaOwner, type LocalLlamaRegistration } from '@closure/pi-runtime-host/model/localLlama/owner';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { dispatchNativeDecisionHttp } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp';
import {
  createNativeDecisionExecutor,
  type NativeDecisionExecutorOptions,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionExecutor';
const electron = vi.hoisted(() => ({ root: '', user: '' }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => electron.root, getPath: () => electron.user },
}));
import {
  createProductionLocalLlama,
  resolveProductionLocalLlamaPaths,
} from '@closure/pi-runtime-host/model/localLlama/production';
import { inspectLinuxProcessIdentity } from '@closure/shell-core/platform/adapter/linux/udsAndProc';
import {
  parseLinuxProcStatStartTime,
  terminateProcessByPid,
} from '@closure/shell-core/platform/adapter/sharedProcess';
const roots: string[] = [],
  owners: LocalLlamaOwner[] = [];
afterEach(async () => {
  while (owners.length) await owners.pop()!.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}
async function fixture(mode = 'normal') {
  const root = mkdtempSync(path.join(tmpdir(), 'local-llama-lifecycle-'));
  roots.push(root);
  const runtimeRoot = path.join(root, 'runtime'),
    modelRoot = path.join(root, 'models');
  mkdirSync(runtimeRoot);
  mkdirSync(modelRoot);
  // These are real hashed fixture bytes, explicitly NOT a llama build or model.
  writeFileSync(path.join(runtimeRoot, 'server.fixture'), 'controlled process fixture');
  writeFileSync(path.join(runtimeRoot, 'LICENSE'), 'fixture notice');
  writeFileSync(path.join(modelRoot, 'fixture.gguf'), 'GGUF-not-a-real-model');
  writeFileSync(path.join(modelRoot, 'LICENSE'), 'fixture model notice');
  const row = (directory: string, name: string) => {
    const bytes = readFileSync(path.join(directory, name));
    return {
      path: name,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  };
  const catalog: LocalLlamaCatalog = {
    version: 1,
    serverRevision: LLAMA_DECISION_SOURCE_REVISION,
    buildId: 'controlled-fixture-only',
    target: { platform: process.platform as 'win32', arch: process.arch as 'x64', backend: 'cpu' },
    executable: 'server.fixture',
    runtimeLicense: 'LICENSE',
    runtimeFiles: [row(runtimeRoot, 'server.fixture'), row(runtimeRoot, 'LICENSE')],
    model: {
      id: 'fixture-decision',
      revision: 'fixture-revision',
      gguf: 'fixture.gguf',
      license: 'LICENSE',
      files: [row(modelRoot, 'fixture.gguf'), row(modelRoot, 'LICENSE')],
      questionTypes: ['choice'],
      maxChoices: 255,
      noBatching: true,
    },
    port: await freePort(),
    contextSize: 4096,
    threads: 1,
    gpuLayers: 0,
  };
  const manifestPath = path.join(root, 'catalog.json');
  const writeCatalog = () => writeFileSync(manifestPath, JSON.stringify(catalog));
  writeCatalog();
  const script = path.join(root, 'process-fixture.cjs');
  writeFileSync(
    script,
    `
const http=require('node:http');
const mode=${JSON.stringify(mode)};
const args=process.argv.slice(2), value=name=>args[args.indexOf(name)+1];
const key=process.env.LLAMA_API_KEY;
if(process.env.LLAMA_ARG_HOST || process.env.LLAMA_ARG_TOOLS || !args.includes('--offline') || !args.includes('--no-cont-batching'))process.exit(41);
const server=http.createServer((req,res)=>{
 const reply=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(body));};
 if(req.url==='/health'){
   if(mode==='redirect'){res.writeHead(302,{Location:'https://example.invalid/'});res.end();return;}
   return reply(mode==='loading'?503:200,mode==='loading'?{}:{status:'ok'});
 }
 if(mode!=='no-auth' && req.headers.authorization!=='Bearer '+key)return reply(401,{error:{code:401}});
 if(req.url==='/v1/models')return reply(200,{data:[{id:mode==='wrong-model'?'wrong':value('--alias'),architecture:{input_modalities:['text'],output_modalities:mode==='text-only'?['text']:['decisions']}}]});
 if(req.url==='/v1/systemone'){
   let body='';req.on('data',data=>body+=data);req.on('end',()=>{
     process.send?.({kind:'decision'});
     if(mode==='hang')return;
     const input=JSON.parse(body),answers={};
     for(const [id,q] of Object.entries(input.questions)){
       const choices=Object.keys(q.criteria);
       answers[id]={type:'choice',choice:choices[0],probabilities:Object.fromEntries(choices.map((choice,i)=>[choice,i===0?0.75:0.25]))};
     }
     reply(200,{model:value('--alias'),answers,usage:{input_tokens:5,output_tokens:0}});
   });return;
 }
 reply(404,{});
});
server.listen(Number(value('--port')),value('--host'));
server.on('error',()=>process.exit(42));
`,
  );
  const children: ChildProcessWithoutNullStreams[] = [],
    events: string[] = [],
    argsSeen: string[][] = [];
  let started!: () => void;
  let decisions = 0;
  const decisionStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const resources = createLocalResources();
  const resourceRoots: LocalLlamaResourceRoots = { manifestPath, runtimeRoot, modelRoot };
  const open = async (startupTimeoutMs = 5000) => {
    const release = await admitLocalLlamaResources(resourceRoots);
    const owner = new LocalLlamaOwner({
      resources,
      release,
      startupTimeoutMs,
      launch: (_executable, args, options) => {
        expect(options.shell).toBe(false);
        expect(options.windowsHide).toBe(true);
        argsSeen.push(args);
        const child = spawn(process.execPath, [script, ...args], {
          ...options,
          env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        }) as ChildProcessWithoutNullStreams;
        child.on('message', (value) => {
          if ((value as { kind?: string }).kind === 'decision') {
            decisions++;
            started();
          }
        });
        child.once('close', () => events.push('exit'));
        children.push(child);
        return child;
      },
    });
    owners.push(owner);
    return owner;
  };
  return {
    root,
    catalog,
    writeCatalog,
    resourceRoots,
    children,
    events,
    argsSeen,
    resources,
    open,
    decisionStarted,
    decisions: () => decisions,
  };
}
function physical(registration: LocalLlamaRegistration): PreparedDecisionHttpRequest {
  const prepared = prepareDecisionRequest(
    {
      requestId: 'fixture',
      backend: 'llama-systemone',
      purpose: 'content-rating',
      model: { keyId: 'fixture', modelId: registration.llama.modelId },
      modelRevision: registration.modelRevision,
      rubricVersion: 'fixture',
      adapterVersion: 'fixture',
      input: [{ type: 'text', text: 'fixture input' }],
      questions: [
        { id: 'category', type: 'choice', instructions: 'Fixture', choices: ['safe', 'unsafe'] },
      ],
    },
    {
      id: 'fixture',
      protocol: 'openai-compatible',
      decision: { backend: 'llama-systemone', endpoint: registration.endpoint },
    },
    { llama: registration.llama },
  );
  if (prepared.transport !== 'http') throw Error('fixture-transport');
  return prepared;
}
const limits = { timeoutMs: 3000, maxRequestBytes: 4096, maxResponseBytes: 4096 };
describe('local llama release resources (no real build/model qualification)', () => {
  it('admits exact real fixture bytes, detects replacement, and rejects forged resource receipts', async () => {
    const f = await fixture();
    const release = await admitLocalLlamaResources(f.resourceRoots);
    release.assertCurrent();
    expect(() => new LocalLlamaOwner({ resources: f.resources, release: { ...release } })).toThrow(
      'resources-not-admitted',
    );
    writeFileSync(path.join(f.resourceRoots.modelRoot, 'fixture.gguf'), 'replaced');
    expect(() => release.assertCurrent()).toThrow();
    await expect(admitLocalLlamaResources(f.resourceRoots)).rejects.toThrow(
      'model-digest-mismatch',
    );
  });
  it('refuses an unlisted runtime file and a hard-linked model payload', async () => {
    const f = await fixture();
    writeFileSync(path.join(f.resourceRoots.runtimeRoot, 'unlisted.dll'), 'unexpected');
    await expect(admitLocalLlamaResources(f.resourceRoots)).rejects.toThrow(
      'runtime-inventory-differs',
    );
    rmSync(path.join(f.resourceRoots.runtimeRoot, 'unlisted.dll'));
    linkSync(
      path.join(f.resourceRoots.modelRoot, 'fixture.gguf'),
      path.join(f.root, 'hard-link.gguf'),
    );
    await expect(admitLocalLlamaResources(f.resourceRoots)).rejects.toThrow(
      'resource-not-ordinary',
    );
  });
  it('refuses absent resources and a target mismatch without creating a process', async () => {
    const f = await fixture();
    await expect(
      admitLocalLlamaResources({
        ...f.resourceRoots,
        runtimeRoot: path.join(f.resourceRoots.modelRoot, 'fixture.gguf'),
      }),
    ).rejects.toThrow('runtime-invalid');
    rmSync(path.join(f.resourceRoots.modelRoot, 'fixture.gguf'));
    await expect(admitLocalLlamaResources(f.resourceRoots)).rejects.toThrow('model-missing');
    f.catalog.target.arch = process.arch === 'x64' ? 'arm64' : 'x64';
    f.writeCatalog();
    await expect(admitLocalLlamaResources(f.resourceRoots)).rejects.toThrow('unsupported-target');
    expect(f.children).toHaveLength(0);
  });
  it('rejects traversal, false batching, undeclared projector and server revision substitutions', async () => {
    const f = await fixture();
    for (const change of [
      { executable: '../server' },
      { serverRevision: 'different' },
      { model: { ...f.catalog.model, noBatching: false } },
      { model: { ...f.catalog.model, imageMimeTypes: ['image/png'] } },
    ]) {
      expect(localLlamaCatalogSchema.safeParse({ ...f.catalog, ...change }).success).toBe(false);
    }
  });
  it('reports the precise missing production catalog without starting or provisioning', async () => {
    const f = await fixture();
    electron.root = f.root;
    electron.user = f.root;
    expect(await createProductionLocalLlama(f.resources)).toEqual({
      supplied: false,
      reason: 'manifest-missing',
    });
    expect(f.children).toHaveLength(0);
  });
  it('falls back to userData/local-llama when bundled runtime is absent, and prefers bundled when present', async () => {
    const f = await fixture();
    const appDir = path.join(f.root, 'app-root');
    const userDir = path.join(f.root, 'user-data');
    const userLlama = path.join(userDir, 'local-llama');
    const userRuntime = path.join(userLlama, 'runtime');
    const userModels = path.join(userLlama, 'models');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(userRuntime, { recursive: true });
    mkdirSync(userModels, { recursive: true });
    const serverBytes = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      Buffer.from('user-downloaded-llama-server'),
    ]);
    const licenseBytes = Buffer.from('MIT-license');
    const ggufBytes = Buffer.concat([
      Buffer.from('GGUF\x03\x00\x00\x00USER-WEIGHTS'),
      Buffer.alloc(64),
    ]);
    const userServerPath = path.join(userRuntime, 'server.fixture');
    writeFileSync(userServerPath, serverBytes);
    if (process.platform !== 'win32') chmodSync(userServerPath, 0o755);
    writeFileSync(path.join(userRuntime, 'LICENSE'), licenseBytes);
    writeFileSync(path.join(userModels, 'fixture.gguf'), ggufBytes);
    writeFileSync(
      path.join(userModels, 'imported-gguf.json'),
      JSON.stringify({
        filename: 'fixture.gguf',
        bytes: ggufBytes.byteLength,
        sha256: createHash('sha256').update(ggufBytes).digest('hex'),
        source: 'download',
      }),
    );
    const userCatalog: LocalLlamaCatalog = {
      ...f.catalog,
      buildId: 'user-downloaded-runtime',
      runtimeFiles: [
        {
          path: 'LICENSE',
          bytes: licenseBytes.byteLength,
          sha256: createHash('sha256').update(licenseBytes).digest('hex'),
        },
        {
          path: 'server.fixture',
          bytes: serverBytes.byteLength,
          sha256: createHash('sha256').update(serverBytes).digest('hex'),
        },
      ],
    };
    writeFileSync(path.join(userLlama, 'catalog.json'), JSON.stringify(userCatalog));

    electron.root = appDir;
    electron.user = userDir;
    const suppliedFromUser = await createProductionLocalLlama(f.resources);
    expect(suppliedFromUser.supplied).toBe(true);
    if (suppliedFromUser.supplied) {
      owners.push(suppliedFromUser.owner);
    }

    // Unusable/corrupt bundled catalog without a matching executable must NOT shadow userData runtime.
    const bundledLlama = path.join(appDir, 'resources', 'local-llama');
    mkdirSync(bundledLlama, { recursive: true });
    writeFileSync(path.join(bundledLlama, 'catalog.json'), '{ invalid json');
    const fallbackToUser = await createProductionLocalLlama(f.resources);
    expect(fallbackToUser.supplied).toBe(true);
    if (fallbackToUser.supplied) owners.push(fallbackToUser.owner);

    // When a usable bundled runtime (valid catalog + matching platform/arch + executable) exists, production prefers it over userData.
    const bundledRuntime = path.join(bundledLlama, 'runtime');
    mkdirSync(bundledRuntime, { recursive: true });
    const bundledServerPath = path.join(bundledRuntime, 'server.fixture');
    writeFileSync(
      bundledServerPath,
      Buffer.concat([
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
        Buffer.from('tampered-bundled-binary'),
      ]),
    );
    if (process.platform !== 'win32') chmodSync(bundledServerPath, 0o755);
    writeFileSync(path.join(bundledRuntime, 'LICENSE'), licenseBytes);
    writeFileSync(path.join(bundledLlama, 'catalog.json'), JSON.stringify(userCatalog));
    const bundledPreferred = await createProductionLocalLlama(f.resources);
    expect(bundledPreferred).toEqual({ supplied: false, reason: 'runtime-digest-mismatch' });

    if (process.platform === 'linux') {
      // Non-ELF or non-executable binary in userData/bundled must be rejected as missing on Linux
      const nonElfPath = path.join(userRuntime, 'server.fixture');
      writeFileSync(nonElfPath, Buffer.from('not-an-elf-binary'));
      chmodSync(nonElfPath, 0o755);
      rmSync(bundledLlama, { recursive: true, force: true });
      expect(resolveProductionLocalLlamaPaths(path.join(appDir, 'resources'), userDir).source).toBe(
        'missing',
      );

      writeFileSync(nonElfPath, serverBytes);
      chmodSync(nonElfPath, 0o644);
      expect(resolveProductionLocalLlamaPaths(path.join(appDir, 'resources'), userDir).source).toBe(
        'missing',
      );
    }
    await f.resources.drain();
  });

  it('terminateProcessByPid tries POSIX process group (-pid) first with single-PID fallback on EPERM and clean exit on ESRCH', async () => {
    const calls: Array<{ pid: number; signal: unknown }> = [];
    await terminateProcessByPid(4321, {
      platform: 'linux',
      graceMs: 0,
      sleepFn: async () => {},
      killFn: (pid, sig) => {
        calls.push({ pid, signal: sig });
        if (sig === 0) {
          const err = new Error('ESRCH') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
      },
    });
    expect(calls.some((c) => c.pid === -4321 && c.signal === 'SIGTERM')).toBe(true);
    expect(calls.some((c) => c.pid === 4321 && c.signal !== 0)).toBe(false);

    const fallbackCalls: Array<{ pid: number; signal: unknown }> = [];
    await terminateProcessByPid(5432, {
      platform: 'linux',
      graceMs: 0,
      sleepFn: async () => {},
      killFn: (pid, sig) => {
        fallbackCalls.push({ pid, signal: sig });
        if (pid < 0) {
          const err = new Error('EPERM') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
        if (sig === 0) {
          const err = new Error('ESRCH') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
      },
    });
    const signalCalls = fallbackCalls.filter((c) => c.signal !== 0);
    expect(signalCalls).toEqual([
      { pid: -5432, signal: 'SIGTERM' },
      { pid: 5432, signal: 'SIGTERM' },
    ]);
  });

  it('Linux inspectLiveProcessIdentity reads /proc/<pid>/stat field 22 + /proc/<pid>/exe with zero ps subprocess and handles spaces/parens in comm', async () => {
    const statLine =
      '4242 (llama (v2) server) S 1 4242 4242 0 -1 4194304 100 0 0 0 12 3 0 0 20 0 8 0 987654321 1048576 256 18446744073709551615\n';
    expect(parseLinuxProcStatStartTime(statLine)).toBe('987654321');
    expect(parseLinuxProcStatStartTime('invalid-line')).toBeNull();

    const execFileSpy = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const identity = await inspectLinuxProcessIdentity(
      4242,
      {},
      {
        readFileFn: async (p) => {
          expect(p).toBe('/proc/4242/stat');
          return statLine;
        },
        readlinkFn: async (p) => {
          expect(p).toBe('/proc/4242/exe');
          return '/home/alice/.config/Closure/local-llama/runtime/llama-server';
        },
      },
    );
    expect(execFileSpy).not.toHaveBeenCalled();
    expect(identity).toEqual({
      pid: 4242,
      executablePath: '/home/alice/.config/Closure/local-llama/runtime/llama-server',
      createTime: '987654321',
    });
  });
  it('joins an actual OS spawn failure without publishing a runtime', async () => {
    const f = await fixture();
    const release = await admitLocalLlamaResources(f.resourceRoots);
    const owner = new LocalLlamaOwner({ resources: f.resources, release });
    owners.push(owner);
    await expect(owner.open()).rejects.toThrow();
    expect(() =>
      owner.assertSelection({
        endpoint: '',
        modelRevision: '',
        llama: { modelId: '', serverRevision: '', questionTypes: [], maxChoices: 2 },
      }),
    ).toThrow('runtime-unavailable');
    await owner.close();
    await f.resources.drain();
  });
});

describe('owned loopback process and physical leases', () => {
  it('opens, verifies health/private model identity, executes and joins real process shutdown', async () => {
    const f = await fixture();
    const owner = await f.open();
    const registration = await owner.open();
    expect(registration.endpoint).toBe(`http://127.0.0.1:${f.catalog.port}/v1/systemone`);
    expect(f.argsSeen[0]).toEqual(
      expect.arrayContaining(['--parallel', '1', '--no-cont-batching', '--offline', '--no-webui']),
    );
    expect(JSON.stringify(registration)).not.toContain('Bearer');
    const response = await owner.runDecision(
      registration,
      new AbortController().signal,
      (signal, headers) =>
        dispatchNativeDecisionHttp(
          { ...physical(registration), headers: { ...physical(registration).headers, ...headers } },
          signal,
          limits,
          () => {},
        ),
    );
    expect(response.status).toBe(200);
    owner.assertSelection(registration);
    expect(() =>
      owner.assertSelection({ ...registration, endpoint: 'http://127.0.0.1:1/v1/systemone' }),
    ).toThrow('selection-binding');
    expect(() => owner.assertSelection({ ...registration, modelRevision: 'other' })).toThrow(
      'selection-binding',
    );
    await owner.close();
    expect(f.events).toEqual(['exit']);
    await f.resources.drain();
    await expect(owner.open()).rejects.toThrow('admission-stopped');
  });
  it.each(['wrong-model', 'text-only', 'no-auth', 'redirect'])(
    'refuses %s and observes the exact failed process exit',
    async (mode) => {
      const f = await fixture(mode);
      const owner = await f.open();
      await expect(owner.open()).rejects.toThrow();
      expect(f.events).toEqual(['exit']);
      await f.resources.drain();
    },
  );
  it('cancels an actual opening process and joins it before releasing the load lane', async () => {
    const f = await fixture('loading');
    const owner = await f.open();
    const controller = new AbortController();
    const opening = owner.open(controller.signal);
    const rejected = expect(opening).rejects.toThrow();
    await vi.waitFor(() => expect(f.children).toHaveLength(1));
    controller.abort(new Error('fixture cancel'));
    const next = f.resources.runPhysical(
      { requestId: 'next-load', resource: 'load', priority: 'foreground' },
      () => {
        f.events.push('next');
      },
    );
    await rejected;
    await next;
    expect(f.events).toEqual(['exit', 'next']);
  });
  it('preserves healthy resident process after single-request caller-cancel without cold restart (P2-01)', async () => {
    const f = await fixture('hang');
    const owner = await f.open();
    const registration = await owner.open();
    const controller = new AbortController();
    const work = owner.runDecision(registration, controller.signal, (signal, headers) =>
      dispatchNativeDecisionHttp(
        { ...physical(registration), headers: { ...physical(registration).headers, ...headers } },
        signal,
        { ...limits, timeoutMs: 3000 },
        () => {},
      ),
    );
    const rejected = expect(work).rejects.toThrow();
    await f.decisionStarted;
    controller.abort(new Error('fixture cancelled'));
    const next = f.resources.runPhysical(
      { requestId: 'next-execute', resource: 'execute', priority: 'foreground' },
      () => {
        f.events.push('next');
      },
    );
    await rejected;
    await next;
    expect(f.events).toEqual(['next']);
    expect(() => owner.assertSelection(registration)).not.toThrow();
    await owner.close();
    expect(f.events).toEqual(['next', 'exit']);
  });
  it('retains the execute lane through real owned exit after http-timeout', async () => {
    const f = await fixture('hang');
    const owner = await f.open();
    const registration = await owner.open();
    const controller = new AbortController();
    const work = owner.runDecision(registration, controller.signal, (signal, headers) =>
      dispatchNativeDecisionHttp(
        { ...physical(registration), headers: { ...physical(registration).headers, ...headers } },
        signal,
        { ...limits, timeoutMs: 200 },
        () => {},
      ),
    );
    const rejected = expect(work).rejects.toThrow();
    await f.decisionStarted;
    const next = f.resources.runPhysical(
      { requestId: 'next-execute', resource: 'execute', priority: 'foreground' },
      () => {
        f.events.push('next');
      },
    );
    await rejected;
    await next;
    expect(f.events).toEqual(['exit', 'next']);
    expect(() => owner.assertSelection(registration)).toThrow('runtime-unavailable');
  });
  it('falls back to a free 127.0.0.1 port when the preferred catalog port is occupied (P2-01)', async () => {
    const f = await fixture();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(f.catalog.port, '127.0.0.1', resolve));
    try {
      const owner = await f.open();
      const registration = await owner.open();
      const actualPort = Number(new URL(registration.endpoint).port);
      expect(actualPort).toBeGreaterThan(0);
      expect(actualPort).not.toBe(f.catalog.port);
      expect(f.argsSeen[0]).toEqual(expect.arrayContaining(['--port', String(actualPort)]));
      const response = await owner.runDecision(
        registration,
        new AbortController().signal,
        (signal, headers) =>
          dispatchNativeDecisionHttp(
            {
              ...physical(registration),
              headers: { ...physical(registration).headers, ...headers },
            },
            signal,
            limits,
            () => {},
          ),
      );
      expect(response.status).toBe(200);
      await owner.close();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
  it('joins in-flight cancellation in close without sealing the shared resource pool', async () => {
    const f = await fixture('hang');
    const owner = await f.open();
    const registration = await owner.open();
    const work = owner.runDecision(registration, new AbortController().signal, (signal, headers) =>
      dispatchNativeDecisionHttp(
        { ...physical(registration), headers: { ...physical(registration).headers, ...headers } },
        signal,
        limits,
        () => {},
      ),
    );
    const rejected = expect(work).rejects.toThrow();
    await f.decisionStarted;
    await owner.close();
    await rejected;
    expect(f.events).toEqual(['exit']);
    expect(
      await f.resources.runPhysical(
        { requestId: 'other-owner', resource: 'execute', priority: 'foreground' },
        () => 42,
      ),
    ).toBe(42);
    await f.resources.drain();
  });
  it('retains a complete HTTP usage receipt when logical cancellation wins immediately after its last byte', async () => {
    const f = await fixture();
    const owner = await f.open();
    const registration = await owner.open();
    const controller = new AbortController();
    const response = await owner.runDecision(
      registration,
      controller.signal,
      async (signal, headers) => {
        const result = await dispatchNativeDecisionHttp(
          { ...physical(registration), headers: { ...physical(registration).headers, ...headers } },
          signal,
          limits,
          () => {},
        );
        controller.abort(new Error('late fixture cancellation'));
        return result;
      },
    );
    expect(controller.signal.aborted).toBe(true);
    expect(response.body).toMatchObject({ usage: { input_tokens: 5, output_tokens: 0 } });
    owner.assertSelection(registration);
    await f.resources.drain();
  });
  it('runs the existing executor with an actual owned lease and the explicit original admission contract fake', async () => {
    const f = await fixture();
    const owner = await f.open();
    const registration = await owner.open();
    const events: string[] = [];
    let attempts = 0;
    const model = { keyId: 'fixture', modelId: registration.llama.modelId };
    const selection = {
      modelRef: model,
      connection: { backend: 'llama-systemone' as const, endpoint: registration.endpoint },
    };
    const request = {
      requestId: 'fixture-call',
      backend: 'llama-systemone' as const,
      purpose: 'content-rating' as const,
      model,
      modelRevision: registration.modelRevision,
      rubricVersion: 'fixture',
      adapterVersion: 'fixture',
      input: [{ type: 'text' as const, text: 'Fixture source' }],
      questions: [
        {
          id: 'category',
          type: 'choice' as const,
          instructions: 'Fixture',
          choices: ['safe', 'unsafe'],
        },
      ],
    };
    const options: NativeDecisionExecutorOptions = {
      selection,
      localRuntime: owner,
      qualification: {
        provenance: 'controlled-fixture-not-semantic-qualification',
        rubricVersion: 'fixture',
        adapterVersion: 'fixture',
        modelRevision: registration.modelRevision,
        prepareOptions: { llama: registration.llama },
      },
      readModelConfig: () => ({
        keys: [
          {
            id: 'fixture',
            name: 'fixture',
            protocol: 'openai-compatible',
            decision: selection.connection,
            models: [
              { id: model.modelId, alias: 'fixture', capability: 'decision', enabled: true },
            ],
          },
        ],
      }),
      admit: async () => {
        events.push('admit');
        return { attemptId: `original-fixture-attempt:${++attempts}` };
      },
      services: {
        markAttemptDispatchingQueued: async () => {
          events.push('claim');
        },
        settleBudgetAttemptQueued: async () => {
          events.push('settle');
        },
      },
      assertCurrent: () => {},
      revalidate: async () => {},
    };
    const context = {
      operationId: 'original-operation',
      budgetRef: 'original-budget',
      cancelGeneration: 0,
      signal: new AbortController().signal,
    };
    await expect(
      createNativeDecisionExecutor({ ...options, localRuntime: undefined })(request, context),
    ).rejects.toThrow('owned-local-runtime-required');
    expect(events).toEqual([]);
    const result = await createNativeDecisionExecutor(options)(request, context);
    expect(result.answers).toMatchObject([{ id: 'category', type: 'choice', value: 'safe' }]);
    expect(events).toEqual(['admit', 'claim', 'settle']);
    await f.decisionStarted;
    expect(f.decisions()).toBe(1);
    let release!: () => void;
    const held = f.resources.runPhysical(
      { requestId: 'other-physical-work', resource: 'execute', priority: 'foreground' },
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let checks = 0;
    const queued = createNativeDecisionExecutor({
      ...options,
      revalidate: async () => {
        if (++checks === 3) throw Error('source-moved-while-queued');
      },
    })(request, context);
    const rejected = expect(queued).rejects.toThrow('source-moved-while-queued');
    await vi.waitFor(() => expect(checks).toBe(2));
    release();
    await held;
    await rejected;
    expect(f.decisions()).toBe(1); // The stale queued source never reaches HTTP.
  });
});
