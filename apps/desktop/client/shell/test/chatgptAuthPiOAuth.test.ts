import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createPiChatGPTOAuthDriver,
  validateChatGPTAttempt,
  validateChatGPTAuthorizationURL,
  type ChatGPTPiOAuthPort,
} from '@closure/pi-runtime-host/auth/chatgpt/piOAuth';
import { AUTHORIZE_URL, RESOURCE } from '@closure/pi-runtime-host/auth/chatgpt/types';
import { reportChatGPTFailure, type ChatGPTOAuthFailureFacts } from '@closure/pi-runtime-host/auth/chatgpt/errors';

const logger = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => logger }));
// This pure OAuth-port file never opens a registry DB; retain the shared close hook without cold-loading one.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));

function attempt() {
  const verifier = randomBytes(32).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
    state: randomBytes(32).toString('base64url'),
    nonce: randomBytes(32).toString('base64url'),
    redirectUri: 'http://127.0.0.1:49817/auth/callback',
  };
}
function url(a: ReturnType<typeof attempt>, hostId: string, returning?: string) {
  const value = new URL(AUTHORIZE_URL);
  value.search = new URLSearchParams({
    client_id: returning ?? 'dynamic_agent_client',
    ext_agent_host_id: `urn:uuid:${hostId}`,
    response_type: 'code',
    redirect_uri: a.redirectUri,
    resource: RESOURCE,
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    state: a.state,
    nonce: a.nonce,
    code_challenge: a.challenge,
    code_challenge_method: 'S256',
    ...(!returning ? { agent_name_hint: 'Closure' } : {}),
  }).toString();
  return value;
}
describe('public Pi OAuth host hook', () => {
  it('fails closed with an unmarked Pi port before browser or token transport', async () => {
    let calls = 0;
    const driver = createPiChatGPTOAuthDriver({
      oauth: {
        async login() {
          throw new Error('unmarked login must not run');
        },
        async refresh(c) {
          return c;
        },
      },
      openExternal: async () => {
        calls++;
      },
      fetch: async () => {
        throw new Error('forbidden');
      },
    });
    await expect(
      driver.login({
        hostId: randomUUID(),
        enablePlan: false,
        signal: new AbortController().signal,
        onIssuedClient: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'integration-unavailable' });
    expect(calls).toBe(0);
  });
  it('consumes public hooks in order and persists issued registration before token result', async () => {
    const order: string[] = [],
      hostId = randomUUID(),
      a = attempt();
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login(interaction, options) {
        expect(options!.agentName).toBe('Closure');
        expect(options!.openaiChatGPT!.callbackPort).toBe(0);
        await options!.openaiChatGPT!.onAttempt(a);
        interaction.notify({ type: 'auth_url', url: url(a, hostId).href });
        await options!.openaiChatGPT!.onIssuedClient('issued');
        order.push('exchange');
        return {
          type: 'oauth',
          access: 'fake-access',
          refresh: 'fake-refresh',
          idToken: 'signed-token-test-boundary',
          clientId: 'issued',
          expires: Date.now() + 3600_000,
          scopes: [],
        };
      },
      async refresh(c) {
        return c;
      },
    };
    const driver = createPiChatGPTOAuthDriver({
      oauth: port,
      openExternal: async () => {
        order.push('browser');
      },
      fetch: async () => {
        throw new Error('forbidden');
      },
    });
    const result = await driver.login({
      hostId,
      enablePlan: false,
      signal: new AbortController().signal,
      onIssuedClient: async () => {
        order.push('persist');
      },
    });
    expect(result.nonce).toBe(a.nonce);
    expect(result.credential.scopes).toEqual([]);
    expect(order).toEqual(['browser', 'persist', 'exchange']);
  });
  it('rejects wrong PKCE, non-loopback URI, URL nonce, unexpected hint and duplicate state', () => {
    const a = attempt(),
      hostId = randomUUID();
    expect(() => validateChatGPTAttempt({ ...a, challenge: 'wrong' })).toThrow('invalid-callback');
    expect(() =>
      validateChatGPTAttempt({ ...a, redirectUri: 'http://localhost:49817/auth/callback' }),
    ).toThrow('invalid-callback');
    for (const [key, value] of [
      ['nonce', 'wrong'],
      ['resource', 'https://evil.invalid'],
      ['login_hint', 'other'],
    ]) {
      const valueUrl = url(a, hostId);
      valueUrl.searchParams.set(key, value);
      expect(() => validateChatGPTAuthorizationURL(valueUrl.href, a, hostId)).toThrow(
        'invalid-callback',
      );
    }
    const duplicate = url(a, hostId);
    duplicate.searchParams.append('state', a.state);
    expect(() => validateChatGPTAuthorizationURL(duplicate.href, a, hostId)).toThrow(
      'invalid-callback',
    );
  });
  it('returning authorization uses issued client and omits new-registration hint', () => {
    const a = attempt(),
      hostId = randomUUID();
    expect(() =>
      validateChatGPTAuthorizationURL(url(a, hostId, 'issued').href, a, hostId, {
        clientId: 'issued',
      }),
    ).not.toThrow();
    const wrong = url(a, hostId, 'different');
    expect(() =>
      validateChatGPTAuthorizationURL(wrong.href, a, hostId, { clientId: 'issued' }),
    ).toThrow('invalid-callback');
  });
  it('rejects userinfo with an empty username in callback and authorization URLs', () => {
    const a = attempt(),
      hostId = randomUUID();
    const callback = new URL(a.redirectUri);
    callback.username = '';
    callback.password = 'synthetic-userinfo';
    expect(callback.username).toBe('');
    expect(() => validateChatGPTAttempt({ ...a, redirectUri: callback.href })).toThrow(
      'invalid-callback',
    );
    const authorization = url(a, hostId);
    authorization.username = '';
    authorization.password = 'synthetic-userinfo';
    expect(authorization.username).toBe('');
    expect(() => validateChatGPTAuthorizationURL(authorization.href, a, hostId)).toThrow(
      'invalid-callback',
    );
  });
  it.each(['constructor', 'toString', '__proto__'])(
    'rejects inherited authorization query parameter %s',
    (key) => {
      const a = attempt(),
        hostId = randomUUID(),
        authorization = url(a, hostId);
      authorization.searchParams.append(key, 'unexpected');
      expect(() => validateChatGPTAuthorizationURL(authorization.href, a, hostId)).toThrow(
        'invalid-callback',
      );
    },
  );
  it('leaves Pi manual input pending so its callback wins, then removes the abort listener', async () => {
    const added = vi.spyOn(AbortSignal.prototype, 'addEventListener'),
      removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const a = attempt(),
      hostId = randomUUID(),
      manualAbort = new AbortController();
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login(interaction, options) {
        await options!.openaiChatGPT!.onAttempt(a);
        interaction.notify({ type: 'auth_url', url: url(a, hostId).href });
        const manual = interaction.prompt({
          type: 'manual_code',
          message: 'Synthetic manual callback',
          signal: manualAbort.signal,
        });
        let rejected = false;
        void manual.catch(() => {
          rejected = true;
        });
        await Promise.resolve();
        expect(rejected).toBe(false);
        await options!.openaiChatGPT!.onIssuedClient('issued');
        try {
          return await Promise.race([
            manual.then(() => {
              throw new Error('manual input must remain pending');
            }),
            Promise.resolve({
              type: 'oauth' as const,
              access: 'fake-access',
              refresh: 'fake-refresh',
              idToken: 'fake-id',
              clientId: 'issued',
              expires: Date.now() + 3600_000,
              scopes: [],
            }),
          ]);
        } finally {
          manualAbort.abort();
          await expect(manual).rejects.toMatchObject({ code: 'cancelled' });
        }
      },
      async refresh(c) {
        return c;
      },
    };
    try {
      const driver = createPiChatGPTOAuthDriver({
        oauth: port,
        openExternal: async () => undefined,
        fetch: async () => {
          throw new Error('forbidden');
        },
      });
      expect(
        (
          await driver.login({
            hostId,
            enablePlan: false,
            signal: new AbortController().signal,
            onIssuedClient: async () => undefined,
          })
        ).credential.clientId,
      ).toBe('issued');
      const listeners = added.mock.calls.filter((call) => call[0] === 'abort');
      expect(listeners.length).toBeGreaterThan(0);
      for (const call of listeners)
        expect(removed.mock.calls.some((item) => item[0] === 'abort' && item[1] === call[1])).toBe(
          true,
        );
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });
  it('owner cancellation rejects a pending manual interaction and cleans its listener', async () => {
    const added = vi.spyOn(AbortSignal.prototype, 'addEventListener'),
      removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const owner = new AbortController();
    let waiting!: () => void;
    const ready = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login(interaction) {
        const pending = interaction.prompt({
          type: 'manual_code',
          message: 'Synthetic manual callback',
          signal: new AbortController().signal,
        });
        waiting();
        await pending;
        throw new Error('manual input must remain pending');
      },
      async refresh(c) {
        return c;
      },
    };
    try {
      const driver = createPiChatGPTOAuthDriver({
        oauth: port,
        openExternal: async () => undefined,
        fetch: async () => {
          throw new Error('forbidden');
        },
      });
      const result = driver.login({
        hostId: randomUUID(),
        enablePlan: false,
        signal: owner.signal,
        onIssuedClient: async () => undefined,
      });
      const assertion = expect(result).rejects.toMatchObject({ code: 'cancelled' });
      await ready;
      owner.abort();
      await assertion;
      for (const call of added.mock.calls.filter((call) => call[0] === 'abort'))
        expect(removed.mock.calls.some((item) => item[0] === 'abort' && item[1] === call[1])).toBe(
          true,
        );
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });
  it('a manual interaction deadline returns a finite timeout', async () => {
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login(interaction) {
        await interaction.prompt({
          type: 'manual_code',
          message: 'Synthetic manual callback',
          signal: AbortSignal.abort(new DOMException('deadline', 'TimeoutError')),
        });
        throw new Error('manual input must remain pending');
      },
      async refresh(c) {
        return c;
      },
    };
    const driver = createPiChatGPTOAuthDriver({
      oauth: port,
      openExternal: async () => undefined,
      fetch: async () => {
        throw new Error('forbidden');
      },
    });
    await expect(
      driver.login({
        hostId: randomUUID(),
        enablePlan: false,
        signal: new AbortController().signal,
        onIssuedClient: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
  it.each([
    ['cancelled', 'resolve'],
    ['cancelled', 'reject'],
    ['timeout', 'resolve'],
    ['timeout', 'reject'],
  ] as const)('bounds a pending browser by %s and consumes its late %s', async (code, late) => {
    const owner = new AbortController(),
      deadline = new AbortController(),
      a = attempt(),
      hostId = randomUUID();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const added = vi.spyOn(AbortSignal.prototype, 'addEventListener'),
      removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    let resolveBrowser!: () => void,
      rejectBrowser!: (error: Error) => void,
      oauthCompleted = false,
      settlements = 0;
    const browser = new Promise<void>((resolve, reject) => {
      resolveBrowser = resolve;
      rejectBrowser = reject;
    });
    const openExternal = vi.fn(() => browser);
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login(interaction, options) {
        await options!.openaiChatGPT!.onAttempt(a);
        interaction.notify({ type: 'auth_url', url: url(a, hostId).href });
        await options!.openaiChatGPT!.onIssuedClient('issued');
        oauthCompleted = true;
        return {
          type: 'oauth',
          access: 'fake-access',
          refresh: 'fake-refresh',
          idToken: 'fake-id',
          clientId: 'issued',
          expires: Date.now() + 3600_000,
          scopes: [],
        };
      },
      async refresh(c) {
        return c;
      },
    };
    const driver = createPiChatGPTOAuthDriver({
      oauth: port,
      openExternal,
      fetch: async () => {
        throw new Error('forbidden');
      },
    });
    const result = driver.login({
      hostId,
      enablePlan: false,
      signal: owner.signal,
      onIssuedClient: async () => undefined,
    });
    void result.then(
      () => {
        settlements++;
      },
      () => {
        settlements++;
      },
    );
    const assertion = expect(result).rejects.toMatchObject({ code });
    try {
      await vi.waitFor(() =>
        expect(added).toHaveBeenCalledWith('abort', expect.any(Function), { once: true }),
      );
      expect(oauthCompleted).toBe(true);
      expect(settlements).toBe(0);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(5 * 60_000);
      if (code === 'timeout') deadline.abort(new DOMException('deadline', 'TimeoutError'));
      else owner.abort();
      await assertion;
      const listeners = added.mock.calls.filter((call) => call[0] === 'abort');
      expect(listeners).toHaveLength(1);
      expect(
        removed.mock.calls.filter((call) => call[0] === 'abort' && call[1] === listeners[0][1]),
      ).toHaveLength(1);
      if (late === 'reject') rejectBrowser(new Error('synthetic late browser failure'));
      else resolveBrowser();
      await browser.catch(() => undefined);
      await Promise.resolve();
      expect(settlements).toBe(1);
      expect(openExternal).toHaveBeenCalledTimes(1);
    } finally {
      owner.abort();
      resolveBrowser();
      await result.catch(() => undefined);
      timeout.mockRestore();
      added.mockRestore();
      removed.mockRestore();
    }
  });
  it('mirrors a finite pre-browser supplier failure while rethrowing the same error', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    logger.warn.mockClear();
    const error = Object.assign(new Error('synthetic-private-message'), {
      code: 'ERR_MODULE_NOT_FOUND',
      token: 'synthetic-private-token',
      url: 'https://invalid.invalid/synthetic-private-url',
    });
    const openExternal = vi.fn(async () => undefined),
      fetcher = vi.fn(async () => {
        throw new Error('forbidden');
      });
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login() {
        throw error;
      },
      async refresh(c) {
        return c;
      },
    };
    try {
      const driver = createPiChatGPTOAuthDriver({ oauth: port, openExternal, fetch: fetcher });
      await expect(
        driver.login({
          hostId: randomUUID(),
          enablePlan: false,
          signal: new AbortController().signal,
          onIssuedClient: async () => undefined,
        }),
      ).rejects.toBe(error);
      expect(openExternal).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          message: 'ChatGPT action failed',
          phase: 'oauth-start',
          code: 'operation-failed',
          sourceCode: 'ERR_MODULE_NOT_FOUND',
          attemptValidated: false,
          browserState: 'not-requested',
          issuedClientObserved: false,
        }) + '\n',
      );
    } finally {
      stderr.mockRestore();
    }
  });
  it.each(['sync', 'async'] as const)(
    'keeps loopback callback alive on %s browser rejection, emits browserFallback, and still completes login',
    async (mode) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      logger.warn.mockClear();
      const a = attempt(),
        hostId = randomUUID();
      const expectedAuthorizeUrl = url(a, hostId).href;
      const browserError = Object.assign(
        new Error('[EXTERNAL_OPEN_LINUX_HEADLESS] synthetic-private-browser'),
        { code: 'synthetic-private-code' },
      );
      let completeCallback!: () => void;
      const callbackGate = new Promise<void>((resolve) => {
        completeCallback = resolve;
      });
      const fallbacks: Array<{ reasonCode: string; authorizeUrl: string }> = [];
      let interactionAbortedAfterNotify = true;
      const port: ChatGPTPiOAuthPort = {
        chatGPTDesktopInterfaceVersion: 1,
        async login(interaction, options) {
          await options!.openaiChatGPT!.onAttempt(a);
          interaction.notify({ type: 'auth_url', url: expectedAuthorizeUrl });
          await callbackGate;
          interactionAbortedAfterNotify = interaction.signal.aborted;
          await options!.openaiChatGPT!.onIssuedClient('issued');
          return {
            type: 'oauth',
            access: 'fake-access',
            refresh: 'fake-refresh',
            idToken: 'fake-id',
            clientId: 'issued',
            expires: Date.now() + 3600_000,
            scopes: [],
          };
        },
        async refresh(c) {
          return c;
        },
      };
      const openExternal = vi.fn(() => {
        if (mode === 'sync') throw browserError;
        return Promise.reject(browserError);
      });
      const fetcher = vi.fn(async () => {
        throw new Error('forbidden');
      });
      try {
        const driver = createPiChatGPTOAuthDriver({ oauth: port, openExternal, fetch: fetcher });
        const pending = driver.login({
          hostId,
          enablePlan: false,
          signal: new AbortController().signal,
          onIssuedClient: async () => undefined,
          onBrowserFallback: (fallback) => {
            fallbacks.push(fallback);
          },
        });
        await vi.waitFor(() => expect(fallbacks).toHaveLength(1));
        expect(fallbacks[0]).toEqual({
          reasonCode: 'EXTERNAL_OPEN_LINUX_HEADLESS',
          authorizeUrl: expectedAuthorizeUrl,
        });
        expect(fallbacks[0]!.authorizeUrl).not.toContain(a.verifier);
        completeCallback();
        const result = await pending;
        expect(interactionAbortedAfterNotify).toBe(false);
        expect(result.credential.clientId).toBe('issued');
        expect(openExternal).toHaveBeenCalledTimes(1);
        expect(fetcher).not.toHaveBeenCalled();
        expect(stderr).toHaveBeenCalledWith(
          JSON.stringify({
            message: 'ChatGPT action failed',
            phase: 'oauth-browser',
            code: 'operation-failed',
            sourceCode: 'other',
            attemptValidated: true,
            browserState: 'rejected',
            issuedClientObserved: false,
          }) + '\n',
        );
        expect(
          stderr.mock.calls.every(([chunk]) => !String(chunk).includes('synthetic-private')),
        ).toBe(true);
      } finally {
        stderr.mockRestore();
      }
    },
  );
  it('aborts immediately and never emits browserFallback when authorization URL validation fails', async () => {
    const a = attempt(),
      hostId = randomUUID();
    const invalidUrl = url(a, hostId);
    invalidUrl.searchParams.set('resource', 'https://evil.invalid');
    const fallbacks: unknown[] = [];
    const openExternal = vi.fn(async () => undefined);
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login(interaction, options) {
        await options!.openaiChatGPT!.onAttempt(a);
        interaction.notify({ type: 'auth_url', url: invalidUrl.href });
        throw new Error('must fail during notify');
      },
      async refresh(c) {
        return c;
      },
    };
    const driver = createPiChatGPTOAuthDriver({
      oauth: port,
      openExternal,
      fetch: async () => {
        throw new Error('forbidden');
      },
    });
    await expect(
      driver.login({
        hostId,
        enablePlan: false,
        signal: new AbortController().signal,
        onIssuedClient: async () => undefined,
        onBrowserFallback: (fallback) => {
          fallbacks.push(fallback);
        },
      }),
    ).rejects.toMatchObject({ code: 'invalid-callback' });
    expect(openExternal).not.toHaveBeenCalled();
    expect(fallbacks).toHaveLength(0);
  });
  it('distinguishes an accepted browser request from a later supplier failure without emitting a success event', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    logger.warn.mockClear();
    const a = attempt(),
      hostId = randomUUID();
    const error = Object.assign(new Error('synthetic-private-response'), {
      code: 'openai-oauth-invalid-response',
    });
    const port: ChatGPTPiOAuthPort = {
      chatGPTDesktopInterfaceVersion: 1,
      async login(interaction, options) {
        await options!.openaiChatGPT!.onAttempt(a);
        interaction.notify({ type: 'auth_url', url: url(a, hostId).href });
        await options!.openaiChatGPT!.onIssuedClient('issued');
        throw error;
      },
      async refresh(c) {
        return c;
      },
    };
    try {
      const driver = createPiChatGPTOAuthDriver({
        oauth: port,
        openExternal: async () => undefined,
        fetch: async () => {
          throw new Error('forbidden');
        },
      });
      await expect(
        driver.login({
          hostId,
          enablePlan: false,
          signal: new AbortController().signal,
          onIssuedClient: async () => undefined,
        }),
      ).rejects.toBe(error);
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          message: 'ChatGPT action failed',
          phase: 'oauth-start',
          code: 'operation-failed',
          sourceCode: 'openai-oauth-invalid-response',
          attemptValidated: true,
          browserState: 'resolved',
          issuedClientObserved: true,
        }) + '\n',
      );
    } finally {
      stderr.mockRestore();
    }
  });
  it('rebuilds only finite receipt fields and keeps the stderr mirror available when the private logger fails', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    logger.warn.mockClear();
    logger.warn.mockImplementationOnce(() => {
      throw new Error('synthetic-private-log-error');
    });
    const facts: ChatGPTOAuthFailureFacts = {
      sourceCode: 'other',
      attemptValidated: true,
      browserState: 'pending',
      issuedClientObserved: false,
    };
    const withExtras = Object.assign(facts, {
      email: 'synthetic-private-email',
      token: 'synthetic-private-token',
    });
    try {
      expect(() =>
        reportChatGPTFailure('login-oauth', 'operation-failed', withExtras),
      ).not.toThrow();
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          message: 'ChatGPT action failed',
          phase: 'login-oauth',
          code: 'operation-failed',
          sourceCode: 'other',
          attemptValidated: true,
          browserState: 'pending',
          issuedClientObserved: false,
        }) + '\n',
      );
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        {
          phase: 'login-oauth',
          code: 'operation-failed',
          sourceCode: 'other',
          attemptValidated: true,
          browserState: 'pending',
          issuedClientObserved: false,
        },
        'ChatGPT action failed',
      );
    } finally {
      stderr.mockRestore();
    }
  });
  it('retries transient OAuth refresh failures once and maps terminal vs transient codes accurately', async () => {
    const base = {
      type: 'oauth' as const,
      access: 'old-access',
      refresh: 'old-refresh',
      idToken: 'old-id',
      clientId: 'issued',
      expires: Date.now() - 1_000,
      scopes: ['openid'],
    };
    let calls = 0;
    const transientDriver = createPiChatGPTOAuthDriver({
      openExternal: async () => undefined,
      fetch: async () => {
        throw new Error('forbidden');
      },
      oauth: {
        chatGPTDesktopInterfaceVersion: 1,
        async login() {
          throw new Error('unused');
        },
        async refresh(credential) {
          calls++;
          if (calls === 1)
            throw Object.assign(new Error('timed out'), { code: 'openai-oauth-timeout' });
          return {
            ...credential,
            access: 'rotated-access',
            refresh: 'rotated-refresh',
            expires: Date.now() + 3600_000,
          };
        },
      },
    });
    const refreshed = await transientDriver.refresh(base, new AbortController().signal);
    expect(calls).toBe(2);
    expect(refreshed.access).toBe('rotated-access');

    let invalidClientCalls = 0;
    const terminalDriver = createPiChatGPTOAuthDriver({
      openExternal: async () => undefined,
      fetch: async () => {
        throw new Error('forbidden');
      },
      oauth: {
        chatGPTDesktopInterfaceVersion: 1,
        async login() {
          throw new Error('unused');
        },
        async refresh() {
          invalidClientCalls++;
          throw Object.assign(new Error('rejected'), {
            code: 'openai-oauth-token-rejected',
            status: 400,
            oauthCode: 'invalid_client',
          });
        },
      },
    });
    await expect(terminalDriver.refresh(base, new AbortController().signal)).rejects.toMatchObject({
      code: 'reauth-required',
    });
    expect(invalidClientCalls).toBe(1);
  });
});
