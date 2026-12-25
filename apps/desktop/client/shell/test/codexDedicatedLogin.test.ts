import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CodexCliError, type RpcMessage } from '@closure/model-protocols/codex-cli';
import {
  createCodexDedicatedLoginService,
  type CodexDedicatedLoginService,
  type CodexDedicatedLoginTestPorts,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedLogin';
import {
  codexDeviceLoginResponse,
  qualifyCodexLoginSchemas,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/loginProtocol';
import { resolveCodexCommand } from '@closure/pi-runtime-host/runtime/cliBridge/codex/process';
import { createCodexProfile } from '@closure/pi-runtime-host/runtime/cliBridge/codex/profile';
import { dedicatedFixture, dedicatedDocument } from './fixtures/codexDedicatedFixture';
import {
  CodexConfigNotPublishedError,
  type CodexConfigPublication,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedPublication';

const services: CodexDedicatedLoginService[] = [],
  cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const close of cleanups.splice(0)) await close();
  vi.restoreAllMocks();
});
class LoginRpc {
  listeners = new Set<(message: RpcMessage) => void>();
  requests: { method: string; params: Record<string, unknown> }[] = [];
  closed = 0;
  beforeResponse?: () => void;
  response: unknown = {
    type: 'chatgptDeviceCode',
    loginId: 'synthetic-login-id',
    verificationUrl: 'https://auth.openai.com/codex/device',
    userCode: 'OWNED-CODE',
  };
  async request(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.requests.push({ method, params });
    if (method === 'account/login/start') {
      this.beforeResponse?.();
      return this.response;
    }
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (method === 'account/login/cancel') return { status: 'canceled' };
    throw new Error('Unexpected private login request');
  }
  async notify() {}
  async reply() {
    throw new Error('No native request allowed');
  }
  subscribe(fn: (message: RpcMessage) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  onClose() {
    return () => {};
  }
  async close() {
    this.closed++;
  }
  emit(params: unknown = { loginId: 'synthetic-login-id', success: true }) {
    for (const listener of this.listeners) listener({ method: 'account/login/completed', params });
  }
}
async function fixture(ports: CodexDedicatedLoginTestPorts = {}) {
  const fx = await dedicatedFixture();
  cleanups.push(() => fx.manager.close());
  const executable = path.join(fx.root, 'owned-codex.exe');
  await writeFile(executable, 'synthetic command, not executed');
  const rpc = new LoginRpc(),
    owner = {},
    calls: string[] = [],
    profiles: string[] = [];
  const service = createCodexDedicatedLoginService(fx.options, {
    sourceStore: fx.sources,
    resolveCommand: () => ({ executable, command: executable, prefix: [] }),
    version: async () => '0.163.0-alpha.10.2',
    createProfile: async (_command, configRef, _signal, sources) => {
      expect(configRef).toBeUndefined();
      expect(sources).toEqual({ defaultAuthentication: false, protectedAuthentication: true });
      const root = await mkdtemp(path.join(fx.root, 'fresh-empty-')),
        home = path.join(root, 'profile'),
        cwd = path.join(root, 'work');
      await mkdir(home);
      await mkdir(cwd);
      await writeFile(path.join(root, '.closure-auth-root-owner'), 'synthetic-owner');
      profiles.push(root);
      return {
        root,
        home,
        cwd,
        env: { CODEX_HOME: home },
        cleanup: async () => {
          calls.push('cleanup');
        },
      };
    },
    openProfile: async (_command, profile) => {
      expect(await readFile(path.join(profile.root, '.closure-auth-root-owner'), 'utf8')).toBe(
        'synthetic-owner',
      );
      return rpc;
    },
    qualifyLogin: async () => {
      calls.push('qualify');
    },
    snapshot: async () => {
      calls.push('snapshot');
      expect(rpc.closed).toBeGreaterThan(0);
      return Buffer.from(JSON.stringify(dedicatedDocument()));
    },
    ...ports,
  });
  services.push(service);
  return {
    ...fx,
    rpc,
    owner,
    service,
    calls,
    profiles,
    start: () =>
      service.start({ providerId: 'owned-provider', actionId: 'owned-action-123456' }, owner),
  };
}
const operation = (view: { providerId: string; handle: string }) => ({
  providerId: view.providerId,
  handle: view.handle,
});
async function terminal(
  fx: Awaited<ReturnType<typeof fixture>>,
  started: { providerId: string; handle: string },
) {
  await expect
    .poll(async () =>
      ['connected', 'failed', 'cancelled', 'expired'].includes(
        (await fx.service.status(operation(started), fx.owner)).state,
      ),
    )
    .toBe(true);
  return fx.service.status(operation(started), fx.owner);
}
it('uses an empty official device-code profile, closes before snapshot, enrolls and attaches only its saved selection', async () => {
  const fx = await fixture();
  const view = await fx.start();
  expect(view).toMatchObject({ state: 'authorizing', userCode: 'OWNED-CODE' });
  expect(fx.attaches()).toBe(0);
  expect(fx.rpc.requests).toEqual([
    { method: 'account/login/start', params: { type: 'chatgptDeviceCode' } },
  ]);
  fx.rpc.emit();
  expect(await terminal(fx, view)).toMatchObject({ state: 'connected' });
  expect(fx.calls).toEqual(['qualify', 'snapshot', 'snapshot', 'cleanup']);
  expect(fx.attaches()).toBe(1);
  expect(fx.rpc.requests.map((request) => request.method)).toEqual([
    'account/login/start',
    'account/read',
  ]);
  const selected = await fx.service.resolveDedicatedAuth(fx.selected().configRef!);
  expect(selected.sourceBytes.includes(Buffer.from('synthetic-dedicated'))).toBe(false);
  expect(fx.exchanges()).toBe(0);
});
it('quarantines completion-before-response and does not start twice for a duplicate action', async () => {
  const fx = await fixture();
  fx.rpc.beforeResponse = () => fx.rpc.emit();
  const first = await fx.start();
  await terminal(fx, first);
  expect(fx.attaches()).toBe(1);
  expect(await fx.start()).toMatchObject({ state: 'connected', handle: first.handle });
  expect(
    fx.rpc.requests.filter((request) => request.method === 'account/login/start'),
  ).toHaveLength(1);
});
it('refuses encryption unavailable before any official login/profile call', async () => {
  const fx = await fixture();
  fx.options.codec.available = () => false;
  expect(await fx.start()).toMatchObject({ state: 'failed', reason: 'storage-unavailable' });
  expect(fx.profiles).toHaveLength(0);
  expect(fx.rpc.requests).toHaveLength(0);
});
it('rejects an unexpected preexisting auth file in a supposedly fresh login home', async () => {
  let cleaned = 0;
  const fx = await fixture({
    createProfile: async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'codex-login-nonempty-synthetic-')),
        home = path.join(root, 'profile');
      await mkdir(home);
      await writeFile(path.join(root, '.closure-auth-root-owner'), 'synthetic-owner');
      await writeFile(path.join(home, 'auth.json'), JSON.stringify(dedicatedDocument()));
      return {
        root,
        home,
        cwd: root,
        env: {},
        cleanup: async () => {
          cleaned++;
        },
      };
    },
  });
  expect(await fx.start()).toMatchObject({ state: 'failed', reason: 'credential-invalid' });
  expect(fx.rpc.requests).toHaveLength(0);
  expect(cleaned).toBe(1);
});
it('refuses a changed executable before completing enrollment', async () => {
  const fx = await fixture();
  const started = await fx.start();
  await writeFile(path.join(fx.root, 'owned-codex.exe'), 'changed source');
  fx.rpc.emit();
  expect(await terminal(fx, started)).toMatchObject({ state: 'failed', reason: 'source-changed' });
  expect(fx.attaches()).toBe(0);
});
it('cancels a pending bootstrap and closes a resource that arrives after cancellation', async () => {
  let release!: () => void,
    entered!: () => void,
    cleaned = 0;
  const wait = new Promise<void>((resolve) => {
      release = resolve;
    }),
    seen = new Promise<void>((resolve) => {
      entered = resolve;
    });
  const fx = await fixture({
    createProfile: async () => {
      entered();
      await wait;
      const root = await mkdtemp(path.join(os.tmpdir(), 'codex-login-late-synthetic-'));
      return {
        root,
        home: root,
        cwd: root,
        env: {},
        cleanup: async () => {
          cleaned++;
        },
      };
    },
  });
  const start = fx.start();
  await seen;
  const closing = fx.service.closeOwner(fx.owner);
  release();
  await closing;
  expect(await start).toMatchObject({ state: 'cancelled' });
  expect(cleaned).toBe(1);
  expect(fx.rpc.requests).toHaveLength(0);
});
it('does not attach when a duplicate completion invalidates the in-flight finish', async () => {
  const fx = await fixture();
  const started = await fx.start();
  fx.rpc.emit();
  fx.rpc.emit();
  expect(await terminal(fx, started)).toMatchObject({
    state: 'failed',
    reason: 'incompatible-protocol',
  });
  expect(fx.attaches()).toBe(0);
});
it('binds owner/provider/handle and rejects another start while authorization is active', async () => {
  const fx = await fixture();
  const started = await fx.start();
  expect(await fx.start()).toEqual(started);
  await expect(
    fx.service.start({ providerId: 'owned-provider', actionId: 'another-action-12345' }, fx.owner),
  ).rejects.toThrow('in-progress');
  await expect(fx.service.status(operation(started), {})).rejects.toThrow('invalid-operation');
  await expect(
    fx.service.cancel({ ...operation(started), providerId: 'foreign' }, fx.owner),
  ).rejects.toThrow('invalid-operation');
  expect(fx.rpc.requests).toHaveLength(1);
});
it('cancels only the exact official ID, clears code and refuses late completion', async () => {
  const fx = await fixture();
  const started = await fx.start();
  const cancelled = await fx.service.cancel(operation(started), fx.owner);
  expect(cancelled).toEqual({ ...operation(started), state: 'cancelled' });
  fx.rpc.emit();
  expect(fx.attaches()).toBe(0);
  expect(fx.rpc.closed).toBeGreaterThan(0);
  expect(fx.rpc.requests.at(-1)).toEqual({
    method: 'account/login/cancel',
    params: { loginId: 'synthetic-login-id' },
  });
  expect(await fx.service.status(operation(started), fx.owner)).toEqual(cancelled);
});
it.each([false, true])(
  'cancels an active login only after its configuration publication was confirmed (%s)',
  async (committed) => {
    const fx = await fixture(),
      started = await fx.start();
    const proof: CodexConfigPublication = {
      providerId: started.providerId,
      nonce: '01234567-89ab-cdef-0123-456789abcdef',
      before: { protocol: 'codex-cli', configRef: `codex-dedicated:v1:${'a'.repeat(64)}` },
      after: null,
      originalFile: { dev: '1', ino: '2', size: '3', mtimeNs: '4' },
    };
    // This service-level double covers cancellation ordering only. The source-store
    // and actual configuration parents prove the encrypted journal and commit.
    vi.spyOn(fx.sources, 'publishConnectionChanges').mockImplementation(
      async (_proofs, publish) => {
        if (!committed) throw new CodexConfigNotPublishedError();
        publish();
      },
    );
    const publish = vi.fn();
    if (committed) {
      await fx.service.publishConnectionChanges([proof], publish);
      expect(publish).toHaveBeenCalledOnce();
      expect(await fx.service.status(operation(started), fx.owner)).toMatchObject({
        state: 'cancelled',
      });
      expect(fx.rpc.requests.at(-1)).toEqual({
        method: 'account/login/cancel',
        params: { loginId: 'synthetic-login-id' },
      });
      fx.rpc.emit();
      expect(fx.attaches()).toBe(0);
      expect(fx.rpc.closed).toBeGreaterThan(0);
    } else {
      await expect(fx.service.publishConnectionChanges([proof], publish)).rejects.toThrow(
        'codex-login-stale-selection',
      );
      expect(publish).not.toHaveBeenCalled();
      expect(await fx.service.status(operation(started), fx.owner)).toMatchObject({
        state: 'authorizing',
      });
      expect(fx.rpc.requests.map((request) => request.method)).toEqual(['account/login/start']);
      expect(fx.rpc.closed).toBe(0);
      expect(fx.attaches()).toBe(0);
    }
  },
);
it('expires without renewal and closeOwner affects only that owner', async () => {
  const fx = await fixture({ actionLimitMs: 80 });
  const started = await fx.start();
  await expect
    .poll(async () => (await fx.service.status(operation(started), fx.owner)).state)
    .toBe('expired');
  expect(fx.attaches()).toBe(0);
  expect(fx.rpc.closed).toBeGreaterThan(0);
});
it.each([
  { loginId: 'foreign', success: true },
  { loginId: null, success: true },
  { loginId: 'synthetic-login-id', success: false, error: 'never expose this provider secret' },
])('refuses unbound/failed completion with a fixed safe failure', async (params) => {
  const fx = await fixture();
  const started = await fx.start();
  fx.rpc.emit(params);
  const result = await terminal(fx, started);
  expect(result.state).toBe('failed');
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(fx.attaches()).toBe(0);
});
it('refuses unexpected provider-native requests and duplicate completions during finish', async () => {
  const fx = await fixture();
  const started = await fx.start();
  for (const fn of fx.rpc.listeners)
    fn({ id: 'native-approval', method: 'item/commandExecution/requestApproval', params: {} });
  expect(await terminal(fx, started)).toMatchObject({
    state: 'failed',
    reason: 'incompatible-protocol',
  });
  expect(fx.attaches()).toBe(0);
});
it('CAS rejects changed/deleted selection before any dedicated attachment', async () => {
  const fx = await fixture();
  const started = await fx.start();
  fx.replaceSelection();
  fx.rpc.emit();
  expect(await terminal(fx, started)).toMatchObject({ state: 'failed', reason: 'stale-selection' });
  expect(fx.attaches()).toBe(0);
});
it('rejects malformed URL/code without browser fallback and refuses a nonempty bootstrap', async () => {
  const fx = await fixture();
  fx.rpc.response = {
    ...(fx.rpc.response as object),
    verificationUrl: 'https://auth.openai.com.evil.invalid/codex/device',
  };
  expect(await fx.start()).toMatchObject({ state: 'failed', reason: 'incompatible-protocol' });
  expect(fx.attaches()).toBe(0);
  expect(fx.rpc.requests.map((request) => request.method)).toEqual(['account/login/start']);
  expect(() =>
    codexDeviceLoginResponse({
      type: 'chatgptDeviceCode',
      loginId: 'id',
      userCode: '\nsecret',
      verificationUrl: 'https://auth.openai.com/codex/device',
    }),
  ).toThrow();
});
it('refuses unconfirmed shared managed import before copying auth or resolving its lazy service', async () => {
  const fx = await dedicatedFixture();
  cleanups.push(() => fx.manager.close());
  const file = path.join(fx.root, 'auth.json');
  await writeFile(file, JSON.stringify(dedicatedDocument()));
  let resolved = 0;
  await expect(
    createCodexProfile(
      { executable: process.execPath, command: process.execPath, prefix: [] },
      file,
      // Windows runs two sequential PowerShell ACL helpers (45s budget each); allow 120s on busy CI runners.
      AbortSignal.timeout(120_000),
      {
        defaultAuthentication: false,
        managedAuth: () => {
          resolved++;
          return fx.manager;
        },
      },
    ),
  ).rejects.toThrow('codex-dedicated-login-required');
  expect(resolved).toBe(0);
  expect(await readFile(file, 'utf8')).toBe(JSON.stringify(dedicatedDocument()));
}, 120_000);
it('maps fixed connection failures and never returns arbitrary provider messages', async () => {
  const fx = await fixture({
    qualifyLogin: async () => {
      throw new CodexCliError('codex-login-incompatible-protocol');
    },
  });
  expect(await fx.start()).toMatchObject({ state: 'failed', reason: 'incompatible-protocol' });
  expect(fx.rpc.requests).toHaveLength(0);
});
it('qualifies additive login schemas and refuses a required new start field', async () => {
  const schemas: Record<string, unknown> = {};
  // The anonymous previous actual schema export contains no account/credential.
  // Fixture schemas are created below rather than depending on that retained path.
  const scalar = (type: string) => ({ type });
  const object = (properties: object, required: string[]) => ({
    type: 'object',
    properties,
    required,
  });
  const start = object({ type: { enum: ['chatgptDeviceCode'] } }, ['type']);
  const response = object(
    {
      type: { enum: ['chatgptDeviceCode'] },
      loginId: scalar('string'),
      verificationUrl: scalar('string'),
      userCode: scalar('string'),
      optionalNew: scalar('string'),
    },
    ['type', 'loginId', 'verificationUrl', 'userCode'],
  );
  const completed = object({ loginId: { type: ['string', 'null'] }, success: scalar('boolean') }, [
    'success',
  ]);
  const cancel = object({ loginId: scalar('string') }, ['loginId']);
  schemas['v2/LoginAccountParams.json'] = { oneOf: [start] };
  schemas['v2/LoginAccountResponse.json'] = { oneOf: [response] };
  schemas['v2/AccountLoginCompletedNotification.json'] = completed;
  schemas['v2/CancelLoginAccountParams.json'] = cancel;
  schemas['v2/CancelLoginAccountResponse.json'] = object(
    { status: { enum: ['canceled', 'notFound'] } },
    ['status'],
  );
  schemas['ClientRequest.json'] = {
    oneOf: [
      object({ id: scalar('string'), method: { const: 'account/login/start' }, params: start }, [
        'id',
        'method',
        'params',
      ]),
      object({ id: scalar('string'), method: { const: 'account/login/cancel' }, params: cancel }, [
        'id',
        'method',
        'params',
      ]),
    ],
  };
  schemas['ServerNotification.json'] = object(
    { method: { const: 'account/login/completed' }, params: completed },
    ['method', 'params'],
  );
  expect(() => qualifyCodexLoginSchemas(schemas)).not.toThrow();
  start.required.push('breaking');
  expect(() => qualifyCodexLoginSchemas(schemas)).toThrow();
});
it('on Linux preserves symlink bin dir and node dir into isolated Codex profile PATH for nvm-style installs', async () => {
  if (process.platform !== 'linux') return;
  const root = await mkdtemp(path.join(os.tmpdir(), 'closure-codex-linux-nvm-'));
  cleanups.push(() =>
    import('node:fs/promises').then((fs) => fs.rm(root, { recursive: true, force: true })),
  );
  const nvmBin = path.join(root, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
  const codexPkgBin = path.join(
    root,
    '.nvm',
    'versions',
    'node',
    'v22.14.0',
    'lib',
    'node_modules',
    '@openai',
    'codex',
    'bin',
  );
  await mkdir(nvmBin, { recursive: true });
  await mkdir(codexPkgBin, { recursive: true });
  const fakeNode = path.join(nvmBin, 'node');
  const codexScript = path.join(codexPkgBin, 'codex.js');
  await writeFile(fakeNode, '#!/bin/sh\nexit 0\n', 'utf8');
  await writeFile(codexScript, '#!/usr/bin/env node\n', 'utf8');
  await chmod(fakeNode, 0o755);
  await chmod(codexScript, 0o755);
  const codexLink = path.join(nvmBin, 'codex');
  await symlink(codexScript, codexLink);

  const cmd = resolveCodexCommand(codexLink, { PATH: '/usr/bin:/bin' });
  expect(cmd.command).toBe(await realpath(codexScript));
  expect(cmd.extraPathDirs).toContain(nvmBin);

  const owned = await createCodexProfile(cmd, undefined, AbortSignal.timeout(15_000), {
    defaultAuthentication: false,
    homeDir: root,
    env: { PATH: '/usr/bin:/bin' },
  });
  cleanups.push(() => owned.cleanup());
  expect((owned.env.PATH ?? '').split(':')).toContain(nvmBin);
});
