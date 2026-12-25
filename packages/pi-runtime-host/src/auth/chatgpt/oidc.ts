import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { ChatGPTFault, checkAbort } from './errors';
import { AUTH_ORIGIN, AUTHORIZE_URL, TOKEN_URL, type VerifiedIdentity } from './types';
import { fetchChatGPT, readChatGPTJSON } from './transport';

const DISCOVERY = `${AUTH_ORIGIN}/.well-known/openid-configuration`;
const JWKS = `${AUTH_ORIGIN}/.well-known/jwks.json`;
export interface ChatGPTOIDCVerifier {
  verify(
    idToken: string,
    clientId: string,
    nonce: string | undefined,
    signal: AbortSignal,
  ): Promise<VerifiedIdentity>;
}

/** Maintained JOSE validation. Discovery/keys fetched only from pinned production URLs. */
export function createChatGPTOIDCVerifier(
  fetchImpl: typeof fetch,
  now = () => Date.now(),
): ChatGPTOIDCVerifier {
  let cached: { keys: ReturnType<typeof createLocalJWKSet>; expires: number } | undefined;
  let loadSequence = 0;
  async function load(
    signal: AbortSignal,
    force = false,
  ): Promise<ReturnType<typeof createLocalJWKSet>> {
    if (!force && cached && cached.expires > now()) return cached.keys;
    // Cache misses belong to their caller. One caller's abort never owns another's transport.
    const sequence = ++loadSequence;
    const get = async (url: string) => {
      const response = await fetchChatGPT(fetchImpl, url, {
        signal,
        headers: { accept: 'application/json' },
      });
      if (!response.ok) throw new ChatGPTFault('invalid-identity');
      return (await readChatGPTJSON(response, signal)) as Record<string, unknown>;
    };
    const discovery = await get(DISCOVERY);
    if (
      discovery.issuer !== AUTH_ORIGIN ||
      discovery.authorization_endpoint !== AUTHORIZE_URL ||
      discovery.token_endpoint !== TOKEN_URL ||
      discovery.jwks_uri !== JWKS
    )
      throw new ChatGPTFault('invalid-identity');
    const document = await get(JWKS);
    const keys = createLocalJWKSet(document as unknown as JSONWebKeySet);
    if (sequence === loadSequence) cached = { keys, expires: now() + 5 * 60_000 };
    return keys;
  }
  return {
    async verify(idToken, clientId, nonce, signal) {
      signal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      try {
        checkAbort(signal);
        let keys = await load(signal);
        checkAbort(signal);
        let result;
        try {
          result = await jwtVerify(idToken, keys, {
            issuer: AUTH_ORIGIN,
            audience: clientId,
            algorithms: ['RS256', 'ES256'],
            clockTolerance: 30,
            currentDate: new Date(now()),
            requiredClaims: ['sub', 'exp', 'iat', ...(nonce ? ['nonce'] : [])],
          });
        } catch (error) {
          // A newly published kid warrants one JWKS refresh, never a signature-error retry.
          if ((error as { code?: string }).code !== 'ERR_JWKS_NO_MATCHING_KEY') throw error;
          keys = await load(signal, true);
          result = await jwtVerify(idToken, keys, {
            issuer: AUTH_ORIGIN,
            audience: clientId,
            algorithms: ['RS256', 'ES256'],
            clockTolerance: 30,
            currentDate: new Date(now()),
            requiredClaims: ['sub', 'exp', 'iat', ...(nonce ? ['nonce'] : [])],
          });
        }
        checkAbort(signal);
        const claims = result.payload;
        if (
          !claims.sub?.trim() ||
          (nonce !== undefined && claims.nonce !== nonce) ||
          (claims.azp !== undefined && claims.azp !== clientId) ||
          (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== clientId) ||
          typeof claims.iat !== 'number' ||
          claims.iat > now() / 1000 + 30
        )
          throw new ChatGPTFault('invalid-identity');
        return {
          issuer: AUTH_ORIGIN,
          subject: claims.sub,
          ...(typeof claims.email === 'string' && claims.email.length <= 254
            ? { email: claims.email }
            : {}),
        };
      } catch (error) {
        checkAbort(signal);
        throw error instanceof ChatGPTFault ? error : new ChatGPTFault('invalid-identity');
      }
    },
  };
}
