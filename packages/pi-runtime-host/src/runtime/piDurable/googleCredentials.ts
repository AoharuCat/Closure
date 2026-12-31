import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { UserRefreshClient, gaxios, type Credentials } from 'google-auth-library';
import { z } from 'zod';
import {
  googleCredentialRefSchema,
  googleCredentialSelectionSchema,
  type GoogleConnection,
  type GoogleCredentialSelection,
  type GoogleCredentialView,
} from '@closure/shared-contracts';
import { getModelDir } from '@closure/shell-core/config/configPathsAndSecrets';
import { createAuthProxyAwareFetch } from '../../auth/authProxyFetch';
import { ProtocolCapabilityError, ProtocolTimeoutError } from '@closure/model-protocols';
import {
  StrictSecretVaultError,
  createVaultUnavailableError,
  decryptSecret,
  encryptSecret,
  getOsEncryptionDiagnostics,
  readVaultFileSync,
  writeVaultFileSync,
} from '@closure/shell-core/security/strictSecretVault';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const secret = z
  .string()
  .min(1)
  .max(16384)
  .regex(/^[\x21-\x7e]+$/);
/** Supported official ADC type only. No executable/external/impersonated or ambient source. */
const authorizedUserSchema = z
  .object({
    type: z.literal('authorized_user'),
    client_id: secret,
    client_secret: secret,
    refresh_token: secret,
    quota_project_id: z.string().min(1).max(256).optional(),
    universe_domain: z.literal('googleapis.com').optional(),
    account: z.string().max(256).optional(),
  })
  .strict();
const tokenSchema = z.object({
  access_token: secret,
  expiry_date: z.number().int().positive(),
  token_type: z
    .string()
    .refine((value) => value.toLowerCase() === 'bearer')
    .optional(),
  scope: z.string().max(16384).optional(),
});
const storedSchema = z
  .object({
    incarnation: googleCredentialRefSchema,
    selection: googleCredentialSelectionSchema,
    source: z
      .object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict(),
    adc: authorizedUserSchema,
    token: tokenSchema.optional(),
  })
  .strict();
type Stored = z.infer<typeof storedSchema>;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const error = (code: string) => new ProtocolCapabilityError(`google-${code}`);

function credentialPath(ref: string): string {
  if (!googleCredentialRefSchema.safeParse(ref).success)
    throw error('selected-credential-reference-invalid');
  return join(getModelDir(), 'google-credentials', `${ref.slice('google-selected:'.length)}.json`);
}
function requireEncryption(): void {
  const diag = getOsEncryptionDiagnostics();
  if (diag.available) return;
  const vaultErr = createVaultUnavailableError(diag);
  throw new ProtocolCapabilityError(
    `${vaultErr.message} (google-credential-encryption-unavailable)`,
  );
}
function sourceBytes(file: string): Buffer {
  const bytes = Buffer.alloc(65537);
  let fd: number | undefined;
  let size = 0;
  try {
    fd = openSync(file, 'r');
    while (size < bytes.byteLength) {
      const received = readSync(fd, bytes, size, bytes.byteLength - size, null);
      if (received === 0) break;
      size += received;
    }
  } catch {
    throw error('selected-adc-source-unavailable');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (size > 65536) throw error('credential-file-too-large');
  return bytes.subarray(0, size);
}
function save(ref: string, stored: Stored): string {
  try {
    const ciphertext = encryptSecret(JSON.stringify(stored));
    const serialized = JSON.stringify({ version: 2, ciphertext });
    writeVaultFileSync(credentialPath(ref), serialized);
    return serialized;
  } catch (err) {
    if (
      err instanceof StrictSecretVaultError &&
      (err.code === 'VAULT_WEAK_OS_BACKEND' || err.code === 'VAULT_ENCRYPTION_UNAVAILABLE')
    ) {
      throw new ProtocolCapabilityError(
        `${err.message} (google-credential-encryption-unavailable)`,
      );
    }
    throw error('credential-store-failed');
  }
}

/** Main-only official authorized_user ADC import; selection comes from explicit Settings fields. */
export function importSelectedGoogleCredential(
  file: string,
  input: GoogleCredentialSelection,
): GoogleCredentialView {
  requireEncryption();
  const selection = googleCredentialSelectionSchema.safeParse(input);
  if (!selection.success) throw error('credential-selection-invalid');
  const path = resolve(file);
  const bytes = sourceBytes(path);
  let adc: Stored['adc'];
  try {
    adc = authorizedUserSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw error('selected-adc-authorized-user-required');
  }
  const credentialRef = `google-selected:${randomUUID()}`;
  mkdirSync(join(getModelDir(), 'google-credentials'), { recursive: true });
  save(credentialRef, {
    incarnation: credentialRef,
    selection: selection.data,
    source: { path, sha256: digest(bytes) },
    adc,
  });
  return {
    credentialRef,
    ...selection.data,
    sourceType: 'authorized_user',
    principal: 'unknown',
    quotaProject: 'unknown',
    billingProject: 'unknown',
  };
}

export interface SelectedGoogleAuth {
  readonly accessToken: string;
  /** Stable selected source/registration. Token renewal does not replace the credential. */
  readonly assertCurrent: () => void;
  /** Source plus expiry qualification immediately before model dispatch. */
  readonly assertDispatchCurrent: () => void;
}
export interface SelectedGoogleAuthOptions {
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
  /** Existing native preparation/selected-model authority, rechecked around refresh I/O. */
  readonly assertCurrent?: () => void | Promise<void>;
  /** Entire refresh deadline including response body. Default and maximum: 30 seconds. */
  readonly timeoutMs?: number;
}

function assertActive(signal: AbortSignal): void {
  if (!signal.aborted) return;
  if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError')
    throw new ProtocolTimeoutError('google-selected-adc-refresh-timeout');
  throw signal.reason ?? new DOMException('google-selected-adc-refresh-cancelled', 'AbortError');
}
function cancellable<T>(promise: Promise<T>, signal: AbortSignal, cancel?: () => void): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      cancel?.();
      try {
        assertActive(signal);
      } catch (failure) {
        reject(failure);
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolvePromise, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

// Ordering only, scoped to this Main credential. Every waiter retains its own
// cancellation, authority and transport; an aborted owner never owns a sibling.
const renewalTurns = new Map<string, Promise<void>>();
async function acquireRenewal(path: string, signal: AbortSignal): Promise<() => void> {
  const previous = renewalTurns.get(path) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((done) => {
    release = done;
  });
  const tail = previous.then(() => turn);
  renewalTurns.set(path, tail);
  const unlock = () => {
    release();
    void tail.then(() => {
      if (renewalTurns.get(path) === tail) renewalTurns.delete(path);
    });
  };
  try {
    await cancellable(previous, signal);
    assertActive(signal);
    return unlock;
  } catch (failure) {
    unlock();
    throw failure;
  }
}

/** Never uses GoogleAuth/getApplicationDefault, environment, gcloud, home, metadata or a model SDK. */
export async function resolveSelectedGoogleAuth(
  connection: GoogleConnection,
  options: SelectedGoogleAuthOptions = {},
): Promise<SelectedGoogleAuth | undefined> {
  if (connection.channel !== 'vertex') return undefined;
  requireEncryption();
  const path = credentialPath(connection.credentialRef);
  const read = (): string => {
    try {
      const text = readVaultFileSync(path);
      if (text === null) throw error('selected-credential-unavailable');
      return text;
    } catch {
      throw error('selected-credential-unavailable');
    }
  };
  const decode = (serialized: string, code: string): Stored => {
    try {
      const record = z
        .object({ version: z.literal(2), ciphertext: z.string().min(1) })
        .strict()
        .parse(JSON.parse(serialized));
      return storedSchema.parse(
        JSON.parse(decryptSecret(record.ciphertext, { acceptLegacyRawBase64: true })),
      );
    } catch (err) {
      if (
        err instanceof StrictSecretVaultError &&
        (err.code === 'VAULT_WEAK_OS_BACKEND' || err.code === 'VAULT_ENCRYPTION_UNAVAILABLE')
      ) {
        throw new ProtocolCapabilityError(
          `${err.message} (google-credential-encryption-unavailable)`,
        );
      }
      throw error(code);
    }
  };
  let stored = decode(read(), 'selected-credential-unreadable');
  const selected = stored;
  const registration = (value: Stored) => {
    const { refresh_token: _refreshToken, ...registration } = value.adc;
    return JSON.stringify(registration);
  };
  const assertSource = () => {
    if (
      selected.incarnation !== connection.credentialRef ||
      selected.selection.identity !== connection.identity ||
      selected.selection.project !== connection.project ||
      selected.selection.location !== connection.location
    ) {
      throw error('selected-credential-identity-mismatch');
    }
    const current = decode(read(), 'selected-credential-changed');
    if (
      current.incarnation !== selected.incarnation ||
      JSON.stringify(current.selection) !== JSON.stringify(selected.selection) ||
      current.source.path !== selected.source.path ||
      current.source.sha256 !== selected.source.sha256 ||
      registration(current) !== registration(selected)
    )
      throw error('selected-credential-changed');
    if (digest(sourceBytes(selected.source.path)) !== selected.source.sha256)
      throw error('selected-adc-source-changed');
    return current;
  };
  const timeout = options.timeoutMs ?? 30000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 30000)
    throw error('selected-adc-refresh-deadline-invalid');
  const deadline = AbortSignal.timeout(Math.ceil(timeout));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const revalidate = async () => {
    assertActive(signal);
    await cancellable(
      Promise.resolve().then(() => options.assertCurrent?.()),
      signal,
    );
    assertActive(signal);
    assertSource();
  };
  assertSource();
  await revalidate();
  if (!stored.token || stored.token.expiry_date <= Date.now() + 30000) {
    const unlock = await acquireRenewal(path, signal);
    try {
      await revalidate();
      stored = assertSource();
      if (!stored.token || stored.token.expiry_date <= Date.now() + 30000) {
        let physicalStarted = false;
        const transport: typeof globalThis.fetch = async (input, init) => {
          await revalidate();
          if (String(input) !== TOKEN_URL || init?.method !== 'POST' || physicalStarted)
            throw error('selected-adc-refresh-route-refused');
          physicalStarted = true;
          const pending = (options.fetch ?? createAuthProxyAwareFetch())(input, {
            ...init,
            signal,
            redirect: 'error',
          });
          // Stop may win while headers are resolving, before ownership of the body reader.
          void pending.then(
            (response) => {
              if (signal.aborted) void response.body?.cancel().catch(() => undefined);
            },
            () => undefined,
          );
          const response = await cancellable(pending, signal);
          const reader = response.body?.getReader();
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            if (reader)
              for (;;) {
                const part = await cancellable(reader.read(), signal, () => {
                  void reader.cancel().catch(() => undefined);
                });
                if (part.done) break;
                size += part.value.byteLength;
                if (size > 65536) throw error('selected-adc-refresh-response-too-large');
                chunks.push(part.value);
              }
          } finally {
            if (reader) {
              void reader.cancel().catch(() => undefined);
              reader.releaseLock();
            }
          }
          await revalidate();
          return new Response(new Uint8Array(Buffer.concat(chunks)), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        };
        // Public Gaxios options/interceptor: the library's refresh method sets retry:true.
        const transporter = new gaxios.Gaxios({ fetchImplementation: transport, signal, timeout });
        transporter.interceptors.request.add({
          resolved: async (request) => ({
            ...request,
            signal,
            retry: false,
            retryConfig: { retry: 0 },
            redirect: 'error',
          }),
        });
        const client = new UserRefreshClient({ transporter, useAuthRequestParameters: false });
        client.fromJSON(stored.adc);
        let issued: Credentials | undefined;
        client.on('tokens', (tokens) => {
          issued = { ...tokens };
        });
        try {
          await cancellable(client.refreshAccessToken(), signal);
          await revalidate();
          const token = tokenSchema.safeParse(issued);
          if (!token.success || token.data.expiry_date <= Date.now())
            throw error('selected-adc-refresh-result-invalid');
          const rotated = issued?.refresh_token;
          if (rotated !== undefined && !secret.safeParse(rotated).success)
            throw error('selected-adc-refresh-result-invalid');
          const updated: Stored = {
            ...stored,
            adc: { ...stored.adc, ...(rotated ? { refresh_token: rotated } : {}) },
            token: token.data,
          };
          // Renewal is serialized; reject changed incarnation/source/registration,
          // while cache and refresh-token rotation retain the same selected identity.
          assertSource();
          save(connection.credentialRef, updated);
          stored = updated;
        } catch (failure) {
          assertActive(signal);
          assertSource();
          if (failure instanceof ProtocolCapabilityError) throw failure;
          // Gaxios errors retain request bodies/tokens. Never expose message/config/cause.
          throw error('selected-adc-refresh-failed');
        }
      }
    } finally {
      unlock();
    }
  }
  const assertCurrent = () => {
    assertSource();
  };
  const assertDispatchCurrent = () => {
    assertSource();
    if (!stored.token || stored.token.expiry_date <= Date.now())
      throw error('selected-credential-expired');
  };
  assertActive(signal);
  assertDispatchCurrent();
  return { accessToken: stored.token!.access_token, assertCurrent, assertDispatchCurrent };
}
