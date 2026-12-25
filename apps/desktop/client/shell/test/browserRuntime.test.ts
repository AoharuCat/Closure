import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  BrowserObservationResult,
  BrowserOwner,
  BrowserTarget,
} from '@closure/shared-contracts/contracts/browser-research';
const { fetch } = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('electron', async () => {
  const { requestFromFetch, singleHopWebRequest } = await import('./browserTransportFixture');
  return {
    net: { request: requestFromFetch(fetch) },
    session: {
      fromPartition: () => ({
        fetch,
        webRequest: { onBeforeRequest: vi.fn(), ...singleHopWebRequest },
      }),
    },
  };
});
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
import { BrowserResearchRuntime } from '@closure/media-research/research/browser/runtime';
import { launchOwnedChromium } from '@closure/media-research/research/browser/chromium';
import type { OwnedChromium } from '@closure/media-research/research/browser/chromium';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const html = `<!doctype html><meta charset="utf-8"><style>
body{font:22px sans-serif;background:#162b38;color:#cceedd;margin:20px}button,input{font:inherit}
#hint{display:none}#hover:hover+#hint{display:block}#scroll{height:120px;width:350px;overflow:auto;background:#354b64}
</style><h1>Original styled research page</h1><button id="hover">Hover</button><p id="hint">Hover detail</p>
<button id="reveal" onclick="document.querySelector('#detail').hidden=false;window.counter=(window.counter||0)+1">Reveal</button>
<p id="detail" hidden>Revealed attachment</p><button ondblclick="this.textContent='Double done'">Double</button>
<input aria-label="Search text" oninput="document.querySelector('#typed').textContent=this.value"><span id="typed"></span>
<div id="scroll" tabindex="0" role="region" aria-label="Local scroll"><div style="height:800px">Container content</div></div>
<iframe title="Child" src="https://separate.example.net/frame" width="700" height="180"></iframe>
<a href="https://fixture.example/next" target="_blank">New branch</a>
<canvas width="100" height="40" onclick="document.querySelector('#typed').textContent='Canvas selected'"></canvas>
<script>const paint=document.querySelector('canvas').getContext('2d');paint.fillStyle='#ef8855';paint.fillRect(0,0,100,40);</script>
<div style="height:1500px">Long page original layout</div>`;
let owner: BrowserOwner, runtime: BrowserResearchRuntime;
const parents: AbortController[] = [];
const binaryPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aUkcAAAAASUVORK5CYII=',
  'base64',
);
beforeEach(async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'closure-browser-runtime-'));
  allowPath(directory);
  owner = { projectId: 'proj1', parentId: 'dialogue1', projectDir: directory };
  fetch.mockReset().mockImplementation(async (raw: string) => {
    const url = new URL(raw);
    if (url.pathname === '/start')
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (url.pathname === '/frame')
      return new Response(
        '<style>body{background:#fed;color:#123}</style><button onclick="fetch(\'/frame-resource\').then(r=>r.text()).then(t=>this.textContent=t)">Frame button</button>',
        { headers: { 'content-type': 'text/html' } },
      );
    if (url.pathname === '/frame-resource')
      return new Response('Frame done', { headers: { 'content-type': 'text/plain' } });
    if (url.pathname === '/resources')
      return new Response(
        '<!doctype html><link rel="stylesheet" href="/style.css"><script defer src="/state.js"></script><h1 id="loaded">Loading</h1><img src="/pixel.png" alt="Original PNG">',
        { headers: { 'content-type': 'text/html' } },
      );
    if (url.pathname === '/style.css')
      return new Response('body{background:rgb(16,48,80);color:white;font:24px Georgia}', {
        headers: { 'content-type': 'text/css' },
      });
    if (url.pathname === '/state.js')
      return new Response(
        'document.querySelector("#loaded").textContent="CDP external script loaded";',
        { headers: { 'content-type': 'application/javascript' } },
      );
    if (url.pathname === '/pixel.png')
      return new Response(new Uint8Array(binaryPng), { headers: { 'content-type': 'image/png' } });
    if (url.pathname === '/challenge')
      return new Response('<h1>Login required</h1><input type="password">', {
        headers: { 'content-type': 'text/html' },
      });
    if (url.pathname === '/redirect')
      return new Response(null, {
        status: 302,
        headers: {
          location: 'https://fixture.example/next',
          'set-cookie': 'redirect_cookie=one; Path=/',
        },
      });
    if (url.pathname === '/private')
      return new Response(null, { status: 302, headers: { location: 'ftp://127.0.0.1/private' } });
    return new Response('<h1>Next branch</h1><button>Next button</button>', {
      headers: { 'content-type': 'text/html' },
    });
  });
  // Registry is a test double only; production host must register real material/source rows.
  runtime = new BrowserResearchRuntime({
    registerSnapshot: async (input) => ({
      materialId: `fixture-material:${input.revisionId}`,
      sourceId: `fixture-source:${input.revisionId}`,
    }),
  });
});
afterEach(async () => {
  for (const view of runtime.list(owner)) await runtime.close(owner, view.sessionId);
  parents.splice(0).forEach((controller) => controller.abort());
  revokePath(owner.projectDir);
  await rm(owner.projectDir, { recursive: true, force: true });
}, 45000);
function parent() {
  const controller = new AbortController();
  parents.push(controller);
  return controller.signal;
}
function target(result: BrowserObservationResult, name: string): BrowserTarget {
  const element = result.snapshot.elements.find((item) => item.name === name);
  if (!element)
    throw new Error(
      `Fixture expected visible element ${name}; got ${JSON.stringify(result.snapshot.elements)}`,
    );
  return { kind: 'ref', observationId: result.snapshot.observationId, ref: element.ref };
}
async function text(result: BrowserObservationResult) {
  return readFile(path.join(owner.projectDir, result.snapshot.renderedText.path), 'utf8');
}

async function assertBackground(driver: OwnedChromium): Promise<number> {
  let desktop:
    | { foregroundPid: number; left: number; top: number; width: number; height: number }
    | undefined;
  if (process.platform === 'win32') {
    const command = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ClosureBrowserQualification { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll")] public static extern int GetSystemMetrics(int n); }'; [uint32]$browserForegroundPid=0; [void][ClosureBrowserQualification]::GetWindowThreadProcessId([ClosureBrowserQualification]::GetForegroundWindow(),[ref]$browserForegroundPid); [pscustomobject]@{foregroundPid=$browserForegroundPid;left=[ClosureBrowserQualification]::GetSystemMetrics(76);top=[ClosureBrowserQualification]::GetSystemMetrics(77);width=[ClosureBrowserQualification]::GetSystemMetrics(78);height=[ClosureBrowserQualification]::GetSystemMetrics(79)} | ConvertTo-Json -Compress`;
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 60000 },
    );
    desktop = JSON.parse(stdout) as {
      foregroundPid: number;
      left: number;
      top: number;
      width: number;
      height: number;
    };
  }
  const root = await driver.browser.newBrowserCDPSession();
  try {
    const processes = await root.send('SystemInfo.getProcessInfo');
    if (desktop) {
      expect(
        processes.processInfo.some((process) => Number(process.id) === desktop!.foregroundPid),
      ).toBe(false);
    }
    const targets = await root.send('Target.getTargets');
    const pages = targets.targetInfos.filter((target) => target.type === 'page');
    expect(pages.length).toBeGreaterThan(0);
    for (const target of pages) {
      const { bounds } = await root.send('Browser.getWindowForTarget', {
        targetId: target.targetId,
      });
      expect(bounds.windowState).toBe('normal');
      if (desktop) {
        expect(
          bounds.left! + bounds.width! <= desktop.left ||
            bounds.top! + bounds.height! <= desktop.top ||
            bounds.left! >= desktop.left + desktop.width ||
            bounds.top! >= desktop.top + desktop.height,
        ).toBe(true);
      }
    }
    return Number(processes.processInfo.find((process) => process.type === 'browser')!.id);
  } finally {
    await root.detach();
  }
}

it('real owned headed Chrome: original style, hover/click/double/type/scroll/frame/tabs/history, immutable snapshots and stop', async () => {
  let ownedDriver!: OwnedChromium;
  runtime = new BrowserResearchRuntime({
    registerSnapshot: async (input) => ({
      materialId: `fixture-material:${input.revisionId}`,
      sourceId: `fixture-source:${input.revisionId}`,
    }),
    launch: async (options) => {
      ownedDriver = await launchOwnedChromium(options);
      return ownedDriver;
    },
  });
  let result = await runtime.start(owner, { url: 'https://fixture.example/start' }, parent());
  await assertBackground(ownedDriver);
  const id = result.session.sessionId;
  // CDP screenshots can round by one pixel at Windows display scaling. Metadata
  // records the actual image, while target points are mapped back to CSS pixels.
  expect(
    Math.abs(result.snapshot.screenshots[0].width - result.snapshot.viewport.width),
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(result.snapshot.screenshots[0].height - result.snapshot.viewport.height),
  ).toBeLessThanOrEqual(1);
  const initial = result.snapshot;
  const oldTarget: BrowserTarget = {
    kind: 'accessible',
    observationId: result.snapshot.observationId,
    role: 'button',
    name: 'Hover',
  };
  result = await runtime.act(owner, id, { kind: 'hover', target: oldTarget }, parent());
  expect(await text(result)).toContain('Hover detail');
  expect(result.snapshot.screenshots[0].sha256).not.toBe(initial.screenshots[0].sha256);
  await expect(
    runtime.act(owner, id, { kind: 'click', target: oldTarget }, parent()),
  ).rejects.toThrow('stale');
  result = await runtime.act(
    owner,
    id,
    { kind: 'click', target: target(result, 'Reveal') },
    parent(),
  );
  expect(await text(result)).toContain('Revealed attachment');
  expect(result.snapshot.url).toBe(initial.url);
  expect(result.snapshot.revisionId).not.toBe(initial.revisionId);
  result = await runtime.act(
    owner,
    id,
    { kind: 'double_click', target: target(result, 'Double') },
    parent(),
  );
  expect(await text(result)).toContain('Double done');
  result = await runtime.act(
    owner,
    id,
    { kind: 'type', target: target(result, 'Search text'), text: 'visible input' },
    parent(),
  );
  expect(await text(result)).toContain('visible input');
  result = await runtime.act(
    owner,
    id,
    { kind: 'key', target: target(result, 'Search text'), key: 'ArrowLeft' },
    parent(),
  );
  result = await runtime.act(
    owner,
    id,
    { kind: 'scroll', target: target(result, 'Local scroll'), deltaX: 0, deltaY: 100 },
    parent(),
  );
  expect(
    await ownedDriver.context
      .pages()[0]
      .locator('#scroll')
      .evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(0);
  const child = result.snapshot.frames.find((frame) => frame.url.endsWith('/frame'))!;
  result = await runtime.act(owner, id, { kind: 'select_frame', frameId: child.frameId }, parent());
  result = await runtime.act(
    owner,
    id,
    { kind: 'click', target: target(result, 'Frame button') },
    parent(),
  );
  result = await runtime.act(owner, id, { kind: 'wait', ms: 200 }, parent());
  expect(await text(result)).toContain('Frame done');
  expect(
    fetch.mock.calls.some(([url]) => url === 'https://separate.example.net/frame-resource'),
  ).toBe(true);
  result = await runtime.act(
    owner,
    id,
    {
      kind: 'select_frame',
      frameId: result.snapshot.frames.find((frame) => frame.url.endsWith('/start'))!.frameId,
    },
    parent(),
  );
  const canvas = result.snapshot.elements.find((element) => element.tag === 'canvas')!;
  result = await runtime.observe(owner, id, parent(), {
    clip: { x: canvas.bounds.x, y: canvas.bounds.y, width: 100, height: 40 },
  });
  expect(result.snapshot.screenshots[0]).toMatchObject({ width: 100, height: 40 });
  result = await runtime.act(
    owner,
    id,
    {
      kind: 'click',
      target: { kind: 'point', observationId: result.snapshot.observationId, x: 10, y: 10 },
    },
    parent(),
  );
  expect(await text(result)).toContain('Canvas selected');
  result = await runtime.act(owner, id, { kind: 'scroll', deltaX: 0, deltaY: 500 }, parent());
  expect(result.snapshot.scroll.y).toBeGreaterThan(0);
  const firstPage = result.session.activePageId;
  result = await runtime.act(
    owner,
    id,
    { kind: 'new_page', url: 'https://fixture.example/next' },
    parent(),
  );
  expect(result.session.pages).toHaveLength(2);
  result = await runtime.act(owner, id, { kind: 'select_page', pageId: firstPage }, parent());
  expect(await text(result)).toContain('Revealed attachment');
  result = await runtime.act(
    owner,
    id,
    { kind: 'navigate', url: 'https://fixture.example/next' },
    parent(),
  );
  result = await runtime.act(owner, id, { kind: 'back' }, parent());
  expect(result.snapshot.url).toContain('/start');
  result = await runtime.act(owner, id, { kind: 'forward' }, parent());
  expect(result.snapshot.url).toContain('/next');
  expect((await runtime.snapshots.read(owner, initial.manifest)).revisionId).toBe(
    initial.revisionId,
  );
  await expect(runtime.observe({ ...owner, parentId: 'other' }, id, parent())).rejects.toThrow(
    'owner',
  );
  const ownedPid = await assertBackground(ownedDriver);
  const controller = new AbortController();
  const waiting = runtime.act(owner, id, { kind: 'wait', ms: 10000 }, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 80));
  controller.abort();
  await expect(waiting).rejects.toThrow();
  await runtime.stop(owner, id);
  expect(ownedDriver.browser.isConnected()).toBe(false);
  if (process.platform === 'win32') {
    const { stdout: processesAfterStop } = await promisify(execFile)(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `try { $ownedBrowserProcess=[System.Diagnostics.Process]::GetProcessById(${ownedPid}); $ownedBrowserProcess.HasExited; $ownedBrowserProcess.Dispose() } catch [System.ArgumentException] { 'True' }`,
      ],
      { windowsHide: true, timeout: 60000 },
    );
    expect(processesAfterStop.trim()).toBe('True');
  } else {
    const deadline = Date.now() + 5_000;
    let exited = false;
    while (Date.now() < deadline) {
      try {
        process.kill(ownedPid, 0);
      } catch {
        exited = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(exited).toBe(true);
  }
  expect(runtime.list(owner)[0]).toMatchObject({ state: 'paused', memoryState: 'lost' });
  const calls = fetch.mock.calls.length;
  await expect(
    runtime.act(owner, id, { kind: 'navigate', url: 'https://fixture.example/start' }, parent()),
  ).rejects.toThrow('browser-stopped-page-memory-lost');
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(await runtime.recover(owner, id)).toMatchObject({ memoryState: 'lost', state: 'paused' });
}, 180000);

it('real browser redirects carry cookies to next guarded hop and private redirect never reaches Session.fetch', async () => {
  const result = await runtime.start(owner, { url: 'https://fixture.example/redirect' }, parent());
  expect(result.snapshot.url).toBe('https://fixture.example/next');
  const next = fetch.mock.calls.find(([url]) => url === 'https://fixture.example/next')!;
  expect(new Headers(next[1].headers).get('cookie')).toContain('redirect_cookie=one');
  expect(next[1].credentials).toBe('omit');
  await expect(
    runtime.act(
      owner,
      result.session.sessionId,
      { kind: 'navigate', url: 'https://fixture.example/private' },
      parent(),
    ),
  ).rejects.toThrow();
  expect(fetch.mock.calls.some(([url]) => String(url).includes('127.0.0.1'))).toBe(false);
}, 90000);

it('real CDP resource bridge preserves external CSS/JS and complete binary PNG bytes', async () => {
  let driver!: OwnedChromium;
  runtime = new BrowserResearchRuntime({
    registerSnapshot: async (input) => ({
      materialId: `fixture-material:${input.revisionId}`,
      sourceId: `fixture-source:${input.revisionId}`,
    }),
    launch: async (options) => {
      driver = await launchOwnedChromium(options);
      return driver;
    },
  });
  const initial = await runtime.start(
    owner,
    { url: 'https://fixture.example/resources' },
    parent(),
  );
  const page = driver.context.pages()[0];
  const observed = await page.evaluate(async () => {
    const image = document.querySelector('img')!;
    await image.decode();
    const bytes = new Uint8Array(await (await fetch('/pixel.png')).arrayBuffer());
    return {
      background: getComputedStyle(document.body).backgroundColor,
      width: image.naturalWidth,
      bytes: Array.from(bytes),
    };
  });
  expect(observed.background).toBe('rgb(16, 48, 80)');
  expect(observed.width).toBe(1);
  expect(Buffer.from(observed.bytes)).toEqual(binaryPng);
  const result = await runtime.observe(owner, initial.session.sessionId, parent());
  expect(await text(result)).toContain('CDP external script loaded');
  for (const resource of ['/resources', '/style.css', '/state.js', '/pixel.png'])
    expect(fetch.mock.calls.some(([url]) => new URL(url).pathname === resource)).toBe(true);
  expect(fetch.mock.calls.every(([, init]) => init.credentials === 'omit')).toBe(true);
  expect(result.snapshot.networkIssues).toEqual([]);
}, 90000);

it('challenge pauses automatic actions; only trusted UI can expose the same process and return to a fresh observation', async () => {
  let livePage: import('playwright-core').Page;
  const show = vi.fn(),
    hide = vi.fn();
  runtime = new BrowserResearchRuntime({
    registerSnapshot: async (input) => ({
      materialId: `fixture-material:${input.revisionId}`,
      sourceId: `fixture-source:${input.revisionId}`,
    }),
    launch: async (options) => {
      const driver = await launchOwnedChromium(options);
      const create = driver.createPage.bind(driver);
      return {
        ...driver,
        createPage: async () => {
          livePage = await create();
          return livePage;
        },
        show: async (page) => {
          show(page);
        },
        hide: async (page) => {
          hide(page);
          await driver.hide(page);
        },
      };
    },
  });
  const result = await runtime.start(owner, { url: 'https://fixture.example/challenge' }, parent());
  const id = result.session.sessionId;
  expect(result.session.state).toBe('waiting_user');
  const count = fetch.mock.calls.length;
  await expect(
    runtime.act(owner, id, { kind: 'navigate', url: 'https://fixture.example/start' }, parent()),
  ).rejects.toThrow('waiting_user');
  expect(fetch).toHaveBeenCalledTimes(count);
  await expect(
    runtime.takeover(owner, id, () => {
      throw new Error('untrusted UI');
    }),
  ).rejects.toThrow('untrusted');
  // The UI activation seam is spied to keep unattended verification off the foreground.
  // Browser/page/JS memory are REAL and survive this same-session takeover and return.
  await livePage!.evaluate(() => {
    (window as unknown as { preserved: number }).preserved = 41;
  });
  await runtime.takeover(owner, id, () => undefined);
  expect(show).toHaveBeenCalledWith(livePage!);
  // Trusted human mode permits normal login/challenge HTTP requests, through
  // the SAME guarded bridge. This synthetic POST uses no account or service.
  expect(
    await livePage!.evaluate(
      async () => (await fetch('/human-login', { method: 'POST', body: 'synthetic' })).status,
    ),
  ).toBe(200);
  expect(
    fetch.mock.calls.some(
      ([url, init]) => String(url).endsWith('/human-login') && init.method === 'POST',
    ),
  ).toBe(true);
  await livePage!.evaluate(() => {
    document.querySelector('input')!.remove();
    document.body.append('User handled challenge');
  });
  const returned = await runtime.resume(owner, id, () => undefined, parent());
  expect(hide).toHaveBeenCalledWith(livePage!);
  expect(returned.session.state).toBe('running');
  expect(returned.snapshot.observationId).not.toBe(result.snapshot.observationId);
  expect(
    await livePage!.evaluate(() => (window as unknown as { preserved: number }).preserved),
  ).toBe(41);
  expect(await text(returned)).toContain('User handled challenge');
  const beforeDeniedPost = fetch.mock.calls.length;
  expect(
    await livePage!.evaluate(async () => {
      try {
        await fetch('/model-post', { method: 'POST' });
        return false;
      } catch {
        return true;
      }
    }),
  ).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(beforeDeniedPost);
  // Capability refusal is page-enforced AND native unhandled egress uses a dead proxy.
  const restricted = await livePage!.evaluate(async () => {
    let worker = false,
      socket = false;
    try {
      await navigator.serviceWorker.register('/worker.js');
    } catch {
      worker = true;
    }
    try {
      new WebSocket('wss://unqualified.example/socket');
    } catch {
      socket = true;
    }
    return { worker, socket };
  });
  expect(restricted).toEqual({ worker: true, socket: true });
  await expect(runtime.act(owner, id, { kind: 'takeover' } as never, parent())).rejects.toThrow();
  await livePage!.evaluate(() => {
    const form = document.createElement('form');
    form.action = 'https://fixture.example/unapproved-write';
    form.innerHTML = '<button type="submit">Send form</button>';
    document.body.append(form);
  });
  const withForm = await runtime.observe(owner, id, parent());
  const button = withForm.snapshot.elements.find((element) => element.name === 'Send form')!;
  const image = withForm.snapshot.screenshots[0];
  await expect(
    runtime.act(
      owner,
      id,
      {
        kind: 'click',
        target: {
          kind: 'point',
          observationId: withForm.snapshot.observationId,
          x:
            ((button.bounds.x + button.bounds.width / 2) * image.width) /
            withForm.snapshot.viewport.width,
          y:
            ((button.bounds.y + button.bounds.height / 2) * image.height) /
            withForm.snapshot.viewport.height,
        },
      },
      parent(),
    ),
  ).rejects.toThrow('Form submission');
  expect(fetch.mock.calls.some(([url]) => String(url).includes('unapproved-write'))).toBe(false);
  const submit = target(withForm, 'Send form');
  await expect(
    runtime.act(
      owner,
      id,
      { kind: 'type', target: submit, text: 'Must not click a submit button' },
      parent(),
    ),
  ).rejects.toThrow('not-editable');
  await expect(
    runtime.act(owner, id, { kind: 'key', target: submit, key: 'Space' }, parent()),
  ).rejects.toThrow('Form submission');
  expect(fetch.mock.calls.some(([url]) => String(url).includes('unapproved-write'))).toBe(false);
  const handoff = await runtime.act(
    owner,
    id,
    { kind: 'request_handoff', reason: 'User must handle this page' },
    parent(),
  );
  expect(handoff.session.state).toBe('waiting_user');
}, 90000);
