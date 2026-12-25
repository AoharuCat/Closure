import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN } from '@closure/shared-contracts';
import git from 'isomorphic-git';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNoGitSecretLeakInDto, normalizeGitRepoUrl } from '../../main/cloudSync';
import { createCloudSyncGitHttpClient, redactGitSecrets } from '@closure/creative-domains/cloudSync/gitHttpClient';
import { GitHubDeviceOAuthManager } from '@closure/creative-domains/cloudSync/gitHubApiClient';
import {
  cleanupTempDirs,
  configureGitEngine,
  createFakeVault,
  createGitDeviceHarness,
  makeTempDir,
  writeSampleBook,
} from './helpers/gitTestFixtures';
import { type MockGitHttpServer, startMockGitHttpServer } from './helpers/mockGitHttpServer';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const tempDirs: string[] = [];
const servers: MockGitHttpServer[] = [];
const disposers: Array<() => void> = [];

async function startServer(
  opts?: Parameters<typeof startMockGitHttpServer>[0],
): Promise<MockGitHttpServer> {
  const srv = await startMockGitHttpServer(opts);
  servers.push(srv);
  return srv;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (disposers.length > 0) disposers.pop()!();
  while (servers.length > 0) await servers.pop()!.close();
  await cleanupTempDirs(tempDirs);
});

describe('GitHub OAuth Device Flow state machine', () => {
  it('progresses pending -> slow_down (+5s) -> authorized, persists vault ciphertext, and hides device_code', async () => {
    const server = await startServer({
      oauthUserLogin: 'octo-author',
      oauthIntervalSec: 2,
      oauthVerificationUri: 'https://github.com/login/device',
    });
    const issuedToken = 'gho_OAuthAuthorizedToken123456';
    server.enqueueOAuthTokenResponses([
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      { access_token: issuedToken, token_type: 'bearer', scope: 'repo' },
    ]);

    const vault = createFakeVault();
    const writeSpy = vi.spyOn(vault, 'writeFileSync');
    const dev = createGitDeviceHarness(tempDirs, {
      vault,
      gitHubApiBaseUrl: server.url,
      gitHubOAuthBaseUrl: server.url,
      gitDefaultOAuthClientId: 'Iv1.mockclientid',
    });
    disposers.push(() => dev.engine.dispose());

    const started = await dev.engine.startGitOAuth({ action: 'git-oauth-start' });
    expect(started.verificationUri).toBe('https://github.com/login/device');
    expect(started.intervalSec).toBe(2);
    expect(JSON.stringify(started)).not.toContain('device_code');
    expect(JSON.stringify(started)).not.toContain('mock-dev-');
    assertNoGitSecretLeakInDto(started);

    const pending = await dev.engine.pollGitOAuth({
      action: 'git-oauth-poll',
      sessionId: started.sessionId,
    });
    expect(pending).toEqual({ status: 'pending', intervalSec: 2 });

    const slowDown = await dev.engine.pollGitOAuth({
      action: 'git-oauth-poll',
      sessionId: started.sessionId,
    });
    expect(slowDown).toEqual({ status: 'slow-down', intervalSec: 7 });

    const authorized = await dev.engine.pollGitOAuth({
      action: 'git-oauth-poll',
      sessionId: started.sessionId,
    });
    expect(authorized.status).toBe('authorized');
    if (authorized.status !== 'authorized') return;
    expect(authorized.accountLogin).toBe('octo-author');
    expect(authorized.settings).toBeDefined();
    if (!authorized.settings) return;
    expect(authorized.settings.git?.accountLogin).toBe('octo-author');
    expect(authorized.settings.git?.hasStoredToken).toBe(true);
    expect(JSON.stringify(authorized)).not.toContain(issuedToken);
    expect(JSON.stringify(authorized)).not.toContain('device_code');
    assertNoGitSecretLeakInDto(authorized, { knownSecrets: [issuedToken] });

    const vaultPath = dev.vaultStore.getGitVaultPath();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const rawVault = fs.readFileSync(vaultPath, 'utf8');
    expect(rawVault).toContain('csv1:');
    expect(rawVault).not.toContain(issuedToken);
    if (process.platform !== 'win32') {
      expect(fs.statSync(vaultPath).mode & 0o777).toBe(0o600);
    }
    expect(dev.vaultStore.readGitCredentials()?.token).toBe(issuedToken);
  });

  it('handles expired_token, access_denied, cancel, dispose, and blocks untrusted verification_uri', async () => {
    const server = await startServer({ oauthIntervalSec: 1 });
    const dev = createGitDeviceHarness(tempDirs, {
      gitHubApiBaseUrl: server.url,
      gitHubOAuthBaseUrl: server.url,
      gitDefaultOAuthClientId: 'Iv1.mockclientid',
    });
    disposers.push(() => dev.engine.dispose());

    // expired_token
    server.enqueueOAuthTokenResponses([{ error: 'expired_token' }]);
    const sExp = await dev.engine.startGitOAuth({ action: 'git-oauth-start' });
    const rExp = await dev.engine.pollGitOAuth({
      action: 'git-oauth-poll',
      sessionId: sExp.sessionId,
    });
    expect(rExp.status).toBe('expired');
    expect(
      (await dev.engine.pollGitOAuth({ action: 'git-oauth-poll', sessionId: sExp.sessionId }))
        .status,
    ).toBe('cancelled');

    // access_denied
    server.enqueueOAuthTokenResponses([{ error: 'access_denied' }]);
    const sDen = await dev.engine.startGitOAuth({ action: 'git-oauth-start' });
    const rDen = await dev.engine.pollGitOAuth({
      action: 'git-oauth-poll',
      sessionId: sDen.sessionId,
    });
    expect(rDen.status).toBe('denied');

    // cancel
    const sCan = await dev.engine.startGitOAuth({ action: 'git-oauth-start' });
    expect(
      dev.engine.cancelGitOAuth({ action: 'git-oauth-cancel', sessionId: sCan.sessionId }),
    ).toEqual({ cancelled: true });
    expect(
      dev.engine.cancelGitOAuth({ action: 'git-oauth-cancel', sessionId: sCan.sessionId }),
    ).toEqual({ cancelled: false });

    // dispose clears remaining RAM sessions
    const sDisp = await dev.engine.startGitOAuth({ action: 'git-oauth-start' });
    dev.engine.dispose();
    expect(
      (await dev.engine.pollGitOAuth({ action: 'git-oauth-poll', sessionId: sDisp.sessionId }))
        .status,
    ).toBe('cancelled');

    // Untrusted verification_uri rejected
    const evilMgr = new GitHubDeviceOAuthManager({
      oauthBaseUrl: 'https://github.com',
      defaultClientId: 'Iv1.test',
      dnsLookup: async () => [{ address: '140.82.121.3', family: 4 }],
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            device_code: 'dev-evil',
            user_code: 'EVIL-0000',
            verification_uri: 'https://evil.example/phish',
            expires_in: 600,
            interval: 5,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    await expect(evilMgr.startDeviceFlow()).rejects.toMatchObject({ code: 'auth-failed' });
    evilMgr.dispose();
  });
});

describe('GitHub PAT, repo privacy fail-closed, and private repo creation', () => {
  it('blocks public repos on test-connection and push until explicit confirm token is granted', async () => {
    const server = await startServer({ auth: { expectedToken: 'ghp_ValidPatToken999999' } });
    const repoPath = 'octo/public-vault';
    await server.ensureRepo(repoPath);
    server.setRepoVisibility(repoPath, false);

    const dev = createGitDeviceHarness(tempDirs, {
      gitHubApiBaseUrl: server.url,
      gitHubOAuthBaseUrl: server.url,
    });
    disposers.push(() => dev.engine.dispose());
    const repoUrl = server.repoUrl(repoPath);
    configureGitEngine(dev.engine, {
      repoUrl,
      authMode: 'github-pat',
      token: 'ghp_ValidPatToken999999',
      allowInsecureHttp: true,
      allowPublicRepo: false,
    });

    await expect(dev.engine.testConnection({ action: 'test-connection' })).rejects.toMatchObject({
      code: 'repo-not-private',
    });

    const bookDir = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '10001',
      title: 'Privacy Test',
    });
    await dev.engine.setProjectPolicy({
      action: 'set-policy',
      projectPath: bookDir,
      enabled: true,
    });
    await expect(dev.engine.syncProject(bookDir, { mode: 'push' })).rejects.toMatchObject({
      code: 'repo-not-private',
    });

    // Missing confirm token is rejected
    expect(() =>
      configureGitEngine(dev.engine, {
        repoUrl,
        authMode: 'github-pat',
        token: 'ghp_ValidPatToken999999',
        allowInsecureHttp: true,
        allowPublicRepo: true,
      }),
    ).toThrow(/confirmation token/i);

    // Explicit confirm token allows test-connection and push
    configureGitEngine(dev.engine, {
      repoUrl,
      authMode: 'github-pat',
      token: 'ghp_ValidPatToken999999',
      allowInsecureHttp: true,
      allowPublicRepo: true,
      publicRepoConfirmToken: ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN,
    });
    const testOk = await dev.engine.testConnection({ action: 'test-connection' });
    expect(testOk.ok).toBe(true);
    const pushOk = await dev.engine.syncProject(bookDir, { mode: 'push' });
    expect(pushOk.changed).toBe(true);
  });

  it('hard-sends private:true on createPrivateGitRepo and fails closed on non-private response', async () => {
    const token = 'ghp_CreateRepoToken888888';
    const capturedBodies: Array<Record<string, unknown>> = [];
    const server = await startServer({ auth: { expectedToken: token }, oauthUserLogin: 'alice' });
    const dev = createGitDeviceHarness(tempDirs, {
      gitHubApiBaseUrl: server.url,
      gitHubOAuthBaseUrl: server.url,
      fetchFn: async (input, init) => {
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (
          init?.method === 'POST' &&
          urlStr.endsWith('/user/repos') &&
          typeof init.body === 'string'
        ) {
          capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return globalThis.fetch(input, init);
      },
    });
    disposers.push(() => dev.engine.dispose());
    dev.vaultStore.saveGitCredentials({ authMode: 'github-pat', token });

    const created = await dev.engine.createPrivateGitRepo({
      action: 'git-create-private-repo',
      repoName: 'my-novel-vault',
      description: 'Private stories',
    });
    expect(capturedBodies[0]).toMatchObject({
      name: 'my-novel-vault',
      private: true,
      auto_init: false,
    });
    expect(created.isPrivate).toBe(true);
    expect(created.repoUrl).toBe(server.repoUrl('alice/my-novel-vault'));
    expect(JSON.stringify(created)).not.toContain(token);
    assertNoGitSecretLeakInDto(created, { knownSecrets: [token] });

    // Non-private response from server fails closed
    const badDev = createGitDeviceHarness(tempDirs, {
      gitHubApiBaseUrl: server.url,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            full_name: 'alice/leaked',
            private: false,
            clone_url: server.repoUrl('alice/leaked'),
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
    });
    disposers.push(() => badDev.engine.dispose());
    badDev.vaultStore.saveGitCredentials({ authMode: 'github-pat', token });
    await expect(
      badDev.engine.createPrivateGitRepo({
        action: 'git-create-private-repo',
        repoName: 'leaked-vault',
      }),
    ).rejects.toMatchObject({ code: 'repo-create-failed' });
  });
});

describe('Generic Git HTTPS, 3xx redirect SSRF guard, and DTO leak checks', () => {
  it('allows loopback HTTP with opt-in, follows same-origin 301/307, and rejects public/non-opt-in HTTP', async () => {
    const server = await startServer({
      redirects: {
        '/owner/vault-301/info/refs': {
          status: 301,
          location: '/owner/vault.git/info/refs?service=git-upload-pack',
        },
        '/owner/vault-307/info/refs': {
          status: 307,
          location: '/owner/vault.git/info/refs?service=git-upload-pack',
        },
      },
    });
    await server.ensureRepo('owner/vault');
    const dev = createGitDeviceHarness(tempDirs);
    disposers.push(() => dev.engine.dispose());

    // Loopback HTTP without allowInsecureHttp blocked (hard error rethrown)
    configureGitEngine(dev.engine, {
      repoUrl: server.repoUrl('owner/vault'),
      allowInsecureHttp: false,
    });
    await expect(dev.engine.testConnection({ action: 'test-connection' })).rejects.toMatchObject({
      code: 'insecure-http-blocked',
    });

    // Public HTTP even with allowInsecureHttp blocked (hard error rethrown)
    configureGitEngine(dev.engine, {
      repoUrl: 'http://example.com/owner/vault.git',
      allowInsecureHttp: true,
    });
    await expect(dev.engine.testConnection({ action: 'test-connection' })).rejects.toMatchObject({
      code: 'insecure-http-blocked',
    });

    // Loopback HTTP with allowInsecureHttp works and pushes
    configureGitEngine(dev.engine, {
      repoUrl: server.repoUrl('owner/vault'),
      allowInsecureHttp: true,
    });
    const bookDir = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '10002',
      title: 'LAN Book',
    });
    await dev.engine.setProjectPolicy({
      action: 'set-policy',
      projectPath: bookDir,
      enabled: true,
    });
    expect((await dev.engine.syncProject(bookDir, { mode: 'push' })).changed).toBe(true);

    // Same-origin 301 and 307 redirects followed cleanly
    const httpClient = createCloudSyncGitHttpClient({ allowInsecureHttp: true });
    for (const p of ['/owner/vault-301', '/owner/vault-307']) {
      const refs = await git.listServerRefs({
        http: httpClient,
        url: `${server.url}${p}`,
        protocolVersion: 1,
      });
      expect(refs.some((r) => r.ref.startsWith('refs/heads/book/'))).toBe(true);
    }
  });

  it('blocks metadata redirect, metadata DNS, HTTPS->HTTP downgrade, and strips cross-origin auth headers', async () => {
    const server = await startServer({
      redirects: {
        '/evil/meta-https': { status: 302, location: 'https://169.254.169.254/latest/meta-data' },
        '/evil/meta-http': { status: 302, location: 'http://169.254.169.254/latest/meta-data' },
      },
    });
    const metaClient = createCloudSyncGitHttpClient({ allowInsecureHttp: true });
    await expect(
      metaClient.request({ url: `${server.url}/evil/meta-https`, method: 'GET' }),
    ).rejects.toMatchObject({ code: 'ssrf-metadata-blocked' });
    await expect(
      metaClient.request({ url: `${server.url}/evil/meta-http`, method: 'GET' }),
    ).rejects.toMatchObject({ code: 'ssrf-metadata-blocked' });

    // DNS resolving to Alibaba metadata IP 100.100.100.200
    const dnsClient = createCloudSyncGitHttpClient({
      dnsLookup: async () => [{ address: '100.100.100.200', family: 4 }],
    });
    await expect(
      dnsClient.request({ url: 'https://git.rebind.example/a/b.git', method: 'GET' }),
    ).rejects.toMatchObject({ code: 'ssrf-metadata-blocked' });

    // HTTPS -> HTTP protocol downgrade blocked
    const downgradeClient = createCloudSyncGitHttpClient({
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async () =>
        new Response(null, { status: 302, headers: { location: 'http://cdn.example/repo.git' } }),
    });
    await expect(
      downgradeClient.request({ url: 'https://git.example/repo.git', method: 'GET' }),
    ).rejects.toMatchObject({ code: 'insecure-http-blocked' });

    // Cross-origin 302 strips Authorization and Cookie headers
    const seenHeaders: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
    const crossClient = createCloudSyncGitHttpClient({
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      auth: { type: 'bearer', token: 'ghp_TopSecretHeaderValue123' },
      fetchFn: async (input, init) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const h = new Headers(init?.headers);
        seenHeaders.push({
          url: u,
          auth: h.get('authorization'),
          cookie: h.get('cookie'),
        });
        if (u.startsWith('https://origin-a.example/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://origin-b.example/target.git' },
          });
        }
        return new Response('ok', { status: 200 });
      },
    });
    const crossRes = await crossClient.request({
      url: 'https://origin-a.example/start.git',
      method: 'GET',
      headers: { cookie: 'session=secret-cookie' },
    });
    expect(crossRes.statusCode).toBe(200);
    expect(seenHeaders).toHaveLength(2);
    expect(seenHeaders[0]?.auth).toBe('Bearer ghp_TopSecretHeaderValue123');
    expect(seenHeaders[0]?.cookie).toBe('session=secret-cookie');
    expect(seenHeaders[1]?.auth).toBeNull();
    expect(seenHeaders[1]?.cookie).toBeNull();
  });

  it('rejects embedded URL credentials and catches Git token patterns & sensitive keys in DTOs', () => {
    expect(() => normalizeGitRepoUrl('https://user:pass@github.com/octo/vault.git')).toThrow(
      /Embedded credentials/i,
    );
    expect(() => normalizeGitRepoUrl('http://token@127.0.0.1:8080/a/b.git')).toThrow(
      /Embedded credentials/i,
    );

    const leakedTokens = [
      'ghp_1234567890abcdefghij',
      'github_pat_11ABCDEFG_0123456789',
      'glpat-abcdefgh12345678',
    ];
    for (const tok of leakedTokens) {
      expect(() => assertNoGitSecretLeakInDto({ note: `oops ${tok}` })).toThrow();
      expect(redactGitSecrets(`err with ${tok}`)).not.toContain(tok);
    }
    for (const key of ['gitToken', 'personalAccessToken', 'device_code', 'authorization']) {
      expect(() => assertNoGitSecretLeakInDto({ [key]: 'val' })).toThrow();
    }
  });
});
