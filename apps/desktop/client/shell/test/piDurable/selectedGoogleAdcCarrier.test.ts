import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { setGenerationUsageSink } from '@closure/model-protocols';

const vaultState = vi.hoisted(() => ({ encryption: true, backend: 'gnome_libsecret' }));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => vaultState.encryption,
    getSelectedStorageBackend: () => vaultState.backend,
    encryptString: (text: string) => Buffer.from(`synthetic:${text}`),
    decryptString: (bytes: Buffer) => bytes.toString().slice(10),
  },
}));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn() }),
}));
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { importSelectedGoogleCredential } from '@closure/pi-runtime-host/runtime/piDurable/googleCredentials';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';

let directory: string;
let resolved: ResolvedModel;
beforeEach(() => {
  vaultState.encryption = true;
  vaultState.backend = 'gnome_libsecret';
  directory = mkdtempSync(path.join(tmpdir(), 'closure-selected-adc-carrier-'));
  _setModelConfigDirForTest(directory);
  const source = path.join(directory, 'synthetic-adc.json');
  writeFileSync(
    source,
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'synthetic-client',
      client_secret: 'rqjssu-pgrcrcs',
      refresh_token: 'synthetic-refresh',
    }),
  );
  const view = importSelectedGoogleCredential(source, {
    identity: 'selected unverified label',
    project: 'selected-project',
    location: 'us-central1',
  });
  resolved = {
    keyId: 'selected-vertex',
    modelId: 'gemini-2.5-flash',
    protocol: 'google-vertex',
    capability: 'text',
    apiKey: '',
    baseUrl:
      'https://us-central1-aiplatform.googleapis.com/v1/projects/selected-project/locations/us-central1/publishers/google',
    google: {
      channel: 'vertex',
      identity: view.identity,
      project: view.project,
      location: view.location,
      credentialRef: view.credentialRef,
    },
  };
});
afterEach(() => {
  _setModelConfigDirForTest(null);
  setGenerationUsageSink(undefined);
  if (!directory.startsWith(path.resolve(tmpdir()) + path.sep))
    throw new Error('fixture-cleanup-outside-sandbox');
  rmSync(directory, { recursive: true, force: true });
});

it('awaits actual selected ADC refresh with request-local transport/current guard before one Vertex JSON request', async () => {
  let current = true;
  const assertCurrent = vi.fn(() => {
    if (!current) throw new Error('selected-model-drift');
  });
  const signal = new AbortController().signal;
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    expect(init?.signal).toBeDefined();
    expect(assertCurrent).toHaveBeenCalled();
    if (url === 'https://oauth2.googleapis.com/token') {
      await Promise.resolve();
      return new Response(
        JSON.stringify({
          access_token: 'synthetic-refreshed-token',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer synthetic-refreshed-token',
    );
    expect(url).toContain(
      '/projects/selected-project/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent',
    );
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'Vertex selected ADC' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  const response = await generatePiTextAttempt(
    resolved,
    { model: resolved.modelId, messages: [{ role: 'user', content: 'synthetic' }], maxTokens: 128 },
    { fetch, signal, assertGoogleModelCurrent: assertCurrent, responseMode: 'json' },
  );
  expect(response.text).toBe('Vertex selected ADC');
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe('https://oauth2.googleapis.com/token');
  expect(assertCurrent.mock.calls.length).toBeGreaterThan(3);
  current = false;
});

it('refuses selected-model drift during actual refresh before any model HTTP', async () => {
  let current = true;
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    urls.push(String(input));
    current = false;
    return new Response(
      JSON.stringify({
        access_token: 'synthetic-refreshed-token',
        token_type: 'Bearer',
        expires_in: 3600,
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  await expect(
    generatePiTextAttempt(
      resolved,
      {
        model: resolved.modelId,
        messages: [{ role: 'user', content: 'synthetic' }],
        maxTokens: 128,
      },
      {
        fetch,
        assertGoogleModelCurrent: () => {
          if (!current) throw new Error('selected-model-drift');
        },
        responseMode: 'json',
      },
    ),
  ).rejects.toThrow('selected-adc-refresh-failed');
  expect(urls).toEqual(['https://oauth2.googleapis.com/token']);
});

it('enforces the 64KiB+1 sentinel size cap and exact 64KiB boundary on ADC import', () => {
  const selection = {
    identity: 'selected unverified label',
    project: 'selected-project',
    location: 'us-central1',
  };
  const oversized = path.join(directory, 'oversized.json');
  writeFileSync(oversized, Buffer.alloc(65537, 32));
  expect(() => importSelectedGoogleCredential(oversized, selection)).toThrow('file-too-large');

  const adc = JSON.stringify({
    type: 'authorized_user',
    client_id: 'synthetic-client',
    client_secret: 'rqjssu-pgrcrcs',
    refresh_token: 'synthetic-refresh',
  });
  const exact = path.join(directory, 'exact-64k.json');
  writeFileSync(exact, adc.padEnd(65536, ' '));
  expect(importSelectedGoogleCredential(exact, selection).credentialRef).toMatch(
    /^google-selected:/,
  );
});

it('fails closed when OS safeStorage encryption is unavailable or weak before reading ADC source', () => {
  const selection = {
    identity: 'selected unverified label',
    project: 'selected-project',
    location: 'us-central1',
  };
  vaultState.encryption = false;
  expect(() => importSelectedGoogleCredential('never-read', selection)).toThrow(
    /\[VAULT_ENCRYPTION_UNAVAILABLE\].*encryption-unavailable/,
  );
  if (process.platform === 'linux') {
    vaultState.encryption = true;
    vaultState.backend = 'basic_text';
    expect(() => importSelectedGoogleCredential('never-read', selection)).toThrow(
      /\[VAULT_WEAK_OS_BACKEND\].*encryption-unavailable/,
    );
  }
});
