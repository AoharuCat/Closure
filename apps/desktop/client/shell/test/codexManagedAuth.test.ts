import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  CodexManagedAuthService,
  type CodexManagedSource,
  type CodexManagedAuthTestPorts,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth';
import {
  CodexManagedAuthStore,
  type StoredManagedAuth,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuthStore';
import {
  applyManagedRefresh,
  exactManagedTransform,
  readManagedDocument,
  type ManagedAuthDocument,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuthDocument';
import { createCodexProfile } from '@closure/pi-runtime-host/runtime/cliBridge/codex/profile';
import { dedicatedFixture, dedicatedDocument } from './fixtures/codexDedicatedFixture';

const idToken = (user = 'synthetic-user') =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_user_id: user },
    }),
  ).toString('base64url')}.never-valid-signature`;
const document = (generation = 0): ManagedAuthDocument => ({
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    id_token: idToken(),
    account_id: 'synthetic-account',
    access_token: `synthetic-access-${generation}`,
    refresh_token: `synthetic-refresh-${generation}`,
  },
  last_refresh: new Date(0).toISOString(),
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const codec = {
  available: () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString('utf8'),
};
// Explicit in-memory test store/codec do NOT prove Windows DACL or DPAPI.
class MemoryStore {
  readonly records = new Map<string, StoredManagedAuth>();
  failCommittedGeneration = false;
  async read(key: string) {
    return structuredClone(this.records.get(key));
  }
  async commit(key: string, value: StoredManagedAuth, previous: StoredManagedAuth | undefined) {
    const current = this.records.get(key);
    if (
      previous
        ? current?.epoch !== previous.epoch ||
          current.generation !== previous.generation ||
          current.pending !== previous.pending
        : current !== undefined
    )
      throw new Error('CAS-refused');
    if (this.failCommittedGeneration && value.generation > 0 && value.pending === null)
      throw new Error('synthetic-store-failure');
    this.records.set(key, structuredClone(value));
  }
}
const services: CodexManagedAuthService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
});
async function source(doc = document()): Promise<CodexManagedSource> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-managed-synthetic-'));
  const file = path.join(root, 'auth.json'),
    bytes = Buffer.from(JSON.stringify(doc));
  await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  return { source: file, sourceRealPath: file, sourceBytes: bytes, ownedBytes: bytes };
}
function service(store: MemoryStore, ports: CodexManagedAuthTestPorts = {}) {
  const value = new CodexManagedAuthService(
    { directory: path.join(os.tmpdir(), 'codex-managed-auth'), codec },
    { store, ...ports },
  );
  services.push(value);
  return value;
}
const grant = (refresh = 'synthetic-refresh-0') => ({
  client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
  grant_type: 'refresh_token',
  refresh_token: refresh,
});
async function post(endpoint: string, value = grant(), signal?: AbortSignal) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
    signal,
  });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}
describe('Codex private managed owner (controlled wire, no OS encryption claim)', () => {
  it('coalesces two G0 profiles and supplies latest G2 to a registered ancestor', async () => {
    const store = new MemoryStore(),
      seen = deferred<void>(),
      release = deferred<void>();
    let count = 0;
    const manager = service(store, {
      exchange: async () => {
        const generation = ++count;
        if (generation === 1) {
          seen.resolve();
          await release.promise;
        }
        return {
          access_token: `synthetic-access-${generation}`,
          refresh_token: `synthetic-refresh-${generation}`,
        };
      },
    });
    const selected = await source(),
      a = await manager.acquire(selected),
      b = await manager.acquire(selected);
    const first = post(a!.endpoint);
    await seen.promise;
    const second = post(b!.endpoint);
    release.resolve();
    expect((await first).status).toBe(200);
    expect((await second).body.refresh_token).toBe('synthetic-refresh-1');
    expect(count).toBe(1);
    expect((await post(a!.endpoint, grant('synthetic-refresh-1'))).body.refresh_token).toBe(
      'synthetic-refresh-2',
    );
    expect((await post(b!.endpoint)).body.refresh_token).toBe('synthetic-refresh-2');
    expect(count).toBe(2);
    const fresh = await manager.acquire(selected);
    expect(JSON.parse(fresh!.seed.toString()).tokens.refresh_token).toBe('synthetic-refresh-2');
    expect((await readFile(selected.source)).equals(selected.sourceBytes)).toBe(true);
  });
  it('rejects unknown lineage, foreign endpoint and extra grant fields without issuer calls', async () => {
    let calls = 0;
    const manager = service(new MemoryStore(), {
      exchange: async () => {
        calls++;
        return {};
      },
    });
    const lease = await manager.acquire(await source());
    expect((await post(lease!.endpoint, grant('foreign-token'))).status).toBe(403);
    expect(
      (await post(lease!.endpoint.replace(/\/[^/]+\/oauth\//, '/foreign/oauth/'))).status,
    ).toBe(403);
    expect(
      (await post(lease!.endpoint, { ...grant(), injected: 'extra' } as ReturnType<typeof grant>))
        .status,
    ).toBe(403);
    expect(calls).toBe(0);
  });
  it('allows only the recorded exact managed transform and blocks pending truncation', async () => {
    const manager = service(new MemoryStore(), {
      exchange: async () => ({
        access_token: 'synthetic-access-1',
        refresh_token: 'synthetic-refresh-1',
      }),
    });
    const lease = await manager.acquire(await source());
    expect((await post(lease!.endpoint)).status).toBe(200);
    expect(await lease!.observe(Buffer.from('{'), undefined, false)).toBe('pending');
    const expected = applyManagedRefresh(
      document(),
      { access_token: 'synthetic-access-1', refresh_token: 'synthetic-refresh-1' },
      Date.now(),
    );
    expect(await lease!.observe(Buffer.from(JSON.stringify(expected)))).toBe('accepted');
    expect(
      await lease!.observe(Buffer.from(JSON.stringify({ ...expected, arbitrary: true }))),
    ).toBe('refused');
  });
  it('keeps consecutive broker transforms distinct until their exact writes are observed', async () => {
    let generation = 0;
    const manager = service(new MemoryStore(), {
      exchange: async () => ({ refresh_token: `synthetic-refresh-${++generation}` }),
    });
    const lease = await manager.acquire(await source());
    expect((await post(lease!.endpoint)).status).toBe(200);
    expect((await post(lease!.endpoint, grant('synthetic-refresh-1'))).status).toBe(200);
    const first = applyManagedRefresh(
      document(),
      { refresh_token: 'synthetic-refresh-1' },
      Date.now(),
    );
    expect(await lease!.observe(Buffer.from(JSON.stringify(first)))).toBe('accepted');
    expect(lease!.hasPendingWrite()).toBe(true);
    expect(
      await lease!.observe(
        Buffer.from(
          JSON.stringify(
            applyManagedRefresh(first, { refresh_token: 'synthetic-refresh-2' }, Date.now()),
          ),
        ),
      ),
    ).toBe('accepted');
    expect(lease!.hasPendingWrite()).toBe(false);
  });
  it('refuses same-shaped account switch and persists an uncertain journal', async () => {
    const store = new MemoryStore();
    const manager = service(store, {
      exchange: async () => ({ id_token: idToken('another-user'), access_token: 'foreign' }),
    });
    const selected = await source(),
      lease = await manager.acquire(selected);
    expect((await post(lease!.endpoint)).status).toBe(403);
    expect([...store.records.values()][0].pending).not.toBeNull();
    const restart = service(store);
    await expect(restart.acquire(selected)).rejects.toThrow(
      'codex-managed-auth-rotation-uncertain',
    );
  });
  it('retains pending on lost issuer response and performs no blind refresh retry', async () => {
    let calls = 0;
    const store = new MemoryStore();
    const manager = service(store, {
      exchange: async () => {
        calls++;
        throw new Error('synthetic-lost-response');
      },
    });
    const selected = await source(),
      lease = await manager.acquire(selected);
    expect((await post(lease!.endpoint)).status).toBe(403);
    expect((await post(lease!.endpoint)).status).toBe(403);
    expect(calls).toBe(1);
    await expect(service(store).acquire(selected)).rejects.toThrow('rotation-uncertain');
  });
  it('keeps another registered waiter progressing after the first task cancels', async () => {
    const secondRegistered = deferred<void>(),
      exchangeStarted = deferred<void>(),
      release = deferred<void>();
    let registered = 0;
    const manager = service(new MemoryStore(), {
      onWaiterRegistered: () => {
        if (++registered === 2) secondRegistered.resolve();
      },
      exchange: async (_grant, signal) => {
        exchangeStarted.resolve();
        await release.promise;
        expect(signal.aborted).toBe(false);
        return { refresh_token: 'synthetic-refresh-1' };
      },
    });
    const selected = await source(),
      cancel = new AbortController();
    const a = await manager.acquire(selected, cancel.signal),
      b = await manager.acquire(selected);
    const first = post(a!.endpoint).catch(() => ({ status: 0 }));
    await exchangeStarted.promise;
    const second = post(b!.endpoint);
    await secondRegistered.promise;
    cancel.abort();
    release.resolve();
    expect((await second).status).toBe(200);
    expect((await first).status).not.toBe(200);
  });
  it('refuses a cancelled lease with zero issuer calls and revokes its closed route', async () => {
    let calls = 0;
    const manager = service(new MemoryStore(), {
      exchange: async () => {
        calls++;
        return {};
      },
    });
    const lease = await manager.acquire(await source());
    expect(() => lease!.bindRun(AbortSignal.abort())).toThrow();
    const endpoint = lease!.endpoint;
    await lease!.stopQuery();
    await expect(post(endpoint)).rejects.toThrow();
    expect(calls).toBe(0);
  });
  it('keeps generation refresh waiters independent of the former observed invocation deadline', async () => {
    const store = new MemoryStore(),
      started = deferred<void>(),
      registered = deferred<void>(),
      release = deferred<void>();
    let waiters = 0,
      exchanges = 0;
    const manager = service(store, {
      onWaiterRegistered: () => {
        if (++waiters === 2) registered.resolve();
      },
      exchange: async (_grant, signal) => {
        exchanges++;
        started.resolve();
        await release.promise;
        signal.throwIfAborted();
        return { refresh_token: 'synthetic-refresh-1' };
      },
    });
    const selected = await source(),
      first = await manager.acquire(selected),
      later = await manager.acquire(selected);
    first!.bindRun(new AbortController().signal);
    later!.bindRun(new AbortController().signal);
    expect(first!.deadline()).toBeUndefined();
    expect(later!.deadline()).toBeUndefined();
    const a = post(first!.endpoint);
    await started.promise;
    const b = post(later!.endpoint);
    await registered.promise;
    expect(first!.requestSignal().aborted).toBe(false);
    expect(later!.requestSignal().aborted).toBe(false);
    release.resolve();
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(200);
    expect(exchanges).toBe(1);
    expect([...store.records.values()][0]).toMatchObject({ generation: 1, pending: null });
  });
  it('cancels an admitted refresh with its real owner signal and journals uncertainty', async () => {
    const store = new MemoryStore(),
      aborted = deferred<void>(),
      started = deferred<void>(),
      caller = new AbortController();
    const manager = service(store, {
      exchange: async (_grant, signal) =>
        new Promise((_resolve, reject) => {
          started.resolve();
          const stop = () => {
            aborted.resolve();
            reject(new Error('synthetic-cancel'));
          };
          if (signal.aborted) stop();
          else signal.addEventListener('abort', stop, { once: true });
        }),
    });
    const lease = await manager.acquire(await source());
    lease!.bindRun(caller.signal);
    const request = post(lease!.endpoint).catch(() => ({ status: 0 }));
    await started.promise;
    caller.abort();
    await aborted.promise;
    expect((await request).status).not.toBe(200);
    expect([...store.records.values()][0].pending).not.toBeNull();
  });
  it('preserves success guard after query close; old task abort cannot revive a route', async () => {
    const cancel = new AbortController(),
      manager = service(new MemoryStore());
    const lease = await manager.acquire(await source(), cancel.signal);
    const endpoint = lease!.endpoint;
    await lease!.stopQuery();
    cancel.abort();
    await expect(lease!.assertCurrent()).resolves.toBeUndefined();
    await expect(post(endpoint)).rejects.toThrow();
    expect(() => lease!.bindRun(new AbortController().signal)).toThrow('lease-consumed');
    await lease!.close();
    await expect(lease!.assertCurrent()).rejects.toThrow('lease-closed');
  });
  it('prevents late old-source issuer completion from overwriting a re-enrolled source', async () => {
    const store = new MemoryStore(),
      started = deferred<void>(),
      release = deferred<void>();
    const manager = service(store, {
      exchange: async () => {
        started.resolve();
        await release.promise;
        return { refresh_token: 'old-late-token' };
      },
    });
    const selected = await source(),
      old = await manager.acquire(selected),
      pending = post(old!.endpoint).catch(() => ({ status: 0 }));
    await started.promise;
    const next = document(9),
      bytes = Buffer.from(JSON.stringify(next));
    await writeFile(selected.source, bytes);
    const fresh = await manager.acquire({ ...selected, sourceBytes: bytes, ownedBytes: bytes });
    release.resolve();
    expect((await pending).status).not.toBe(200);
    expect(JSON.parse(fresh!.seed.toString()).tokens.refresh_token).toBe('synthetic-refresh-9');
    expect(
      ([...store.records.values()][0].document as ManagedAuthDocument).tokens.refresh_token,
    ).toBe('synthetic-refresh-9');
  });
  it('retains uncertain store failure and restores verified G1 across service restart', async () => {
    const store = new MemoryStore();
    const manager = service(store, {
      exchange: async () => ({ refresh_token: 'synthetic-refresh-1' }),
    });
    const selected = await source(),
      lease = await manager.acquire(selected);
    expect((await post(lease!.endpoint)).status).toBe(200);
    const restored = await service(store).acquire(selected);
    expect(JSON.parse(restored!.seed.toString()).tokens.refresh_token).toBe('synthetic-refresh-1');
    store.failCommittedGeneration = true;
    expect(
      (await post(lease!.endpoint, grant('synthetic-refresh-1')).catch(() => ({ status: 0 })))
        .status,
    ).not.toBe(200);
    expect([...store.records.values()][0].pending).not.toBeNull();
  });
  it('refuses unavailable encryption before creating or adopting a store directory', async () => {
    const store = new CodexManagedAuthStore(path.join(os.tmpdir(), 'codex-managed-auth'), {
      ...codec,
      available: () => false,
    });
    await expect(store.read('a'.repeat(64))).rejects.toThrow('encryption-unavailable');
  });
  it('keeps API-key documents outside managed enrollment and rejects extra fields', () => {
    expect(
      readManagedDocument(Buffer.from('{"auth_mode":"apikey","OPENAI_API_KEY":"synthetic"}')),
    ).toBeUndefined();
    expect(() =>
      readManagedDocument(Buffer.from(JSON.stringify({ ...document(), unknown: true }))),
    ).toThrow('document-invalid');
    const at = Date.now(),
      current = applyManagedRefresh(document(), { refresh_token: 'synthetic-refresh-1' }, at);
    expect(exactManagedTransform(Buffer.from(JSON.stringify(current)), current, at, at)).toBe(true);
    expect(
      exactManagedTransform(
        Buffer.from(JSON.stringify(current)),
        current,
        at + 10_000,
        at + 10_000,
      ),
    ).toBe(false);
  });
  it(
    'commits ciphertext atomically under a new actual private root and reads the generation after restart',
    async () => {
      const parent = await mkdtemp(path.join(os.tmpdir(), 'codex-managed-store-synthetic-'));
      const key = randomBytes(32);
      // Actual filesystem/DACL; controlled AES codec, explicitly not Electron DPAPI.
      const encryptedCodec = {
        available: () => true,
        encrypt: (value: string) => {
          const iv = randomBytes(12),
            cipher = createCipheriv('aes-256-gcm', key, iv);
          const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
          return Buffer.concat([iv, body, cipher.getAuthTag()]);
        },
        decrypt: (value: Buffer) => {
          const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
          decipher.setAuthTag(value.subarray(-16));
          return Buffer.concat([
            decipher.update(value.subarray(12, -16)),
            decipher.final(),
          ]).toString('utf8');
        },
      };
      const directory = path.join(parent, 'codex-managed-auth'),
        first = new CodexManagedAuthStore(directory, encryptedCodec);
      const name = 'a'.repeat(64),
        record: StoredManagedAuth = {
          v: 1,
          epoch: 'synthetic-epoch',
          source: 'synthetic-source',
          sourceRealPath: 'synthetic-source',
          sourceWitness: 'b'.repeat(64),
          generation: 1,
          pending: null,
          document: document(1),
        };
      const realAclTimeoutMs = process.env.CI ? 180_000 : 60_000;
      await first.commit(name, record, undefined, AbortSignal.timeout(realAclTimeoutMs));
      const disk = await readFile(path.join(directory, `${name}.bin`));
      expect(disk.includes(Buffer.from('synthetic-refresh-1'))).toBe(false);
      expect(await new CodexManagedAuthStore(directory, encryptedCodec).read(name)).toEqual(record);
      await expect(
        first.commit(name, { ...record, generation: 2 }, { ...record, epoch: 'foreign' }),
      ).rejects.toThrow('source-changed');
      await writeFile(path.join(directory, 'foreign.dll'), 'synthetic-inventory-negative', {
        flag: 'wx',
      });
      await expect(first.read(name)).rejects.toThrow('inventory-invalid');
    },
    process.env.CI ? 180_000 : 60_000,
  );
  it(
    'actual private profile blocks a partial managed write then accepts only its proven transform',
    async () => {
      const dedicated = await dedicatedFixture();
      services.push(dedicated.manager);
      await dedicated.enroll();
      const originalTask = new AbortController();
      const profile = await createCodexProfile(
        { command: process.execPath, executable: process.execPath, prefix: [] },
        dedicated.selected().configRef,
        AbortSignal.any([
          originalTask.signal,
          AbortSignal.timeout(process.env.CI ? 180_000 : 60_000),
        ]),
        {
          defaultAuthentication: false,
          managedAuth: dedicated.manager,
          dedicatedAuth: dedicated.sources,
        },
      );
      try {
        expect(
          (
            await post(
              profile.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE!,
              grant(dedicatedDocument().tokens.refresh_token),
            )
          ).status,
        ).toBe(200);
        const file = path.join(profile.home, 'auth.json');
        await writeFile(file, '');
        expect(
          await profile.managedAuthentication!.observe(Buffer.alloc(0), undefined, false),
        ).toBe('pending');
        const checking = profile.assertAuthenticationCurrent!();
        const updated = applyManagedRefresh(
          dedicatedDocument(),
          {
            access_token: 'synthetic-dedicated-access-1',
            refresh_token: 'synthetic-dedicated-refresh-1',
          },
          Date.now(),
        );
        await writeFile(file, JSON.stringify(updated));
        await checking;
        await profile.managedAuthentication!.stopQuery();
        originalTask.abort();
        await expect(profile.assertAuthenticationCurrent!()).resolves.toBeUndefined();
        await writeFile(file, JSON.stringify({ ...updated, unknown: true }));
        await expect(profile.assertAuthenticationCurrent!()).rejects.toThrow(
          'authentication-state-changed',
        );
        expect(profile.authentication!.diagnostic().ownedChanged).toBe(true);
      } finally {
        profile.authentication?.stop();
        await profile.managedAuthentication?.close();
        // Keep the exact synthetic directory, including the intentional unknown delta.
      }
    },
    process.env.CI ? 180_000 : 60_000,
  );
  it(
    'never resolves the main encrypted owner getter for an API-key profile',
    async () => {
      const selected = await source();
      await writeFile(
        selected.source,
        '{"auth_mode":"apikey","OPENAI_API_KEY":"synthetic-never-valid"}',
      );
      let resolved = 0;
      const profile = await createCodexProfile(
        { command: process.execPath, executable: process.execPath, prefix: [] },
        selected.source,
        AbortSignal.timeout(process.env.CI ? 180_000 : 60_000),
        {
          managedAuth: () => {
            resolved++;
            throw new Error('must-remain-lazy');
          },
        },
      );
      try {
        expect(resolved).toBe(0);
        expect(profile.managedAuthentication).toBeUndefined();
      } finally {
        profile.authentication?.stop();
      }
    },
    process.env.CI ? 180_000 : 60_000,
  );
});
