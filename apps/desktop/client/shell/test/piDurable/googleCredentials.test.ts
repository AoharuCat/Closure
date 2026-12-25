import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  googleCredentialViewSchema,
  type GoogleConnection,
  type GoogleCredentialSelection,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { googleEndpoint } from '@closure/pi-runtime-host/runtime/piDurable/googleNative';

const state = vi.hoisted(() => ({
  dir: '',
  encryption: true,
  backend: 'gnome_libsecret',
  traceSource: '',
  wholeReads: 0,
  reads: [] as { requested: number; received: number }[],
  afterSourceRead: undefined as (() => void) | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const traced = new Set<number>();
  const afterRead = () => {
    const callback = state.afterSourceRead;
    state.afterSourceRead = undefined;
    callback?.();
  };
  return {
    ...actual,
    openSync: ((file, flags, mode) => {
      const fd = actual.openSync(file, flags, mode);
      if (String(file) === state.traceSource) traced.add(fd);
      return fd;
    }) as typeof actual.openSync,
    readSync: ((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      const received = actual.readSync(fd, buffer, offset, length, position);
      if (traced.has(fd)) {
        state.reads.push({ requested: length, received });
        afterRead();
      }
      return received;
    }) as typeof actual.readSync,
    closeSync: ((fd: number) => {
      traced.delete(fd);
      actual.closeSync(fd);
    }) as typeof actual.closeSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const result = actual.readFileSync(...args);
      if (String(args[0]) === state.traceSource) {
        state.wholeReads++;
        afterRead();
      }
      return result;
    }) as typeof actual.readFileSync,
  };
});
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  getModelDir: () => state.dir,
}));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => state.encryption,
    getSelectedStorageBackend: () => state.backend,
    encryptString: (value: string) => Buffer.from(value).map((byte) => byte ^ 90),
    decryptString: (value: Buffer) => Buffer.from(value.map((byte) => byte ^ 90)).toString('utf8'),
  },
}));
import {
  importSelectedGoogleCredential,
  resolveSelectedGoogleAuth,
} from '@closure/pi-runtime-host/runtime/piDurable/googleCredentials';

const selection: GoogleCredentialSelection = {
  identity: 'unverified user label',
  project: 'selected-project',
  location: 'us-central1',
};
const adc = {
  type: 'authorized_user',
  client_id: 'synthetic-client.apps.googleusercontent.com',
  client_secret: 'synthetic-client-secret',
  refresh_token: 'synthetic-refresh-token',
  quota_project_id: 'unverified-quota-project',
  account: 'unverified@example.invalid',
  universe_domain: 'googleapis.com',
};
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const token = (extra: object = {}) => ({
  access_token: 'synthetic-access-token',
  token_type: 'Bearer',
  expires_in: 3600,
  ...extra,
});
function fixture(value: object = adc, name = 'selected ADC 中文.json') {
  const file = join(state.dir, name);
  writeFileSync(file, JSON.stringify(value));
  const view = importSelectedGoogleCredential(file, selection);
  const connection: GoogleConnection = {
    channel: 'vertex',
    ...selection,
    credentialRef: view.credentialRef,
  };
  const store = join(
    state.dir,
    'google-credentials',
    `${view.credentialRef.slice('google-selected:'.length)}.json`,
  );
  return { file, view, connection, store };
}
function stored(file: string) {
  const record = JSON.parse(readFileSync(file, 'utf8')) as { ciphertext: string };
  const rawB64 = record.ciphertext.startsWith('csv1:')
    ? record.ciphertext.slice('csv1:'.length)
    : record.ciphertext;
  return JSON.parse(
    Buffer.from(Buffer.from(rawB64, 'base64').map((byte) => byte ^ 90)).toString('utf8'),
  );
}
function writeStored(file: string, value: unknown) {
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      ciphertext: Buffer.from(Buffer.from(JSON.stringify(value)).map((byte) => byte ^ 90)).toString(
        'base64',
      ),
    }),
  );
}
function deferred() {
  let enter!: () => void;
  const entered = new Promise<void>((resolvePromise) => {
    enter = resolvePromise;
  });
  return { entered, enter };
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'google-adc-'));
  state.encryption = true;
  state.backend = 'gnome_libsecret';
  state.traceSource = '';
  state.wholeReads = 0;
  state.reads = [];
  state.afterSourceRead = undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('unexpected external fetch'))),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(resolve(state.dir).startsWith(resolve(tmpdir()) + sep)).toBe(true);
  rmSync(state.dir, { recursive: true, force: true });
});

describe('D4 ADC coordination and source boundaries', () => {
  // A macrotask allows resolver microtasks to reach the held credential turn;
  // the owner HTTP response remains explicitly gated throughout.
  const queuedTurn = () => new Promise<void>((done) => setImmediate(done));
  it('shares one serialized renewal result between concurrent selected requests', async () => {
    const { connection } = fixture();
    const started = deferred();
    const finish = deferred();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      started.enter();
      await finish.entered;
      return json(token());
    });
    const first = resolveSelectedGoogleAuth(connection, { fetch });
    await started.entered;
    const second = resolveSelectedGoogleAuth(connection, { fetch });
    await queuedTurn();
    finish.enter();
    const [a, b] = await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(a?.accessToken).toBe(b?.accessToken);
    expect(() => a!.assertCurrent()).not.toThrow();
    expect(() => b!.assertCurrent()).not.toThrow();
  });
  it('keeps an issued guard current after ordinary cached-token renewal and refresh-token rotation', async () => {
    const { connection, store } = fixture();
    const first = await resolveSelectedGoogleAuth(connection, { fetch: async () => json(token()) });
    const cache = stored(store);
    cache.token.expiry_date = Date.now() - 1;
    writeStored(store, cache);
    const next = await resolveSelectedGoogleAuth(connection, {
      fetch: async () =>
        json(
          token({ access_token: 'synthetic-new-access', refresh_token: 'synthetic-new-refresh' }),
        ),
    });
    expect(next?.accessToken).toBe('synthetic-new-access');
    expect(() => first!.assertCurrent()).not.toThrow();
    expect(() => next!.assertCurrent()).not.toThrow();
  });
  it.each(['selection', 'incarnation', 'source', 'registration'] as const)(
    'still rejects changed %s on an issued credential guard',
    async (field) => {
      const { connection, store } = fixture();
      const auth = await resolveSelectedGoogleAuth(connection, {
        fetch: async () => json(token()),
      });
      const cache = stored(store);
      if (field === 'selection') cache.selection.identity = 'different selected identity';
      if (field === 'incarnation')
        cache.incarnation = 'google-selected:00000000-0000-0000-0000-000000000002';
      if (field === 'source')
        cache.source.path = join(state.dir, 'never-follow-this-replaced-source.json');
      if (field === 'registration') cache.adc.client_id = 'different-registration';
      writeStored(store, cache);
      expect(() => auth!.assertCurrent()).toThrow('credential-changed');
      expect(() => auth!.assertDispatchCurrent()).toThrow('credential-changed');
    },
  );
  it('cancels a queued caller without cancelling the active owner or blocking the next caller', async () => {
    const { connection } = fixture();
    const started = deferred();
    const finish = deferred();
    let ownerSignal: AbortSignal | null | undefined;
    const owner = resolveSelectedGoogleAuth(connection, {
      fetch: async (_input, init) => {
        ownerSignal = init?.signal;
        started.enter();
        await finish.entered;
        return json(token());
      },
    });
    await started.entered;
    const controller = new AbortController();
    const otherFetch = vi.fn<typeof globalThis.fetch>(async () => json(token()));
    const waiter = resolveSelectedGoogleAuth(connection, {
      signal: controller.signal,
      fetch: otherFetch,
    });
    await queuedTurn();
    controller.abort();
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
    expect(ownerSignal?.aborted).toBe(false);
    finish.enter();
    await owner;
    await resolveSelectedGoogleAuth(connection, { fetch: otherFetch });
    expect(otherFetch).not.toHaveBeenCalled();
  });
  it('releases an aborted renewal owner so a legitimate waiter can refresh with its own transport', async () => {
    const { connection } = fixture();
    const started = deferred();
    const controller = new AbortController();
    const first = resolveSelectedGoogleAuth(connection, {
      signal: controller.signal,
      fetch: async () => {
        started.enter();
        return new Promise(() => undefined);
      },
    });
    await started.entered;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(token()));
    const second = resolveSelectedGoogleAuth(connection, { fetch });
    await queuedTurn();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const auth = await second;
    expect(auth?.accessToken).toBe('synthetic-access-token');
    expect(fetch).toHaveBeenCalledOnce();
    auth!.assertCurrent();
  });
  it('bounds a queued caller deadline without cancelling the owner', async () => {
    const { connection } = fixture();
    const started = deferred();
    const finish = deferred();
    let ownerSignal: AbortSignal | null | undefined;
    const owner = resolveSelectedGoogleAuth(connection, {
      fetch: async (_input, init) => {
        ownerSignal = init?.signal;
        started.enter();
        await finish.entered;
        return json(token());
      },
    });
    await started.entered;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(token()));
    await expect(resolveSelectedGoogleAuth(connection, { timeoutMs: 100, fetch })).rejects.toThrow(
      'refresh-timeout',
    );
    expect(ownerSignal?.aborted).toBe(false);
    finish.enter();
    await owner;
    expect(fetch).not.toHaveBeenCalled();
  });
  it('releases cancellation while post-refresh authority is awaiting and leaves the next request usable', async () => {
    const { connection } = fixture();
    const blocked = deferred();
    const controller = new AbortController();
    let received = false;
    const first = resolveSelectedGoogleAuth(connection, {
      signal: controller.signal,
      fetch: async () => {
        received = true;
        return json(token());
      },
      assertCurrent: () => {
        if (received) {
          blocked.enter();
          return new Promise<void>(() => undefined);
        }
      },
    });
    await blocked.entered;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(token()));
    const second = resolveSelectedGoogleAuth(connection, { fetch });
    await queuedTurn();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect((await second)?.accessToken).toBe('synthetic-access-token');
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('still refuses a selected source change for the owner and queued caller', async () => {
    const { connection, file, store } = fixture();
    const before = readFileSync(store, 'utf8');
    const started = deferred();
    const finish = deferred();
    const first = resolveSelectedGoogleAuth(connection, {
      fetch: async () => {
        started.enter();
        await finish.entered;
        return json(token());
      },
    });
    await started.entered;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json(token()));
    const second = resolveSelectedGoogleAuth(connection, { fetch });
    await queuedTurn();
    writeFileSync(file, JSON.stringify({ ...adc, client_id: 'changed-registration' }));
    finish.enter();
    const results = await Promise.allSettled([first, second]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason.message).toContain('source-changed');
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(readFileSync(store, 'utf8')).toBe(before);
  });
  it('bounds an oversized external ADC read to the existing64KiB plus one sentinel byte', () => {
    const file = join(state.dir, 'oversized.json');
    writeFileSync(file, Buffer.alloc(1024 * 1024, 32));
    state.traceSource = file;
    expect(() => importSelectedGoogleCredential(file, selection)).toThrow('file-too-large');
    expect(state.wholeReads).toBe(0);
    expect(state.reads.length).toBeGreaterThan(0);
    expect(state.reads.reduce((sum, read) => sum + read.received, 0)).toBe(65537);
    expect(state.reads.every((read) => read.requested <= 65537)).toBe(true);
  });
  it('detects source growth beyond64KiB while reading rather than trusting an initial size', () => {
    const file = join(state.dir, 'growing.json');
    const original = JSON.stringify(adc).padEnd(65536, ' ');
    writeFileSync(file, original);
    state.traceSource = file;
    state.afterSourceRead = () => writeFileSync(file, original + ' ');
    expect(() => importSelectedGoogleCredential(file, selection)).toThrow('file-too-large');
    expect(state.wholeReads).toBe(0);
    expect(state.reads.reduce((sum, read) => sum + read.received, 0)).toBe(65537);
  });
  it('accepts exactly64KiB with the same bounded source checks', async () => {
    const file = join(state.dir, 'boundary.json');
    writeFileSync(file, JSON.stringify(adc).padEnd(65536, ' '));
    state.traceSource = file;
    const view = importSelectedGoogleCredential(file, selection);
    const auth = await resolveSelectedGoogleAuth(
      { channel: 'vertex', ...selection, credentialRef: view.credentialRef },
      { fetch: async () => json(token()) },
    );
    auth!.assertCurrent();
    expect(state.wholeReads).toBe(0);
    expect(state.reads.every((read) => read.requested <= 65537)).toBe(true);
  });
});

describe('selected official authorized_user ADC in Main', () => {
  it('imports the selected official file, encrypts secrets/source, and exposes only unknown-principal metadata', () => {
    const { file, view, store } = fixture();
    expect(googleCredentialViewSchema.parse(view)).toEqual({
      ...selection,
      credentialRef: view.credentialRef,
      sourceType: 'authorized_user',
      principal: 'unknown',
      quotaProject: 'unknown',
      billingProject: 'unknown',
    });
    for (const value of [
      adc.client_secret,
      adc.refresh_token,
      file,
      adc.account,
      adc.quota_project_id,
    ]) {
      expect(JSON.stringify(view)).not.toContain(value);
      expect(readFileSync(store, 'utf8')).not.toContain(value);
    }
    expect(stored(store).adc).toEqual(adc);
    expect(stored(store).selection).toEqual(selection);
    expect(stored(store).incarnation).toBe(view.credentialRef);
    expect(
      googleCredentialViewSchema.safeParse({ ...view, accessToken: 'synthetic-token' }).success,
    ).toBe(false);
  });
  it.each([
    { accessToken: 'prototype-token', expiresAt: 9999999999999, ...selection },
    { ...adc, type: 'service_account', private_key: 'not-a-real-key' },
    { ...adc, type: 'external_account', credential_source: { file: 'never-read' } },
    { ...adc, universe_domain: 'different.invalid' },
    { ...adc, token_uri: 'https://different.invalid/token' },
  ])('refuses unsupported/prototype sources without a fallback', async (source) => {
    const file = join(state.dir, 'unsupported.json');
    writeFileSync(file, JSON.stringify(source));
    expect(() => importSelectedGoogleCredential(file, selection)).toThrow(
      'selected-adc-authorized-user-required',
    );
    expect(existsSync(join(state.dir, 'google-credentials'))).toBe(false);
  });
  it('requires explicit project/location/label and OS encryption before reading a source', () => {
    expect(() =>
      importSelectedGoogleCredential('never-read', { ...selection, project: '' }),
    ).toThrow('selection-invalid');
    state.encryption = false;
    expect(() => importSelectedGoogleCredential('never-read', selection)).toThrow(
      /\[VAULT_ENCRYPTION_UNAVAILABLE\].*encryption-unavailable/,
    );
    if (process.platform === 'linux') {
      state.encryption = true;
      state.backend = 'basic_text';
      expect(() => importSelectedGoogleCredential('never-read', selection)).toThrow(
        /\[VAULT_WEAK_OS_BACKEND\].*encryption-unavailable/,
      );
    }
  });
  it('refreshes through the actual official client with one selected request-local token POST', async () => {
    const { connection } = fixture();
    const authority = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(String(input)).toBe(TOKEN_URL);
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const body = new URLSearchParams(String(init?.body));
      expect(Object.fromEntries(body)).toEqual({
        grant_type: 'refresh_token',
        refresh_token: adc.refresh_token,
        client_id: adc.client_id,
        client_secret: adc.client_secret,
      });
      expect(new Headers(init?.headers).has('x-goog-user-project')).toBe(false);
      return json(token());
    });
    const auth = await resolveSelectedGoogleAuth(connection, { fetch, assertCurrent: authority });
    expect(auth?.accessToken).toBe('synthetic-access-token');
    auth!.assertCurrent();
    expect(fetch).toHaveBeenCalledOnce();
    expect(authority.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it('reuses the encrypted unexpired token, then rotates only the same source registration when expired', async () => {
    const { connection, store, file } = fixture();
    const source = readFileSync(file, 'utf8');
    const first = vi.fn<typeof globalThis.fetch>(async () =>
      json(token({ refresh_token: 'synthetic-rotated-refresh' })),
    );
    await resolveSelectedGoogleAuth(connection, { fetch: first });
    expect(stored(store).adc.refresh_token).toBe('synthetic-rotated-refresh');
    const cached = vi.fn<typeof globalThis.fetch>();
    expect((await resolveSelectedGoogleAuth(connection, { fetch: cached }))?.accessToken).toBe(
      'synthetic-access-token',
    );
    expect(cached).not.toHaveBeenCalled();
    const saved = stored(store);
    saved.token.expiry_date = Date.now() - 1;
    writeStored(store, saved);
    const second = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('refresh_token')).toBe('synthetic-rotated-refresh');
      expect(body.get('client_id')).toBe(adc.client_id);
      expect(body.get('client_secret')).toBe(adc.client_secret);
      expect(body.has('scope')).toBe(false);
      return json(token({ access_token: 'synthetic-next-access' }));
    });
    expect((await resolveSelectedGoogleAuth(connection, { fetch: second }))?.accessToken).toBe(
      'synthetic-next-access',
    );
    expect(readFileSync(file, 'utf8')).toBe(source);
    expect(second).toHaveBeenCalledOnce();
  });
  it.each([400, 403, 429, 500])(
    'redacts failed refresh %s and does not retry or select another source',
    async (status) => {
      const { connection, store } = fixture();
      const before = readFileSync(store, 'utf8');
      fixture({ ...adc, client_id: 'different-selected-client' }, 'other.json');
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        json(
          {
            error: 'invalid_grant',
            error_description: `${adc.refresh_token} ${adc.client_secret}`,
          },
          status,
        ),
      );
      const failure = await resolveSelectedGoogleAuth(connection, { fetch }).catch(
        (value) => value,
      );
      expect(failure.message).toBe('google-selected-adc-refresh-failed');
      expect(JSON.stringify(failure)).not.toContain(adc.refresh_token);
      expect(failure).not.toHaveProperty('cause');
      expect(failure).not.toHaveProperty('config');
      expect(fetch).toHaveBeenCalledOnce();
      expect(readFileSync(store, 'utf8')).toBe(before);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    },
  );
  it.each([
    { access_token: 'synthetic-access-token', token_type: 'Bearer' },
    token({ expires_in: -1 }),
    token({ expires_in: 0 }),
    token({ access_token: '' }),
    token({ token_type: 'Basic' }),
    token({ refresh_token: 'invalid refresh with spaces' }),
  ])('refuses expired or invalid token replies', async (reply) => {
    const { connection, store } = fixture();
    const before = readFileSync(store, 'utf8');
    await expect(
      resolveSelectedGoogleAuth(connection, { fetch: async () => json(reply) }),
    ).rejects.toThrow('refresh-result-invalid');
    expect(readFileSync(store, 'utf8')).toBe(before);
  });
  it('cancels an in-flight token request before headers', async () => {
    const { connection, store } = fixture();
    const before = readFileSync(store, 'utf8');
    const controller = new AbortController();
    const gate = deferred();
    let signal: AbortSignal | null | undefined;
    const pending = resolveSelectedGoogleAuth(connection, {
      signal: controller.signal,
      fetch: async (_input, init) => {
        signal = init?.signal;
        gate.enter();
        return new Promise(() => undefined);
      },
    });
    await gate.entered;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(signal?.aborted).toBe(true);
    expect(readFileSync(store, 'utf8')).toBe(before);
  });
  it('cancels and closes a partial token response body', async () => {
    const { connection } = fixture();
    const controller = new AbortController();
    const gate = deferred();
    const cancel = vi.fn();
    const pending = resolveSelectedGoogleAuth(connection, {
      signal: controller.signal,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new TextEncoder().encode('{"access_token":"partial'));
              gate.enter();
            },
            cancel,
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await gate.entered;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('bounds a stalled token body with the whole-refresh deadline', async () => {
    const { connection } = fixture();
    const cancel = vi.fn();
    await expect(
      resolveSelectedGoogleAuth(connection, {
        timeoutMs: 200,
        fetch: async () =>
          new Response(
            new ReadableStream({
              start(stream) {
                stream.enqueue(new Uint8Array([123]));
              },
              cancel,
            }),
          ),
      }),
    ).rejects.toThrow('refresh-timeout');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each(['identity', 'project', 'location'] as const)(
    'refuses wrong %s before auth or model HTTP',
    async (key) => {
      const { connection } = fixture();
      const fetch = vi.fn<typeof globalThis.fetch>();
      await expect(
        resolveSelectedGoogleAuth(
          {
            ...connection,
            [key]: key === 'location' ? 'global' : 'other-project',
          } as GoogleConnection,
          { fetch },
        ),
      ).rejects.toThrow('identity-mismatch');
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('refuses a changed or missing selected source even when an access token is cached', async () => {
    const { connection, file } = fixture();
    const auth = await resolveSelectedGoogleAuth(connection, { fetch: async () => json(token()) });
    writeFileSync(file, JSON.stringify({ ...adc, client_id: 'different-registration' }));
    expect(() => auth!.assertCurrent()).toThrow('source-changed');
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(resolveSelectedGoogleAuth(connection, { fetch })).rejects.toThrow(
      'source-changed',
    );
    expect(fetch).not.toHaveBeenCalled();
    rmSync(file);
    await expect(resolveSelectedGoogleAuth(connection, { fetch })).rejects.toThrow(
      'source-unavailable',
    );
  });
  it('does not publish a refresh if the ADC source or encrypted incarnation changed during I/O', async () => {
    const { connection, file, store } = fixture();
    const before = readFileSync(store, 'utf8');
    await expect(
      resolveSelectedGoogleAuth(connection, {
        fetch: async () => {
          writeFileSync(file, JSON.stringify({ ...adc, refresh_token: 'source-replaced' }));
          return json(token());
        },
      }),
    ).rejects.toThrow('source-changed');
    expect(readFileSync(store, 'utf8')).toBe(before);
    writeFileSync(file, JSON.stringify(adc));
    await expect(
      resolveSelectedGoogleAuth(connection, {
        fetch: async () => {
          writeFileSync(store, '{}');
          return json(token());
        },
      }),
    ).rejects.toThrow('credential-changed');
    expect(readFileSync(store, 'utf8')).toBe('{}');
  });
  it('rechecks caller authority before refresh HTTP and refuses an already-cancelled call', async () => {
    const { connection } = fixture();
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      resolveSelectedGoogleAuth(connection, {
        fetch,
        assertCurrent: () => {
          throw new Error('authority revoked');
        },
      }),
    ).rejects.toThrow('authority revoked');
    await expect(
      resolveSelectedGoogleAuth(connection, { fetch, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('selected ADC through the existing physical Pi carrier', () => {
  function selected(connection: GoogleConnection): ResolvedModel {
    return {
      keyId: 'selected-adc',
      modelId: 'gemini-2.5-pro',
      protocol: 'google-vertex',
      capability: 'text',
      apiKey: '',
      baseUrl: googleEndpoint(connection),
      google: connection,
      limits: { contextWindow: 1048576, maxOutputTokens: 65536 },
      thinkingKind: 'gemini',
    };
  }
  const request = {
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user' as const, content: '请用中文回答。' }],
    maxTokens: 1024,
  };
  describe('D4 ADC physical dispatch lifetime', () => {
    const reply = () =>
      json({
        candidates: [
          { content: { role: 'model', parts: [{ text: '已完成' }] }, finishReason: 'STOP' },
        ],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
      });
    it('keeps a successful long response when its dispatched token expires in flight', async () => {
      const { connection } = fixture();
      let clock = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const messages: unknown[] = [];
      const result = await generatePiTextAttempt(selected(connection), request, {
        fetch: async (input) => {
          if (String(input) === TOKEN_URL) return json(token({ expires_in: 61 }));
          clock += 120000;
          return reply();
        },
        native: {
          context: { messages: [{ role: 'user', content: '请用中文回答。', timestamp: 0 }] },
          onMessage: (value) => messages.push(value),
        },
      });
      expect(result).toMatchObject({
        text: '已完成',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      });
      expect(messages).toContainEqual(expect.objectContaining({ stopReason: 'stop' }));
    });
    it('keeps a model request current when another request renews the same cached credential', async () => {
      const { connection, store } = fixture();
      const started = deferred();
      const finish = deferred();
      const first = generatePiTextAttempt(selected(connection), request, {
        fetch: async (input) => {
          if (String(input) === TOKEN_URL) return json(token());
          started.enter();
          await finish.entered;
          return reply();
        },
      });
      await started.entered;
      const cache = stored(store);
      cache.token.expiry_date = Date.now() - 1;
      writeStored(store, cache);
      await resolveSelectedGoogleAuth(connection, {
        fetch: async () => json(token({ access_token: 'synthetic-renewed-token' })),
      });
      finish.enter();
      await expect(first).resolves.toMatchObject({ text: '已完成' });
    });
    it('refuses token expiry before model dispatch after an awaited input qualification', async () => {
      const { connection } = fixture();
      let clock = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const urls: string[] = [];
      await expect(
        generatePiTextAttempt(selected(connection), request, {
          fetch: async (input) => {
            urls.push(String(input));
            return json(token({ expires_in: 61 }));
          },
          native: {
            context: { messages: [{ role: 'user', content: '请用中文回答。', timestamp: 0 }] },
            preparation: {
              assertCurrent: async () => undefined,
              recordHttpInput: async () => {
                clock += 120000;
              },
            } as never,
          },
        }),
      ).rejects.toThrow('credential-expired');
      expect(urls).toEqual([TOKEN_URL]);
    });
    it('still refuses an actual source replacement during a model response', async () => {
      const { connection, file } = fixture();
      const messages: unknown[] = [];
      await expect(
        generatePiTextAttempt(selected(connection), request, {
          fetch: async (input) => {
            if (String(input) === TOKEN_URL) return json(token());
            writeFileSync(file, JSON.stringify({ ...adc, client_id: 'different-source' }));
            return reply();
          },
          native: {
            context: { messages: [{ role: 'user', content: '请用中文回答。', timestamp: 0 }] },
            onMessage: (value) => messages.push(value),
          },
        }),
      ).rejects.toThrow('source-changed');
      expect(messages).not.toContainEqual(expect.objectContaining({ stopReason: 'stop' }));
    });
  });
  it('awaits one official refresh then sends the selected token/project/location through the admitted native model adapter', async () => {
    const { connection } = fixture();
    const model = selected(connection);
    const calls: string[] = [];
    const current = vi.fn();
    const result = await generatePiTextAttempt(model, request, {
      assertGoogleModelCurrent: current,
      fetch: async (input, init) => {
        calls.push(String(input));
        if (String(input) === TOKEN_URL) return json(token());
        expect(String(input)).toBe(`${model.baseUrl}/models/gemini-2.5-pro:generateContent`);
        expect(new Headers(init?.headers).get('authorization')).toBe(
          'Bearer synthetic-access-token',
        );
        expect(new Headers(init?.headers).has('x-goog-api-key')).toBe(false);
        expect(JSON.parse(String(init?.body)).generationConfig.maxOutputTokens).toBe(1024);
        return json({
          candidates: [
            { content: { role: 'model', parts: [{ text: '中文回答' }] }, finishReason: 'STOP' },
          ],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        });
      },
    });
    expect(result.text).toBe('中文回答');
    expect(calls).toEqual([TOKEN_URL, `${model.baseUrl}/models/gemini-2.5-pro:generateContent`]);
    expect(current.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it.each(['project', 'location'] as const)(
    'rejects a different %s before refresh or model HTTP in the carrier',
    async (key) => {
      const { connection } = fixture();
      const fetch = vi.fn<typeof globalThis.fetch>();
      const wrong = {
        ...connection,
        [key]: key === 'location' ? 'global' : 'other-project',
      } as GoogleConnection;
      await expect(generatePiTextAttempt(selected(wrong), request, { fetch })).rejects.toThrow(
        'identity-mismatch',
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('preserves author Stop during token refresh and never starts model HTTP', async () => {
    const { connection } = fixture();
    const controller = new AbortController();
    const gate = deferred();
    const calls: string[] = [];
    const stopped = new DOMException('synthetic author Stop', 'AbortError');
    const result = generatePiTextAttempt(selected(connection), request, {
      signal: controller.signal,
      fetch: async (input) => {
        calls.push(String(input));
        gate.enter();
        return new Promise(() => undefined);
      },
    });
    await gate.entered;
    controller.abort(stopped);
    await expect(result).rejects.toBe(stopped);
    expect(calls).toEqual([TOKEN_URL]);
  });
  it('routes default Vertex ADC token refresh through authProxyFetch without hardcoded noProxy block', async () => {
    const sourceText = readFileSync(
      new URL('../../main/runtime/piDurable/googleCredentials.ts', import.meta.url),
      'utf8',
    );
    expect(sourceText).not.toContain('noProxy: [/.*/]');
    expect(sourceText).toContain('createAuthProxyAwareFetch');

    const { connection } = fixture();
    let seenInit: (RequestInit & { dispatcher?: unknown }) | undefined;
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7890');
    vi.stubEnv('NO_PROXY', '127.0.0.1,localhost,::1');
    const globalFetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(String(input)).toBe(TOKEN_URL);
      seenInit = init as RequestInit & { dispatcher?: unknown };
      return json(token());
    });
    vi.stubGlobal('fetch', globalFetchMock);
    try {
      const auth = await resolveSelectedGoogleAuth(connection);
      expect(auth?.accessToken).toBe('synthetic-access-token');
      expect(globalFetchMock).toHaveBeenCalledOnce();
      expect(seenInit?.method).toBe('POST');
      expect(seenInit?.redirect).toBe('error');
      expect(seenInit?.dispatcher).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
