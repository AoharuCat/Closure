import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliProtocol, CliProviderAdapter } from '@closure/shared-contracts';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));
const fixture = vi.hoisted(() => ({
  home: '',
  consent: undefined as 'allowed' | 'declined' | undefined,
}));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => fixture.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
import { setProductionAgyBridgeConsentStore } from '@closure/shell-core/core/agyBridgeConsentStore';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  readCliBridgeConsent,
  setCliBridgeConsent,
} from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import {
  discoverCliProvider,
  registerCliProviderAdapter,
  qualifyCliProviderTurn,
} from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { rmBestEffort } from './rmBestEffort';
const registrations: (() => void)[] = [];
const CONSENT_STORE_SYM = Symbol.for('closure.agyBridgeConsentStore');
let prevConsentStore: Parameters<typeof setProductionAgyBridgeConsentStore>[0];
beforeEach(() => {
  fixture.home = mkdtempSync(join(tmpdir(), 'closure-cli-consent-fixture-'));
  fixture.consent = undefined;
  prevConsentStore = (globalThis as Record<symbol, unknown>)[CONSENT_STORE_SYM] as Parameters<
    typeof setProductionAgyBridgeConsentStore
  >[0];
  setProductionAgyBridgeConsentStore({
    read: () => fixture.consent,
    set: (value) => {
      fixture.consent = value;
    },
    clear: () => {
      fixture.consent = undefined;
    },
    filePath: () => join(fixture.home, 'agy-consent.json'),
  });
});
afterEach(() => {
  setProductionAgyBridgeConsentStore(prevConsentStore);
  while (registrations.length) registrations.pop()!();
  rmBestEffort(fixture.home);
});
const capabilities = {
  text: true,
  closureTools: true,
  streaming: true,
  structuredOutput: false,
  vision: false,
  toolIsolation: 'verified' as const,
  dynamicTools: 'live' as const,
  roundLimit: 'provider' as const,
  usage: 'turn' as const,
  exactResume: false,
};
it('persists three distinct consent grants, defaulting Antigravity to ok when unconflicted while preserving revoked/declined', () => {
  const protocols: CliProtocol[] = ['antigravity-cli', 'codex-cli', 'claude-code-cli'];
  expect(protocols.map((protocol) => readCliBridgeConsent(protocol).state)).toEqual([
    'ok',
    'missing-consent',
    'missing-consent',
  ]);
  setCliBridgeConsent('codex-cli', 'granted');
  expect(readCliBridgeConsent('claude-code-cli').state).toBe('missing-consent');
  setCliBridgeConsent('antigravity-cli', 'declined');
  expect(readCliBridgeConsent('antigravity-cli').state).toBe('declined');
  setCliBridgeConsent('antigravity-cli', 'granted');
  expect(fixture.consent).toBe('allowed');
  expect(readCliBridgeConsent('antigravity-cli').state).toBe('ok');
  setCliBridgeConsent('antigravity-cli', 'revoked');
  expect(readCliBridgeConsent('antigravity-cli').state).toBe('revoked');
  expect(readCliBridgeConsent('codex-cli').state).toBe('ok');
  const stored = JSON.parse(
    readFileSync(
      join(resolveClosureConfigDir({ homedir: fixture.home }), 'cli-bridge', 'consents.json'),
      'utf8',
    ),
  );
  expect(stored.values).toEqual({ 'antigravity-cli': 'revoked', 'codex-cli': 'granted' });
});
it('a conflicting private MCP deny never becomes Antigravity tool consent', () => {
  mkdirSync(join(fixture.home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(
    join(fixture.home, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({ permissions: { deny: ['mcp(*)'] } }),
  );
  expect(setCliBridgeConsent('antigravity-cli', 'granted').state).toBe('conflict');
});
it('retired generic Codex registration and discovery cannot reach an adapter', async () => {
  const discover = vi.fn();
  const adapter: CliProviderAdapter = {
    protocol: 'codex-cli',
    capabilities,
    discover,
    runTurn: async () => ({ text: 'unreachable' }),
  };
  expect(() => registerCliProviderAdapter(adapter)).toThrow('codex-cli-retired-manual-reselect');
  expect(await discoverCliProvider({ protocol: 'codex-cli' })).toMatchObject({
    status: 'unavailable',
    models: [],
    detail: 'codex-cli-retired-manual-reselect',
  });
  expect(discover).not.toHaveBeenCalled();
});
it('catalog discovery remains separate from login and cannot claim availability', async () => {
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities,
    runTurn: async () => ({ text: 'unused' }),
    discover: async () => ({
      protocol: 'claude-code-cli',
      checkedAt: 1,
      status: 'not-authenticated',
      models: [{ id: 'bundled', name: 'Bundled', availability: 'catalog' }],
    }),
  };
  registrations.push(registerCliProviderAdapter(adapter));
  expect(await discoverCliProvider({ protocol: 'claude-code-cli' })).toMatchObject({
    status: 'not-authenticated',
    models: [{ availability: 'catalog' }],
  });
  adapter.discover = async () => ({
    protocol: 'claude-code-cli',
    checkedAt: 1,
    status: 'catalog',
    models: [{ id: 'bundled', name: 'Bundled', availability: 'catalog' }],
  });
  expect(
    await discoverCliProvider({ protocol: 'claude-code-cli' }, undefined, { forceRefresh: true }),
  ).toMatchObject({
    status: 'catalog',
    models: [{ availability: 'catalog' }],
  });
  adapter.discover = async () => ({
    protocol: 'claude-code-cli',
    checkedAt: 1,
    status: 'catalog',
    models: [{ id: 'bundled', name: 'Bundled', availability: 'available' }],
  });
  await expect(
    discoverCliProvider({ protocol: 'claude-code-cli' }, undefined, { forceRefresh: true }),
  ).rejects.toThrow('cli-discovery-availability-without-readiness');
});
it('qualifies the selected executable before dispatch and rejects a provider mismatch', async () => {
  const qualify = vi.fn(async () => ({ ...capabilities, toolIsolation: 'unverified' as const }));
  const adapter: CliProviderAdapter = {
    protocol: 'codex-cli',
    capabilities,
    qualifyTurn: qualify,
    runTurn: async () => ({ text: 'unused' }),
    discover: async () => ({
      protocol: 'codex-cli',
      checkedAt: 1,
      status: 'unavailable',
      models: [],
    }),
  };
  expect(
    await qualifyCliProviderTurn(adapter, {
      protocol: 'codex-cli',
      executable: 'C:/fixture/other-cli.exe',
      modelId: 'selected',
    }),
  ).toMatchObject({ toolIsolation: 'unverified' });
  expect(qualify).toHaveBeenCalledWith(
    { protocol: 'codex-cli', executable: 'C:/fixture/other-cli.exe', modelId: 'selected' },
    undefined,
  );
  await expect(
    qualifyCliProviderTurn(adapter, { protocol: 'claude-code-cli', modelId: 'selected' }),
  ).rejects.toThrow('cli-native-qualification-identity-invalid');
});
