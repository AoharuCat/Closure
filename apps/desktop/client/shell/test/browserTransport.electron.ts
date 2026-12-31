import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { appendFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { app, session, net } from 'electron';
import { registerHostElectronNetApis } from '@closure/shell-core/core/hostNetPort';
import { getResearchSession, setResearchSessionAllowlist } from '../main/research/researchSession';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';
import { netFetch, readBodyWithCap } from '@closure/media-research/research/netFetch';

const trace = (stage: string) => {
  if (!process.env.CLOSURE_TRANSPORT_TRACE) return;
  try {
    appendFileSync(process.env.CLOSURE_TRANSPORT_TRACE, `${stage}\n`, 'utf8');
  } catch {
    // Best-effort diagnostics only.
  }
};
trace('entry');
process.on('uncaughtException', (error) => {
  trace(`uncaughtException:${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
  app.exit(1);
});
process.on('unhandledRejection', (error) => {
  trace(`unhandledRejection:${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
  app.exit(1);
});

const [profile, reportPath] = process.argv.slice(2);
if (process.platform !== 'win32') app.disableHardwareAcceleration();
app.setPath('userData', profile);
app.setPath('sessionData', profile);
trace('paths-set');
const checks: string[] = [],
  wires: { url: string; cookie?: string; body: string; internalToken?: string | string[] }[] = [];
const redirectMetadata: unknown[] = [];
const binary = Buffer.from([137, 80, 78, 71, 0, 255, 13, 10, 128]);
let closedStall = false,
  releaseStall!: () => void;
const stallClosed = new Promise<void>((resolve) => {
  releaseStall = resolve;
});
const races: { response: ServerResponse; lane: string }[] = [];
let lateResponse: ServerResponse | undefined, releaseLate!: () => void;
const lateStarted = new Promise<void>((resolve) => {
  releaseLate = resolve;
});
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  wires.push({
    url: request.url!,
    cookie: request.headers.cookie,
    body: Buffer.concat(chunks).toString(),
    internalToken: request.headers['x-closure-research-hop'],
  });
  if (request.url === '/redirect') {
    response.writeHead(302, {
      location: '/binary',
      'set-cookie': ['first=one; Path=/', 'second=two; Path=/'],
    });
    response.end();
  } else if (request.url === '/private') {
    response.writeHead(302, { location: 'ftp://127.0.0.2/private' });
    response.end();
  } else if (request.url === '/stalled') {
    // Exceed Chromium's MIME sniff prefix, so this is truly a stalled BODY
    // after response headers, rather than a native header/sniff wait.
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff',
    });
    response.write(Buffer.alloc(1024, 1));
    response.on('close', () => {
      closedStall = true;
      releaseStall();
    });
  } else if (request.url === '/race') {
    races.push({ response, lane: /owned-browser=([^;]+)/.exec(request.headers.cookie ?? '')![1] });
    if (races.length === 2)
      for (const item of [...races].reverse()) {
        item.response.writeHead(302, {
          location: '/binary',
          'set-cookie': [`lane=${item.lane}; Path=/`],
        });
        item.response.end();
      }
  } else if (request.url === '/late' && !lateResponse) {
    lateResponse = response;
    releaseLate();
  } else if (request.url === '/late') {
    response.writeHead(302, { location: '/binary', 'set-cookie': ['fresh=only; Path=/'] });
    response.end();
  } else if (request.url === '/gzip') {
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-encoding': 'gzip',
    });
    response.end(gzipSync(binary));
  } else {
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'set-cookie': ['returned=a', 'returned2=b'],
    });
    response.end(binary);
  }
});

async function run() {
  let failure: string | undefined;
  try {
    await app.whenReady();
    trace('ready');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const research = getResearchSession();
    await research.setProxy({ mode: 'direct' });
    const nativeRequest = net.request.bind(net);
    net.request = (options) => {
      const request = nativeRequest(options);
      request.on('redirect', (status, method, target, headers) =>
        redirectMetadata.push({ status, method, target, headers }),
      );
      return request;
    };
    registerHostElectronNetApis({ app, session, net } as never);
    research.webRequest.onHeadersReceived((details, callback) => {
      if (details.url.endsWith('/redirect'))
        redirectMetadata.push({ entrance: details.responseHeaders });
      callback({});
    });
    setResearchSessionAllowlist([`127.0.0.1:${address.port}`]);
    const guard = (url: string) => assertPublicHttpUrl(url, [`127.0.0.1:${address.port}`]);
    const hop = (url: string, signal?: AbortSignal, init: RequestInit = {}) =>
      netFetch(
        url,
        {
          ...init,
          credentials: 'omit',
          headers: { cookie: 'owned-browser=only', ...init.headers },
        },
        { singleHop: true, strictRedirect: true, guard, signal, timeoutMs: 3000 },
      );
    await research.cookies.set({ url: origin, name: 'research-jar', value: 'private' });
    await session.defaultSession.cookies.set({ url: origin, name: 'daily-jar', value: 'private' });
    // Document the real Electron incompatibility rather than a mocked fetch.
    await assert.rejects(
      research.fetch(origin + '/redirect', { redirect: 'manual', credentials: 'omit' }),
      /Redirect was cancelled/,
    );
    checks.push('native Session.fetch manual incompatibility reproduced');
    wires.length = 0;
    const first = await hop(origin + '/redirect');
    assert.equal(first.status, 302);
    assert.equal(first.headers.get('location'), '/binary');
    assert.deepEqual(first.headers.getSetCookie(), ['first=one; Path=/', 'second=two; Path=/']);
    assert.equal(wires.length, 1);
    assert.equal(wires[0].url, '/redirect');
    checks.push('actual single first hop: 302, Location, two Set-Cookie, no follow');
    const second = await hop(new URL(first.headers.get('location')!, origin).href);
    assert.deepEqual(await readBodyWithCap(second, 100), binary);
    assert.deepEqual(second.headers.getSetCookie(), ['returned=a', 'returned2=b']);
    assert(wires.every((wire) => wire.cookie === 'owned-browser=only'));
    assert.deepEqual(
      (await research.cookies.get({ url: origin })).map((cookie) => cookie.name),
      ['research-jar'],
    );
    assert.deepEqual(
      (await session.defaultSession.cookies.get({ url: origin })).map((cookie) => cookie.name),
      ['daily-jar'],
    );
    checks.push(
      'same research Session: exact binary; explicit browser cookie; neither jar leaked or mutated',
    );
    const posted = await hop(origin + '/post', undefined, {
      method: 'POST',
      body: new Uint8Array([65, 0, 66]),
    });
    await readBodyWithCap(posted, 100);
    assert.equal(wires.at(-1)!.body, 'A\0B');
    checks.push('explicit request body preserved');
    const compressed = await hop(origin + '/gzip');
    assert.deepEqual(await readBodyWithCap(compressed, 100), binary);
    checks.push('Chromium gzip decoding retains exact binary');
    const concurrent = await Promise.all(
      ['left', 'right'].map((lane) =>
        hop(origin + '/race', undefined, { headers: { cookie: 'owned-browser=' + lane } }),
      ),
    );
    assert.deepEqual(
      concurrent.map((response) => response.headers.getSetCookie()),
      [['lane=left; Path=/'], ['lane=right; Path=/']],
    );
    assert.equal(wires.filter((wire) => wire.url === '/race').length, 2);
    checks.push('simultaneous identical URL requests never exchange redirect cookies');
    const before = wires.length;
    const privateHop = await hop(origin + '/private');
    assert.equal(wires.length, before + 1);
    await assert.rejects(
      hop(privateHop.headers.get('location')!),
      /非 http\/https|scheme|SSRF|私网|private|受限|内网/i,
    );
    assert.equal(wires.length, before + 1);
    checks.push('private next hop rejected before transport');
    const controller = new AbortController();
    const stalled = await hop(origin + '/stalled', controller.signal);
    const reading = readBodyWithCap(stalled, 4096, undefined, controller.signal);
    const rejected = assert.rejects(reading, (error: any) => error.reason === 'abort');
    controller.abort();
    await rejected;
    await Promise.race([
      stallClosed,
      new Promise((_, reject) =>
        setTimeout(() => reject(Error('native stalled socket not closed')), 2000),
      ),
    ]);
    assert(closedStall);
    checks.push('parent abort after headers closes the actual stalled socket');
    const early = new AbortController();
    let lateDelivered = false;
    const cancelled = hop(origin + '/late', early.signal).then((response) => {
      lateDelivered = true;
      return response;
    });
    const refused = assert.rejects(cancelled, (error: any) => error.reason === 'abort');
    await lateStarted;
    early.abort();
    await refused;
    lateResponse!.writeHead(302, {
      location: '/binary',
      'set-cookie': ['cancelled=never; Path=/'],
    });
    lateResponse!.end();
    const fresh = await hop(origin + '/late');
    assert.deepEqual(fresh.headers.getSetCookie(), ['fresh=only; Path=/']);
    assert.equal(lateDelivered, false);
    checks.push('cancelled header capture cannot deliver or contaminate a later identical URL');
    const capped = await hop(origin + '/binary');
    await assert.rejects(
      readBodyWithCap(capped, 2),
      (error: any) => error.reason === 'body-too-large',
    );
    checks.push('real stream byte cap');
    assert(wires.every((wire) => wire.internalToken === undefined));
    assert.deepEqual(
      (await research.cookies.get({ url: origin })).map((cookie) => cookie.name),
      ['research-jar'],
    );
    checks.push(
      'internal correlation token absent on every wire request; redirect cookies never persisted',
    );
  } catch (error) {
    failure = error instanceof Error ? error.stack : String(error);
  } finally {
    setResearchSessionAllowlist([]);
    await getResearchSession().closeAllConnections();
    server.closeAllConnections();
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    writeFileSync(
      reportPath,
      JSON.stringify(
        { passed: !failure, checks, wires, failure, redirectMetadata, versions: process.versions },
        null,
        2,
      ),
    );
    // Normal successful App shutdown must run before-quit/will-quit teardown;
    // app.exit bypasses that lifecycle and is only the failure exit here.
    if (failure) app.exit(1);
    else app.quit();
  }
}
void run().catch((error) => {
  console.error(error);
  app.exit(1);
});
