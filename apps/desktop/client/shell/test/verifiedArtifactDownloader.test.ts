import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dnsLookupMock } = vi.hoisted(() => ({
  dnsLookupMock: vi.fn(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: dnsLookupMock,
}));

import {
  ArtifactSecurityError,
  assertAllowedHttpsArtifactUrl,
  downloadVerifiedArtifactToBuffer,
  extractVerifiedArchive,
  extractVerifiedZipArchive,
  formatArtifactTransportError,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import { rmBestEffort } from './rmBestEffort';

describe('verifiedArtifactDownloader extractVerifiedZipArchive POSIX permissions', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmBestEffort(dirs.pop()!);
    }
  });

  it('restores safe 0o755 for executable entries and 0o644 for non-executable entries on POSIX', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-zip-perm-'));
    dirs.push(root);
    const zipPath = path.join(root, 'runtime.zip');
    const destDir = path.join(root, 'out');

    const zip = new JSZip();
    zip.file('llama-server', Buffer.from('\x7fELF-bin'), { unixPermissions: 0o104777 });
    zip.file('README.txt', Buffer.from('hello'), { unixPermissions: 0o100666 });
    const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    writeFileSync(zipPath, bytes);

    const res = await extractVerifiedZipArchive(zipPath, destDir);
    expect(res.extractedFiles).toBe(2);

    if (process.platform !== 'win32') {
      const binMode = statSync(path.join(destDir, 'llama-server')).mode & 0o7777;
      const docMode = statSync(path.join(destDir, 'README.txt')).mode & 0o7777;
      // Strips setuid/world-writable bits while restoring 0o755 / 0o644
      expect(binMode).toBe(0o755);
      expect(docMode).toBe(0o644);
    }
  });

  it('extractVerifiedArchive dispatches .zip cleanly with existing security protections preserved', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-archive-zip-'));
    dirs.push(root);
    const zipPath = path.join(root, 'sample.zip');
    const destDir = path.join(root, 'out');

    const zip = new JSZip();
    zip.file('hello.txt', Buffer.from('world'));
    writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }));

    const res = await extractVerifiedArchive(zipPath, destDir);
    expect(res).toEqual({
      extractedFiles: 1,
      totalUncompressedBytes: 5,
      materializedSymlinks: 0,
      format: 'zip',
    });
    expect(readFileSync(path.join(destDir, 'hello.txt'), 'utf8')).toBe('world');
  });
});

describe('verifiedArtifactDownloader TUN Fake-IP SSRF regression guard', () => {
  beforeEach(() => {
    dnsLookupMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows official GitHub downloads and CDN redirect hops when TUN Fake-IP DNS returns fc00::40 or 198.18.0.15 (both direct TUN and proxy+TUN)', async () => {
    const payload = Buffer.from('verified-yt-dlp-binary-payload');
    const expectedSha256 = createHash('sha256').update(payload).digest('hex');

    dnsLookupMock.mockImplementation(async (hostname: string) => {
      if (hostname === 'github.com') return [{ address: 'fc00::40', family: 6 }];
      if (hostname === 'release-assets.githubusercontent.com')
        return [{ address: '198.18.0.15', family: 4 }];
      if (hostname === 'objects.githubusercontent.com') return [{ address: 'fc00::41', family: 6 }];
      return [{ address: '93.184.216.34', family: 4 }];
    });

    const redirectAndServe = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url === 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe') {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              'https://release-assets.githubusercontent.com/github-production-release-asset/yt-dlp.exe',
          },
        });
      }
      if (
        url ===
        'https://release-assets.githubusercontent.com/github-production-release-asset/yt-dlp.exe'
      ) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/assets/yt-dlp.exe' },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      });
    };

    // 1. Direct TUN-only path (proxyResolver -> null -> createSsrfGuardedSystemFetch -> globalThis.fetch)
    const globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(redirectAndServe as typeof fetch);
    const directRes = await downloadVerifiedArtifactToBuffer({
      url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
      allowedDomains: ['github.com'],
      redirectAllowedDomains: [
        'release-assets.githubusercontent.com',
        'objects.githubusercontent.com',
      ],
      expectedSha256,
      proxyResolver: async () => null,
    });
    expect(directRes.sha256).toBe(expectedSha256);
    expect(directRes.finalUrl).toBe('https://objects.githubusercontent.com/assets/yt-dlp.exe');
    expect(globalFetchSpy).toHaveBeenCalledTimes(3);

    // 2. Proxy + TUN Fake-IP simultaneously active (proxyResolver -> PROXY -> defaultArtifactUrlGuard + proxyFetchFn)
    const proxyFetchMock = vi.fn(redirectAndServe);
    const proxiedRes = await downloadVerifiedArtifactToBuffer({
      url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
      allowedDomains: ['github.com'],
      redirectAllowedDomains: [
        'release-assets.githubusercontent.com',
        'objects.githubusercontent.com',
      ],
      expectedSha256,
      proxyResolver: async () => 'PROXY 127.0.0.1:7897',
      proxyFetchFn: proxyFetchMock,
    });
    expect(proxiedRes.sha256).toBe(expectedSha256);
    expect(proxiedRes.finalUrl).toBe('https://objects.githubusercontent.com/assets/yt-dlp.exe');
    expect(proxyFetchMock).toHaveBeenCalledTimes(3);
  });

  it('enforces HTTPS-only, allowedDomains allowlist, and optional custom guard without OS DNS preflight', async () => {
    // 1. Non-HTTPS schemes are blocked synchronously
    for (const badUrl of [
      'http://github.com/a',
      'file:///C:/Windows/win.ini',
      'ftp://github.com/a',
      'javascript:alert(1)',
    ]) {
      await expect(
        assertAllowedHttpsArtifactUrl(badUrl, { allowedDomains: ['github.com'] }),
      ).rejects.toMatchObject({
        name: 'ArtifactSecurityError',
        code: 'non-https',
      });
    }

    // 2. Untrusted domains (including literal IPs and local suffixes) are rejected by allowedDomains
    for (const untrustedUrl of [
      'https://127.0.0.1/a',
      'https://169.254.169.254/a',
      'https://printer.local/a',
      'https://evil.example.com/a',
    ]) {
      await expect(
        assertAllowedHttpsArtifactUrl(untrustedUrl, { allowedDomains: ['github.com'] }),
      ).rejects.toMatchObject({
        name: 'ArtifactSecurityError',
        code: 'domain-not-allowed',
      });
    }
    expect(dnsLookupMock).not.toHaveBeenCalled();

    // 3. Redirect to an untrusted domain is blocked before fetching the redirect target
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/payload.exe' },
      }),
    );
    await expect(
      downloadVerifiedArtifactToBuffer({
        url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
        allowedDomains: ['github.com'],
        redirectAllowedDomains: ['objects.githubusercontent.com'],
        requireSha256: false,
        proxyResolver: async () => null,
      }),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'domain-not-allowed' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dnsLookupMock).not.toHaveBeenCalled();

    // 4. Custom guard override is honored
    await expect(
      assertAllowedHttpsArtifactUrl('https://github.com/a', {
        allowedDomains: ['github.com'],
        guard: async () => {
          throw new Error('custom-guard-blocked');
        },
      }),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'ssrf-blocked' });
  });

  it('unwraps and sanitizes error.cause on TypeError: fetch failed without leaking credentials or signed tokens', async () => {
    const inner = Object.assign(
      new Error(
        'proxy connect failed via http://alice@corp.com:top-secret-pw@127.0.0.1:7890 and socks4a://bob:secret4a@127.0.0.1:1080 to https://cdn.example/a?sig=rawsig123&signature=sig456&x-goog-signature=gsig789&x-goog-credential=gcred000&jwt=eyJsecret Authorization: Token tok_secret_abc Proxy-Authorization: Basic ab123 Bearer secretToken123456',
      ),
      { code: 'UND_ERR_CONNECT_TIMEOUT' },
    );
    const wrapped = new TypeError('fetch failed', { cause: inner });

    const formatted = formatArtifactTransportError(wrapped);
    expect(formatted).toContain('fetch failed');
    expect(formatted).toContain('UND_ERR_CONNECT_TIMEOUT');
    for (const secret of [
      'top-secret-pw',
      'alice@corp.com',
      'secret4a',
      'bob:',
      'rawsig123',
      'sig456',
      'gsig789',
      'gcred000',
      'eyJsecret',
      'tok_secret_abc',
      'ab123',
      'secretToken123456',
    ]) {
      expect(formatted).not.toContain(secret);
    }

    const agg = new TypeError('fetch failed', {
      cause: new AggregateError(
        [
          Object.assign(new Error(''), {
            code: 'ECONNREFUSED',
            syscall: 'connect',
            address: '198.20.0.70',
            port: 443,
          }),
          Object.assign(new Error(''), {
            code: 'ENETUNREACH',
            syscall: 'connect',
            address: 'fc00::40',
            port: 443,
          }),
        ],
        '',
      ),
    });
    const aggFormatted = formatArtifactTransportError(agg);
    expect(aggFormatted).toContain('ECONNREFUSED');
    expect(aggFormatted).toContain('ENETUNREACH');

    // Top-level AggregateError with empty message surfaces child codes instead of empty string
    const topAgg = new AggregateError(
      [
        Object.assign(new Error(''), {
          code: 'ECONNREFUSED',
          syscall: 'connect',
          address: '198.20.0.70',
          port: 443,
        }),
        Object.assign(new Error(''), {
          code: 'ENETUNREACH',
          syscall: 'connect',
          address: 'fc00::40',
          port: 443,
        }),
      ],
      '',
    );
    const topAggFormatted = formatArtifactTransportError(topAgg);
    expect(topAggFormatted).toContain('ECONNREFUSED');
    expect(topAggFormatted).toContain('ENETUNREACH');

    // Idempotent across >240-char causes (no double-appended parens on multi-layer catch)
    const longCause = new TypeError('fetch failed', {
      cause: new Error('ECONNRESET ' + 'x'.repeat(280)),
    });
    const firstPass = formatArtifactTransportError(longCause);
    const secondPass = formatArtifactTransportError(new Error(firstPass, { cause: longCause }));
    expect(secondPass).toBe(firstPass);

    // Real fetchVerifiedHttpsWithRedirects catch path + re-format is also strictly idempotent
    try {
      await downloadVerifiedArtifactToBuffer({
        url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS',
        allowedDomains: ['github.com'],
        requireSha256: false,
        guard: async () => {},
        fetchFn: async () => {
          throw longCause;
        },
      });
      expect.unreachable('should have thrown');
    } catch (caught) {
      expect(caught).toBeInstanceOf(Error);
      expect(formatArtifactTransportError(caught)).toBe((caught as Error).message);
    }

    await expect(
      downloadVerifiedArtifactToBuffer({
        url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS',
        allowedDomains: ['github.com'],
        requireSha256: false,
        guard: async () => {},
        fetchFn: async () => {
          throw wrapped;
        },
      }),
    ).rejects.toThrow(/fetch failed.*UND_ERR_CONNECT_TIMEOUT/);
  });
});
