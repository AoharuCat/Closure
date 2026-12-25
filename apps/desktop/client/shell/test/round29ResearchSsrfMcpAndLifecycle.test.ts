/**
 * Round 29 (Convergence #25) regression tests:
 * 1. [Macro P1-1] Research session mainFrame SSRF filter + renderCapture will-redirect
 *    pre-flight/DNS/double-hop blocking + fetchHandlers SPA fallback SSRF propagation.
 * 2. [Macro P1-2] McpConnectionOwner invalidate/timeout/race handle reclamation +
 *    McpProjectService loadConfig hot-reload real stdio child reaping & close() drain.
 * 3. [Macro P2-1] projectLifecycle COPY_EXCLUDED_PATHS (.orison/.closure browser-research
 *    & research-media) + releaseProjectHandles awaiting browser research session shutdown.
 */
import path from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { rename as renameFs } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client, Transport } from '@modelcontextprotocol/client';

const { mockFromPartition, capturedBeforeRequest, repository } = vi.hoisted(() => {
  const capturedBeforeRequest: {
    listener?: (
      details: Partial<Electron.OnBeforeRequestListenerDetails> & {
        url: string;
        resourceType: string;
      },
      callback: (res: { cancel?: boolean }) => void,
    ) => void;
  } = {};
  const mockSession = {
    fetch: vi.fn(),
    webRequest: {
      onBeforeRequest: vi.fn((listener) => {
        capturedBeforeRequest.listener = listener;
      }),
    },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(),
  };
  const mockFromPartition = vi.fn(() => mockSession);
  const repository = {
    archiveProject: vi.fn(),
    completeProjectIdentityBackfill: vi.fn(),
    ensureProject: vi.fn(),
    getProject: vi.fn(),
    purgeProject: vi.fn(),
    purgeProjectDerivedRows: vi.fn(),
    renameProject: vi.fn(),
  };
  return { mockFromPartition, capturedBeforeRequest, repository };
});

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  session: { fromPartition: mockFromPartition },
}));

vi.mock('../main/db/projectRepository', () => ({
  archiveProject: repository.archiveProject,
  completeProjectIdentityBackfill: repository.completeProjectIdentityBackfill,
  ensureProject: repository.ensureProject,
  getProject: repository.getProject,
  purgeProject: repository.purgeProject,
  purgeProjectDerivedRows: repository.purgeProjectDerivedRows,
  renameProject: repository.renameProject,
}));

import {
  evaluateResearchUrlSync,
  getResearchSession,
  retainMineruMainRequestOrigin,
  setResearchSessionAllowlist,
} from '../main/research/researchSession';
import {
  RENDER_MAX_REDIRECTS,
  RENDER_OBSERVER_SCRIPT,
  RENDER_READ_MUTATIONS_SCRIPT,
  RENDER_SCROLL_HEIGHT_SCRIPT,
  RENDER_TEXT_CONTENT_SCRIPT,
  captureRenderedPage,
  type RenderCaptureFs,
  type RenderWindow,
} from '../main/research/renderCapture';
import { SsrfBlockedError } from '../main/research/netGuard';
import { createWebFetchHandler } from '../main/ipc/toolHandlers/fetchHandlers';
import { SearchBoostPageError } from '../main/research/searchBoostPageService';
import { McpConnectionOwner, McpOwnerError, type OwnedConnection } from '../main/mcp/owner';
import {
  dbPathIn,
  makeService,
  makeTempDir,
  openBindingRuntime,
  projectMcpJson,
  rmBestEffort as rmMcpTmp,
  stdioServerEntry,
  waitForPidExit,
} from './mcpBinding/bindingFixture';
import { BrowserResearchRuntime } from '../main/research/browser/runtime';
import type { OwnedChromium } from '../main/research/browser/chromium';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  COPY_EXCLUDED_PATHS,
  deleteProject,
  duplicateProject,
  releaseProjectHandles,
} from '../main/ipc/projectLifecycle';
import { rmBestEffort } from './rmBestEffort';

// ── Shared helpers ──

function createFakeRenderFs(): RenderCaptureFs {
  return {
    ensureDir: vi.fn(),
    writeFile: vi.fn(),
    listFiles: () => [],
    mtimeMs: () => 0,
    removeFile: vi.fn(),
  };
}

function createRedirectableFakeWindow(opts: {
  onLoadURL: (
    url: string,
    emitRedirect: (target: string, isMainFrame?: boolean) => { prevented: boolean },
  ) => Promise<void>;
  text?: string;
  getURL?: () => string;
}) {
  const loadedUrls: string[] = [];
  let stopped = false;
  let destroyed = false;
  const listeners: Record<string, (...args: any[]) => void> = {};
  const emitRedirect = (target: string, isMainFrame = true) => {
    let prevented = false;
    listeners['will-redirect']?.(
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      target,
      false,
      isMainFrame,
    );
    return { prevented };
  };
  const win: RenderWindow = {
    webContents: {
      loadURL: async (targetUrl: string) => {
        loadedUrls.push(targetUrl);
        await opts.onLoadURL(targetUrl, emitRedirect);
      },
      getURL: () => opts.getURL?.() ?? loadedUrls[loadedUrls.length - 1] ?? '',
      executeJavaScript: async (code: string) => {
        if (code === RENDER_OBSERVER_SCRIPT) return 0;
        if (code === RENDER_READ_MUTATIONS_SCRIPT) return 0;
        if (code === RENDER_TEXT_CONTENT_SCRIPT) return opts.text ?? '渲染正文内容';
        if (code === RENDER_SCROLL_HEIGHT_SCRIPT) return 800;
        return true;
      },
      capturePage: async () => ({ toPNG: () => Buffer.from('png') }),
      stop: () => {
        stopped = true;
      },
      setWindowOpenHandler: () => {},
      session: {
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        on: () => {},
        removeListener: () => {},
      },
      on: ((event: string, listener: (...args: any[]) => void) => {
        listeners[event] = listener;
      }) as RenderWindow['webContents']['on'],
    },
    destroy: () => {
      destroyed = true;
    },
  };
  return {
    win,
    loadedUrls,
    listeners,
    get stopped() {
      return stopped;
    },
    get destroyed() {
      return destroyed;
    },
  };
}

function makeFakeOwnedConnection(
  overrides: {
    connectImpl?: () => Promise<void>;
    closeTransportImpl?: () => Promise<void>;
    closeClientImpl?: () => Promise<void>;
    childPid?: number;
  } = {},
) {
  const closeTransport = vi.fn(overrides.closeTransportImpl ?? (async () => undefined));
  const closeClient = vi.fn(overrides.closeClientImpl ?? (async () => undefined));
  const clientConnect = vi.fn(overrides.connectImpl ?? (async () => undefined));
  let onClosedHook: (() => void) | undefined;
  const conn: OwnedConnection = {
    client: {
      connect: clientConnect,
      close: closeClient,
      getProtocolEra: () => 'legacy',
      getServerVersion: () => ({ name: 'fake', version: '1.0' }),
    } as unknown as Client,
    transport: {} as Transport,
    closeTransport,
    ...(overrides.childPid !== undefined ? { childPid: overrides.childPid } : {}),
    onClosed: (hook) => {
      onClosedHook = hook;
    },
  };
  return {
    conn,
    clientConnect,
    closeTransport,
    closeClient,
    triggerClosed: () => onClosedHook?.(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ── Suite 1: [Macro P1-1] Research mainFrame & Redirect SSRF ──

describe('Round 29 [Macro P1-1]: Research mainFrame SSRF & will-redirect guard', () => {
  const PROJECT = path.join(process.cwd(), 'test-tmp-r29-ssrf');

  beforeEach(() => {
    setResearchSessionAllowlist([]);
    allowPath(PROJECT);
  });

  afterEach(() => {
    setResearchSessionAllowlist([]);
    revokePath(PROJECT);
  });

  it('researchSession onBeforeRequest blocks non-http(s) schemes and malformed URLs on mainFrame while permitting http/https and about:blank', () => {
    getResearchSession();
    expect(capturedBeforeRequest.listener).toBeTypeOf('function');

    const check = (
      url: string,
      resourceType: Electron.OnBeforeRequestListenerDetails['resourceType'] = 'mainFrame',
      extra: Record<string, unknown> = {},
    ): boolean => {
      let cancelled = false;
      capturedBeforeRequest.listener!({ url, resourceType, ...extra }, (res) => {
        cancelled = res.cancel === true;
      });
      return cancelled;
    };

    const blockedMainFrameUrls = [
      'file:///etc/passwd',
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'ftp://example.com/file',
      'closure-file:///C:/secret.png',
    ];
    for (const url of blockedMainFrameUrls) {
      expect(check(url, 'mainFrame'), `expected mainFrame ${url} to be cancelled`).toBe(true);
    }

    // Legitimate http/https (public, loopback, LAN) and controlled about:blank pass
    expect(check('https://example.com/article', 'mainFrame')).toBe(false);
    expect(check('http://93.184.216.34/page', 'mainFrame')).toBe(false);
    expect(check('http://127.0.0.1:8080/api', 'mainFrame')).toBe(false);
    expect(check('about:blank', 'mainFrame')).toBe(false);

    // Subresources allow data:/blob: while still blocking file:/javascript:/ftp:
    expect(check('data:image/png;base64,AA==', 'image')).toBe(false);
    expect(check('blob:https://example.com/123', 'xhr')).toBe(false);
    expect(check('file:///etc/passwd', 'xhr')).toBe(true);
    expect(check('javascript:alert(1)', 'script')).toBe(true);

    // MinerU lease API retains its validation contract
    const release = retainMineruMainRequestOrigin('http://127.0.0.1:49769', () => undefined);
    release();

    // Direct sync helper check
    expect(evaluateResearchUrlSync('file:///etc/passwd', { isMainFrame: true }).allowed).toBe(
      false,
    );
    expect(evaluateResearchUrlSync('not-a-valid-url', { isMainFrame: true }).allowed).toBe(false);
  });

  it('renderCapture synchronously blocks 302 -> file:// / javascript: / ftp:// before sending any HTTP request', async () => {
    for (const { target, expectedReason } of [
      { target: 'file:///etc/passwd', expectedReason: 'scheme' as const },
      { target: 'javascript:alert(1)', expectedReason: 'scheme' as const },
      { target: 'ftp://example.com/file', expectedReason: 'scheme' as const },
    ]) {
      let preventedOnRedirect = false;
      const fake = createRedirectableFakeWindow({
        onLoadURL: async (url, emitRedirect) => {
          if (url === 'https://public.example/start') {
            preventedOnRedirect = emitRedirect(target, true).prevented;
            throw new Error('ERR_ABORTED (-3)');
          }
        },
      });

      const outcome = await captureRenderedPage(
        'https://public.example/start',
        { projectDir: PROJECT, captureImages: false },
        {
          createWindow: () => fake.win,
          sleep: (ms) => (ms >= 8_000 ? new Promise(() => {}) : Promise.resolve()),
          fs: createFakeRenderFs(),
          guard: async () => undefined,
        },
      );

      expect(preventedOnRedirect).toBe(true);
      expect(fake.loadedUrls).toEqual(['https://public.example/start']); // NEVER issued loadURL to private/file target
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.blocked).toBe(true);
        expect(outcome.blockReason).toBe(expectedReason);
        expect(outcome.error).toContain('拦截');
      }
      expect(fake.destroyed).toBe(true);
    }
  });

  it('renderCapture blocks DNS-to-private & double-hop (public -> private-dns -> public) redirects before connecting to hop 1', async () => {
    const guardedUrls: string[] = [];
    let hop1Prevented = false;
    const fake = createRedirectableFakeWindow({
      onLoadURL: async (url, emitRedirect) => {
        if (url === 'https://attacker.example/start') {
          // Hop 1 is a hostname whose DNS resolves to 127.0.0.1 (would bounce back to https://public.example/ok if contacted)
          hop1Prevented = emitRedirect(
            'https://private-dns-hop.attacker.example/hit',
            true,
          ).prevented;
          throw new Error('ERR_ABORTED (-3)');
        }
      },
    });

    const outcome = await captureRenderedPage(
      'https://attacker.example/start',
      { projectDir: PROJECT, captureImages: false },
      {
        createWindow: () => fake.win,
        sleep: (ms) => (ms >= 8_000 ? new Promise(() => {}) : Promise.resolve()),
        fs: createFakeRenderFs(),
        guard: async (candidate) => {
          guardedUrls.push(candidate);
          if (candidate.includes('private-dns-hop')) {
            throw new SsrfBlockedError(
              candidate,
              'private-ip',
              `域名解析到私网地址 127.0.0.1，已拦截：${candidate}`,
            );
          }
        },
      },
    );

    expect(hop1Prevented).toBe(true);
    expect(guardedUrls).toEqual([
      'https://attacker.example/start',
      'https://private-dns-hop.attacker.example/hit',
    ]);
    // Critical: loadURL was NEVER invoked for private-dns-hop (zero packets hit internal host!)
    expect(fake.loadedUrls).toEqual(['https://attacker.example/start']);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.blocked).toBe(true);
      expect(outcome.error).toContain('127.0.0.1');
    }
  });

  it('renderCapture allows vetted public 302 redirects, caps redirect loops, and blocks private subframe redirects', async () => {
    const guardedUrls: string[] = [];
    const fake = createRedirectableFakeWindow({
      text: '重定向后的合法公网正文',
      onLoadURL: async (url, emitRedirect) => {
        if (url === 'https://public.example/old') {
          emitRedirect('https://mirror.example.com/new', true);
          throw new Error('ERR_ABORTED (-3)');
        }
        // Subframe trying to redirect to file:// is cancelled without hijacking mainFrame
        const sub = emitRedirect('file:///etc/passwd', false);
        expect(sub.prevented).toBe(true);
      },
    });

    const outcome = await captureRenderedPage(
      'https://public.example/old',
      { projectDir: PROJECT, captureImages: false },
      {
        createWindow: () => fake.win,
        sleep: (ms) => (ms >= 8_000 ? new Promise(() => {}) : Promise.resolve()),
        fs: createFakeRenderFs(),
        guard: async (candidate) => {
          guardedUrls.push(candidate);
        },
      },
    );

    expect(outcome).toMatchObject({ ok: true, text: '重定向后的合法公网正文' });
    expect(guardedUrls).toEqual(['https://public.example/old', 'https://mirror.example.com/new']);
    expect(fake.loadedUrls).toEqual([
      'https://public.example/old',
      'https://mirror.example.com/new',
    ]);

    // Redirect loop cap
    const loopFake = createRedirectableFakeWindow({
      onLoadURL: async (url, emitRedirect) => {
        const nextNum = Number(url.split('/').pop() || '0') + 1;
        emitRedirect(`https://loop.example/${nextNum}`, true);
        throw new Error('ERR_ABORTED (-3)');
      },
    });
    const loopOutcome = await captureRenderedPage(
      'https://loop.example/0',
      { projectDir: PROJECT, captureImages: false },
      {
        createWindow: () => loopFake.win,
        sleep: (ms) => (ms >= 8_000 ? new Promise(() => {}) : Promise.resolve()),
        fs: createFakeRenderFs(),
        guard: async () => undefined,
      },
    );
    expect(loopOutcome.ok).toBe(false);
    if (!loopOutcome.ok) {
      expect(loopOutcome.blocked).toBe(true);
      expect(loopOutcome.error).toContain(String(RENDER_MAX_REDIRECTS));
    }
    expect(loopFake.loadedUrls.length).toBe(RENDER_MAX_REDIRECTS + 1);
  });

  it('fetchHandlers SPA fallback inherits renderGuard and preserves real SSRF blockReason (scheme / dns-failed)', async () => {
    const capturePageScheme = vi.fn(async (targetUrl: string, opts, deps) => {
      expect(deps?.guard).toBeTypeOf('function');
      return captureRenderedPage(targetUrl, opts, {
        createWindow: () =>
          createRedirectableFakeWindow({
            onLoadURL: async (_u, emitRedirect) => {
              emitRedirect('file:///etc/passwd', true);
              throw new Error('ERR_ABORTED (-3)');
            },
          }).win,
        sleep: (ms) => (ms >= 8_000 ? new Promise(() => {}) : Promise.resolve()),
        fs: createFakeRenderFs(),
        guard: deps?.guard,
      });
    });

    // Case 1: SPA shell fallback path preserves 'scheme' blockReason
    const handlerShell = createWebFetchHandler({
      loadConfig: () => ({ jinaFallbackEnabled: false }),
      loadDocParserConfig: () => ({}),
      guard: async () => undefined,
      readPage: async (url) => ({
        requestedUrl: url,
        finalUrl: url,
        via: 'origin' as const,
        kind: 'html' as const,
        contentType: 'text/html',
        content: 'Loading...',
        rawBody: '<div id="root"></div>',
        wordCount: 1,
        sourceTotalChars: 10,
        totalChars: 10,
        offset: 0,
        nextOffset: null,
        windowNote: null,
        truncated: false,
        focusMiss: false,
        filteredByFocus: false,
        cacheHit: false,
        compatibilityRetry: false,
        fetchedAt: new Date().toISOString(),
        tookMs: 5,
      }),
      capturePage: capturePageScheme,
    });

    const resShell = await handlerShell({
      params: { url: 'https://spa.example.com/' },
      projectDir: PROJECT,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(capturePageScheme).toHaveBeenCalledTimes(1);
    expect(resShell.metadata?.blocked).toBe(true);
    expect(resShell.metadata?.blockReason).toBe('scheme');
    expect(resShell.output).toContain('拦截');

    // Case 2: empty page fallback path preserves 'dns-failed' blockReason
    const capturePageDns = vi.fn(async (targetUrl: string, opts, deps) =>
      captureRenderedPage(targetUrl, opts, {
        createWindow: () =>
          createRedirectableFakeWindow({
            onLoadURL: async (_u, emitRedirect) => {
              emitRedirect('https://nxdomain.example.invalid/hop', true);
              throw new Error('ERR_ABORTED (-3)');
            },
          }).win,
        sleep: (ms) => (ms >= 8_000 ? new Promise(() => {}) : Promise.resolve()),
        fs: createFakeRenderFs(),
        guard: deps?.guard,
      }),
    );
    const handlerEmpty = createWebFetchHandler({
      loadConfig: () => ({ jinaFallbackEnabled: false }),
      loadDocParserConfig: () => ({}),
      guard: async (candidate) => {
        if (candidate.includes('nxdomain.example.invalid')) {
          throw new SsrfBlockedError(
            candidate,
            'dns-failed',
            `DNS 解析失败（fail-closed 拦截）：${candidate}`,
          );
        }
      },
      readPage: async () => {
        throw new SearchBoostPageError('empty', '空壳页面', false);
      },
      capturePage: capturePageDns,
    });
    const resEmpty = await handlerEmpty({
      params: { url: 'https://empty-spa.example.com/' },
      projectDir: PROJECT,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(capturePageDns).toHaveBeenCalledTimes(1);
    expect(resEmpty.metadata?.blocked).toBe(true);
    expect(resEmpty.metadata?.blockReason).toBe('dns-failed');
    expect(resEmpty.output).toContain('拦截');
  });
});

// ── Suite 2: [Macro P1-2] MCP Owner & Service Subprocess/Transport Cleanup ──

describe('Round 29 [Macro P1-2]: MCP owner & service cleanup without handle or process leaks', () => {
  const OWNER_KEY = {
    projectPath: '/tmp/proj-r29-mcp',
    trustScope: 'project',
    serverId: 'srv-a',
    configRevision: 'rev-1',
  };

  it('owner.invalidate() preserves connection handle so subsequent shutdown() closes transport & client', async () => {
    const fake = makeFakeOwnedConnection({ childPid: 4242 });
    const owner = new McpConnectionOwner(OWNER_KEY, async () => fake.conn);

    await owner.connect({ connectTimeoutMs: 5_000 });
    expect(owner.status().state).toBe('connected');

    owner.invalidate('config-changed');
    expect(owner.status().state).toBe('invalidated');
    expect(() => owner.beginDispatch()).toThrow(McpOwnerError);

    // Shutdown MUST still find and close the invalidated connection!
    await owner.shutdown({ drainTimeoutMs: 1_000 });
    expect(owner.status().state).toBe('closed');
    expect(fake.closeTransport).toHaveBeenCalledTimes(1);
    expect(fake.closeClient).toHaveBeenCalledTimes(1);
  });

  it('concurrent owner.shutdown() calls strictly wait for the first closeTransport/client.close pass to finish', async () => {
    const closeGate = deferred<void>();
    let transportFinished = false;
    const fake = makeFakeOwnedConnection({
      closeTransportImpl: async () => {
        await closeGate.promise;
        transportFinished = true;
      },
    });
    const owner = new McpConnectionOwner(OWNER_KEY, async () => fake.conn);
    await owner.connect({ connectTimeoutMs: 5_000 });

    let secondResolved = false;
    const firstShutdown = owner.shutdown({ drainTimeoutMs: 1_000 });
    const secondShutdown = owner.shutdown({ drainTimeoutMs: 1_000 }).then((res) => {
      secondResolved = true;
      return res;
    });

    await Promise.resolve();
    await Promise.resolve();
    // Second shutdown MUST NOT resolve prematurely while first pass is still closing transport
    expect(transportFinished).toBe(false);
    expect(secondResolved).toBe(false);

    closeGate.resolve();
    const [r1, r2] = await Promise.all([firstShutdown, secondShutdown]);
    expect(transportFinished).toBe(true);
    expect(secondResolved).toBe(true);
    expect(r1).toEqual(r2);
    expect(fake.closeTransport).toHaveBeenCalledTimes(1);
    expect(fake.closeClient).toHaveBeenCalledTimes(1);
  });

  it('owner.connect() closes spawned connection immediately on handshake timeout/failure', async () => {
    const fake = makeFakeOwnedConnection({
      connectImpl: () =>
        new Promise<void>(() => {
          /* hangs until timeout */
        }),
    });
    const owner = new McpConnectionOwner(OWNER_KEY, async () => fake.conn);

    await expect(owner.connect({ connectTimeoutMs: 40 })).rejects.toMatchObject({
      name: 'McpOwnerError',
      reason: 'connect-failed',
    });
    expect(fake.closeTransport).toHaveBeenCalledTimes(1);
    expect(fake.closeClient).toHaveBeenCalledTimes(1);
    expect(owner.status().state).toBe('idle');
  });

  it('owner.invalidate() / shutdown() during in-flight connect closes late connection and never resurrects connected or overwrites terminal state to idle', async () => {
    // Subcase A: shutdown() during connectFactory()
    const factoryGate = deferred<OwnedConnection>();
    const fakeA = makeFakeOwnedConnection();
    const ownerA = new McpConnectionOwner(OWNER_KEY, () => factoryGate.promise);

    const connectingA = ownerA.connect({ connectTimeoutMs: 5_000 });
    await ownerA.shutdown({ drainTimeoutMs: 500 });
    expect(ownerA.status().state).toBe('closed');

    factoryGate.resolve(fakeA.conn);
    await expect(connectingA).rejects.toMatchObject({ name: 'McpOwnerError', reason: 'closed' });
    expect(ownerA.status().state).toBe('closed'); // NEVER overwritten back to 'idle' or 'connected'
    expect(fakeA.clientConnect).not.toHaveBeenCalled();
    expect(fakeA.closeTransport).toHaveBeenCalledTimes(1);
    expect(fakeA.closeClient).toHaveBeenCalledTimes(1);

    // Subcase B: invalidate() while client.connect() is in-flight
    const handshakeGate = deferred<void>();
    const fakeB = makeFakeOwnedConnection({ connectImpl: () => handshakeGate.promise });
    const ownerB = new McpConnectionOwner(OWNER_KEY, async () => fakeB.conn);

    const connectingB = ownerB.connect({ connectTimeoutMs: 5_000 });
    await Promise.resolve();
    await Promise.resolve();
    ownerB.invalidate('config-removed');
    expect(ownerB.status().state).toBe('invalidated');

    handshakeGate.resolve();
    await expect(connectingB).rejects.toMatchObject({
      name: 'McpOwnerError',
      reason: 'invalidated',
    });
    expect(ownerB.status().state).toBe('invalidated'); // NEVER resurrected to 'connected' or reset to 'idle'
    expect(fakeB.closeTransport).toHaveBeenCalledTimes(1);
    expect(fakeB.closeClient).toHaveBeenCalledTimes(1);

    // Subcase C: shutdown() while client.connect() is hanging immediately closes transport and keeps 'closed'
    const hangGate = deferred<void>();
    const fakeC = makeFakeOwnedConnection({
      connectImpl: () => hangGate.promise,
      closeTransportImpl: async () => {
        hangGate.reject(new Error('transport closed'));
      },
    });
    const ownerC = new McpConnectionOwner(OWNER_KEY, async () => fakeC.conn);
    const connectingC = ownerC.connect({ connectTimeoutMs: 5_000 });
    await Promise.resolve();
    await Promise.resolve();

    await ownerC.shutdown({ drainTimeoutMs: 500 });
    await expect(connectingC).rejects.toThrow();
    expect(ownerC.status().state).toBe('closed');
    expect(fakeC.closeTransport).toHaveBeenCalledTimes(1);
    expect(fakeC.closeClient).toHaveBeenCalledTimes(1);
  });

  it(
    'McpProjectService.loadConfig() hot-reload shuts down & reaps real stdio child processes on removal and config change',
    async () => {
      const root = makeTempDir('r29-mcp-reload-');
      const projectDir = path.join(root, 'project');
      const runtime = await openBindingRuntime({ dbPath: dbPathIn(root), projectPath: projectDir });
      const { service } = makeService({
        runtime,
        projectPath: projectDir,
        credentialRootDir: path.join(root, 'creds'),
      });
      try {
        const marker1 = `r29-reload-v1-${Date.now()}`;
        const marker2 = `r29-reload-v2-${Date.now()}`;
        service.loadConfig(
          projectMcpJson({
            alpha: stdioServerEntry({ role: 'echo', marker: marker1, processMarker: true }),
            beta: stdioServerEntry({
              role: 'echo',
              marker: `${marker1}-beta`,
              processMarker: true,
            }),
          }),
        );

        const alphaConn1 = await service.connectServer('alpha');
        const betaConn = await service.connectServer('beta');
        const alphaPid1 = alphaConn1.status.childPid!;
        const betaPid = betaConn.status.childPid!;
        expect(typeof alphaPid1).toBe('number');
        expect(typeof betaPid).toBe('number');

        // Hot-reload: modify alpha (configRevision changes) and remove beta completely
        service.loadConfig(
          projectMcpJson({
            alpha: stdioServerEntry({ role: 'echo', marker: marker2, processMarker: true }),
          }),
        );

        // Both old stdio child processes MUST be shut down and exit cleanly without needing service.close()!
        expect(await waitForPidExit(alphaPid1, 10_000)).toBe(true);
        expect(await waitForPidExit(betaPid, 10_000)).toBe(true);

        // Reconnecting alpha starts a fresh process, and close() reaps it cleanly
        const alphaConn2 = await service.connectServer('alpha');
        const alphaPid2 = alphaConn2.status.childPid!;
        expect(alphaPid2).not.toBe(alphaPid1);

        // Remove alpha right before close() to verify close() awaits retiring cleanups
        service.loadConfig(projectMcpJson({}));
        await service.close();
        expect(await waitForPidExit(alphaPid2, 10_000)).toBe(true);
      } finally {
        try {
          await service.close();
        } catch {
          /* ignore */
        }
        try {
          await runtime.close();
        } catch {
          /* ignore */
        }
        rmMcpTmp(root);
      }
    },
    process.env.CI ? 180_000 : 60_000,
  );
});

// ── Suite 3: [Macro P2-1] projectLifecycle COPY_EXCLUDED_PATHS & BrowserResearch Drain ──

describe('Round 29 [Macro P2-1]: projectLifecycle excludes browser/media runtime dirs and awaits browser research teardown', () => {
  const TEST_ROOT = path.join(process.cwd(), 'test-tmp-r29-lifecycle');
  const SOURCE_PATH = path.join(TEST_ROOT, 'Source');
  const OTHER_PATH = path.join(TEST_ROOT, 'Other');

  function projectRecord(projectPath: string, overrides: Record<string, unknown> = {}) {
    return {
      projectId: '00001',
      name: path.basename(projectPath),
      type: 'novel' as const,
      localFingerprint: projectPath,
      path: projectPath,
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
      identityBackfillPending: false,
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    rmBestEffort(TEST_ROOT);
    mkdirSync(TEST_ROOT, { recursive: true });
    allowPath(TEST_ROOT);
  });

  afterEach(() => {
    revokePath(TEST_ROOT);
    rmBestEffort(TEST_ROOT);
  });

  it('duplicateProject excludes .orison/browser-research, .orison/research-media, .closure/browser-research, and .closure/research-media', async () => {
    expect(COPY_EXCLUDED_PATHS).toEqual(
      expect.arrayContaining([
        '.orison/browser-research',
        '.orison/research-media',
        '.closure/browser-research',
        '.closure/research-media',
      ]),
    );

    const doc = createEmptyProjectDocument('Source', 'novel') as any;
    doc.meta.id = 'src-r29-id';
    doc.meta.project_id = '00001';
    saveProject(SOURCE_PATH, doc);
    mkdirSync(path.join(SOURCE_PATH, 'chapters'), { recursive: true });
    writeFileSync(path.join(SOURCE_PATH, 'chapters', 'ch1.md'), '# Chapter 1', 'utf8');

    const closureExcludedFixtures = [
      ['.closure', 'browser-research', 'sess-2', 'session.json'],
      ['.closure', 'browser-research', 'sess-2', 'profile', 'Preferences'],
      ['.closure', 'research-media', 'render-2.png'],
    ] as const;
    for (const segments of closureExcludedFixtures) {
      const fullPath = path.join(SOURCE_PATH, ...segments);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, JSON.stringify({ projectId: '00001' }), 'utf8');
    }

    repository.getProject.mockImplementation((p: string) =>
      p === SOURCE_PATH ? projectRecord(SOURCE_PATH) : undefined,
    );
    repository.ensureProject.mockImplementation((input: any) =>
      projectRecord(input.path, {
        projectId: '00002',
        name: input.name,
      }),
    );

    const result = await duplicateProject(SOURCE_PATH, 'Clean R29 Copy');
    const targetPath = path.join(TEST_ROOT, 'Clean R29 Copy');

    expect(result).toMatchObject({ ok: true, project: { projectId: '00002' } });
    expect(existsSync(path.join(targetPath, 'chapters', 'ch1.md'))).toBe(true);
    expect(existsSync(path.join(targetPath, '.closure', 'browser-research'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'research-media'))).toBe(false);

    // Also verify a legacy .orison-only project does not carry .orison/browser-research or .orison/research-media into the copy
    const legacySource = path.join(TEST_ROOT, 'LegacySource');
    const legacyDoc = createEmptyProjectDocument('LegacySource', 'novel') as any;
    legacyDoc.meta.id = 'src-r29-legacy';
    legacyDoc.meta.project_id = '00003';
    saveProject(legacySource, legacyDoc);
    // Replace .closure (created if any) with .orison-only runtime fixtures
    rmBestEffort(path.join(legacySource, '.closure'));
    for (const segments of [
      ['.orison', 'browser-research', 'sess-1', 'session.json'],
      ['.orison', 'browser-research', 'sess-1', 'profile', 'Preferences'],
      ['.orison', 'research-media', 'render-1.png'],
    ] as const) {
      const fullPath = path.join(legacySource, ...segments);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, JSON.stringify({ projectId: '00003' }), 'utf8');
    }
    repository.getProject.mockImplementation((p: string) =>
      p === legacySource ? projectRecord(legacySource, { projectId: '00003' }) : undefined,
    );
    repository.ensureProject.mockImplementation((input: any) =>
      projectRecord(input.path, {
        projectId: '00004',
        name: input.name,
      }),
    );
    const legacyResult = await duplicateProject(legacySource, 'Legacy Clean Copy');
    const legacyTarget = path.join(TEST_ROOT, 'Legacy Clean Copy');
    expect(legacyResult).toMatchObject({ ok: true, project: { projectId: '00004' } });
    expect(existsSync(path.join(legacyTarget, '.orison', 'browser-research'))).toBe(false);
    expect(existsSync(path.join(legacyTarget, '.orison', 'research-media'))).toBe(false);
    expect(existsSync(path.join(legacyTarget, '.closure', 'browser-research'))).toBe(false);
    expect(existsSync(path.join(legacyTarget, '.closure', 'research-media'))).toBe(false);
  });

  it('releaseProjectHandles and deleteProject explicitly wait for active BrowserResearchRuntime sessions to close and remove profileDir', async () => {
    const doc = createEmptyProjectDocument('Source', 'novel') as any;
    doc.meta.id = 'src-r29-browser';
    doc.meta.project_id = '00001';
    saveProject(SOURCE_PATH, doc);
    mkdirSync(OTHER_PATH, { recursive: true });

    repository.getProject.mockImplementation((p: string) =>
      p.toLowerCase() === SOURCE_PATH.toLowerCase() ? projectRecord(SOURCE_PATH) : undefined,
    );
    repository.archiveProject.mockReturnValue(true);

    let sourceDriverClosed = false;
    let otherDriverClosed = false;
    let sourceProfileDir = '';
    const sourceLaunchStarted = deferred<void>();
    const otherLaunchStarted = deferred<void>();

    const runtime = new BrowserResearchRuntime({
      registerSnapshot: vi.fn(),
      failSnapshot: vi.fn(),
      launch: async (launchOpts): Promise<OwnedChromium> => {
        const isSource = launchOpts.profileDir.toLowerCase().startsWith(SOURCE_PATH.toLowerCase());
        if (isSource) {
          sourceProfileDir = launchOpts.profileDir;
          writeFileSync(path.join(launchOpts.profileDir, 'lockfile'), 'held', 'utf8');
          sourceLaunchStarted.resolve();
        } else {
          otherLaunchStarted.resolve();
        }
        // Keep launch pending until aborted, then return a driver whose close() takes 80ms
        await new Promise<void>((resolve) => {
          if (launchOpts.signal.aborted) {
            resolve();
            return;
          }
          launchOpts.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          browser: { on: vi.fn() } as unknown as OwnedChromium['browser'],
          context: {} as unknown as OwnedChromium['context'],
          createPage: vi.fn(),
          capture: vi.fn(),
          show: vi.fn(),
          hide: vi.fn(),
          close: async () => {
            await new Promise((r) => setTimeout(r, 80));
            if (isSource) sourceDriverClosed = true;
            else otherDriverClosed = true;
          },
        };
      },
    });

    const sourceStart = runtime
      .start(
        { projectId: '00001', projectDir: SOURCE_PATH, parentId: 'p-src' },
        { url: 'https://example.com' },
        new AbortController().signal,
      )
      .catch(() => undefined);
    const otherStart = runtime
      .start(
        { projectId: '00009', projectDir: OTHER_PATH, parentId: 'p-other' },
        { url: 'https://example.com' },
        new AbortController().signal,
      )
      .catch(() => undefined);

    await Promise.all([sourceLaunchStarted.promise, otherLaunchStarted.promise]);
    expect(existsSync(sourceProfileDir)).toBe(true);

    try {
      // releaseProjectHandles MUST await sourceDriverClosed & profileDir deletion before resolving
      await releaseProjectHandles(SOURCE_PATH, 'delete');
      expect(sourceDriverClosed).toBe(true);
      expect(existsSync(sourceProfileDir)).toBe(false);
      // Other project's browser session MUST NOT be disturbed
      expect(otherDriverClosed).toBe(false);

      // Verify deleteProject invokes closeProjectSessions BEFORE trashItem runs
      rmBestEffort(path.join(SOURCE_PATH, '.orison'));
      const order: string[] = [];
      const closeSpy = vi.spyOn(runtime, 'closeProjectSessions').mockImplementation(async () => {
        order.push('closeProjectSessions');
      });
      const trashRoot = path.join(TEST_ROOT, '.trash-bin');
      mkdirSync(trashRoot, { recursive: true });
      const res = await deleteProject(SOURCE_PATH, async (targetPath) => {
        order.push('trashItem');
        await renameFs(targetPath, path.join(trashRoot, path.basename(targetPath)));
      });
      closeSpy.mockRestore();
      expect(res).toEqual({ ok: true });
      expect(order[0]).toBe('closeProjectSessions');
      expect(order).toContain('trashItem');
      expect(existsSync(SOURCE_PATH)).toBe(false);
      expect(existsSync(path.join(trashRoot, 'Source'))).toBe(true);
    } finally {
      await runtime.closeAll();
      await Promise.allSettled([sourceStart, otherStart]);
    }
  });
});
