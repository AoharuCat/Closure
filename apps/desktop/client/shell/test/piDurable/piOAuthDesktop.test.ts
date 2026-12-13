import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type {
  OpenAIChatGPTAttempt,
  OpenAIChatGPTOptions,
  OAuthCredential,
} from '@earendil-works/pi-ai';

const deviceId = '16cd8191-735c-400b-8e37-c672687d0a14';
const issued = 'TEST-issued-registration';
const token = {
  access_token: 'TEST-access',
  refresh_token: 'TEST-refresh',
  id_token: 'TEST-raw-id-token',
  expires_in: 3600,
  scope: 'openid profile email',
};
const oauth = () => openaiProvider().auth.oauth!;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const options = (extra: Partial<OpenAIChatGPTOptions> = {}): OpenAIChatGPTOptions => ({
  onAttempt: async () => {},
  onIssuedClient: async () => {},
  fetch: async () => response(token),
  ...extra,
});
function callback(url: URL, clientId: string | undefined = issued): string {
  const target = new URL(url.searchParams.get('redirect_uri')!);
  target.searchParams.set('state', url.searchParams.get('state')!);
  target.searchParams.set('code', 'TEST-code');
  if (clientId !== undefined) target.searchParams.set('client_id', clientId);
  return target.toString();
}
async function login(
  desktop: OpenAIChatGPTOptions,
  visit?: (url: URL) => Promise<void>,
  controller = new AbortController(),
) {
  const prompt = vi.fn(async () => {
    throw new Error('strict desktop must not prompt manually');
  });
  const credential = await oauth().login(
    {
      signal: controller.signal,
      prompt,
      notify: async (notification) => {
        if (notification.type !== 'auth_url') return;
        const url = new URL(notification.url);
        if (visit) await visit(url);
        else expect((await fetch(callback(url))).status).toBe(200);
      },
    },
    { getDeviceId: () => deviceId, agentName: 'Closure', openaiChatGPT: desktop },
  );
  expect(prompt).not.toHaveBeenCalled();
  return credential;
}

it('exposes public v1, uses bound ephemeral loopback and fresh real PKCE, and persists registration before exchange', async () => {
  expect(oauth().chatGPTDesktopInterfaceVersion).toBe(1);
  const attempts: OpenAIChatGPTAttempt[] = [];
  const order: string[] = [];
  for (let round = 0; round < 2; round++) {
    let current!: OpenAIChatGPTAttempt;
    const credential = await login(
      options({
        consent: true,
        onAttempt: async (value) => {
          current = value;
          attempts.push(value);
          order.push('attempt');
        },
        onIssuedClient: async (value) => {
          expect(value).toBe(issued);
          order.push('issued');
        },
        fetch: async (_url, init) => {
          expect(order.at(-1)).toBe('issued');
          order.push('exchange');
          const body = init!.body as URLSearchParams;
          expect(body.get('code_verifier')).toBe(current.verifier);
          expect(body.get('redirect_uri')).toBe(current.redirectUri);
          expect(init!.redirect).toBe('error');
          return response(token);
        },
      }),
      async (url) => {
        expect(order.at(-1)).toBe('attempt');
        expect(url.searchParams.get('redirect_uri')).toBe(current.redirectUri);
        expect(new URL(current.redirectUri).hostname).toBe('127.0.0.1');
        expect(Number(new URL(current.redirectUri).port)).toBeGreaterThan(0);
        expect(url.searchParams.get('nonce')).toBe(current.nonce);
        expect(url.searchParams.get('state')).toBe(current.state);
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        expect(current.challenge).toBe(
          createHash('sha256').update(current.verifier).digest('base64url'),
        );
        expect(url.searchParams.get('client_id')).toBe('dynamic_agent_client');
        expect(url.searchParams.get('agent_name_hint')).toBe('Closure');
        expect(url.searchParams.get('prompt')).toBe('consent');
        expect((await fetch(callback(url))).status).toBe(200);
        expect((await fetch(callback(url))).status).toBe(409);
      },
    );
    expect(credential.idToken).toBe(token.id_token);
    expect(credential.scopes).toEqual(['openid', 'profile', 'email']);
    await expect(fetch(current.redirectUri)).rejects.toThrow();
  }
  expect(attempts[0].nonce).not.toBe(attempts[1].nonce);
  expect(attempts[0].state).not.toBe(attempts[1].state);
  expect(attempts[0].verifier).not.toBe(attempts[1].verifier);
});

it('reuses issued registration and same-registration hint, rejects mismatch/duplicates/wrong state before a valid omitted client', async () => {
  await login(options({ clientId: issued, idTokenHint: 'TEST-prior-id' }), async (url) => {
    expect(url.searchParams.get('client_id')).toBe(issued);
    expect(url.searchParams.has('agent_name_hint')).toBe(false);
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(url.searchParams.get('id_token_hint')).toBe('TEST-prior-id');
    const valid = callback(url, undefined);
    // URLSearchParams omission is tested explicitly; default arguments otherwise supply issued.
    const omitted = new URL(valid);
    omitted.searchParams.delete('client_id');
    const badState = new URL(omitted);
    badState.searchParams.set('state', 'wrong');
    badState.searchParams.set('error', 'TEST-untrusted-error');
    const mismatch = new URL(omitted);
    mismatch.searchParams.set('client_id', 'TEST-foreign');
    const wrongPath = new URL(omitted);
    wrongPath.pathname = '/other';
    for (const value of [badState, mismatch, wrongPath])
      expect((await fetch(value)).status).toBe(400);
    for (const key of ['code', 'state', 'client_id', 'error']) {
      const duplicate = new URL(omitted);
      duplicate.searchParams.append(key, 'TEST-duplicate');
      duplicate.searchParams.append(key, 'TEST-duplicate');
      expect((await fetch(duplicate)).status).toBe(400);
    }
    expect((await fetch(omitted)).status).toBe(200);
  });
});

it('cancels waiting login, closes listener/connections, and never starts manual fallback or exchange', async () => {
  const controller = new AbortController();
  let redirect = '';
  const exchange = vi.fn(async () => response(token));
  await expect(
    login(
      options({
        fetch: exchange,
        onAttempt: async (value) => {
          redirect = value.redirectUri;
        },
      }),
      async () => {
        controller.abort();
      },
      controller,
    ),
  ).rejects.toMatchObject({ message: 'openai-oauth-cancelled' });
  expect(exchange).not.toHaveBeenCalled();
  await expect(fetch(redirect)).rejects.toThrow();
});

it.each(['attempt', 'issued'] as const)(
  'awaits %s hook failure before token exchange and closes the callback',
  async (stage) => {
    let redirect = '';
    const exchange = vi.fn(async () => response(token));
    await expect(
      login(
        options({
          fetch: exchange,
          onAttempt: async (value) => {
            redirect = value.redirectUri;
            if (stage === 'attempt') throw new Error('TEST-private-hook-data');
          },
          onIssuedClient: async () => {
            if (stage === 'issued') throw new Error('TEST-private-hook-data');
          },
        }),
      ),
    ).rejects.toMatchObject({ message: 'openai-oauth-hook-failed' });
    expect(exchange).not.toHaveBeenCalled();
    await expect(fetch(redirect)).rejects.toThrow();
  },
);

it('fails strict bind without browser notification or manual fallback', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test listener absent');
  const onAttempt = vi.fn(async () => {});
  try {
    await expect(login(options({ callbackPort: address.port, onAttempt }))).rejects.toMatchObject({
      code: 'openai-oauth-callback-unavailable',
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  expect(onAttempt).not.toHaveBeenCalled();
});

it('keeps raw ID token and identity-only scope; refresh through the lazy public facade rotates without scope escalation', async () => {
  const original = await login(
    options({ fetch: async () => response({ ...token, scope: undefined }) }),
  );
  expect(original.scopes).toEqual([]);
  const requests: URLSearchParams[] = [];
  const renewed = await oauth().refresh(original, new AbortController().signal, {
    fetch: async (_url, init) => {
      requests.push(init!.body as URLSearchParams);
      return response({
        access_token: 'TEST-new-access',
        refresh_token: 'TEST-rotated-refresh',
        expires_in: 3600,
      });
    },
  });
  expect(renewed).toMatchObject({
    idToken: token.id_token,
    clientId: issued,
    scopes: [],
    refresh: 'TEST-rotated-refresh',
  });
  expect(requests[0].has('scope')).toBe(false);
  expect(requests[0].get('refresh_token')).toBe(token.refresh_token);
  const replacement = await oauth().refresh(renewed, new AbortController().signal, {
    fetch: async () => response({ ...token, id_token: 'TEST-new-id' }),
  });
  expect(replacement.idToken).toBe('TEST-new-id');
  expect(await oauth().toAuth(replacement)).toEqual({ apiKey: token.access_token });
});

it('rejects missing initial ID token and sanitizes token/network errors without response bodies, URLs or causes', async () => {
  await expect(
    login(options({ fetch: async () => response({ ...token, id_token: undefined }) })),
  ).rejects.toMatchObject({ code: 'openai-oauth-invalid-response' });
  for (const fetchImpl of [
    async () => {
      throw new Error('TEST-secret-network-url');
    },
    async () => response({ error: 'invalid_grant', error_description: 'TEST-secret-body' }, 400),
  ]) {
    let caught: unknown;
    try {
      await login(options({ fetch: fetchImpl }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toMatch(/TEST-secret/);
    expect(caught).not.toHaveProperty('cause');
    if ((caught as { code: string }).code === 'openai-oauth-token-rejected')
      expect(caught).toMatchObject({ status: 400, oauthCode: 'invalid_grant' });
  }
});

it('cancellation covers a pending token response body and preserves safe failure', async () => {
  const controller = new AbortController();
  await expect(
    login(
      options({
        fetch: async () =>
          ({
            ok: true,
            json: () => {
              queueMicrotask(() => controller.abort());
              return new Promise(() => {});
            },
          }) as Response,
      }),
      undefined,
      controller,
    ),
  ).rejects.toMatchObject({ message: 'openai-oauth-cancelled' });
});

it('refuses dynamic/sentinel registration on refresh without token I/O', async () => {
  const transport = vi.fn(async () => response(token));
  await expect(
    oauth().refresh(
      {
        type: 'oauth',
        access: 'TEST-a',
        refresh: 'TEST-r',
        expires: 1,
        clientId: 'dynamic_agent_client',
      } as OAuthCredential,
      new AbortController().signal,
      { fetch: transport },
    ),
  ).rejects.toMatchObject({ code: 'openai-oauth-invalid-client' });
  expect(transport).not.toHaveBeenCalled();
});
