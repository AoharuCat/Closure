import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetManagedResearchEngineStateForTests,
  __setManagedResearchEngineTestOverrides,
  ensureManagedResearchEngineStarted,
  extractViaManagedEngine,
  fetchViaManagedEngine,
  getManagedResearchEngineBinaryCandidates,
  isManagedResearchEngineAvailable,
  resolveManagedResearchEngineBinaryPath,
  searchViaManagedEngine,
  stopManagedResearchEngine,
} from '@closure/media-research/research/managedResearchEngine';

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42424;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killCalls: Array<NodeJS.Signals | number | undefined> = [];
  stdinEnded = false;

  constructor(private readonly exitOnStdinEnd = true) {
    super();
    this.stdin.on('finish', () => {
      this.stdinEnded = true;
      if (this.exitOnStdinEnd && this.exitCode === null) {
        queueMicrotask(() => this.simulateExit(0, null));
      }
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killCalls.push(signal);
    if (this.exitCode === null && this.signalCode === null) {
      this.simulateExit(null, typeof signal === 'string' ? signal : 'SIGTERM');
    }
    return true;
  }

  simulateExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

describe('managedResearchEngine', () => {
  afterEach(async () => {
    await stopManagedResearchEngine();
    __resetManagedResearchEngineStateForTests();
  });

  it('resolves binary candidates in exact priority order across platforms', () => {
    const winEnvBin = path.resolve('/custom/win/closure-research-engine.exe');
    const winResPath = path.resolve('/packaged/resources');
    const winDevRoot = path.resolve('/repo/apps/desktop/client/shell/resources');
    const winHome = path.resolve('/users/tester');

    __setManagedResearchEngineTestOverrides({
      platform: 'win32',
      env: { CLOSURE_RESEARCH_ENGINE_BIN: winEnvBin },
      resourcesPath: winResPath,
      devResourcesRoots: [winDevRoot],
      homeDir: winHome,
      existsSync: () => false,
    });

    const candidates = getManagedResearchEngineBinaryCandidates();
    expect(candidates).toEqual([
      winEnvBin,
      path.join(winResPath, 'research-engine', 'closure-research-engine.exe'),
      path.join(winDevRoot, 'research-engine', 'closure-research-engine.exe'),
      path.join(
        winHome,
        '.cache',
        'closure-local-runtimes',
        'research-engine-0.5.0',
        'closure-research-engine.exe',
      ),
    ]);

    __setManagedResearchEngineTestOverrides({
      platform: 'linux',
      env: {},
      resourcesPath: '',
      devResourcesRoots: [winDevRoot],
      homeDir: winHome,
      existsSync: (p) => p.endsWith(path.join('research-engine-0.5.0', 'closure-research-engine')),
    });

    expect(isManagedResearchEngineAvailable()).toBe(true);
    expect(resolveManagedResearchEngineBinaryPath()).toBe(
      path.join(
        winHome,
        '.cache',
        'closure-local-runtimes',
        'research-engine-0.5.0',
        'closure-research-engine',
      ),
    );
  });

  it('degrades smoothly without throwing when binary is missing', async () => {
    __setManagedResearchEngineTestOverrides({
      platform: 'win32',
      env: {},
      resourcesPath: '',
      devResourcesRoots: [path.resolve('/nonexistent/dev')],
      homeDir: path.resolve('/nonexistent/home'),
      existsSync: () => false,
    });

    expect(isManagedResearchEngineAvailable()).toBe(false);
    expect(await ensureManagedResearchEngineStarted()).toBeNull();

    const searchRes = await searchViaManagedEngine({ query: 'closure' });
    expect(searchRes).toEqual({
      ok: false,
      hits: [],
      error: 'managed-research-engine-unavailable',
    });

    const fetchRes = await fetchViaManagedEngine({ url: 'https://example.com' });
    expect(fetchRes).toEqual({ ok: false, error: 'managed-research-engine-unavailable' });

    const extractRes = await extractViaManagedEngine({
      html: '<p>hello</p>',
      url: 'https://example.com',
    });
    expect(extractRes).toEqual({ ok: false, error: 'managed-research-engine-unavailable' });

    // Stopping when never started is a clean no-op
    await expect(stopManagedResearchEngine()).resolves.toBeUndefined();
  });

  it('coalesces concurrent starts, sends X-Closure-Token, resolves default proxy, and shuts down cleanly', async () => {
    const fakeBin = path.resolve('/fake/research-engine/closure-research-engine.exe');
    const token = 'a'.repeat(64);
    const children: FakeChildProcess[] = [];

    const spawnMock = vi.fn((_cmd: string) => {
      const child = new FakeChildProcess(true);
      children.push(child);
      setTimeout(() => {
        child.stdout.write(`{"port":54321,"token":"${token}","pid":42424}\n`);
      }, 10);
      return child as unknown as ChildProcess;
    });

    const receivedRequests: Array<{ url: string; token: string | null; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      receivedRequests.push({ url, token: headers.get('X-Closure-Token'), body });

      if (url.endsWith('/search')) {
        return new Response(
          JSON.stringify({
            ok: true,
            hits: [
              {
                title: 'Example',
                url: 'https://example.com',
                snippet: 'Demo',
                engine: 'bing',
                score: 1.5,
              },
            ],
            enginesUsed: ['bing'],
            elapsedMs: 42,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/fetch')) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: 'https://example.com/final',
            contentType: 'text/html; charset=utf-8',
            charset: 'utf-8',
            html: '<html><body><h1>Hello</h1></body></html>',
            challengeDetected: false,
            elapsedMs: 30,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/extract')) {
        return new Response(
          JSON.stringify({
            ok: true,
            markdown: '# Hello\n\nBody text.',
            title: 'Hello',
            wordCount: 3,
            elapsedMs: 12,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, stopping: true }), { status: 200 });
    });

    __setManagedResearchEngineTestOverrides({
      platform: 'win32',
      env: { CLOSURE_RESEARCH_ENGINE_BIN: fakeBin },
      existsSync: (p) => p === fakeBin,
      spawn: spawnMock as unknown as typeof import('node:child_process').spawn,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      resolveDefaultProxy: async () => 'http://127.0.0.1:7890',
    });

    // Concurrent calls share a single spawn
    const [s1, s2] = await Promise.all([
      ensureManagedResearchEngineStarted(),
      ensureManagedResearchEngineStarted(),
    ]);
    expect(s1).toEqual({ port: 54321, token });
    expect(s2).toEqual({ port: 54321, token });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(children[0]!.stdinEnded).toBe(false);

    // Search auto-injects default proxy when proxyUrl omitted
    const searchRes = await searchViaManagedEngine({
      query: 'test query',
      engines: ['bing'],
      maxResults: 5,
    });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.hits).toHaveLength(1);
    expect(receivedRequests[0]).toMatchObject({
      url: 'http://127.0.0.1:54321/search',
      token,
      body: {
        query: 'test query',
        engines: ['bing'],
        maxResults: 5,
        proxyUrl: 'http://127.0.0.1:7890',
      },
    });

    // Fetch respects explicit proxyUrl override
    const fetchRes = await fetchViaManagedEngine({
      url: 'https://example.com',
      proxyUrl: 'socks5://127.0.0.1:1080',
      impersonate: 'chrome',
    });
    expect(fetchRes.ok).toBe(true);
    expect(fetchRes.status).toBe(200);
    expect(receivedRequests[1]).toMatchObject({
      url: 'http://127.0.0.1:54321/fetch',
      token,
      body: {
        url: 'https://example.com',
        proxyUrl: 'socks5://127.0.0.1:1080',
        impersonate: 'chrome',
      },
    });

    // Extract sends HTML & options
    const extractRes = await extractViaManagedEngine({
      html: '<html><body><h1>Hello</h1></body></html>',
      url: 'https://example.com',
      includeTables: true,
      includeLinks: false,
      favorRecall: true,
    });
    expect(extractRes.ok).toBe(true);
    expect(extractRes.markdown).toContain('# Hello');
    expect(receivedRequests[2]).toMatchObject({
      url: 'http://127.0.0.1:54321/extract',
      token,
      body: {
        url: 'https://example.com',
        includeTables: true,
        includeLinks: false,
        favorRecall: true,
      },
    });

    // Shutdown sends /shutdown and closes stdin
    await stopManagedResearchEngine();
    expect(receivedRequests[3]).toMatchObject({
      url: 'http://127.0.0.1:54321/shutdown',
      token,
    });
    expect(children[0]!.stdinEnded).toBe(true);
  });

  it('restarts sidecar transparently after an unexpected crash', async () => {
    const fakeBin = path.resolve('/fake/research-engine/closure-research-engine.exe');
    let nextPort = 55001;
    const spawned: FakeChildProcess[] = [];

    const spawnMock = vi.fn(() => {
      const child = new FakeChildProcess(true);
      const port = nextPort++;
      const token = String(port).repeat(16).slice(0, 64);
      spawned.push(child);
      queueMicrotask(() => {
        child.stdout.write(`{"port":${port},"token":"${token}"}\n`);
      });
      return child as unknown as ChildProcess;
    });

    __setManagedResearchEngineTestOverrides({
      platform: 'win32',
      env: { CLOSURE_RESEARCH_ENGINE_BIN: fakeBin },
      existsSync: (p) => p === fakeBin,
      spawn: spawnMock as unknown as typeof import('node:child_process').spawn,
    });

    const first = await ensureManagedResearchEngineStarted();
    expect(first?.port).toBe(55001);

    // Simulate crash
    spawned[0]!.simulateExit(1, null);

    const second = await ensureManagedResearchEngineStarted();
    expect(second?.port).toBe(55002);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});
