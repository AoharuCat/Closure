import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatGPTAuthRef, ResolvedModel } from '@closure/shared-contracts';
import { ChatGPTStore } from '@closure/pi-runtime-host/auth/chatgpt/store';
import {
  createChatGPTService,
  type ChatGPTService,
} from '@closure/pi-runtime-host/auth/chatgpt/service';
import { ChatGPTFault } from '@closure/pi-runtime-host/auth/chatgpt/errors';
import {
  AUTH_ORIGIN,
  DIRECT_SCOPE,
  type ChatGPTCredential,
} from '@closure/pi-runtime-host/auth/chatgpt/types';
import { prepareChatgptPlanRegistration } from '@closure/pi-runtime-host/runtime/chatgptPlan/production';
import {
  registerNativeChatgptPlan,
  PLAN_MAX_OUTPUT,
} from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import {
  createTestAesCodec,
  createTestAuthDirs,
  deferred,
  snapshot,
} from './helpers/chatgptAuthTestSupport';
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: () => {
    throw new Error('Configuration lookup is not used by this Main service fixture');
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => {
    throw new Error('Global configuration is not used by this Main service fixture');
  },
}));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));
import type { ChatGPTOAuthDriver } from '@closure/pi-runtime-host/auth/chatgpt/piOAuth';

const diagnostics = vi.hoisted(() => vi.fn());
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: diagnostics }) }));
const roots: string[] = [],
  services: ChatGPTService[] = [];
afterEach(async () => {
  diagnostics.mockClear();
  for (const service of services.splice(0)) await service.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function createFixture() {
  const { root, directory } = createTestAuthDirs(roots);
  const codec = createTestAesCodec();
  let client = 'issued-A',
    subject = 'subject-A',
    email = 'same@example.invalid',
    scopes = [DIRECT_SCOPE],
    refreshCalls = 0;
  let loginCalls = 0,
    issuedCalls = 0;
  let loginGate: ReturnType<typeof deferred<void>> | undefined,
    refreshGate: ReturnType<typeof deferred<void>> | undefined;
  let issuedGate: ReturnType<typeof deferred<void>> | undefined;
  let loginError: unknown,
    remote = true;
  let models: unknown = {
    models: [
      { slug: 'second', display_name: 'Second', visibility: 'list' },
      { slug: 'hidden', display_name: 'Hidden', visibility: 'hidden' },
      { slug: 'first', display_name: 'First', visibility: 'list' },
    ],
  };
  let modelStatus = 200;
  let modelResponse: { body: string | null; status: number } | undefined;
  let revocationEndpoint = `${AUTH_ORIGIN}/api/accounts/oauth/revoke`;
  const seen: { url: string; auth?: string; body?: string }[] = [];
  const opened: string[] = [];
  const fresh = (id = client): ChatGPTCredential => ({
    type: 'oauth',
    access: `fake-access-${id}`,
    refresh: `fake-refresh-${id}`,
    idToken: `fake-id-${subject}`,
    expires: Date.now() + 3600_000,
    clientId: id,
    scopes: [...scopes],
  });
  const oauth: ChatGPTOAuthDriver = {
    async login(input) {
      loginCalls++;
      if (loginGate) await loginGate.promise;
      if (loginError) throw loginError;
      const issued = input.registration?.clientId ?? client;
      await input.onIssuedClient(issued);
      issuedCalls++;
      if (issuedGate) await issuedGate.promise;
      return { credential: fresh(issued), nonce: 'test-original-nonce' };
    },
    async refresh(credential) {
      refreshCalls++;
      if (refreshGate) await refreshGate.promise;
      return {
        ...fresh(credential.clientId),
        access: 'rotated-access',
        refresh: 'rotated-refresh',
      };
    },
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({
      url,
      auth: new Headers(init?.headers).get('authorization') ?? undefined,
      body: init?.body?.toString(),
    });
    if (url.endsWith('/models'))
      return modelResponse
        ? new Response(modelResponse.body, { status: modelResponse.status })
        : Response.json(models, { status: modelStatus });
    if (url.endsWith('openid-configuration'))
      return Response.json({ issuer: AUTH_ORIGIN, revocation_endpoint: revocationEndpoint });
    if (url.endsWith('/revoke')) {
      if (!remote) throw new Error('raw-secret-network-error');
      return new Response(null, { status: 200 });
    }
    throw new Error('external network forbidden');
  };
  const ownership = {
    assertExclusive() {},
    async assertPrivateDirectory(value: string) {
      expect(value).toBe(directory);
    },
  };
  let store = new ChatGPTStore(directory, codec, ownership);
  const makeService = () =>
    createChatGPTService({
      store,
      oauth,
      fetch: fetcher,
      openExternal: async (url) => {
        opened.push(url);
      },
      oidc: {
        async verify(_jwt, _client, nonce) {
          expect(nonce === 'test-original-nonce' || nonce === undefined).toBe(true);
          return { issuer: AUTH_ORIGIN, subject, email };
        },
      },
    });
  let service = makeService();
  services.push(service);
  const api = () => service.forOwner('window-A');
  async function login() {
    const start = snapshot(await api().startChatGPTLogin());
    expect(start.attempt?.status).toBe('pending');
    await vi.waitFor(async () =>
      expect(snapshot(await api().getChatGPTSnapshot()).attempt?.status).not.toBe('pending'),
    );
    return snapshot(await api().getChatGPTSnapshot());
  }
  return {
    directory,
    codec,
    oauth,
    ownership,
    seen,
    opened,
    api,
    login,
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    refreshCalls: () => refreshCalls,
    loginCalls: () => loginCalls,
    issuedCalls: () => issuedCalls,
    setEmail(value: string) {
      email = value;
    },
    setRevocationEndpoint(value: string) {
      revocationEndpoint = value;
    },
    setIdentity(c: string, s: string) {
      client = c;
      subject = s;
    },
    setScopes(s: string[]) {
      scopes = s;
    },
    setLoginError(e: unknown) {
      loginError = e;
    },
    setRemote(value: boolean) {
      remote = value;
    },
    setModels(value: unknown, status = 200) {
      models = value;
      modelStatus = status;
    },
    setModelResponse(body: string | null, status: number) {
      modelResponse = { body, status };
    },
    blockLogin() {
      loginGate = deferred<void>();
      return loginGate;
    },
    blockRefresh() {
      refreshGate = deferred<void>();
      return refreshGate;
    },
    blockIssued() {
      issuedGate = deferred<void>();
      return issuedGate;
    },
    async restart() {
      await service.close();
      store = new ChatGPTStore(directory, codec, ownership);
      service = makeService();
      services.push(service);
    },
  };
}

describe('main-owned ChatGPT lifecycle', () => {
  it('shares only in-flight cold reads, returns independent documents and clears rejected reads', async () => {
    const f = createFixture();
    const guard = vi.spyOn(f.ownership, 'assertPrivateDirectory');
    const results = await Promise.all(
      Array.from({ length: 6 }, () => f.api().getChatGPTSnapshot()),
    );
    expect(results.every((result) => result.ok && result.snapshot.connections.length === 0)).toBe(
      true,
    );
    expect(guard).toHaveBeenCalledTimes(2); // Initialization, then one shared snapshot read.
    expect(f.loginCalls()).toBe(0);
    expect(f.seen).toEqual([]);
    const documents = await Promise.all([f.store.read(), f.store.read()]);
    documents[0].revision = 1234;
    expect(documents[1].revision).toBe(0);
    expect(guard).toHaveBeenCalledTimes(3);
    guard.mockRejectedValueOnce(new ChatGPTFault('storage-failed'));
    await expect(f.store.read()).rejects.toMatchObject({ code: 'storage-failed' });
    expect((await f.store.read()).revision).toBe(0);
    expect(guard).toHaveBeenCalledTimes(5);
  });

  it('separates reads across a queued write and prevents an older read from clearing the newer shared slot', async () => {
    const f = createFixture(),
      readEntered = deferred<void>(),
      readRelease = deferred<void>();
    const writeEntered = deferred<void>(),
      writeRelease = deferred<void>();
    const original = f.ownership.assertPrivateDirectory.bind(f.ownership);
    let checks = 0;
    f.ownership.assertPrivateDirectory = async (value) => {
      await original(value);
      checks++;
      if (checks === 1) {
        readEntered.resolve();
        await readRelease.promise;
      }
      if (checks === 2) {
        writeEntered.resolve();
        await writeRelease.promise;
      }
    };
    const before = f.store.read();
    await readEntered.promise;
    const writing = f.store.update((document) => {
      document.planNoticeAcknowledged = true;
    });
    const after = f.store.read();
    try {
      readRelease.resolve();
      expect((await before).planNoticeAcknowledged).toBe(false);
      await writeEntered.promise;
      const samePosition = f.store.read();
      writeRelease.resolve();
      await writing;
      const [first, second] = await Promise.all([after, samePosition]);
      expect(first).toMatchObject({ revision: 1, planNoticeAcknowledged: true });
      expect(second).toEqual(first);
      first.revision = 999;
      expect(second.revision).toBe(1);
      expect(checks).toBe(3); // Pre-write read, write, one post-write read.
    } finally {
      readRelease.resolve();
      writeRelease.resolve();
      await Promise.allSettled([before, writing, after]);
    }
  });

  it('refuses a new read after close instead of joining an earlier pending read', async () => {
    const f = createFixture(),
      entered = deferred<void>(),
      release = deferred<void>();
    const original = f.ownership.assertPrivateDirectory.bind(f.ownership);
    f.ownership.assertPrivateDirectory = async (value) => {
      await original(value);
      entered.resolve();
      await release.promise;
    };
    const admitted = f.store.read();
    await entered.promise;
    const closing = f.store.close();
    try {
      await expect(f.store.read()).rejects.toMatchObject({ code: 'store-busy' });
      release.resolve();
      await admitted;
      await closing;
    } finally {
      release.resolve();
      await Promise.allSettled([admitted, closing]);
    }
  });

  it('supplies the actual selected registration/catalog and request lease to the existing native plan contract, including cold service hydration', async () => {
    const f = createFixture();
    f.setModels({
      models: [{ slug: 'gpt-6.1-sol', display_name: 'Synthetic listed model', visibility: 'list' }],
    });
    const login = await f.login();
    const id = login.selectedConnectionId!;
    const signal = new AbortController().signal;
    const model: ResolvedModel = {
      keyId: id,
      modelId: 'gpt-6.1-sol',
      protocol: 'openai-chatgpt',
      capability: 'text',
      baseUrl: '',
      apiKey: '',
    };
    const registration = await prepareChatgptPlanRegistration(f.service, model, signal);
    const stored = (await f.store.read()).registrations.find((row) => row.id === id)!;
    expect(registration.binding).toEqual({
      keyId: id,
      modelId: model.modelId,
      connectionId: id,
      registrationId: stored.registrationId,
    });
    expect(registration.catalog).toEqual({
      connectionId: id,
      registrationId: stored.registrationId,
      models: [{ slug: model.modelId, visibility: 'list' }],
    });
    expect(registerNativeChatgptPlan(registration).hardLimits?.maxOutputTokens).toBe(
      PLAN_MAX_OUTPUT,
    );
    await registration.withLease(signal, async (lease) => {
      lease.assertCurrent();
      expect(lease.binding).toEqual(registration.binding);
      expect(lease.fetch).toBeTypeOf('function');
      await lease.withBearer(async (bearer) => {
        expect(bearer).toBe('fake-access-issued-A');
      });
    });
    expect(f.seen.filter((row) => row.url.endsWith('/models'))).toHaveLength(1);
    await f.restart();
    const cold = await prepareChatgptPlanRegistration(f.service, model, signal);
    expect(cold.binding).toEqual(registration.binding);
    expect(f.seen.filter((row) => row.url.endsWith('/models'))).toHaveLength(2);
    await expect(
      f.service.readSelectedModel({ keyId: id, modelId: 'unlisted-model' }, signal),
    ).rejects.toThrow('not-eligible');
    await f.restart();
    const abortFirst = new AbortController();
    abortFirst.abort();
    await expect(
      f.service.readSelectedModel({ keyId: id, modelId: model.modelId }, abortFirst.signal),
    ).rejects.toMatchObject({ code: 'cancelled' });
    const [concurrentA, concurrentB] = await Promise.all([
      f.service.readSelectedModel({ keyId: id, modelId: model.modelId }, signal),
      f.service.readSelectedModel({ keyId: id, modelId: model.modelId }, signal),
    ]);
    expect(concurrentA.connectionId).toBe(id);
    expect(concurrentB.connectionId).toBe(id);
    expect(f.seen.filter((row) => row.url.endsWith('/models'))).toHaveLength(3);
  });
  it('records only finite failure phase/code while preserving the actual failed login outcome', async () => {
    const f = createFixture();
    f.setLoginError(new Error('private-credential-and-authorization-url-must-not-be-recorded'));
    expect(await f.api().startChatGPTLogin()).toMatchObject({ ok: true });
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.status).toBe('failed'),
    );
    const result = snapshot(await f.api().getChatGPTSnapshot());
    expect(result.attempt).toMatchObject({ status: 'failed', error: 'operation-failed' });
    expect(result.connections).toEqual([]);
    expect(diagnostics).toHaveBeenCalledWith(
      { phase: 'login-oauth', code: 'operation-failed' },
      'ChatGPT action failed',
    );
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('private-credential');
    expect(
      diagnostics.mock.calls.every(
        ([fields]) => Object.keys(fields).sort().join(',') === 'code,phase',
      ),
    ).toBe(true);
  });
  it('requires the welcome only after verified plan login, then persists acknowledgement across windows, restart and returning login', async () => {
    const f = createFixture();
    expect(snapshot(await f.api().getChatGPTSnapshot()).planNoticeRequired).toBe(false);
    expect((await f.store.read()).planNoticeAcknowledged).toBe(false);
    const first = await f.login();
    expect(first.planNoticeRequired).toBe(true);
    await f.restart();
    expect(snapshot(await f.api().getChatGPTSnapshot()).planNoticeRequired).toBe(true);
    expect(snapshot(await f.api().acknowledgeChatGPTPlanNotice()).planNoticeRequired).toBe(false);
    expect((await f.store.read()).planNoticeAcknowledged).toBe(true);
    expect(
      snapshot(await f.service.forOwner('window-B').getChatGPTSnapshot()).planNoticeRequired,
    ).toBe(false);
    await f.restart();
    expect(snapshot(await f.api().getChatGPTSnapshot()).planNoticeRequired).toBe(false);
    await f.api().startChatGPTLogin({ connectionId: first.selectedConnectionId });
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.status).toBe('succeeded'),
    );
    expect(snapshot(await f.api().getChatGPTSnapshot()).planNoticeRequired).toBe(false);
  });
  it('does not allow pre-login or identity-only acknowledgement to suppress the first plan welcome', async () => {
    const f = createFixture();
    expect(await f.api().acknowledgeChatGPTPlanNotice()).toMatchObject({
      ok: false,
      error: 'plan-not-authorized',
    });
    f.setScopes(['openid']);
    const identityOnly = await f.login();
    expect(identityOnly.planNoticeRequired).toBe(false);
    expect(await f.api().acknowledgeChatGPTPlanNotice()).toMatchObject({
      ok: false,
      error: 'plan-not-authorized',
    });
    expect((await f.store.read()).planNoticeAcknowledged).toBe(false);
    f.setScopes([DIRECT_SCOPE]);
    await f
      .api()
      .startChatGPTLogin({ connectionId: identityOnly.selectedConnectionId, enablePlan: true });
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.status).toBe('succeeded'),
    );
    expect(snapshot(await f.api().getChatGPTSnapshot()).planNoticeRequired).toBe(true);
  });
  it('a failed atomic acknowledgement write keeps the welcome required', async () => {
    const f = createFixture();
    await f.login();
    f.codec.fail = true;
    expect(await f.api().acknowledgeChatGPTPlanNotice()).toMatchObject({
      ok: false,
      error: 'storage-failed',
      snapshot: { planNoticeRequired: true },
    });
    f.codec.fail = false;
    expect((await f.store.read()).planNoticeAcknowledged).toBe(false);
    expect(snapshot(await f.api().acknowledgeChatGPTPlanNotice()).planNoticeRequired).toBe(false);
  });
  it('opens only the official ChatGPT usage settings link', async () => {
    const f = createFixture();
    expect(await f.api().openChatGPTUsage()).toMatchObject({ ok: true });
    expect(f.opened).toEqual(['https://chatgpt.com/settings/usage']);
  });
  it('persists opaque host, independent same-email registrations and returning registration', async () => {
    const f = createFixture();
    const first = await f.login(),
      id = first.selectedConnectionId!;
    const host = (await f.store.read()).hostId;
    f.setIdentity('issued-B-workspace', 'subject-A');
    const second = await f.login();
    expect(second.connections).toHaveLength(2);
    expect(second.connections[0].label).not.toBe(second.connections[1].label);
    await f.restart();
    expect((await f.store.read()).hostId).toBe(host);
    await f.api().startChatGPTLogin({ connectionId: id });
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.status).toBe('succeeded'),
    );
    const final = snapshot(await f.api().getChatGPTSnapshot());
    expect(final.connections).toHaveLength(2);
    expect(final.selectedConnectionId).toBe(id);
  });
  it('same subject with a different issued workspace client stays independent', async () => {
    const f = createFixture();
    await f.login();
    f.setIdentity('issued-other-workspace', 'subject-A');
    expect((await f.login()).connections).toHaveLength(2);
    const rows = (await f.store.read()).registrations;
    expect(rows[0].registrationId).not.toBe(rows[1].registrationId);
  });
  it('bounds a maximum-length email label without losing its stable distinguishing suffix', async () => {
    const f = createFixture(),
      email = `${'a'.repeat(242)}@example.org`;
    expect(email).toHaveLength(254);
    f.setEmail(email);
    const first = await f.login(),
      connection = first.connections[0];
    expect(connection.email).toBe(email);
    expect(connection.label.length).toBeLessThanOrEqual(256);
    expect(connection.label.endsWith(connection.connectionId.slice(-8))).toBe(true);
    f.setIdentity('issued-B', 'subject-B');
    const second = await f.login();
    expect(second.connections[0].label).toBe(connection.label);
    expect(second.connections[1].label).not.toBe(connection.label);
  });
  it('verified identity without direct scope is visible but cannot perform inference', async () => {
    const f = createFixture();
    f.setScopes(['openid']);
    const state = await f.login();
    expect(state.connections[0].plan).toBe('not-authorized');
    await expect(
      f.service.withRequestLease(
        state.connections[0].authRef,
        new AbortController().signal,
        async () => 'bad',
      ),
    ).rejects.toMatchObject({ code: 'plan-not-authorized' });
  });
  it('owner cancellation prevents late callbacks and leaves prior selection unchanged', async () => {
    const f = createFixture(),
      original = await f.login();
    const gate = f.blockLogin();
    const pending = snapshot(await f.api().startChatGPTLogin());
    expect(
      snapshot(await f.service.forOwner('window-B').getChatGPTSnapshot()).attempt,
    ).toBeUndefined();
    expect(
      await f.service
        .forOwner('window-B')
        .cancelChatGPTLogin({ attemptId: pending.attempt!.attemptId }),
    ).toMatchObject({ ok: false, error: 'not-found' });
    expect(
      await f.api().cancelChatGPTLogin({ attemptId: pending.attempt!.attemptId }),
    ).toMatchObject({ ok: true });
    gate.resolve();
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.status).toBe('cancelled'),
    );
    expect(snapshot(await f.api().getChatGPTSnapshot()).selectedConnectionId).toBe(
      original.selectedConnectionId,
    );
    expect((await f.store.read()).pending).toEqual([]);
  });
  it('returning login rejects a changed signed subject and preserves active account', async () => {
    const f = createFixture(),
      original = await f.login();
    f.setIdentity('issued-A', 'attacker-subject');
    await f.api().startChatGPTLogin({ connectionId: original.selectedConnectionId });
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.error).toBe('identity-mismatch'),
    );
    expect(snapshot(await f.api().getChatGPTSnapshot()).selectedConnectionId).toBe(
      original.selectedConnectionId,
    );
  });
  it('redacts raw OAuth errors and never writes plaintext credentials', async () => {
    const f = createFixture();
    const state = await f.login();
    const file = readFileSync(path.join(f.directory, 'credentials.bin')).toString('utf8');
    expect(file).not.toContain('fake-access');
    expect(file).not.toContain('fake-refresh');
    expect(JSON.stringify(state)).not.toMatch(
      /fake-access|fake-refresh|fake-id|subject-A|issued-A|idToken/,
    );
    f.setLoginError(new Error('fake-access secret callback code'));
    await f.api().startChatGPTLogin();
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.error).toBe('operation-failed'),
    );
    expect(JSON.stringify(await f.api().getChatGPTSnapshot())).not.toContain('secret');
  });
  it('refuses unavailable OS protection without a plaintext fallback', async () => {
    const f = createFixture();
    f.codec.enabled = false;
    expect(await f.api().getChatGPTSnapshot()).toEqual({
      ok: false,
      error: 'secure-storage-unavailable',
    });
  });
  it('enforces a single store owner for the app profile', async () => {
    const f = createFixture();
    await f.login();
    const other = new ChatGPTStore(f.directory, f.codec, {
      assertExclusive() {},
      async assertPrivateDirectory() {},
    });
    await expect(other.read()).rejects.toMatchObject({ code: 'store-busy' });
    await other.close();
  });
  it('single-flights parallel refresh and persists complete rotation before auth injection', async () => {
    const f = createFixture(),
      state = await f.login(),
      id = state.selectedConnectionId!;
    const incarnation = (await f.store.read()).registrations[0].registrationId;
    await f.store.update((doc) => {
      doc.registrations[0].credential!.expires = Date.now() - 1;
    });
    const gate = f.blockRefresh(),
      ref = state.connections[0].authRef;
    const use = () =>
      f.service.withRequestLease(ref, new AbortController().signal, async (lease) => {
        expect((await f.store.read()).registrations[0].credential!.refresh).toBe('rotated-refresh');
        expect(lease.registrationId).toBe(incarnation);
        return lease.accessToken;
      });
    const one = use(),
      two = use();
    await vi.waitFor(() => expect(f.refreshCalls()).toBe(1));
    gate.resolve();
    expect(await Promise.all([one, two])).toEqual(['rotated-access', 'rotated-access']);
    expect((await f.store.read()).registrations.find((row) => row.id === id)?.generation).toBe(1);
  });
  it('returning reauthorization preserves same-identity saved history while fencing in-flight requests', async () => {
    const f = createFixture(),
      first = await f.login(),
      before = (await f.store.read()).registrations[0];
    const gate = deferred<void>();
    let ready = false;
    const request = f.service.withRequestLease(
      first.connections[0].authRef,
      new AbortController().signal,
      async (lease) => {
        ready = true;
        await gate.promise;
        lease.assertCurrent();
        return 'late';
      },
    );
    const assertion = expect(request).rejects.toBeInstanceOf(ChatGPTFault);
    await vi.waitFor(() => expect(ready).toBe(true));
    await f.api().startChatGPTLogin({ connectionId: first.selectedConnectionId });
    await vi.waitFor(async () =>
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.status).toBe('succeeded'),
    );
    const after = (await f.store.read()).registrations[0];
    expect(after.id).toBe(before.id);
    expect(after.registrationId).toBe(before.registrationId);
    expect(after.generation).toBe(before.generation + 1);
    gate.resolve();
    await assertion;
    expect(JSON.stringify(snapshot(await f.api().getChatGPTSnapshot()))).not.toContain(
      after.registrationId,
    );
  });
  it('a cancelled consumer does not cancel shared refresh needed by another lease', async () => {
    const f = createFixture(),
      state = await f.login();
    await f.store.update((doc) => {
      doc.registrations[0].credential!.expires = Date.now() - 1;
    });
    const gate = f.blockRefresh(),
      first = new AbortController();
    const one = f.service.withRequestLease(
      state.connections[0].authRef,
      first.signal,
      async (lease) => lease.accessToken,
    );
    const assertion = expect(one).rejects.toMatchObject({ code: 'cancelled' });
    const two = f.service.withRequestLease(
      state.connections[0].authRef,
      new AbortController().signal,
      async (lease) => lease.accessToken,
    );
    await vi.waitFor(() => expect(f.refreshCalls()).toBe(1));
    first.abort();
    await assertion;
    expect((await f.store.read()).registrations[0].refreshPending).toBe(true);
    expect(f.refreshCalls()).toBe(1);
    gate.resolve();
    expect(await two).toBe('rotated-access');
    expect(f.refreshCalls()).toBe(1);
  });
  it('disconnect during refresh invalidates old completion and cannot resurrect credentials', async () => {
    const f = createFixture(),
      state = await f.login();
    await f.store.update((doc) => {
      doc.registrations[0].credential!.expires = Date.now() - 1;
    });
    const gate = f.blockRefresh();
    const use = f.service.withRequestLease(
      state.connections[0].authRef,
      new AbortController().signal,
      async () => 'bad',
    );
    const assertion = expect(use).rejects.toBeInstanceOf(ChatGPTFault);
    await vi.waitFor(() => expect(f.refreshCalls()).toBe(1));
    const disconnected = await f
      .api()
      .disconnectChatGPTConnection({ connectionId: state.selectedConnectionId! });
    expect(disconnected).toMatchObject({
      ok: true,
      revocation: { status: 'unknown' },
      snapshot: { connections: [{ remoteRevocation: 'unknown' }] },
    });
    expect(f.seen.filter((row) => row.url.endsWith('/revoke'))).toHaveLength(1);
    gate.resolve();
    await assertion;
    const row = (await f.store.read()).registrations[0];
    expect(row.status).toBe('disconnected');
    expect(row.credential).toBeUndefined();
  });
  it('marks uncertain refresh on cold restart as reauthorization without replay', async () => {
    const f = createFixture();
    await f.login();
    await f.store.update((doc) => {
      doc.registrations[0].refreshPending = true;
    });
    await f.restart();
    const state = snapshot(await f.api().getChatGPTSnapshot());
    expect(state.connections[0].status).toBe('reauth-required');
    expect((await f.store.read()).registrations[0].credential).toBeUndefined();
    expect(f.refreshCalls()).toBe(0);
  });
  it('failed rotation persistence never returns the new bearer', async () => {
    const f = createFixture(),
      state = await f.login();
    await f.store.update((doc) => {
      doc.registrations[0].credential!.expires = Date.now() - 1;
    });
    const gate = f.blockRefresh();
    const request = f.service.withRequestLease(
      state.connections[0].authRef,
      new AbortController().signal,
      async () => 'bad',
    );
    const assertion = expect(request).rejects.toMatchObject({ code: 'storage-failed' });
    await vi.waitFor(() => expect(f.refreshCalls()).toBe(1));
    f.codec.fail = true;
    gate.resolve();
    await assertion;
    f.codec.fail = false;
    await f.restart();
    expect(snapshot(await f.api().getChatGPTSnapshot()).connections[0].status).toBe(
      'reauth-required',
    );
  });
  it('transient OAuth refresh timeout/network preserves local credentials while terminal rejection requires reauth', async () => {
    const f = createFixture(),
      state = await f.login();
    await f.store.update((doc) => {
      doc.registrations[0].credential!.expires = Date.now() - 1;
    });
    const originalRefresh = f.oauth.refresh;
    let mode: 'timeout' | 'ok' | 'terminal' = 'timeout';
    f.oauth.refresh = async (credential, signal) => {
      if (mode === 'timeout') throw new ChatGPTFault('timeout');
      if (mode === 'terminal') throw new ChatGPTFault('reauth-required');
      return originalRefresh(credential, signal);
    };
    await expect(
      f.service.withRequestLease(
        state.connections[0].authRef,
        new AbortController().signal,
        async (lease) => lease.accessToken,
      ),
    ).rejects.toMatchObject({ code: 'timeout' });
    const preserved = (await f.store.read()).registrations[0];
    expect(preserved.status).toBe('connected');
    expect(preserved.refreshPending).toBe(false);
    expect(preserved.credential?.refresh).toBe('fake-refresh-issued-A');

    mode = 'ok';
    const token = await f.service.withRequestLease(
      state.connections[0].authRef,
      new AbortController().signal,
      async (lease) => lease.accessToken,
    );
    expect(token).toBe('rotated-access');

    await f.store.update((doc) => {
      doc.registrations[0].credential!.expires = Date.now() - 1;
    });
    mode = 'terminal';
    await expect(
      f.service.withRequestLease(
        state.connections[0].authRef,
        new AbortController().signal,
        async (lease) => lease.accessToken,
      ),
    ).rejects.toMatchObject({ code: 'reauth-required' });
    const revoked = (await f.store.read()).registrations[0];
    expect(revoked.status).toBe('reauth-required');
    expect(revoked.credential).toBeUndefined();
  });
  it('switch invalidates request lease, results and selected-registration catalog', async () => {
    const f = createFixture(),
      first = await f.login();
    f.setIdentity('issued-B', 'subject-B');
    await f.login();
    const state = snapshot(await f.api().getChatGPTSnapshot());
    await f.api().refreshChatGPTModels();
    const gate = deferred<void>();
    let leaseSignal: AbortSignal | undefined;
    const request = f.service.withRequestLease(
      state.connections[1].authRef,
      new AbortController().signal,
      async (lease) => {
        leaseSignal = lease.signal;
        await gate.promise;
        lease.assertCurrent();
        return 'late';
      },
    );
    const assertion = expect(request).rejects.toBeInstanceOf(ChatGPTFault);
    await vi.waitFor(() => expect(leaseSignal).toBeDefined());
    await f.api().selectChatGPTConnection({ connectionId: first.selectedConnectionId! });
    expect(leaseSignal!.aborted).toBe(true);
    gate.resolve();
    await assertion;
    expect(snapshot(await f.api().getChatGPTSnapshot()).catalog).toEqual({
      status: 'idle',
      models: [],
    });
  });
  it('selecting the current registration preserves its active request and ready catalog', async () => {
    const f = createFixture(),
      first = await f.login();
    const catalog = snapshot(await f.api().refreshChatGPTModels()).catalog;
    const before = await f.store.read(),
      gate = deferred<void>();
    let ready = false;
    const request = f.service.withRequestLease(
      first.connections[0].authRef,
      new AbortController().signal,
      async (lease) => {
        ready = true;
        await gate.promise;
        lease.assertCurrent();
        return 'continued';
      },
    );
    await vi.waitFor(() => expect(ready).toBe(true));
    const selected = snapshot(
      await f.api().selectChatGPTConnection({ connectionId: first.selectedConnectionId! }),
    );
    expect(selected.catalog).toEqual(catalog);
    expect((await f.store.read()).selectionGeneration).toBe(before.selectionGeneration);
    gate.resolve();
    expect(await request).toBe('continued');
  });
  it('catalog uses selected bearer, official models[] visibility and original server order', async () => {
    const f = createFixture();
    const state = await f.login();
    const catalog = snapshot(await f.api().refreshChatGPTModels()).catalog;
    expect(catalog).toEqual({
      status: 'ready',
      connectionId: state.selectedConnectionId,
      models: [
        { slug: 'second', displayName: 'Second' },
        { slug: 'first', displayName: 'First' },
      ],
    });
    expect(f.seen[0]).toMatchObject({
      url: 'https://api.openai.com/v1/models',
      auth: 'Bearer fake-access-issued-A',
    });
    f.setModels({ data: [{ id: 'generic-key-model' }] });
    expect(await f.api().refreshChatGPTModels()).toMatchObject({
      ok: false,
      error: 'invalid-response',
    });
  });
  it('accepts the normal large catalog while retaining a bounded success body', async () => {
    const f = createFixture();
    await f.login();
    const model = { slug: 'listed', display_name: 'Listed model', visibility: 'list' };
    f.setModels({ models: [model], metadata: 'x'.repeat(700 * 1024) });
    expect(snapshot(await f.api().refreshChatGPTModels()).catalog).toMatchObject({
      status: 'ready',
      models: [{ slug: 'listed', displayName: 'Listed model' }],
    });
    f.setModels({ models: [model], metadata: 'x'.repeat(1024 * 1024) });
    expect(await f.api().refreshChatGPTModels()).toMatchObject({
      ok: false,
      error: 'invalid-response',
    });
  });
  it('catalog permission failure is distinct from an empty authorized list', async () => {
    const f = createFixture();
    await f.login();
    f.setModels(
      { detail: { code: 'subscription_sharing_user_not_eligible', message: 'raw-secret' } },
      403,
    );
    expect(await f.api().refreshChatGPTModels()).toMatchObject({
      ok: false,
      error: 'not-eligible',
      snapshot: { catalog: { status: 'error', models: [] } },
    });
    f.setModels({ models: [] });
    expect(snapshot(await f.api().refreshChatGPTModels()).catalog).toMatchObject({
      status: 'ready',
      models: [],
    });
  });
  it.each([
    [401, '', 'reauth-required'],
    [401, '<html>synthetic-secret</html>', 'reauth-required'],
    [429, null, 'usage-limit'],
    [429, '<html>synthetic-secret</html>', 'usage-limit'],
    [503, '', 'temporarily-unavailable'],
    [503, '<html>synthetic-secret</html>', 'temporarily-unavailable'],
  ] as const)(
    'preserves HTTP %s recovery for non-JSON catalog body %s',
    async (status, body, error) => {
      const f = createFixture();
      await f.login();
      f.setModelResponse(body, status);
      const result = await f.api().refreshChatGPTModels();
      expect(result).toMatchObject({
        ok: false,
        error,
        snapshot: { catalog: { status: 'error', error } },
      });
      expect(JSON.stringify(result)).not.toContain('synthetic-secret');
    },
  );
  it.each([true, false])(
    'local logout retains host/client and reports remote confirmation %s separately',
    async (confirmed) => {
      const f = createFixture(),
        state = await f.login(),
        host = (await f.store.read()).hostId;
      f.setRemote(confirmed);
      const result = snapshot(
        await f.api().disconnectChatGPTConnection({ connectionId: state.selectedConnectionId! }),
      );
      expect(result.selectedConnectionId).toBeUndefined();
      expect(result.connections[0]).toMatchObject({
        status: 'disconnected',
        remoteRevocation: confirmed ? 'confirmed' : 'unknown',
      });
      const doc = await f.store.read();
      expect(doc.hostId).toBe(host);
      expect(doc.registrations[0].clientId).toBe('issued-A');
      expect(doc.registrations[0].credential).toBeUndefined();
      expect(f.seen.find((row) => row.url.endsWith('/revoke'))?.body).toContain(
        'token_type_hint=refresh_token',
      );
    },
  );
  it('refuses revocation endpoint credentials even when the URL username is empty', async () => {
    const f = createFixture(),
      first = await f.login();
    f.setRevocationEndpoint(
      'https://:synthetic-userinfo@auth.openai.com/api/accounts/oauth/revoke',
    );
    const result = await f
      .api()
      .disconnectChatGPTConnection({ connectionId: first.selectedConnectionId! });
    expect(result).toMatchObject({ ok: true, revocation: { status: 'unknown' } });
    expect(f.seen.some((row) => row.url.endsWith('/revoke'))).toBe(false);
  });
  it.each(['disconnect', 'delete', 'replace'] as const)(
    'add-account issuance cannot resurrect an existing registration after %s',
    async (action) => {
      const f = createFixture(),
        first = await f.login(),
        gate = f.blockLogin();
      await f.api().startChatGPTLogin();
      await vi.waitFor(() => expect(f.loginCalls()).toBe(2));
      if (action === 'disconnect')
        await f.api().disconnectChatGPTConnection({ connectionId: first.selectedConnectionId! });
      else if (action === 'delete')
        await f.api().deleteChatGPTConnection({ connectionId: first.selectedConnectionId! });
      else
        await f.store.update((doc) => {
          doc.registrations[0].generation++;
          doc.registrations[0].credential!.access = 'newer-protected-bearer';
        });
      gate.resolve();
      await vi.waitFor(async () =>
        expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.error).toBe('stale-request'),
      );
      const rows = (await f.store.read()).registrations;
      if (action === 'delete') expect(rows).toHaveLength(0);
      else if (action === 'disconnect') {
        expect(rows[0].status).toBe('disconnected');
        expect(rows[0].credential).toBeUndefined();
      } else expect(rows[0].credential!.access).toBe('newer-protected-bearer');
    },
  );
  it.each(['disconnect', 'delete', 'replace'] as const)(
    'issued add-account result cannot overwrite an existing registration after %s',
    async (action) => {
      const f = createFixture(),
        first = await f.login(),
        gate = f.blockIssued();
      await f.api().startChatGPTLogin();
      await vi.waitFor(() => expect(f.issuedCalls()).toBe(2));
      if (action === 'disconnect')
        await f.api().disconnectChatGPTConnection({ connectionId: first.selectedConnectionId! });
      else if (action === 'delete')
        await f.api().deleteChatGPTConnection({ connectionId: first.selectedConnectionId! });
      else
        await f.store.update((doc) => {
          doc.registrations[0].generation++;
          doc.registrations[0].credential!.access = 'newer-protected-bearer';
        });
      gate.resolve();
      await vi.waitFor(async () =>
        expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.error).toBe('stale-request'),
      );
      const rows = (await f.store.read()).registrations;
      if (action === 'delete') expect(rows).toHaveLength(0);
      else if (action === 'disconnect') expect(rows[0].status).toBe('disconnected');
      else expect(rows[0].credential!.access).toBe('newer-protected-bearer');
    },
  );
  it('rejects forged references and deletes only the chosen registration', async () => {
    const f = createFixture(),
      first = await f.login();
    f.setIdentity('issued-B', 'subject-B');
    await f.login();
    await expect(
      f.service.withRequestLease(
        'chatgpt-plan:v1:../secret' as ChatGPTAuthRef,
        new AbortController().signal,
        async () => 'bad',
      ),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    const result = snapshot(
      await f.api().deleteChatGPTConnection({ connectionId: first.selectedConnectionId! }),
    );
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0].status).toBe('connected');
  });
  it('deleting an inactive registration preserves the selected in-flight request and returns remote status', async () => {
    const f = createFixture(),
      first = await f.login();
    f.setIdentity('issued-B', 'subject-B');
    const selected = await f.login();
    const gate = deferred<void>();
    let ready = false;
    const request = f.service.withRequestLease(
      selected.connections[1].authRef,
      new AbortController().signal,
      async (lease) => {
        ready = true;
        await gate.promise;
        lease.assertCurrent();
        return 'selected-success';
      },
    );
    await vi.waitFor(() => expect(ready).toBe(true));
    f.setRemote(false);
    expect(
      await f.api().deleteChatGPTConnection({ connectionId: first.selectedConnectionId! }),
    ).toMatchObject({
      ok: true,
      revocation: { connectionId: first.selectedConnectionId, status: 'unknown' },
    });
    gate.resolve();
    expect(await request).toBe('selected-success');
  });
  it('switch during refresh persists rotation for its original registration but rejects old request result', async () => {
    const f = createFixture(),
      first = await f.login();
    f.setIdentity('issued-B', 'subject-B');
    const second = await f.login();
    await f.store.update((doc) => {
      doc.registrations[1].credential!.expires = Date.now() - 1;
    });
    const gate = f.blockRefresh();
    const request = f.service.withRequestLease(
      second.connections[1].authRef,
      new AbortController().signal,
      async () => 'bad',
    );
    const assertion = expect(request).rejects.toBeInstanceOf(ChatGPTFault);
    await vi.waitFor(() => expect(f.refreshCalls()).toBe(1));
    await f.api().selectChatGPTConnection({ connectionId: first.selectedConnectionId! });
    gate.resolve();
    await assertion;
    const row = (await f.store.read()).registrations[1];
    expect(row.credential!.refresh).toBe('rotated-refresh');
    expect(row.status).toBe('connected');
  });
  it('encryption failure leaves the previous atomic document intact and does not switch', async () => {
    const f = createFixture(),
      original = await f.login();
    const before = readFileSync(path.join(f.directory, 'credentials.bin'));
    f.codec.fail = true;
    const result = await f
      .api()
      .disconnectChatGPTConnection({ connectionId: original.selectedConnectionId! });
    expect(result).toMatchObject({ ok: false, error: 'storage-failed' });
    expect(readFileSync(path.join(f.directory, 'credentials.bin')).equals(before)).toBe(true);
    f.codec.fail = false;
    expect(snapshot(await f.api().getChatGPTSnapshot()).selectedConnectionId).toBe(
      original.selectedConnectionId,
    );
  });
  it.each(['active', 'cancelled'] as const)(
    'close joins an %s login unwind before closing the protected store',
    async (state) => {
      const f = createFixture(),
        gate = f.blockLogin(),
        aborted = deferred<void>();
      const original = f.oauth.login;
      f.oauth.login = async (input) => {
        input.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
        return original(input);
      };
      const started = snapshot(await f.api().startChatGPTLogin());
      await vi.waitFor(() => expect(f.loginCalls()).toBe(1));
      if (state === 'cancelled')
        await f.api().cancelChatGPTLogin({ attemptId: started.attempt!.attemptId });
      const storeClose = vi.spyOn(f.store, 'close'),
        closing = f.service.close();
      try {
        await aborted.promise;
        await Promise.resolve();
        expect(storeClose).not.toHaveBeenCalled();
        gate.resolve();
        await closing;
        expect(storeClose).toHaveBeenCalledTimes(1);
        await expect(f.store.read()).rejects.toMatchObject({ code: 'store-busy' });
      } finally {
        gate.resolve();
        await closing;
        storeClose.mockRestore();
      }
    },
  );
  it.each(['return', 'throw'] as const)(
    'close joins a held consumer and async settlement before its %s, then closes once',
    async (outcome) => {
      const f = createFixture(),
        state = await f.login(),
        entered = deferred<void>(),
        held = deferred<void>();
      const settling = deferred<void>(),
        settlement = deferred<void>();
      let leaseSignal!: AbortSignal,
        settlements = 0,
        closes = 0;
      const consumer = vi.fn(async (lease: { signal: AbortSignal }) => {
        leaseSignal = lease.signal;
        entered.resolve();
        try {
          await held.promise;
          if (outcome === 'throw') throw new Error('synthetic consumer failure');
          return 'native commit completed';
        } finally {
          settling.resolve();
          await settlement.promise;
          settlements++;
        }
      });
      const request = f.service.withRequestLease(
        state.connections[0].authRef,
        new AbortController().signal,
        consumer,
      );
      // Even a completed consumer result must pass the existing post-use generation/signal guard.
      const assertion =
        outcome === 'return'
          ? expect(request).rejects.toMatchObject({ code: 'cancelled' })
          : expect(request).rejects.toThrow('synthetic consumer failure');
      await entered.promise;
      const storeClose = vi.spyOn(f.store, 'close'),
        closing = f.service.close();
      void closing.then(() => {
        closes++;
      });
      try {
        expect(f.service.close()).toBe(closing);
        expect(leaseSignal.aborted).toBe(true);
        const rejectedConsumer = vi.fn(async () => 'not admitted');
        await expect(
          f.service.withRequestLease(
            state.connections[0].authRef,
            new AbortController().signal,
            rejectedConsumer,
          ),
        ).rejects.toMatchObject({ code: 'cancelled' });
        expect(rejectedConsumer).not.toHaveBeenCalled();
        expect(storeClose).not.toHaveBeenCalled();
        expect(closes).toBe(0);
        held.resolve();
        await settling.promise;
        await Promise.resolve();
        expect(storeClose).not.toHaveBeenCalled();
        expect(closes).toBe(0);
        expect(settlements).toBe(0);
        settlement.resolve();
        await assertion;
        await closing;
        expect(consumer).toHaveBeenCalledTimes(1);
        expect(settlements).toBe(1);
        expect(closes).toBe(1);
        expect(storeClose).toHaveBeenCalledTimes(1);
        expect(f.service.close()).toBe(closing);
        await expect(f.store.read()).rejects.toMatchObject({ code: 'store-busy' });
      } finally {
        held.resolve();
        settlement.resolve();
        await request.catch(() => undefined);
        await closing;
        storeClose.mockRestore();
      }
    },
  );
  it.runIf(process.platform === 'win32')(
    'settles six concurrent cold public snapshots and a later existing-directory read through real Windows ownership helpers',
    async () => {
      const measuredAt = Date.now();
      let createCalls = 0,
        verifyCalls = 0;
      type Phase =
        | 'physical-import'
        | 'production-import'
        | 'create'
        | 'verify'
        | 'six-snapshots'
        | 'later-read'
        | 'auth-close';
      function mark(
        phase: Phase,
        status: 'start' | 'done' | 'error',
        diagnostic?: import('@closure/pi-runtime-host/auth/chatgpt/privateDirectory').PrivateAuthGuardDiagnostic,
      ) {
        const guard = diagnostic
          ? {
              stage: diagnostic.stage,
              reason: diagnostic.reason,
              elapsedMs: diagnostic.elapsedMs,
              timeoutMs: diagnostic.timeoutMs,
              timedOut: diagnostic.timedOut,
              authCopied: diagnostic.authCopied,
            }
          : undefined;
        process.stderr.write(
          `chatgpt-physical-probe ${JSON.stringify({
            phase,
            status,
            elapsedMs: Date.now() - measuredAt,
            createCalls,
            verifyCalls,
            ...(guard ? { guard } : {}),
          })}\n`,
        );
      }
      const f = createFixture();
      const parent = path.join(path.dirname(f.directory), 'physical-profile');
      mkdirSync(parent);
      mark('physical-import', 'start');
      const physical = await vi.importActual<
        typeof import('@closure/pi-runtime-host/auth/chatgpt/privateDirectory')
      >('@closure/pi-runtime-host/auth/chatgpt/privateDirectory');
      mark('physical-import', 'done');
      const createRoot = vi.fn(
        async (...args: Parameters<typeof physical.createPrivateAuthDirectoryRoot>) => {
          createCalls++;
          mark('create', 'start');
          try {
            const root = await physical.createPrivateAuthDirectoryRoot(...args);
            mark('create', 'done');
            return root;
          } catch (error) {
            mark(
              'create',
              'error',
              error instanceof physical.PrivateAuthGuardError ? error.guardDiagnostic : undefined,
            );
            throw error;
          }
        },
      );
      const verifyRoot = vi.fn(
        async (...args: Parameters<typeof physical.securePrivateAuthDirectoryRoot>) => {
          verifyCalls++;
          mark('verify', 'start');
          try {
            await physical.securePrivateAuthDirectoryRoot(...args);
            mark('verify', 'done');
          } catch (error) {
            mark(
              'verify',
              'error',
              error instanceof physical.PrivateAuthGuardError ? error.guardDiagnostic : undefined,
            );
            throw error;
          }
        },
      );
      const openExternal = vi.fn(async () => {
        throw new Error('browser authorization forbidden in physical storage probe');
      });
      const fetcher = vi.fn<typeof fetch>(async () => {
        throw new Error('network forbidden in physical storage probe');
      });
      vi.resetModules();
      vi.doMock('@closure/pi-runtime-host/auth/chatgpt/privateDirectory', () => ({
        ...physical,
        createPrivateAuthDirectoryRoot: createRoot,
        securePrivateAuthDirectoryRoot: verifyRoot,
      }));
      vi.doMock('electron', () => ({
        app: {
          getPath: (name: string) => {
            if (name !== 'userData') throw new Error('unexpected profile path');
            return parent;
          },
        },
        shell: { openExternal },
        // Reuse the existing real AES-GCM fixture; this probe does not claim real DPAPI/account proof.
        safeStorage: {
          isEncryptionAvailable: () => f.codec.available(),
          getSelectedStorageBackend: () => 'gnome_libsecret',
          encryptString: (plain: string) => f.codec.encrypt(plain),
          decryptString: (bytes: Buffer) => f.codec.decrypt(bytes),
        },
      }));
      vi.stubGlobal('fetch', fetcher);
      let auth:
        | ReturnType<
            typeof import('@closure/pi-runtime-host/auth/chatgpt/production').createProductionChatGPTAuth
          >
        | undefined;
      let restoreHostPorts: (() => void) | undefined;
      let awaiting: Phase = 'production-import';
      try {
        mark('production-import', 'start');
        const { createProductionChatGPTAuth } = await import(
          '@closure/pi-runtime-host/auth/chatgpt/production'
        );
        const { getHostPathsPort, registerHostPathsPort, resolveHostPathsPort } = await import(
          '@closure/shell-core/core/hostPathsPort'
        );
        const { createHostPlatformAdapter, getHostPlatformAdapter, registerHostPlatformAdapter } =
          await import('@closure/shell-core/platform/adapter');
        mark('production-import', 'done');
        mkdirSync(parent, { recursive: true });
        const prevPort = getHostPathsPort();
        const prevAdapter = getHostPlatformAdapter();
        restoreHostPorts = () => {
          if (prevPort) registerHostPathsPort(prevPort);
          if (prevAdapter) registerHostPlatformAdapter(prevAdapter);
        };
        registerHostPathsPort({ ...resolveHostPathsPort(), getUserDataDir: () => parent });
        registerHostPlatformAdapter(
          createHostPlatformAdapter({
            secretStorageBackend: {
              isEncryptionAvailable: () => f.codec.available(),
              getSelectedStorageBackend: () => 'gnome_libsecret',
              encryptString: (plain: string) => f.codec.encrypt(plain),
              decryptString: (bytes: Buffer) => f.codec.decrypt(bytes),
              encryptStringAsync: async (plain: string) => f.codec.encrypt(plain),
              decryptStringAsync: async (bytes: Buffer) => f.codec.decrypt(bytes),
            },
          }),
        );
        auth = createProductionChatGPTAuth(true);
        const api = auth.getService().forOwner('physical-window');
        const started = Date.now();
        awaiting = 'six-snapshots';
        mark(awaiting, 'start');
        const results = await Promise.all(
          Array.from({ length: 6 }, () => api.getChatGPTSnapshot()),
        );
        mark(awaiting, 'done');
        expect(
          results,
          JSON.stringify(
            results.map((result) =>
              result.ok ? { ok: true } : { ok: false, error: result.error },
            ),
          ),
        ).toHaveLength(6);
        for (const result of results)
          expect(result).toMatchObject({
            ok: true,
            snapshot: {
              connections: [],
              planNoticeRequired: false,
              catalog: { status: 'idle', models: [] },
            },
          });
        expect(createRoot).toHaveBeenCalledTimes(1);
        expect(verifyRoot).toHaveBeenCalledTimes(1);
        awaiting = 'later-read';
        mark(awaiting, 'start');
        const later = await api.getChatGPTSnapshot();
        mark(awaiting, 'done');
        expect(later).toMatchObject({ ok: true, snapshot: { connections: [] } });
        expect(createRoot).toHaveBeenCalledTimes(1);
        expect(verifyRoot).toHaveBeenCalledTimes(2);
        // Cold Windows PowerShell ownership helpers routinely exceed 30s on shared CI runners.
        expect(Date.now() - started).toBeLessThan(process.env.CI ? 150_000 : 30_000);
        expect(openExternal).not.toHaveBeenCalled();
        expect(fetcher).not.toHaveBeenCalled();
      } catch (error) {
        mark(
          awaiting,
          'error',
          error instanceof physical.PrivateAuthGuardError ? error.guardDiagnostic : undefined,
        );
        throw error;
      } finally {
        try {
          mark('auth-close', 'start');
          await auth?.close();
          mark('auth-close', 'done');
          restoreHostPorts?.();
        } finally {
          vi.doUnmock('electron');
          vi.doUnmock('../main/auth/chatgpt/privateDirectory');
          vi.unstubAllGlobals();
        }
      }
    },
    180_000,
  );

  it('exposes read-only browserFallback on pending attempt and clears it on success or cancellation', async () => {
    const f = createFixture();
    const authorizeUrl =
      'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=synthetic-state&code_challenge=synthetic-challenge&code_challenge_method=S256';
    const originalLogin = f.oauth.login;
    const gate = f.blockLogin();
    f.oauth.login = async (input) => {
      input.onBrowserFallback?.({
        reasonCode: 'EXTERNAL_OPEN_XDG_OPEN_MISSING',
        authorizeUrl,
      });
      return originalLogin(input);
    };

    const started = snapshot(await f.api().startChatGPTLogin());
    expect(started.attempt?.status).toBe('pending');

    await vi.waitFor(async () => {
      const mid = snapshot(await f.api().getChatGPTSnapshot());
      expect(mid.attempt?.browserFallback).toEqual({
        reasonCode: 'EXTERNAL_OPEN_XDG_OPEN_MISSING',
        authorizeUrl,
      });
    });

    // Mutating returned snapshot cannot corrupt service state.
    const snapCopy = snapshot(await f.api().getChatGPTSnapshot());
    snapCopy.attempt!.browserFallback!.reasonCode = 'MUTATED';
    expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.browserFallback?.reasonCode).toBe(
      'EXTERNAL_OPEN_XDG_OPEN_MISSING',
    );

    gate.resolve();
    await vi.waitFor(async () => {
      expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.status).toBe('succeeded');
    });
    expect(snapshot(await f.api().getChatGPTSnapshot()).attempt?.browserFallback).toBeUndefined();
  });
});
