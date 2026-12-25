import { createHash, randomUUID } from 'node:crypto';
import { Server as HttpServer } from 'node:http';
import { Server as NetServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PI_AI_VERSION,
  type OAuthAuth,
  type OpenAIChatGPTAttempt,
  type OpenAIChatGPTOptions,
  type ProviderAuthInteraction,
} from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth';
import {
  createPiChatGPTOAuthDriver,
  type ChatGPTAttemptContext,
  type ChatGPTPiOptions,
  type ChatGPTPiOAuthPort,
} from '@closure/pi-runtime-host/auth/chatgpt/piOAuth';
import { DIRECT_SCOPE, RESOURCE, TOKEN_URL } from '@closure/pi-runtime-host/auth/chatgpt/types';

type CallbackRequest = { method: string; headers: { host: string }; url: string };
type CallbackResponse = { writeHead(status: number): void; end(body: string): void };
type CallbackHandler = (request: CallbackRequest, response: CallbackResponse) => void;
type FakeServer = {
  port: number;
  bound: boolean;
  closeCalls: number;
  closeAllCalls: number;
  callback: CallbackHandler;
};
const http = vi.hoisted(() => ({ servers: [] as FakeServer[] }));
const serverRecords = new WeakMap<HttpServer, FakeServer>();
const origCloseAll = Object.getOwnPropertyDescriptor(HttpServer.prototype, 'closeAllConnections');
const origListen = Object.getOwnPropertyDescriptor(HttpServer.prototype, 'listen');
const origAddress = Object.getOwnPropertyDescriptor(HttpServer.prototype, 'address');
const origClose = Object.getOwnPropertyDescriptor(HttpServer.prototype, 'close');

// These assignments use actual public exported types, without casting a facade to a narrower copy.
const publicPort = (oauth: OAuthAuth): ChatGPTPiOAuthPort => oauth;
const publicAttempt = (attempt: OpenAIChatGPTAttempt): ChatGPTAttemptContext => attempt;
const publicOptions = (options: OpenAIChatGPTOptions): ChatGPTPiOptions => options;
const publicInteraction = (interaction: ProviderAuthInteraction): ProviderAuthInteraction =>
  interaction;
const ambientFetch = vi.fn(async () => {
  throw new Error('Ambient network is forbidden in this fixture');
});
beforeEach(() => {
  http.servers.length = 0;
  ambientFetch.mockClear();
  vi.stubGlobal('fetch', ambientFetch);
  vi.spyOn(NetServer.prototype, 'listen').mockImplementation(() => {
    throw new Error('OS listeners are forbidden in this fixture');
  });
  Object.defineProperty(HttpServer.prototype, 'listen', {
    configurable: true,
    writable: true,
    value(this: HttpServer, port: number, host: string, ready?: () => void) {
      expect(port).toBe(0);
      expect(host).toBe('127.0.0.1');
      const callback = this.listeners('request')[0] as CallbackHandler;
      const record: FakeServer = {
        port: 49000 + http.servers.length,
        bound: true,
        closeCalls: 0,
        closeAllCalls: 0,
        callback,
      };
      serverRecords.set(this, record);
      http.servers.push(record);
      if (ready) queueMicrotask(ready);
      return this;
    },
  });
  Object.defineProperty(HttpServer.prototype, 'address', {
    configurable: true,
    writable: true,
    value(this: HttpServer) {
      const rec = serverRecords.get(this);
      return rec ? { port: rec.port } : null;
    },
  });
  Object.defineProperty(HttpServer.prototype, 'close', {
    configurable: true,
    writable: true,
    value(this: HttpServer, done?: () => void) {
      const rec = serverRecords.get(this);
      if (rec) {
        rec.closeCalls++;
        rec.bound = false;
      }
      if (done) queueMicrotask(done);
      return this;
    },
  });
  Object.defineProperty(HttpServer.prototype, 'closeAllConnections', {
    configurable: true,
    writable: true,
    value(this: HttpServer) {
      const rec = serverRecords.get(this);
      if (rec) rec.closeAllCalls++;
    },
  });
  registerBunOAuthFlows();
});
afterEach(() => {
  if (origListen) Object.defineProperty(HttpServer.prototype, 'listen', origListen);
  else delete (HttpServer.prototype as unknown as Record<string, unknown>).listen;
  if (origAddress) Object.defineProperty(HttpServer.prototype, 'address', origAddress);
  else delete (HttpServer.prototype as unknown as Record<string, unknown>).address;
  if (origClose) Object.defineProperty(HttpServer.prototype, 'close', origClose);
  else delete (HttpServer.prototype as unknown as Record<string, unknown>).close;
  if (origCloseAll)
    Object.defineProperty(HttpServer.prototype, 'closeAllConnections', origCloseAll);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('frozen Pi1.4 actual public OAuth facade with fake I/O', () => {
  it('performs real public callback/PKCE/hooks/credential conversion, returning login and third-argument refresh fetch', async () => {
    expect(PI_AI_VERSION).toBe('1.11.0');
    const oauth = openaiProvider().auth!.oauth!;
    expect(publicPort(oauth).chatGPTDesktopInterfaceVersion).toBe(1);
    expect(
      publicInteraction({
        signal: new AbortController().signal,
        prompt: async () => '',
        notify: () => undefined,
      }).signal.aborted,
    ).toBe(false);
    const order: string[] = [],
      authorizations: URL[] = [],
      forms: URLSearchParams[] = [],
      hostId = randomUUID();
    const initialAccess = ['synthetic', 'access', '1'].join('-'),
      initialRefresh = ['synthetic', 'refresh', '1'].join('-');
    const initialID = ['synthetic', 'id', 'token'].join('-');
    const fetcher: typeof fetch = async (input, init) => {
      expect(String(input)).toBe(TOKEN_URL);
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      const form = new URLSearchParams(String(init?.body));
      forms.push(form);
      expect(form.get('client_id')).toBe('issued-test-client');
      expect(form.get('resource')).toBe(RESOURCE);
      if (form.get('grant_type') === 'refresh_token') {
        expect(form.get('scope')).toBeNull();
        expect(form.get('refresh_token')).toBe(initialRefresh);
        return Response.json({
          access_token: 'synthetic-access-rotated',
          refresh_token: 'synthetic-refresh-rotated',
          expires_in: 3600,
        });
      }
      expect(order.at(-1)).toBe('persist');
      order.push('exchange');
      const authorization = authorizations.at(-1)!;
      expect(form.get('redirect_uri')).toBe(authorization.searchParams.get('redirect_uri'));
      expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(
        authorization.searchParams.get('code_challenge'),
      );
      expect(form.get('code')).toBe('synthetic-code');
      return Response.json({
        access_token: initialAccess,
        refresh_token: initialRefresh,
        id_token: initialID,
        expires_in: 3600,
        scope: `openid resource.invoke ${DIRECT_SCOPE}`,
      });
    };
    const driver = createPiChatGPTOAuthDriver({
      fetch: fetcher,
      async openExternal(value) {
        const authorization = new URL(value);
        authorizations.push(authorization);
        order.push('browser');
        expect(authorization.origin).toBe('https://auth.openai.com');
        expect(authorization.searchParams.get('ext_agent_host_id')).toBe(`urn:uuid:${hostId}`);
        const callback = new URL(authorization.searchParams.get('redirect_uri')!);
        callback.search = new URLSearchParams({
          code: 'synthetic-code',
          state: authorization.searchParams.get('state')!,
          ...(authorizations.length === 1 ? { client_id: 'issued-test-client' } : {}),
        }).toString();
        const server = http.servers.find((row) => String(row.port) === callback.port)!;
        expect(server.bound).toBe(true);
        let status = 0;
        server.callback(
          {
            method: 'GET',
            headers: { host: callback.host },
            url: callback.pathname + callback.search,
          },
          {
            writeHead(value) {
              status = value;
            },
            end() {},
          },
        );
        expect(status).toBe(200);
      },
    });
    // Public attempt/options aliases accept all of the actual awaited hook fields.
    expect(
      typeof publicOptions({
        onAttempt: async (value) => {
          expect(publicAttempt(value)).toBe(value);
        },
        onIssuedClient: async () => undefined,
      }).onAttempt,
    ).toBe('function');
    const first = await driver.login({
      hostId,
      enablePlan: false,
      signal: new AbortController().signal,
      onIssuedClient: async (clientId) => {
        expect(clientId).toBe('issued-test-client');
        order.push('persist');
      },
    });
    expect(first.credential).toMatchObject({
      clientId: 'issued-test-client',
      idToken: initialID,
      access: initialAccess,
      scopes: ['openid', 'resource.invoke', DIRECT_SCOPE],
    });
    expect(first.nonce).toBe(authorizations[0].searchParams.get('nonce'));
    const refreshed = await driver.refresh(first.credential, new AbortController().signal);
    expect(refreshed).toMatchObject({
      access: 'synthetic-access-rotated',
      refresh: 'synthetic-refresh-rotated',
      idToken: first.credential.idToken,
      scopes: first.credential.scopes,
    });
    const returning = await driver.login({
      hostId,
      registration: { clientId: first.credential.clientId, idTokenHint: first.credential.idToken },
      enablePlan: true,
      signal: new AbortController().signal,
      onIssuedClient: async () => {
        order.push('persist');
      },
    });
    expect(returning.credential.clientId).toBe(first.credential.clientId);
    expect(authorizations[0].searchParams.get('agent_name_hint')).toBe('Closure');
    expect(authorizations[1].searchParams.has('agent_name_hint')).toBe(false);
    expect(authorizations[1].searchParams.get('client_id')).toBe('issued-test-client');
    expect(authorizations[1].searchParams.get('id_token_hint')).toBe(first.credential.idToken);
    expect(authorizations[1].searchParams.get('prompt')).toBe('consent');
    expect(forms).toHaveLength(3);
    expect(order).toEqual(['browser', 'persist', 'exchange', 'browser', 'persist', 'exchange']);
    for (const server of http.servers)
      expect(server).toMatchObject({ bound: false, closeCalls: 1, closeAllCalls: 1 });
    expect(ambientFetch).not.toHaveBeenCalled();
    expect(NetServer.prototype.listen).not.toHaveBeenCalled();
  });
  it('cancellation joins actual facade callback cleanup without opening an OS listener or token transport', async () => {
    const owner = new AbortController();
    let opened!: () => void;
    const ready = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const tokenFetch = vi.fn(async () => {
      throw new Error('No token call expected');
    });
    const driver = createPiChatGPTOAuthDriver({
      fetch: tokenFetch,
      openExternal: async () => {
        opened();
      },
    });
    const result = driver.login({
      hostId: randomUUID(),
      enablePlan: false,
      signal: owner.signal,
      onIssuedClient: async () => undefined,
    });
    const rejection = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await ready;
    expect(http.servers).toHaveLength(1);
    expect(http.servers[0].bound).toBe(true);
    owner.abort();
    await rejection;
    expect(http.servers[0]).toMatchObject({ bound: false, closeCalls: 1, closeAllCalls: 1 });
    expect(tokenFetch).not.toHaveBeenCalled();
    expect(ambientFetch).not.toHaveBeenCalled();
    expect(NetServer.prototype.listen).not.toHaveBeenCalled();
  });
});
