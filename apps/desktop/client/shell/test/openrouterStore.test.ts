import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const storageState = vi.hoisted(() => ({
  available: true,
  backend: 'gnome_libsecret',
  openExternal: vi.fn<(url: string) => Promise<void>>(async () => undefined),
}));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => storageState.available,
    getSelectedStorageBackend: () => storageState.backend,
    encryptString: (plaintext: string) => Buffer.from(`v10${plaintext}`, 'utf-8'),
    decryptString: (buf: Buffer) => {
      const raw = buf.toString('utf-8');
      if (!raw.startsWith('v10') && !raw.startsWith('v11')) {
        throw new Error('invalid native ciphertext');
      }
      return raw.slice(3);
    },
  },
  shell: {
    openExternal: storageState.openExternal,
  },
}));

import {
  OPENROUTER_STORE_FILENAME,
  OpenRouterStore,
  OpenRouterStoreError,
} from '@closure/pi-runtime-host/auth/openrouter/openrouterStore';
import { OpenRouterPkceAuth } from '@closure/pi-runtime-host/auth/openrouter/pkceAuth';

describe('OpenRouterStore Linux Fail-Closed diagnostics & PKCE CJK/openExternal hardening', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-openrouter-store-'));
    storageState.available = true;
    storageState.backend = 'gnome_libsecret';
    storageState.openExternal.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmBestEffort(tmpDir);
  });

  it('preserves [VAULT_WEAK_OS_BACKEND] and Linux guidance on basic_text/unknown backends without writing plaintext', () => {
    storageState.backend = 'basic_text';
    const store = new OpenRouterStore({
      modelDir: tmpDir,
      platform: 'linux',
      env: { DISPLAY: ':0' },
    });

    let saveErr: unknown;
    try {
      store.saveAuthorizedKey({ apiKey: 'sk-or-v1-never-write-plaintext-1234' });
    } catch (err) {
      saveErr = err;
    }
    expect(saveErr).toBeInstanceOf(OpenRouterStoreError);
    expect((saveErr as OpenRouterStoreError).code).toBe('storage-unavailable');
    expect((saveErr as Error).message).toMatch(/^\[VAULT_WEAK_OS_BACKEND\]/);
    expect((saveErr as Error).message).toMatch(/GNOME Keyring|libsecret|KWallet/i);
    expect((saveErr as Error).message).not.toContain('sk-or-v1-never-write-plaintext-1234');
    expect(existsSync(path.join(tmpDir, OPENROUTER_STORE_FILENAME))).toBe(false);

    // Unrecognized custom backend is also rejected by default strict allowlist
    storageState.backend = 'unrecognized_linux_backend';
    expect(() => store.saveAuthorizedKey({ apiKey: 'sk-or-v1-unrecognized-9999' })).toThrow(
      /^\[VAULT_WEAK_OS_BACKEND\]/,
    );
  });

  it('encrypts with gnome_libsecret and surfaces [VAULT_WEAK_OS_BACKEND] on readApiKey if keyring later degrades', () => {
    storageState.backend = 'gnome_libsecret';
    const store = new OpenRouterStore({
      modelDir: tmpDir,
      platform: 'linux',
      env: { DISPLAY: ':0' },
    });

    const meta = store.saveAuthorizedKey({ apiKey: 'sk-or-v1-strong-keyring-token' });
    expect(meta.hasStoredKey).toBe(true);
    expect(store.readApiKey()).toBe('sk-or-v1-strong-keyring-token');
    const diskText = readFileSync(store.getFilePath(), 'utf-8');
    expect(diskText).toContain('csv1:');
    expect(diskText).not.toContain('sk-or-v1-strong-keyring-token');

    // Simulate desktop reboot without keyring unlocked (fallback to basic_text)
    storageState.backend = 'basic_text';
    expect(() => store.readApiKey()).toThrow(/^\[VAULT_WEAK_OS_BACKEND\]/);

    // Simulate completely unavailable safeStorage
    storageState.available = false;
    expect(() => store.readApiKey()).toThrow(/^\[VAULT_ENCRYPTION_UNAVAILABLE\]/);
  });

  it('serves Linux CJK fallback fonts on PKCE callback HTML and returns clear error on openExternal failure', async () => {
    const realFetch = globalThis.fetch;
    let callbackHtml = '';
    const pkce = new OpenRouterPkceAuth({
      timeoutMs: 5_000,
      fetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ key: 'sk-or-v1-pkce-cjk-test' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
      openExternal: async (authUrl) => {
        const callbackUrl = new URL(authUrl).searchParams.get('callback_url')!;
        const target = new URL(callbackUrl);
        target.searchParams.set('code', 'valid-auth-code');
        const res = await realFetch(target);
        callbackHtml = await res.text();
      },
    });

    const okRes = await pkce.startSignIn();
    expect(okRes.ok).toBe(true);
    expect(callbackHtml).toContain('Noto Sans CJK SC');
    expect(callbackHtml).toContain('WenQuanYi Micro Hei');
    expect(callbackHtml).toContain('WenQuanYi Zen Hei');

    // Verify shell.openExternal rejection keeps the callback listener alive, exposes
    // browserFallback (without leaking code_verifier), and still honors timeout cleanup.
    storageState.openExternal.mockRejectedValueOnce(
      Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' }),
    );
    const fallbacks: Array<{ reasonCode: string; authorizeUrl: string }> = [];
    const failPkce = new OpenRouterPkceAuth({ timeoutMs: 120, fetch: vi.fn() });
    const failRes = await failPkce.startSignIn({
      onBrowserFallback: (fallback) => {
        fallbacks.push(fallback);
      },
    });
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]!.authorizeUrl).toMatch(/^https:\/\/openrouter\.ai\/auth\?/);
    expect(fallbacks[0]!.authorizeUrl).not.toContain('code_verifier');
    expect(fallbacks[0]!.reasonCode).toMatch(/^EXTERNAL_OPEN_/);
    expect(failRes).toMatchObject({
      ok: false,
      errorCode: 'timeout',
    });
  });
});
