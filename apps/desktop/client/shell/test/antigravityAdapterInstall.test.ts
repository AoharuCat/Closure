import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CliProviderAdapter } from '@closure/shared-contracts';
import type { AgyBridgeProductionDeps } from '../main/ipc/agyBridgeIpc';

const createAcp = vi.hoisted(() => vi.fn());
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter', () => ({
  createAntigravityAcpAdapter: createAcp,
}));
beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

async function installer() {
  const [registration, registry] = await Promise.all([
    import('../main/runtime/cliBridge/antigravityAdapter'),
    import('@closure/pi-runtime-host/runtime/cliBridge/providerRegistry'),
  ]);
  return { ...registration, ...registry };
}

it('installs qualified ACP with the production registry and preserves its prepared owner', async () => {
  const { installAntigravityCliAdapter, getCliProviderAdapter } = await installer();
  const registry = vi.fn(),
    prepared = { qualification: {}, assertCurrent: vi.fn(), run: vi.fn(), close: vi.fn() };
  const acp = {
    protocol: 'antigravity-cli',
    capabilities: {},
    qualifyTurn: vi.fn(async () => ({ toolIsolation: 'verified' })),
    prepareTurn: vi.fn(async () => prepared),
  } as unknown as CliProviderAdapter;
  createAcp.mockReturnValue(acp);
  const deps = {
    registry,
    resolveModelRef: vi.fn(),
    consentStore: vi.fn(),
  } satisfies AgyBridgeProductionDeps;
  installAntigravityCliAdapter(deps);
  const installed = getCliProviderAdapter('antigravity-cli')!;
  // Repeated IPC registration must preserve the router and its prepared owner.
  installAntigravityCliAdapter(deps);
  expect(getCliProviderAdapter('antigravity-cli')).toBe(installed);
  expect(createAcp).toHaveBeenCalledExactlyOnceWith({
    registry,
    readRequestTimeoutPolicy: expect.any(Function),
    resolveEphemeralAgentOverlay: expect.any(Function),
  });
  const selection = {
    protocol: 'antigravity-cli' as const,
    executable: 'C:/synthetic-not-executed.exe',
    modelId: 'synthetic',
  };
  expect(await installed.prepareTurn!(selection)).toBe(prepared);
  expect(acp.prepareTurn).toHaveBeenCalledExactlyOnceWith(selection);
});

it('preserves an adapter already registered by the current host', async () => {
  const { installAntigravityCliAdapter, getCliProviderAdapter, registerCliProviderAdapter } =
    await installer();
  const existing = { protocol: 'antigravity-cli' } as CliProviderAdapter;
  const unregister = registerCliProviderAdapter(existing);
  try {
    installAntigravityCliAdapter({
      registry: vi.fn(),
      resolveModelRef: vi.fn(),
      consentStore: vi.fn(),
    });
    expect(getCliProviderAdapter('antigravity-cli')).toBe(existing);
    expect(createAcp).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});
