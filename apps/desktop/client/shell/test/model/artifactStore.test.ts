// Tiny twelve-file catalog + owned loopback HTTP; real artifact verifier, no native/model imports.
import { createHash } from 'node:crypto';
import { createServer, get as httpGet, type Server, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  failPublish: false,
  writable: '',
  metadata: undefined as { path: string; entered: () => void; released: Promise<void> } | undefined,
}));
vi.mock('@closure/storage-engine/model/localEmbedding/catalog', async () => {
  const { createHash } = await import('node:crypto');
  const paths = [
    'README.md',
    'chat_template.jinja',
    'config.json',
    'config_sentence_transformers.json',
    'onnx/model_quantized.onnx',
    'onnx/model_quantized.onnx_data',
    'onnx/vision_encoder_quantized.onnx',
    'onnx/vision_encoder_quantized.onnx_data',
    'preprocessor_config.json',
    'processor_config.json',
    'tokenizer.json',
    'tokenizer_config.json',
  ];
  return {
    MODEL: 'fixture/model',
    REVISION: 'a'.repeat(40),
    ARTIFACT_ID: 'fixture-catalog',
    ARTIFACT_FILES: paths.map((name) => {
      const bytes = Buffer.from('tiny fixture: ' + name);
      return {
        path: name,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }),
  };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const gate = state.metadata;
      if (gate && args[0] === gate.path) {
        state.metadata = undefined; // Only the original inspection waits; newer work uses real metadata.
        const info = await actual.lstat(...args);
        gate.entered();
        await gate.released;
        return info;
      }
      return actual.lstat(...args);
    },
    rename: async (from: string, to: string) => {
      if (state.failPublish && to === state.writable && path.basename(from) === 'model') {
        state.failPublish = false;
        throw new Error('synthetic publish failure');
      }
      return actual.rename(from, to);
    },
  };
});
import {
  ARTIFACT_FILES,
  ARTIFACT_ID,
  MODEL,
  REVISION,
} from '@closure/storage-engine/model/localEmbedding/catalog';
import { ArtifactStore } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import { verifyArtifactsForLoad } from '@closure/pi-runtime-host/model/localEmbedding/artifacts';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';

const offlinePublicUrlGuard = (targetUrl: string, signal?: AbortSignal) =>
  assertPublicHttpUrl(targetUrl, [], async () => ['93.184.216.34'], signal);

let root: string, packageRoot: string, writableRoot: string, server: Server, port: number;
let mode:
  | 'normal'
  | 'slow-second'
  | 'bad-second'
  | 'cut-second'
  | 'no-headers-second'
  | 'controlled-second';
let urls: string[], closed: number, requestCloses: number;
let held: ServerResponse | undefined;
const body = (file: string) => Buffer.from('tiny fixture: ' + file);
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'artifact-store-'));
  packageRoot = path.join(root, 'package');
  writableRoot = path.join(root, 'owned', REVISION);
  state.writable = writableRoot;
  state.failPublish = false;
  state.metadata = undefined;
  mode = 'normal';
  urls = [];
  closed = 0;
  requestCloses = 0;
  held = undefined;
  server = createServer((request, response) => {
    const name = decodeURIComponent(request.url!.slice(1));
    const bytes = body(name);
    if (name === ARTIFACT_FILES[1].path && mode === 'no-headers-second') {
      held = response;
      return;
    }
    response.writeHead(200, { 'content-length': bytes.length });
    if (name === ARTIFACT_FILES[1].path && mode === 'controlled-second') {
      held = response;
      response.write(bytes.subarray(0, 3));
      return;
    }
    if (name === ARTIFACT_FILES[1].path && mode === 'slow-second') {
      response.write(bytes.subarray(0, 3));
      return;
    }
    if (name === ARTIFACT_FILES[1].path && mode === 'cut-second') {
      response.write(bytes.subarray(0, 3));
      response.destroy();
      return;
    }
    if (name === ARTIFACT_FILES[1].path && mode === 'bad-second') {
      const bad = Buffer.from(bytes);
      bad[0] ^= 1;
      response.end(bad);
      return;
    }
    response.end(bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await rm(root, { recursive: true, force: true }); // this test's unique owned root only
});
function store() {
  return new ArtifactStore({
    packageRoot,
    writableRoot,
    mirrors: ['https://huggingface.co'],
    logError: vi.fn(),
    urlGuard: offlinePublicUrlGuard,
    request(url, listener) {
      urls.push(url.href);
      expect(url.origin).toBe('https://huggingface.co');
      const prefix = '/' + MODEL + '/resolve/' + REVISION + '/';
      expect(url.pathname.startsWith(prefix)).toBe(true);
      const name = url.pathname.slice(prefix.length);
      expect(ARTIFACT_FILES.some((entry) => entry.path === name)).toBe(true);
      const request = httpGet(`http://127.0.0.1:${port}/${name}`, (response) => {
        response.once('close', () => {
          closed++;
        });
        listener(response);
      });
      request.once('close', () => {
        requestCloses++;
      });
      return request;
    },
  });
}
async function seed(directory: string, all = true) {
  for (const entry of all ? ARTIFACT_FILES : ARTIFACT_FILES.slice(0, 1)) {
    const file = path.join(directory, entry.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body(entry.path));
  }
}
function deferMetadata() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.metadata = { path: packageRoot, entered: enter, released };
  return { entered, release };
}

// Advance only the production idle deadlines; real HTTP, files and ordinary test timers still run.
function idleClock() {
  const nativeSet = globalThis.setTimeout,
    nativeClear = globalThis.clearTimeout;
  let now = 0;
  const timers: {
    handle: ReturnType<typeof setTimeout>;
    due: number;
    fire: () => void;
    active: boolean;
    cleared: boolean;
  }[] = [];
  const setting = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args) => {
      const handle = nativeSet(callback, delay, ...args);
      if (delay === 60_000)
        timers.push({
          handle,
          due: now + delay,
          fire: () => callback(...args),
          active: true,
          cleared: false,
        });
      return handle;
    });
  const clearing = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
    for (const timer of timers)
      if (timer.handle === handle) {
        timer.active = false;
        timer.cleared = true;
      }
    nativeClear(handle);
  });
  return {
    timers,
    advance(ms: number) {
      now += ms;
      for (const timer of timers)
        if (timer.active && timer.due <= now) {
          timer.active = false;
          timer.fire();
        }
    },
    restore() {
      for (const timer of timers) nativeClear(timer.handle);
      setting.mockRestore();
      clearing.mockRestore();
    },
  };
}
async function stalledDownload(stall: 'no-headers-second' | 'controlled-second') {
  await seed(writableRoot, false);
  const original = await readFile(path.join(writableRoot, ARTIFACT_FILES[0].path));
  mode = stall;
  const clock = idleClock(),
    s = store();
  const outcome = s.download(ARTIFACT_ID).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await vi.waitFor(() => expect(held).toBeDefined());
    if (stall === 'controlled-second')
      await vi.waitFor(() => expect(s.snapshot.receivedBytes).toBe(3));
    expect(clock.timers.filter((timer) => timer.active)).toHaveLength(1);
    const operationId = s.snapshot.operationId!;
    clock.advance(60_000);
    expect(await outcome).toMatchObject({ code: 'artifact-timeout' });
    expect(s.snapshot).toMatchObject({
      phase: 'failed',
      operationId: null,
      errorCode: 'artifact-timeout',
      canRetry: true,
    });
    expect(requestCloses).toBe(1);
    expect(closed).toBe(stall === 'controlled-second' ? 1 : 0);
    expect(clock.timers.every((timer) => timer.cleared)).toBe(true);
    expect(await readFile(path.join(writableRoot, ARTIFACT_FILES[0].path))).toEqual(original);
    expect(urls).toHaveLength(1); // Timeout itself never retries or replaces the prior source.
    await expect(s.cancel(operationId)).rejects.toMatchObject({
      code: 'artifact-operation-not-current',
    });
    mode = 'normal';
    await s.download(ARTIFACT_ID);
    expect(s.snapshot.phase).toBe('downloaded');
    await verifyArtifactsForLoad(writableRoot);
    expect(urls.some((url) => url.endsWith('/README.md'))).toBe(false);
    expect(clock.timers.every((timer) => timer.cleared)).toBe(true);
  } finally {
    if (s.snapshot.operationId) await s.cancel(s.snapshot.operationId);
    await outcome;
    clock.restore();
  }
}

describe('locked model artifact store', () => {
  it('times out a connection stalled before headers and settles the real request before retry', async () => {
    await stalledDownload('no-headers-second');
  });
  it('times out an idle body and settles the real streams while retaining prior source files', async () => {
    await stalledDownload('controlled-second');
  });
  it('allows a body active for more than sixty seconds by refreshing each idle deadline', async () => {
    await seed(writableRoot, false);
    mode = 'controlled-second';
    const clock = idleClock(),
      s = store();
    const pending = s.download(ARTIFACT_ID);
    const outcome = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await vi.waitFor(() => expect(s.snapshot.receivedBytes).toBe(3));
      expect(clock.timers.filter((timer) => timer.active)).toHaveLength(1);
      clock.advance(50_000);
      held!.write(body(ARTIFACT_FILES[1].path).subarray(3, 6));
      await vi.waitFor(() => expect(s.snapshot.receivedBytes).toBe(6));
      clock.advance(50_000);
      expect(s.snapshot.phase).toBe('downloading');
      held!.end(body(ARTIFACT_FILES[1].path).subarray(6));
      expect(await outcome).toBeUndefined();
      expect(s.snapshot).toMatchObject({ phase: 'downloaded', verifiedFiles: 12, errorCode: null });
      expect(clock.timers.every((timer) => timer.cleared)).toBe(true);
      await verifyArtifactsForLoad(writableRoot);
    } finally {
      if (s.snapshot.operationId) await s.cancel(s.snapshot.operationId);
      await outcome;
      clock.restore();
    }
  });
  it('keeps live download identity and physical cancellation when an earlier inspection finishes late', async () => {
    await seed(packageRoot, false);
    const s = store(),
      gate = deferMetadata(),
      inspecting = s.inspect();
    let pending: Promise<void> | undefined;
    try {
      await gate.entered;
      mode = 'slow-second';
      pending = s.download(ARTIFACT_ID);
      const rejected = expect(pending).rejects.toMatchObject({ code: 'artifact-cancelled' });
      await vi.waitFor(() => expect(s.snapshot.receivedBytes).toBe(3));
      const live = s.snapshot;
      expect(live).toMatchObject({ phase: 'downloading', verifiedFiles: 1 });
      expect(live.operationId).toEqual(expect.any(String));
      gate.release();
      await inspecting;
      expect(s.snapshot).toEqual(live);
      await s.cancel(s.snapshot.operationId!);
      await rejected;
      expect(closed).toBe(1);
      expect(s.snapshot).toMatchObject({ phase: 'cancelled', operationId: null, canRetry: true });
    } finally {
      gate.release();
      await inspecting;
      if (s.snapshot.operationId) await s.cancel(s.snapshot.operationId);
      await pending?.catch(() => undefined);
    }
  });
  it('keeps newer completed verification and its confirmed directory when an earlier inspection finishes late', async () => {
    await seed(packageRoot);
    const s = store(),
      gate = deferMetadata(),
      inspecting = s.inspect();
    try {
      await gate.entered;
      await s.verify();
      const confirmed = s.snapshot;
      expect(confirmed).toMatchObject({
        phase: 'downloaded',
        operationId: null,
        verifiedFiles: 12,
      });
      expect(await s.getVerifiedDirectory()).toBe(packageRoot);
      gate.release();
      await inspecting;
      expect(s.snapshot).toEqual(confirmed);
      expect(await s.getVerifiedDirectory()).toBe(packageRoot);
      expect(urls).toHaveLength(0);
    } finally {
      gate.release();
      await inspecting;
    }
  });
  it('keeps existence unverified and reuses verified package assets without network', async () => {
    const s = store();
    expect(s.snapshot.phase).toBe('unknown');
    await s.inspect();
    expect(s.snapshot.phase).toBe('missing');
    await seed(packageRoot);
    await s.inspect();
    expect(s.snapshot).toMatchObject({ phase: 'verification-required', verifiedFiles: null });
    await expect(s.getVerifiedDirectory()).rejects.toMatchObject({ code: 'artifact-not-verified' });
    await s.verify();
    expect(await s.getVerifiedDirectory()).toBe(packageRoot);
    await s.download(ARTIFACT_ID);
    expect(urls).toHaveLength(0);
    expect(s.snapshot.phase).toBe('downloaded');
  });
  it('downloads exactly the locked twelve files with real verification and progress', async () => {
    const s = store();
    const snapshots: string[] = [];
    const off = s.subscribe((snapshot) => snapshots.push(snapshot.phase));
    await s.download(ARTIFACT_ID);
    off();
    expect(urls).toHaveLength(12);
    expect(snapshots).toContain('downloading');
    expect(snapshots).toContain('verifying');
    expect(s.snapshot).toMatchObject({
      phase: 'downloaded',
      verifiedFiles: 12,
      receivedBytes: ARTIFACT_FILES.reduce((n, x) => n + x.size, 0),
      canRetry: false,
    });
    expect(await s.getVerifiedDirectory()).toBe(writableRoot);
    await verifyArtifactsForLoad(writableRoot);
    for (const entry of ARTIFACT_FILES)
      expect(
        createHash('sha256')
          .update(await readFile(path.join(writableRoot, entry.path)))
          .digest('hex'),
      ).toBe(entry.sha256);
  });
  it('physically closes cancellation before publishing cancelled and reuses completed retry files', async () => {
    mode = 'slow-second';
    const s = store();
    const pending = s.download(ARTIFACT_ID);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'artifact-cancelled' });
    await vi.waitFor(() =>
      expect(s.snapshot.receivedBytes ?? 0).toBeGreaterThan(body(ARTIFACT_FILES[0].path).length),
    );
    await s.cancel(s.snapshot.operationId!);
    await rejected;
    expect(closed).toBe(2);
    expect(s.snapshot).toMatchObject({ phase: 'cancelled', verifiedFiles: 1, canRetry: true });
    mode = 'normal';
    await s.download(ARTIFACT_ID);
    expect(urls.filter((url) => url.endsWith('/README.md'))).toHaveLength(1);
    expect(s.snapshot.phase).toBe('downloaded');
  });
  it('retains valid existing files and refuses hash-bad downloads until a verified retry', async () => {
    await seed(writableRoot, false);
    const original = await readFile(path.join(writableRoot, 'README.md'));
    mode = 'bad-second';
    const s = store();
    await expect(s.download(ARTIFACT_ID)).rejects.toMatchObject({ code: 'artifact-hash-mismatch' });
    expect(await readFile(path.join(writableRoot, 'README.md'))).toEqual(original);
    expect(s.snapshot).toMatchObject({ phase: 'failed', canRetry: true });
    mode = 'normal';
    await s.download(ARTIFACT_ID);
    expect(urls.some((url) => url.endsWith('/README.md'))).toBe(false);
    await verifyArtifactsForLoad(writableRoot);
  });
  it('retains partial failure and permits a later owned retry without false ready', async () => {
    mode = 'cut-second';
    const s = store();
    await expect(s.download(ARTIFACT_ID)).rejects.toBeInstanceOf(Error);
    expect(s.snapshot.phase).toBe('failed');
    await expect(s.getVerifiedDirectory()).rejects.toMatchObject({ code: 'artifact-not-verified' });
    mode = 'normal';
    await s.download(ARTIFACT_ID);
    expect(urls.filter((url) => url.endsWith('/README.md'))).toHaveLength(1);
    expect(s.snapshot.phase).toBe('downloaded');
  });
  it('restores the previous directory after atomic publish failure and reuses verified stage on retry', async () => {
    await seed(writableRoot, false);
    await writeFile(path.join(writableRoot, 'keep.txt'), 'prior user-owned data');
    const s = store();
    state.failPublish = true;
    await expect(s.download(ARTIFACT_ID)).rejects.toMatchObject({
      code: 'artifact-publish-failed',
    });
    expect(await readFile(path.join(writableRoot, 'keep.txt'), 'utf8')).toBe(
      'prior user-owned data',
    );
    const requests = urls.length;
    await s.download(ARTIFACT_ID);
    expect(urls).toHaveLength(requests);
    await verifyArtifactsForLoad(writableRoot);
  });
  it('rejects corrupt complete assets through the actual verifier without network repair', async () => {
    await seed(packageRoot);
    await writeFile(path.join(packageRoot, 'README.md'), 'wrong');
    const s = store();
    await expect(s.verify()).rejects.toMatchObject({ code: 'artifact-verification-failed' });
    expect(s.snapshot.phase).toBe('failed');
    expect(urls).toHaveLength(0);
  });
  it('rejects a canonical root alias before source file access', async () => {
    const actual = path.join(root, 'actual');
    await seed(actual);
    await symlink(actual, packageRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const s = store();
    await expect(s.inspect()).rejects.toMatchObject({ code: 'artifact-path-invalid' });
    expect(urls).toHaveLength(0);
  });
  it('rejects renderer catalog substitution and stale cancellation without disturbing the current operation', async () => {
    mode = 'slow-second';
    const s = store();
    await expect(s.download('https://attacker.invalid/model')).rejects.toMatchObject({
      code: 'artifact-catalog-invalid',
    });
    const pending = s.download(ARTIFACT_ID);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'artifact-cancelled' });
    await vi.waitFor(() => expect(urls).toHaveLength(2));
    await expect(s.download(ARTIFACT_ID)).rejects.toMatchObject({ code: 'artifact-busy' });
    await expect(s.cancel('stale-operation')).rejects.toMatchObject({
      code: 'artifact-operation-not-current',
    });
    expect(s.snapshot.phase).toBe('downloading');
    await s.cancel(s.snapshot.operationId!);
    await rejected;
  });
  it('settles external owner cancellation only after request and response close', async () => {
    mode = 'slow-second';
    const s = store(),
      controller = new AbortController();
    const pending = s.download(ARTIFACT_ID, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'artifact-cancelled' });
    await vi.waitFor(() => expect(urls).toHaveLength(2));
    controller.abort(new Error('owner-shutdown'));
    await rejected;
    expect(closed).toBe(2);
    expect(s.snapshot.phase).toBe('cancelled');
    expect(s.snapshot.speedBytesPerSec).toBeNull();
  });
  it('reports live download speed, keeps 3-byte snapshot synchronous while throttling listener pushes, and clears speed outside downloading', async () => {
    await seed(writableRoot, false);
    mode = 'controlled-second';
    let fakeNow = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const s = store();
    const emitted: Array<{
      phase: string;
      receivedBytes: number | null;
      speedBytesPerSec?: number | null;
    }> = [];
    const off = s.subscribe((snap) =>
      emitted.push({
        phase: snap.phase,
        receivedBytes: snap.receivedBytes,
        speedBytesPerSec: snap.speedBytesPerSec,
      }),
    );
    const pending = s.download(ARTIFACT_ID);
    try {
      await vi.waitFor(() => expect(held).toBeDefined());
      await vi.waitFor(() => expect(s.snapshot.receivedBytes).toBe(3));
      const countAfterFirstChunk = emitted.length;

      // Chunk within 100ms: snapshot.receivedBytes updates synchronously, listener is throttled.
      fakeNow += 40;
      held!.write(body(ARTIFACT_FILES[1].path).subarray(3, 6));
      await vi.waitFor(() => expect(s.snapshot.receivedBytes).toBe(6));
      expect(s.snapshot.speedBytesPerSec).toBeGreaterThan(0);
      expect(emitted.length).toBe(countAfterFirstChunk);

      // Chunk after >= 100ms: listener receives throttled update with live speed.
      fakeNow += 120;
      held!.write(body(ARTIFACT_FILES[1].path).subarray(6, 9));
      await vi.waitFor(() => expect(s.snapshot.receivedBytes).toBe(9));
      expect(emitted.length).toBeGreaterThan(countAfterFirstChunk);
      expect(emitted.at(-1)?.speedBytesPerSec).toBeGreaterThan(0);

      held!.end(body(ARTIFACT_FILES[1].path).subarray(9));
      await pending;
      expect(s.snapshot.phase).toBe('downloaded');
      expect(s.snapshot.speedBytesPerSec).toBeNull();
      const verifyingEvent = emitted.find((e) => e.phase === 'verifying');
      expect(verifyingEvent?.speedBytesPerSec).toBeNull();
    } finally {
      off();
      nowSpy.mockRestore();
      if (s.snapshot.operationId) await s.cancel(s.snapshot.operationId);
      await pending.catch(() => undefined);
    }
  });
});
