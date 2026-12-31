import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { Server as NetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

// This adapter has no registry DB consumer; retain the shared teardown without opening a DB.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined, isDbOpen: () => false }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('bundled production ChatGPT OAuth admission', () => {
  it('loads the default real supplier and rejects a synthetic host before PKCE, listener or network', async () => {
    const requireFromTest = createRequire(import.meta.url);
    let configFile = process.env.CHATGPT_BUNDLE_CONFIG;
    let bundleFile = process.env.CHATGPT_BUNDLE_FILE;
    let tempRoot: string | undefined;
    try {
      if (!configFile || !bundleFile) {
        const scratchBase = join(process.cwd(), 'node_modules', '.vite-temp');
        mkdirSync(scratchBase, { recursive: true });
        tempRoot = realpathSync.native(mkdtempSync(join(scratchBase, 'chatgpt-oauth-bundle-')));
        const outDir = join(tempRoot, 'out');
        configFile = join(tempRoot, 'electron.vite.config.mjs');
        bundleFile = join(outDir, 'piOAuth.cjs');
        const electronViteUrl = pathToFileURL(requireFromTest.resolve('electron-vite')).href;
        const entryPath = resolve(
          process.cwd(),
          '../../../../packages/pi-runtime-host/src/auth/chatgpt/piOAuth.ts',
        );
        writeFileSync(
          configFile,
          [
            `import { defineConfig, externalizeDepsPlugin } from ${JSON.stringify(electronViteUrl)};`,
            `export default defineConfig({`,
            `  main: {`,
            `    plugins: [externalizeDepsPlugin({ exclude: ['@earendil-works/pi-ai', '@closure/shared-contracts', '@closure/shell-core', '@closure/model-protocols', '@closure/pi-runtime-host', '@closure/storage-engine', 'zod'] })],`,
            `    build: { outDir: ${JSON.stringify(outDir)}, lib: { entry: ${JSON.stringify(entryPath)}, formats: ['cjs'], fileName: () => 'piOAuth.cjs' } },`,
            `  },`,
            `});`,
          ].join('\n'),
          'utf8',
        );
      }
      const cli = resolve(
        dirname(requireFromTest.resolve('electron-vite')),
        '../bin/electron-vite.js',
      );
      execFileSync(
        process.execPath,
        ['--no-global-search-paths', cli, 'build', '--config', configFile, '--ignoreConfigWarning'],
        {
          cwd: process.cwd(),
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          windowsHide: true,
          timeout: 30_000,
        },
      );

      const fetcher = vi.fn<typeof fetch>(async () => {
        throw new Error('Unexpected offline fetch');
      });
      const openExternal = vi.fn(async (_url: string): Promise<void> => {
        throw new Error('Unexpected browser open');
      });
      const onIssuedClient = vi.fn(async (_clientId: string): Promise<void> => {
        throw new Error('Unexpected client issue');
      });
      const listener = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(() => {
        throw new Error('Unexpected loopback listener');
      });
      vi.stubGlobal('fetch', fetcher);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      // Native require loads the emitted CJS, not Vitest's transformed production source.
      const bundled: typeof import('@closure/pi-runtime-host/auth/chatgpt/piOAuth') =
        requireFromTest(bundleFile);
      const driver = bundled.createPiChatGPTOAuthDriver({ fetch: fetcher, openExternal });
      await expect(
        driver.login({
          hostId: 'synthetic-invalid-host',
          enablePlan: false,
          signal: new AbortController().signal,
          onIssuedClient,
        }),
      ).rejects.toThrow();

      const finiteEvents = stderr.mock.calls
        .map(([chunk]) => chunk)
        .filter(
          (chunk) =>
            typeof chunk === 'string' && chunk.startsWith('{"message":"ChatGPT action failed",'),
        );
      expect(finiteEvents).toEqual([
        JSON.stringify({
          message: 'ChatGPT action failed',
          phase: 'oauth-start',
          code: 'operation-failed',
          sourceCode: 'openai-oauth-device-id-required',
          attemptValidated: false,
          browserState: 'not-requested',
          issuedClientObserved: false,
        }) + '\n',
      ]);
      expect(fetcher).not.toHaveBeenCalled();
      expect(openExternal).not.toHaveBeenCalled();
      expect(onIssuedClient).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      if (tempRoot) rmBestEffort(tempRoot);
    }
  });
});
