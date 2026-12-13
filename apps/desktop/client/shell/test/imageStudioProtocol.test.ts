/** Actual fixed-root resolver and custom-protocol response handler against owned fixtures and real app.asar archives. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPackage } from '@electron/asar';
import { net } from 'electron';

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));
import { STUDIO_CSP, fetchStudioResource, resolveStudioResource } from '../main/studioProtocol';

const createdDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const base = process.env.IMAGE_HOST_TEST_ROOT || tmpdir();
  const dir = mkdtempSync(path.join(base, prefix));
  createdDirs.push(dir);
  return dir;
}

let root: string;
beforeEach(() => {
  root = makeTempDir('closure-studio-protocol-');
  writeFileSync(path.join(root, 'index.html'), '<!doctype html><html><body>studio</body></html>');
  vi.mocked(net.fetch).mockReset();
});

afterEach(() => {
  const proc = process as NodeJS.Process & { noAsar?: boolean };
  const previousNoAsar = proc.noAsar;
  proc.noAsar = true;
  try {
    for (const dir of createdDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Electron's native ASAR reader caches open file handles on Windows until process exit.
      }
    }
  } finally {
    proc.noAsar = previousNoAsar;
  }
});

describe('fixed-root Studio static resource URLs', () => {
  it('uses only the pathname for cache versions and fragments, including encoded filename punctuation', () => {
    const index = path.join(root, 'index.html');
    for (const suffix of [
      '?t=1769685282643',
      '#fragment',
      '?t=1769685282643#iefix',
      '?path=../secret&url=file:///C:/secret',
    ]) {
      expect(resolveStudioResource('closure-studio://local/index.html' + suffix, root)).toBe(index);
    }
    const file = path.join(root, 'literal#100%.woff2');
    writeFileSync(file, 'fixture-font');
    expect(
      resolveStudioResource('closure-studio://local/literal%23100%25.woff2?t=1#font', root),
    ).toBe(file);
  });

  it('retains origin, legacy scheme, credentials, port, path, traversal and root refusal with query and fragment present', () => {
    for (const url of [
      'file:///C:/secret',
      'https://local/index.html',
      'orison-studio://local/index.html',
      'closure-studio://other/index.html',
      'closure-studio://local.evil/index.html',
      'closure-studio://user@local/index.html',
      'closure-studio://user:password@local/index.html',
      'closure-studio://local:42/index.html',
      'closure-studio://local/C%3a/secret',
      'closure-studio://local/a%5c..%5csecret',
      'closure-studio://local/%2e%2e%2fsecret',
      'closure-studio://local/assets//font.woff2',
      'closure-studio://local/index.html%3astream',
      'closure-studio://local/%broken',
    ])
      expect(() => resolveStudioResource(url + '?t=1#font', root)).toThrow();
    expect(() => resolveStudioResource('closure-studio://local/?t=1#font', root)).toThrow();
    expect(() =>
      resolveStudioResource('closure-studio://local/' + 'a'.repeat(4097) + '?t=1', root),
    ).toThrow();
  });

  it('still refuses missing, directory and linked descendants instead of following them outside the fixed root', async () => {
    const directory = path.join(root, 'directory');
    mkdirSync(directory);
    const outside = makeTempDir('closure-studio-outside-');
    writeFileSync(path.join(outside, 'secret.woff2'), 'outside');
    symlinkSync(outside, path.join(root, 'linked'), 'junction');
    for (const relative of [
      'missing.woff2',
      'directory',
      'linked/secret.woff2',
      'index.html/child',
    ]) {
      expect(() =>
        resolveStudioResource('closure-studio://local/' + relative + '?t=1#font', root),
      ).toThrow();
      const refused = await fetchStudioResource(
        'closure-studio://local/' + relative + '?t=1#font',
        root,
        'GET',
      );
      expect(refused.status).toBe(404);
      expect(refused.headers.get('Content-Security-Policy')).toBe(STUDIO_CSP);
      expect(refused.headers.get('X-Content-Type-Options')).toBe('nosniff');
    }
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('serves ordinary Studio files directly with explicit MIME types, CSP and method guards without net.fetch', async () => {
    const assetsDir = path.join(root, 'assets');
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(path.join(assetsDir, 'entry.js'), 'export const studioReady = true;\n');
    writeFileSync(path.join(assetsDir, 'chunk.mjs'), 'export default 1;\n');
    writeFileSync(path.join(assetsDir, 'style.css'), 'body { margin: 0; }\n');
    writeFileSync(
      path.join(assetsDir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    writeFileSync(path.join(assetsDir, 'font.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]));
    writeFileSync(path.join(assetsDir, 'manifest.json'), '{"ok":true}');

    const cases: Array<[string, string, string | Buffer]> = [
      [
        'index.html?t=1#top',
        'text/html; charset=utf-8',
        '<!doctype html><html><body>studio</body></html>',
      ],
      ['assets/entry.js', 'text/javascript; charset=utf-8', 'export const studioReady = true;\n'],
      ['assets/chunk.mjs', 'text/javascript; charset=utf-8', 'export default 1;\n'],
      ['assets/style.css', 'text/css; charset=utf-8', 'body { margin: 0; }\n'],
      ['assets/icon.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
      ['assets/font.woff2', 'font/woff2', Buffer.from([0x77, 0x4f, 0x46, 0x32])],
      ['assets/manifest.json', 'application/json; charset=utf-8', '{"ok":true}'],
    ];

    for (const [subpath, expectedType, expectedContent] of cases) {
      const expectedBytes = Buffer.isBuffer(expectedContent)
        ? expectedContent
        : Buffer.from(expectedContent, 'utf8');
      const getRes = await fetchStudioResource('closure-studio://local/' + subpath, root, 'GET');
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('Content-Type')).toBe(expectedType);
      expect(getRes.headers.get('Content-Length')).toBe(String(expectedBytes.byteLength));
      expect(getRes.headers.get('Content-Security-Policy')).toBe(STUDIO_CSP);
      expect(getRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(Buffer.from(await getRes.arrayBuffer())).toEqual(expectedBytes);

      const headRes = await fetchStudioResource('closure-studio://local/' + subpath, root, 'HEAD');
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('Content-Type')).toBe(expectedType);
      expect(headRes.headers.get('Content-Length')).toBe(String(expectedBytes.byteLength));
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);
    }

    const postRes = await fetchStudioResource(
      'closure-studio://local/index.html?t=1',
      root,
      'POST',
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('Allow')).toBe('GET, HEAD');
    expect(postRes.headers.get('Content-Security-Policy')).toBe(STUDIO_CSP);

    expect(
      (await fetchStudioResource('closure-studio://other/index.html?t=1', root, 'GET')).status,
    ).toBe(404);
    expect(
      (await fetchStudioResource('orison-studio://local/index.html?t=1', root, 'GET')).status,
    ).toBe(404);
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it.runIf(Boolean(process.versions.electron))(
    'serves Studio bundle assets from inside a real app.asar archive while blocking sibling escape',
    async () => {
      const stageDir = makeTempDir('closure-studio-asar-stage-');
      const outDir = makeTempDir('closure-studio-asar-out-');
      const stagedStudio = path.join(stageDir, 'dist/renderer/studio');
      const stagedAssets = path.join(stagedStudio, 'assets');
      const stagedMain = path.join(stageDir, 'dist/main');
      mkdirSync(stagedAssets, { recursive: true });
      mkdirSync(stagedMain, { recursive: true });

      const htmlBody =
        '<!doctype html><html><head><script type="module" src="./assets/index.js"></script></head><body><div id="root"></div></body></html>';
      const jsBody = 'window.parent.postMessage({ type: "closure-studio-ready-v1" }, "*");\n';
      const cssBody = '#root { height: 100%; }\n';
      const fontBody = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01]);
      writeFileSync(path.join(stagedStudio, 'index.html'), htmlBody);
      writeFileSync(path.join(stagedAssets, 'index.js'), jsBody);
      writeFileSync(path.join(stagedAssets, 'index.css'), cssBody);
      writeFileSync(path.join(stagedAssets, 'remixicon.woff2'), fontBody);
      writeFileSync(path.join(stagedMain, 'index.cjs'), 'module.exports = "secret-main-bundle";');

      const asarFile = path.join(outDir, 'app.asar');
      await createPackage(stageDir, asarFile);
      const asarStudioRoot = path.join(asarFile, 'dist/renderer/studio');

      const htmlRes = await fetchStudioResource(
        'closure-studio://local/index.html',
        asarStudioRoot,
        'GET',
      );
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(htmlRes.headers.get('Content-Security-Policy')).toBe(STUDIO_CSP);
      expect(htmlRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(await htmlRes.text()).toBe(htmlBody);

      const jsRes = await fetchStudioResource(
        'closure-studio://local/assets/index.js',
        asarStudioRoot,
        'GET',
      );
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
      expect(await jsRes.text()).toBe(jsBody);

      const cssRes = await fetchStudioResource(
        'closure-studio://local/assets/index.css',
        asarStudioRoot,
        'GET',
      );
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
      expect(await cssRes.text()).toBe(cssBody);

      const fontRes = await fetchStudioResource(
        'closure-studio://local/assets/remixicon.woff2?t=1769685282643#iefix',
        asarStudioRoot,
        'GET',
      );
      expect(fontRes.status).toBe(200);
      expect(fontRes.headers.get('Content-Type')).toBe('font/woff2');
      expect(Buffer.from(await fontRes.arrayBuffer())).toEqual(fontBody);

      const escapeRes = await fetchStudioResource(
        'closure-studio://local/%2e%2e/%2e%2e/main/index.cjs',
        asarStudioRoot,
        'GET',
      );
      expect(escapeRes.status).toBe(404);
      expect(
        (await fetchStudioResource('closure-studio://local/missing.js', asarStudioRoot, 'GET'))
          .status,
      ).toBe(404);
      expect(net.fetch).not.toHaveBeenCalled();
    },
  );
});
