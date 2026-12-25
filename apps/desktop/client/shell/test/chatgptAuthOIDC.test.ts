import { beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createChatGPTOIDCVerifier } from '@closure/pi-runtime-host/auth/chatgpt/oidc';
import { AUTH_ORIGIN, AUTHORIZE_URL, TOKEN_URL } from '@closure/pi-runtime-host/auth/chatgpt/types';

let pair: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => {
  pair = await generateKeyPair('RS256');
});
const now = 1_800_000_000_000;
const signal = () => new AbortController().signal;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const discovery = () =>
  Response.json({
    issuer: AUTH_ORIGIN,
    authorization_endpoint: AUTHORIZE_URL,
    token_endpoint: TOKEN_URL,
    jwks_uri: `${AUTH_ORIGIN}/.well-known/jwks.json`,
  });
async function token(
  overrides: Record<string, unknown> = {},
  key = pair.privateKey,
  kid = 'local-key',
) {
  return new SignJWT({
    sub: 'verified-subject',
    email: 'same@example.invalid',
    nonce: 'nonce',
    iat: now / 1000,
    exp: now / 1000 + 3600,
    iss: AUTH_ORIGIN,
    aud: 'issued-client',
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .sign(key);
}
async function verifier(keys = pair.publicKey) {
  const jwk = { ...(await exportJWK(keys)), kid: 'local-key', alg: 'RS256', use: 'sig' };
  let calls = 0;
  const fetcher: typeof fetch = async (input) => {
    calls++;
    const url = String(input);
    if (url.endsWith('openid-configuration'))
      return Response.json({
        issuer: AUTH_ORIGIN,
        authorization_endpoint: AUTHORIZE_URL,
        token_endpoint: TOKEN_URL,
        jwks_uri: `${AUTH_ORIGIN}/.well-known/jwks.json`,
      });
    if (url.endsWith('jwks.json')) return Response.json({ keys: [jwk] });
    throw new Error('network forbidden');
  };
  return { verifier: createChatGPTOIDCVerifier(fetcher, () => now), calls: () => calls };
}
describe('signed ChatGPT identity boundary', () => {
  it('verifies JOSE signature/issuer/audience/expiry/nonce and caches pinned discovery', async () => {
    const setup = await verifier();
    expect(await setup.verifier.verify(await token(), 'issued-client', 'nonce', signal())).toEqual({
      issuer: AUTH_ORIGIN,
      subject: 'verified-subject',
      email: 'same@example.invalid',
    });
    await setup.verifier.verify(await token(), 'issued-client', 'nonce', signal());
    expect(setup.calls()).toBe(2);
  });
  it.each([
    [{ iss: 'https://evil.invalid' }, 'issuer'],
    [{ aud: 'other-client' }, 'audience'],
    [{ exp: now / 1000 - 60 }, 'expiry'],
    [{ nonce: 'wrong' }, 'nonce'],
    [{ sub: '' }, 'subject'],
    [{ exp: undefined }, 'missing expiry'],
    [{ iat: now / 1000 + 120 }, 'future issue time'],
    [{ azp: 'other' }, 'authorized party'],
    [{ aud: ['issued-client', 'another'] }, 'multi-audience authorized party'],
  ])('rejects %s (%s)', async (claims, _label) => {
    const setup = await verifier();
    await expect(
      setup.verifier.verify(await token(claims), 'issued-client', 'nonce', signal()),
    ).rejects.toMatchObject({ code: 'invalid-identity' });
  });
  it('rejects a signature from an untrusted local key', async () => {
    const other = await generateKeyPair('RS256');
    const setup = await verifier();
    await expect(
      setup.verifier.verify(await token({}, other.privateKey), 'issued-client', 'nonce', signal()),
    ).rejects.toMatchObject({ code: 'invalid-identity' });
  });
  it('does not follow discovery endpoints supplied by an attacker', async () => {
    let calls = 0;
    const setup = createChatGPTOIDCVerifier(
      async () => {
        calls++;
        return Response.json({
          issuer: AUTH_ORIGIN,
          authorization_endpoint: AUTHORIZE_URL,
          token_endpoint: TOKEN_URL,
          jwks_uri: 'https://evil.invalid/keys',
        });
      },
      () => now,
    );
    await expect(
      setup.verify(await token(), 'issued-client', 'nonce', signal()),
    ).rejects.toMatchObject({ code: 'invalid-identity' });
    expect(calls).toBe(1);
  });
  it('rejects unsigned JWT and cancellation without exposing the original body', async () => {
    const setup = await verifier();
    await expect(
      setup.verifier.verify(
        'eyJhbGciOiJub25lIn0.eyJzdWIiOiJzZWNyZXQifQ.',
        'issued-client',
        'nonce',
        signal(),
      ),
    ).rejects.toMatchObject({ message: 'invalid-identity' });
    const controller = new AbortController();
    controller.abort('secret');
    await expect(
      setup.verifier.verify(await token(), 'issued-client', 'nonce', controller.signal),
    ).rejects.toMatchObject({ message: 'cancelled' });
  });
  it('one cancelled discovery caller cannot cancel an unrelated identity verification', async () => {
    const jwk = {
      ...(await exportJWK(pair.publicKey)),
      kid: 'local-key',
      alg: 'RS256',
      use: 'sig',
    };
    let discoveryCalls = 0;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).endsWith('openid-configuration')) {
        discoveryCalls++;
        if (discoveryCalls === 1)
          return new Promise((_resolve, reject) => {
            init!.signal!.addEventListener(
              'abort',
              () => reject(new DOMException('aborted', 'AbortError')),
              { once: true },
            );
          });
        return discovery();
      }
      return Response.json({ keys: [jwk] });
    };
    const verifier = createChatGPTOIDCVerifier(fetcher, () => now),
      signed = await token(),
      first = new AbortController();
    const one = verifier.verify(signed, 'issued-client', 'nonce', first.signal);
    const two = verifier.verify(signed, 'issued-client', 'nonce', signal());
    const settled = Promise.allSettled([one, two]);
    first.abort();
    const results = await settled;
    expect(results[0]).toMatchObject({ status: 'rejected', reason: { code: 'cancelled' } });
    expect(results[1]).toMatchObject({
      status: 'fulfilled',
      value: { subject: 'verified-subject' },
    });
    expect(discoveryCalls).toBe(2);
  });
  it('concurrent unknown-kid rotations capture independent validated keysets', async () => {
    const nextA = await generateKeyPair('RS256'),
      nextB = await generateKeyPair('RS256');
    const document = async (key: typeof pair.publicKey, kid: string) => ({
      keys: [{ ...(await exportJWK(key)), kid, alg: 'RS256', use: 'sig' }],
    });
    const original = await document(pair.publicKey, 'local-key'),
      a = await document(nextA.publicKey, 'next-A'),
      b = await document(nextB.publicKey, 'next-B');
    const gateA = deferred<Response>(),
      gateB = deferred<Response>();
    let keyCalls = 0;
    const verifier = createChatGPTOIDCVerifier(
      async (input) => {
        if (String(input).endsWith('openid-configuration')) return discovery();
        keyCalls++;
        return keyCalls === 1
          ? Response.json(original)
          : keyCalls === 2
            ? gateA.promise
            : gateB.promise;
      },
      () => now,
    );
    await verifier.verify(await token(), 'issued-client', 'nonce', signal());
    const tokenA = await token({}, nextA.privateKey, 'next-A'),
      tokenB = await token({}, nextB.privateKey, 'next-B');
    const one = verifier.verify(tokenA, 'issued-client', 'nonce', signal()),
      two = verifier.verify(tokenB, 'issued-client', 'nonce', signal());
    const settled = Promise.allSettled([one, two]);
    try {
      await vi.waitFor(() => expect(keyCalls).toBe(3));
      gateB.resolve(Response.json(b));
      gateA.resolve(Response.json(a));
      expect(await settled).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
    } finally {
      gateA.resolve(Response.json(a));
      gateB.resolve(Response.json(b));
      await settled;
    }
  });
});
