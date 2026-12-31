import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Query, SDKUserMessage } from '@closure/claude-cli-sdk';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import type { ClaudeProfile } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import type { ClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn }) }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  warn.mockReset();
});

const privateFixture = 'private-fixture-body-key-reference';
const selected = { protocol: 'claude-code-cli' as const, configRef: privateFixture };
function fixture() {
  const profile: ClaudeProfile = {
    cwd: 'unused-owned-fixture',
    env: {},
    identity: privateFixture,
    close: vi.fn(async () => undefined),
  };
  const owned = new OwnedClaudeProcesses();
  vi.spyOn(owned, 'close').mockResolvedValue(undefined);
  vi.spyOn(owned, 'command').mockImplementation(async (_exe, args) => ({
    code: 0,
    stdout:
      args[0] === '--version'
        ? '2.1.278 (Claude Code)'
        : JSON.stringify({ loggedIn: true, apiProvider: 'firstParty', authMethod: 'oauth' }),
  }));
  const close = vi.fn();
  const sdk = {
    resolveSettings: vi.fn(async () => ({ sources: [], effective: {} })),
    query: vi.fn(
      ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) =>
        ({
          [Symbol.asyncIterator]: () => {
            const iterator = prompt[Symbol.asyncIterator]();
            return {
              next: async () => {
                const result = await iterator.next();
                if (!result.done) throw new Error('fixture-must-never-submit-author-input');
                return { done: true, value: undefined };
              },
            };
          },
          initializationResult: async () => ({
            hooks_applied: true,
            account: { apiProvider: 'firstParty' },
          }),
          mcpServerStatus: async () => [],
          supportedModels: async () => [
            { value: 'fixture-alias', displayName: 'Fixture catalog', supportsEffort: false },
          ],
          close,
        }) as unknown as Query,
    ),
  } as unknown as ClaudeSdk;
  const compatibility = {
    identity: 'code-fixture',
    artifacts: [],
    assertCurrent: vi.fn(async () => undefined),
  };
  const deps = {
    resolveExecutable: vi.fn(async () => 'selected.exe'),
    createProfile: vi.fn(async () => profile),
    loadSdk: vi.fn(async () => sdk),
    createProcesses: () => owned,
    qualifyCompatibility: vi.fn(async () => compatibility),
  };
  return {
    adapter: createClaudeCodeCliAdapter(deps),
    deps,
    owned,
    profile,
    sdk,
    compatibility,
    close,
  };
}
describe('Claude discovery redacted stage diagnostics', () => {
  it.each([
    'executable',
    'profile',
    'sdk-load',
    'policy',
    'compatibility',
    'version',
    'authentication',
    'catalog',
    'source-check',
  ] as const)(
    'retains the precise %s boundary without logging error bodies or selected configuration',
    async (stage) => {
      const f = fixture(),
        error = new Error(privateFixture);
      if (stage === 'executable') f.deps.resolveExecutable.mockRejectedValue(error);
      if (stage === 'profile') f.deps.createProfile.mockRejectedValue(error);
      if (stage === 'sdk-load') f.deps.loadSdk.mockRejectedValue(error);
      if (stage === 'policy')
        vi.mocked(f.sdk.resolveSettings).mockResolvedValue(
          {} as Awaited<ReturnType<ClaudeSdk['resolveSettings']>>,
        );
      if (stage === 'compatibility') f.deps.qualifyCompatibility.mockRejectedValue(error);
      if (stage === 'version' || stage === 'authentication')
        vi.mocked(f.owned.command).mockImplementation(async (_exe, args) => {
          if (stage === 'version' || args[0] === 'auth') throw error;
          return { code: 0, stdout: '2.1.278' };
        });
      if (stage === 'catalog')
        vi.mocked(f.sdk.query).mockImplementation(() => {
          throw error;
        });
      if (stage === 'source-check') f.compatibility.assertCurrent.mockRejectedValue(error);
      const result = await f.adapter.discover(selected);
      expect(result).toMatchObject({
        status: 'unavailable',
        models: [],
        detail: `claude-cli-discovery-${stage}-failed`,
      });
      expect(result.version).toBe(
        ['authentication', 'catalog', 'source-check'].includes(stage) ? '2.1.278' : undefined,
      );
      expect(warn.mock.calls).toEqual([
        [
          { stage, failureClass: 'unexpected-error', failureKind: 'unclassified' },
          'claude-cli:discovery-failed',
        ],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(privateFixture);
      expect(f.owned.close).toHaveBeenCalled();
      expect(f.profile.close).toHaveBeenCalledTimes(
        stage === 'executable' || stage === 'profile' ? 0 : 1,
      );
    },
  );
  it('keeps an existing coded refusal in the result but never logs even regex-shaped error text', async () => {
    const f = fixture(),
      code = 'claude-cli-private-fixture-secret';
    f.deps.qualifyCompatibility.mockRejectedValue(
      new Error(code, { cause: new Error(privateFixture) }),
    );
    expect(await f.adapter.discover(selected)).toMatchObject({
      status: 'unavailable',
      detail: code,
    });
    expect(warn.mock.calls).toEqual([
      [
        { stage: 'compatibility', failureClass: 'coded-error', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      ],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(code);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(privateFixture);
  });
  it('preserves the original 25-second timeout and disposes a profile resolving after that deadline', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let release!: (profile: ClaudeProfile) => void;
    f.deps.createProfile.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const result = f.adapter.discover(selected);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await result).toMatchObject({
      status: 'unavailable',
      detail: 'claude-cli-discovery-timeout',
    });
    expect(warn).toHaveBeenCalledWith(
      { stage: 'profile', failureClass: 'coded-error', failureKind: 'deadline' },
      'claude-cli:discovery-failed',
    );
    expect(f.deps.loadSdk).not.toHaveBeenCalled();
    release(f.profile);
    await Promise.resolve();
    await Promise.resolve();
    expect(f.profile.close).toHaveBeenCalledTimes(1);
  });
  it('throws the identical caller cancellation and still closes a late profile', async () => {
    const f = fixture(),
      controller = new AbortController(),
      reason = new Error(privateFixture);
    let release!: (profile: ClaudeProfile) => void, entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.deps.createProfile.mockImplementation(() => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const pending = f.adapter.discover(selected, controller.signal),
      rejected = expect(pending).rejects.toBe(reason);
    await ready;
    controller.abort(reason);
    await rejected;
    expect(warn.mock.calls).toEqual([
      [
        { stage: 'profile', failureClass: 'cancelled', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      ],
    ]);
    release(f.profile);
    await Promise.resolve();
    await Promise.resolve();
    expect(f.profile.close).toHaveBeenCalledTimes(1);
    expect(f.deps.loadSdk).not.toHaveBeenCalled();
  });
  it.each(['process-cleanup', 'profile-cleanup'] as const)(
    'logs %s safely while retaining its original rejection and both cleanup calls',
    async (stage) => {
      const f = fixture(),
        error = new Error(privateFixture);
      if (stage === 'process-cleanup') vi.mocked(f.owned.close).mockRejectedValue(error);
      else vi.mocked(f.profile.close).mockRejectedValue(error);
      // No-input catalog cleanup also uses the same process owner.
      await expect(f.adapter.discover(selected)).rejects.toBe(error);
      expect(warn).toHaveBeenCalledWith(
        { stage, failureClass: 'unexpected-error', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      );
      expect(f.profile.close).toHaveBeenCalledTimes(1);
      expect(f.owned.close).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(privateFixture);
    },
  );
  it('does not let a broken logger replace the original coded result or prevent cleanup', async () => {
    const f = fixture();
    f.deps.loadSdk.mockRejectedValue(new Error('claude-cli-sdk-contract'));
    warn.mockImplementation(() => {
      throw new Error('fixture-log-unavailable');
    });
    expect(await f.adapter.discover(selected)).toMatchObject({
      status: 'unavailable',
      detail: 'claude-cli-sdk-contract',
    });
    expect(f.profile.close).toHaveBeenCalledTimes(1);
    expect(f.owned.close).toHaveBeenCalled();
  });
  it('does not let a throwing error getter replace the identical caller cancellation', async () => {
    const f = fixture(),
      controller = new AbortController(),
      reason = new Error();
    const message = vi.fn(() => {
      throw new Error(privateFixture);
    });
    const systemCode = vi.fn(() => {
      throw new Error(privateFixture);
    });
    Object.defineProperty(reason, 'message', { get: message });
    Object.defineProperty(reason, 'code', { get: systemCode });
    f.deps.loadSdk.mockImplementation(async () => {
      controller.abort(reason);
      return f.sdk;
    });
    await expect(f.adapter.discover(selected, controller.signal)).rejects.toBe(reason);
    expect(message).toHaveBeenCalledTimes(1);
    expect(systemCode).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([
      [
        { stage: 'sdk-load', failureClass: 'cancelled', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      ],
    ]);
    expect(f.profile.close).toHaveBeenCalledTimes(1);
    expect(f.owned.close).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['claude-cli-auth-reference-invalid', undefined, 'invalid-config-document'],
    ['claude-cli-config-reference-invalid', undefined, 'invalid-config-reference'],
    ['claude-cli-api-config-invalid', undefined, 'invalid-api-config'],
    ['claude-cli-api-endpoint-invalid', undefined, 'invalid-api-endpoint'],
    [privateFixture, 'ENOENT', 'source-not-found'],
    [privateFixture, 'EACCES', 'access-denied'],
    [privateFixture, 'ERR_MODULE_NOT_FOUND', 'sdk-module-not-found'],
    ['claude-cli-vendor-private-looking-code', privateFixture, 'unclassified'],
  ] as const)(
    'classifies only the exact local whitelist %s/%s as %s',
    async (message, code, failureKind) => {
      const f = fixture(),
        error = Object.assign(new Error(message), code === undefined ? {} : { code });
      f.deps.createProfile.mockRejectedValue(error);
      await f.adapter.discover(selected);
      expect(warn.mock.calls).toEqual([
        [
          {
            stage: 'profile',
            failureClass: message.startsWith('claude-cli-') ? 'coded-error' : 'unexpected-error',
            failureKind,
          },
          'claude-cli:discovery-failed',
        ],
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(message);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(privateFixture);
    },
  );
  it('never coerces an unknown system-code object to a whitelist key', async () => {
    const f = fixture(),
      coerce = vi.fn(() => 'EACCES'),
      error = Object.assign(new Error(privateFixture), { code: { toString: coerce } });
    f.deps.createProfile.mockRejectedValue(error);
    expect(await f.adapter.discover(selected)).toMatchObject({
      detail: 'claude-cli-discovery-profile-failed',
    });
    expect(warn.mock.calls).toEqual([
      [
        { stage: 'profile', failureClass: 'unexpected-error', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      ],
    ]);
    expect(coerce).not.toHaveBeenCalled();
  });
  it('reads a coded message only once and never coerces a nonprimitive message', async () => {
    const f = fixture(),
      error = new Error(),
      message = vi.fn(() => 'claude-cli-fixture-coded-refusal');
    Object.defineProperty(error, 'message', { get: message });
    f.deps.loadSdk.mockRejectedValue(error);
    expect(await f.adapter.discover(selected)).toMatchObject({
      detail: 'claude-cli-fixture-coded-refusal',
    });
    expect(message).toHaveBeenCalledTimes(1);
    const second = fixture(),
      coercion = vi.fn(() => {
        throw new Error(privateFixture);
      }),
      invalid = new Error();
    const nonprimitive = vi.fn(() => ({ toString: coercion }));
    Object.defineProperty(invalid, 'message', { get: nonprimitive });
    second.deps.loadSdk.mockRejectedValue(invalid);
    expect(await second.adapter.discover(selected)).toMatchObject({
      detail: 'claude-cli-discovery-sdk-load-failed',
    });
    expect(nonprimitive).toHaveBeenCalledTimes(1);
    expect(coercion).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(privateFixture);
  });
  it.each(['process-cleanup', 'profile-cleanup'] as const)(
    'preserves a throwing-getter %s error instead of a diagnostic exception',
    async (stage) => {
      const f = fixture(),
        error = new Error(),
        getter = vi.fn(() => {
          throw new Error(privateFixture);
        });
      Object.defineProperty(error, 'message', { get: getter });
      // Fail before the catalog so only the outer cleanup owner observes this error.
      f.deps.loadSdk.mockRejectedValue(new Error('claude-cli-fixture-refusal'));
      if (stage === 'process-cleanup') vi.mocked(f.owned.close).mockRejectedValue(error);
      else vi.mocked(f.profile.close).mockRejectedValue(error);
      await expect(f.adapter.discover(selected)).rejects.toBe(error);
      expect(getter).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { stage, failureClass: 'unexpected-error', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      );
      expect(f.profile.close).toHaveBeenCalledTimes(1);
      expect(f.owned.close).toHaveBeenCalledTimes(1);
    },
  );
  it('retains nested-finally precedence when cancellation and both cleanup owners reject', async () => {
    const f = fixture(),
      controller = new AbortController(),
      cancel = new Error('original-cancel');
    const processFailure = new Error('original-process-close'),
      profileFailure = new Error('original-profile-close');
    f.deps.loadSdk.mockImplementation(async () => {
      controller.abort(cancel);
      return f.sdk;
    });
    vi.mocked(f.owned.close).mockRejectedValue(processFailure);
    vi.mocked(f.profile.close).mockRejectedValue(profileFailure);
    await expect(f.adapter.discover(selected, controller.signal)).rejects.toBe(profileFailure);
    expect(warn.mock.calls).toEqual([
      [
        { stage: 'sdk-load', failureClass: 'cancelled', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      ],
      [
        { stage: 'process-cleanup', failureClass: 'unexpected-error', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      ],
      [
        { stage: 'profile-cleanup', failureClass: 'unexpected-error', failureKind: 'unclassified' },
        'claude-cli:discovery-failed',
      ],
    ]);
    expect(f.profile.close).toHaveBeenCalledTimes(1);
    expect(f.owned.close).toHaveBeenCalledTimes(1);
  });
  it.each(['cancel', 'timeout'] as const)(
    'reports a late profile close failure after %s without changing the settled outcome or producing an unhandled rejection',
    async (kind) => {
      vi.useFakeTimers();
      const f = fixture(),
        controller = new AbortController(),
        reason = new Error('original-cancel');
      let release!: (profile: ClaudeProfile) => void, entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      f.deps.createProfile.mockImplementation(() => {
        entered();
        return new Promise((resolve) => {
          release = resolve;
        });
      });
      vi.mocked(f.profile.close).mockRejectedValue(new Error(privateFixture));
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const pending = f.adapter.discover(selected, controller.signal);
        const settled =
          kind === 'cancel'
            ? expect(pending).rejects.toBe(reason)
            : expect(pending).resolves.toMatchObject({
                status: 'unavailable',
                detail: 'claude-cli-discovery-timeout',
              });
        await ready;
        if (kind === 'cancel') controller.abort(reason);
        else await vi.advanceTimersByTimeAsync(25000);
        await settled;
        release(f.profile);
        await vi.advanceTimersByTimeAsync(0);
        expect(warn.mock.calls).toEqual([
          [
            {
              stage: 'profile',
              failureClass: kind === 'cancel' ? 'cancelled' : 'coded-error',
              failureKind: kind === 'cancel' ? 'unclassified' : 'deadline',
            },
            'claude-cli:discovery-failed',
          ],
          [
            {
              stage: 'profile-cleanup',
              failureClass: 'unexpected-error',
              failureKind: 'unclassified',
            },
            'claude-cli:discovery-failed',
          ],
        ]);
        expect(f.profile.close).toHaveBeenCalledTimes(1);
        expect(f.deps.loadSdk).not.toHaveBeenCalled();
        expect(unhandled).not.toHaveBeenCalled();
        expect(JSON.stringify(warn.mock.calls)).not.toContain(privateFixture);
      } finally {
        process.removeListener('unhandledRejection', unhandled);
      }
    },
  );
  it('preserves successful catalog/version facts without creating an error log or model response', async () => {
    const f = fixture();
    expect(await f.adapter.discover(selected)).toMatchObject({
      status: 'catalog',
      version: '2.1.278',
      models: [{ id: 'fixture-alias', availability: 'catalog' }],
    });
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.profile.close).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
