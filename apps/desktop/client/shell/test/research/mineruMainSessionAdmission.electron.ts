/** Real Electron networking proof; no MinerU worker, model, or business App. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import {
  getResearchSession,
  RESEARCH_PARTITION,
  retainMineruMainRequestOrigin,
  setResearchSessionAllowlist,
} from '../../main/research/researchSession';
import { mineruProtocolTransport } from '@closure/media-research/research/mineruProtocol';

const profile = process.argv[2],
  report = process.argv[3];
assert(profile && report && path.isAbsolute(profile) && path.isAbsolute(report));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {
  /* Close after the HTTP fixture and report settle. */
});

const checks: string[] = [];
const metadata: Array<{
  case: string;
  caller: string;
  cancel: boolean;
  webContentsId: number | null;
  hasWebContents: boolean;
  hasFrame: boolean;
  initiatorOrigin: string | null;
  resourceType: string;
  fieldPresence: Record<string, { own: boolean; type: string; isNull: boolean }>;
}> = [];
let wireRequests = 0;
let window: BrowserWindow | undefined, dispose: (() => void) | undefined;
const server = createServer((request, response) => {
  if (request.url === '/page') {
    response.setHeader('Content-Type', 'text/html');
    response.end(
      '<!doctype html><link rel="icon" href="data:,"><title>Owned sandbox network fixture</title>',
    );
  } else {
    wireRequests++;
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'no-store');
    response.end('{"fixture":true}');
  }
});

async function run(): Promise<void> {
  let passed = false,
    failure: string | undefined;
  try {
    await app.whenReady();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}`;
    const target = session.fromPartition(RESEARCH_PARTITION, { cache: false }),
      nativeFetch = target.fetch;
    const nativeRegister = target.webRequest.onBeforeRequest.bind(target.webRequest);
    type Listener = NonNullable<Parameters<typeof target.webRequest.onBeforeRequest>[0]>;
    // Wrap registration only to observe actual Chrome details and the real
    // product callback's verdict. No details are synthesized or changed.
    target.webRequest.onBeforeRequest = (
      first: Electron.WebRequestFilter | Listener | null,
      second?: Listener | null,
    ) => {
      const listener = typeof first === 'function' ? first : second;
      assert(listener);
      const traced: Listener = (details, callback) =>
        listener(details, (verdict) => {
          const url = new URL(details.url);
          if (url.pathname === '/v1/health')
            metadata.push({
              case: url.searchParams.get('case') ?? '',
              caller: url.searchParams.get('caller') ?? '',
              cancel: verdict.cancel === true,
              webContentsId: details.webContentsId ?? null,
              hasWebContents: !!details.webContents,
              hasFrame: !!details.frame,
              initiatorOrigin: details.initiatorOrigin ?? null,
              resourceType: details.resourceType,
              fieldPresence: Object.fromEntries(
                (['webContentsId', 'webContents', 'frame', 'initiatorOrigin'] as const).map(
                  (key) => [
                    key,
                    {
                      own: Object.hasOwn(details, key),
                      type: typeof details[key],
                      isNull: details[key] === null,
                    },
                  ],
                ),
              ),
            });
          callback(verdict);
        });
      if (first !== null && typeof first !== 'function') nativeRegister(first, traced);
      else nativeRegister(traced);
    };
    try {
      assert.equal(getResearchSession(), target);
    } finally {
      target.webRequest.onBeforeRequest = nativeRegister;
    }
    assert.equal(target.fetch, nativeFetch);
    await target.setProxy({ mode: 'direct' }); // This owned session only; no system proxy/config changes.
    window = new BrowserWindow({
      show: false,
      webPreferences: {
        session: target,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await window.loadURL(endpoint + '/page');
    async function check(name: string, allowed: boolean): Promise<void> {
      const before = wireRequests;
      const firstEvent = metadata.length;
      let main = false;
      try {
        const response = await mineruProtocolTransport({
          url: endpoint + '/v1/health?caller=main&case=' + name,
          method: 'GET',
          headers: {},
          publicTarget: false,
          maxBytes: 4096,
          timeoutMs: 5000,
        });
        main =
          response.status === 200 &&
          JSON.parse(Buffer.from(response.bytes).toString('utf8')).fixture === true;
      } catch {
        /* Expected network refusal is asserted below. */
      }
      assert.equal(main, allowed, name + ': Main');
      const renderer = await window!.webContents.executeJavaScript(
        `fetch('/v1/health?caller=renderer&case=${name}', {cache:'no-store'}).then(() => true, () => false)`,
      );
      assert.equal(renderer, false, name + ': renderer');
      assert.equal(wireRequests - before, allowed ? 1 : 0, name + ': wire requests');
      const events = metadata.slice(firstEvent);
      assert.equal(events.length, 2, name + ': actual request entrance callbacks');
      assert.equal(
        events.find((event) => event.caller === 'main')?.cancel,
        !allowed,
        name + ': Main entrance verdict',
      );
      assert.equal(
        events.find((event) => event.caller === 'renderer')?.cancel,
        true,
        name + ': renderer entrance refusal',
      );
      checks.push(name);
    }
    await check('baseline-denied', false);
    dispose = retainMineruMainRequestOrigin(endpoint, () => undefined);
    await check('main-only-live', true);
    setResearchSessionAllowlist(['unrelated.example']);
    setResearchSessionAllowlist([]);
    await check('config-refresh-preserves-lease', true);
    dispose();
    await check('stopped-denied', false);
    const old = retainMineruMainRequestOrigin(endpoint, () => undefined);
    let current = true;
    dispose = retainMineruMainRequestOrigin(endpoint, () => {
      assert(current, 'controlled lease expired');
    });
    old();
    old();
    await check('old-dispose-preserves-new', true);
    current = false;
    await check('owner-expiry-denied', false);
    current = true;
    dispose();
    dispose();
    await check('release-idempotent-denied', false);
    assert.equal(wireRequests, 3);
    assert.equal(metadata.length, 14);
    passed = true;
  } catch (error) {
    failure = error instanceof Error ? error.stack : String(error);
  } finally {
    dispose?.();
    setResearchSessionAllowlist([]);
    window?.destroy();
    await getResearchSession().closeAllConnections();
    if (server.listening)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    writeFileSync(
      report,
      JSON.stringify(
        {
          passed,
          checks,
          wireRequests,
          metadata,
          failure,
          scope:
            'Actual mineruProtocolTransport fetch plus capped body read in Electron Main; sandbox renderer; owned loopback only; no worker/PDF/model',
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx' },
    );
    app.quit();
  }
}
void run().catch((error) => {
  console.error(error);
  app.quit();
});
