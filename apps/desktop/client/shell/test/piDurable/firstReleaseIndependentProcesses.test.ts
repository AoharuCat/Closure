import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import {
  collectFirstReleaseChildCleanup,
  observeFirstReleaseChild,
  type FirstReleaseProcessRecord,
} from './firstReleaseProcessControl';

it('CR183 independent Node creator survives real ordinary child initialization while an independent observer cannot enroll', async () => {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  const root = mkdtempSync(path.join(parent, 'independent-first-release-'));
  const home = path.join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  const program = path.resolve('../../../..');
  const bundled = await build({
    entryPoints: [path.resolve('test/piDurable/fixtures/firstReleaseProcessFixture.ts')],
    absWorkingDir: process.cwd(),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    packages: 'external',
    write: false,
    banner: {
      js: "import { createRequire as fixtureCreateRequire } from 'node:module'; const require = fixtureCreateRequire(import.meta.url);",
    },
    alias: {
      '@closure/shared-contracts': path.join(program, 'packages/shared-contracts/src'),
      '@closure/model-protocols': path.join(program, 'packages/model-protocols/src'),
      '@closure/story-sync': path.join(program, 'packages/story-sync/src'),
      '@closure/desktop-agent': path.join(program, 'apps/desktop/agent/src'),
      electron: path.resolve('test/piDurable/fixtures/firstReleaseProcessElectron.ts'),
    },
    plugins: [
      {
        name: 'fixture-raw-and-subpath',
        setup(buildApi) {
          buildApi.onResolve(
            { filter: /^@closure\/model-protocols\/codex-cli\/image-operation$/ },
            () => ({
              path: path.join(program, 'packages/model-protocols/src/codexCli/imageOperation.ts'),
            }),
          );
          buildApi.onResolve({ filter: /^@closure\/model-protocols\/codex-cli$/ }, () => ({
            path: path.join(program, 'packages/model-protocols/src/codexCli/index.ts'),
          }));
          const novelaiCoreExports =
            (
              JSON.parse(
                readFileSync(path.join(program, 'packages/novelai-core/package.json'), 'utf8'),
              ) as {
                exports?: Record<string, string | { default?: string; import?: string }>;
              }
            ).exports ?? {};
          buildApi.onResolve({ filter: /^@closure\/novelai-core(\/.*)?$/ }, (args) => {
            const subpath =
              args.path === '@closure/novelai-core'
                ? '.'
                : `.${args.path.slice('@closure/novelai-core'.length)}`;
            const target = novelaiCoreExports[subpath];
            const rel = typeof target === 'string' ? target : (target?.import ?? target?.default);
            return rel ? { path: path.join(program, 'packages/novelai-core', rel) } : null;
          });
          const shellRequire = createRequire(path.join(process.cwd(), 'package.json'));
          buildApi.onResolve({ filter: /^[^./]/ }, (args) => {
            if (
              args.path.startsWith('node:') ||
              args.path.startsWith('@closure/') ||
              args.path === 'electron'
            )
              return null;
            try {
              shellRequire.resolve(args.path);
              return null;
            } catch {
              /* subpackage-only dep under pnpm strict isolation */
            }
            try {
              const subRequire = createRequire(path.join(args.resolveDir, 'package.json'));
              return { path: pathToFileURL(subRequire.resolve(args.path)).href, external: true };
            } catch {
              return null;
            }
          });
          buildApi.onResolve({ filter: /\?raw$/ }, (args) => ({
            path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
            namespace: 'raw-text',
          }));
          buildApi.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
            contents: readFileSync(args.path, 'utf8'),
            loader: 'text',
          }));
        },
      },
    ],
  });
  expect(bundled.outputFiles).toHaveLength(1);
  // Keep the executable beside the private program so installed packages resolve
  // through exactly its admitted dependency bindings, never the live checkout.
  const ownedChildDir =
    process.env.FIRST_RELEASE_CHILD_DIR || mkdtempSync(path.join(process.cwd(), '.vitest-fr-'));
  const executable = path.join(ownedChildDir, `child-${path.basename(root)}.mjs`);
  const bytes = bundled.outputFiles[0].contents;
  writeFileSync(executable, bytes, { flag: 'wx' });
  const pin = createHash('sha256').update(bytes).digest('hex');
  const release = path.join(root, 'allow-creator-after-real-initializer');
  const controls: FirstReleaseProcessRecord[] = [];
  function child(role: string) {
    expect(createHash('sha256').update(readFileSync(executable)).digest('hex')).toBe(pin);
    const argv = ['--no-global-search-paths', executable, role, root];
    const processEnv = { ...process.env, HOME: home, USERPROFILE: home };
    const launched = spawn(process.execPath, argv, {
      cwd: process.cwd(),
      env: processEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const record: FirstReleaseProcessRecord = {
      role,
      argv: [process.execPath, ...argv],
      messages: [],
      exit: null,
      signal: null,
      stdout: '',
      stderr: '',
    };
    controls.push(record);
    const observation = observeFirstReleaseChild(launched, record);
    let started = false;
    const start = () => {
      if (!started && launched.connected) {
        started = true;
        launched.send('go');
      }
    };
    return { launched, ...observation, record, start };
  }
  const creator = child('creator'),
    initializer = child('initializer');
  const failures: unknown[] = [];
  try {
    await Promise.all([creator.event('ready'), initializer.event('ready')]);
    creator.start();
    await creator.event('namespace-created');
    expect(
      existsSync(path.join(root, 'app-user-data', 'global-material-native-journal.expected')),
    ).toBe(false);
    initializer.start();
    await initializer.event('ordinary-registry-created');
    await initializer.event('observer-refused');
    await initializer.ended;
    expect(initializer.record.exit).toBe(0);
    expect(initializer.record.signal).toBeNull();
    writeFileSync(release, 'real initializer completed and observer refused', { flag: 'wx' });
    const result = await creator.event('creator-enrolled');
    expect(result.binding?.scope.storeId).toBeTruthy();
    expect(result.binding?.scope.libraryId).toBeTruthy();
    expect(creator.record.messages[0].pid).not.toBe(initializer.record.messages[0].pid);
    await creator.ended;
    expect(creator.record.exit).toBe(0);
    expect(creator.record.signal).toBeNull();
    expect(existsSync(path.join(home, '.closure', 'data', 'projects.db'))).toBe(true);
  } catch (error) {
    failures.push(error);
  } finally {
    // Release cooperative barriers first. Bounded cleanup cannot turn force
    // or a missing EOF into a passing assertion.
    failures.push(
      ...(await collectFirstReleaseChildCleanup(
        [
          () => {
            if (!existsSync(release))
              writeFileSync(
                release,
                'allow owned creator to finish after failed parent assertion',
                { flag: 'wx' },
              );
          },
          () => creator.start(),
          () => initializer.start(),
        ],
        [creator, initializer],
      )),
    );
    try {
      writeFileSync(
        path.join(root, 'PROCESS-RESULTS.json'),
        JSON.stringify(
          {
            executable,
            pin,
            cwd: process.cwd(),
            environment: { HOME: home, USERPROFILE: home },
            controls,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      failures.push(error);
    }
    if (!process.env.FIRST_RELEASE_CHILD_DIR) {
      try {
        process.getBuiltinModule('node:fs').rmSync(ownedChildDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
  if (failures.length)
    throw new AggregateError(failures, 'owned process exercise or cleanup failed');
});
