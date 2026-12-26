import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as load } from 'yaml';
// electron-builder loads these JavaScript ESM hooks directly.
import beforePackOriginalLicenses from '../build/beforePackOriginalLicenses.mjs';
import afterPackSlim from '../build/afterPackSlim.mjs';

const resolver = vi.hoisted(() => ({ taskDir: null as string | null }));
// The hook now reads the retained LICENSES catalog directly. Redirect only that
// immutable read namespace to the case-owned files, retaining real bytes/digest checks.
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const path = await import('node:path');
  const retained = path.resolve(process.cwd(), '../../../../LICENSES');
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : undefined;
      if (file && path.dirname(file) === retained) {
        if (resolver.taskDir === null)
          return actual.readFileSync(path.join(retained, '__missing_fixture_catalog__'), args[1]);
        const name = path.basename(file);
        const target =
          name === 'native-runtime.MANIFEST.json'
            ? path.join(resolver.taskDir, 'licenses/MANIFEST.json')
            : name === 'mcp-client-core-2.2.0-LICENSE.txt'
              ? path.join(resolver.taskDir, 'research/l0-preparation/licenses', name)
              : path.join(resolver.taskDir, 'licenses', name);
        return actual.readFileSync(target, args[1]);
      }
      return actual.readFileSync(...args);
    },
  };
});
const shellRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = path.resolve(
  process.env.CLOSURE_RESOURCE_TEST_ROOT ?? path.join(tmpdir(), 'closure-resource-inclusion'),
);
const fixtures: string[] = [];
const originals = [
  'pi-agent-core-1.0.0-MIT.txt',
  'quickjs-wasi-3.6.3-host-MIT.txt',
  'quickjs-ng-6d46d07-MIT.txt',
  'quickjs-wasi-crypto-mbedtls-LICENSE.txt',
  'lossless-claw-1.1.1-MIT.txt',
  'misaka-0.18.5-Apache-2.0.txt',
];

function fixture() {
  mkdirSync(testRoot, { recursive: true });
  const root = mkdtempSync(path.join(testRoot, 'licenses-'));
  fixtures.push(root);
  const licensesDir = path.join(root, 'licenses');
  mkdirSync(licensesDir);
  const entries = originals.map((file) => {
    const bytes = Buffer.from(`Scripted approved original fixture: ${file}\n`);
    writeFileSync(path.join(licensesDir, file), bytes);
    return { file, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const manifestPath = path.join(licensesDir, 'MANIFEST.json');
  writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
  const mcpDir = path.join(root, 'research', 'l0-preparation', 'licenses');
  mkdirSync(mcpDir, { recursive: true });
  // MCP 2.2 原始许可字节（beforePackOriginalLicenses.mjs 钉死 sha256 0382b005…）：
  // 2026-10-20 fixture 修正——不再解析已归档的 MR-0 任务目录（私有树/正常 checkout
  // 均无该路径），改读本仓受追踪的经核静态 fixture（与归档原件逐字节一致，provenance
  // 见 test/fixtures/original-licenses-provenance.md）；CLOSURE_ORIGINAL_MCP_LICENSE
  // 环境覆盖保留（外部基线重放入口不变）。
  const mcpSource =
    process.env.CLOSURE_ORIGINAL_MCP_LICENSE ??
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'fixtures',
      'mcp-client-core-2.2.0-LICENSE.txt',
    );
  if (!existsSync(mcpSource)) throw new Error('Approved MCP 2.2 original is unavailable');
  writeFileSync(path.join(mcpDir, 'mcp-client-core-2.2.0-LICENSE.txt'), readFileSync(mcpSource));
  resolver.taskDir = root;
  const extraResources: { from: string; to: string }[] = [];
  return { root, entries, manifestPath, context: { packager: { config: { extraResources } } } };
}

afterEach(() => {
  resolver.taskDir = null;
  for (const root of fixtures.splice(0)) {
    if (!root.startsWith(`${testRoot}${path.sep}`))
      throw new Error('Fixture cleanup escaped test root');
    rmSync(root, { recursive: true, force: true });
  }
});

describe('normal and portable retained-resource inclusion', () => {
  it.each(['electron-builder.yml', 'electron-builder.portable.yml'])(
    '%s retains runtime and original resources with Win-only binaries isolated under win.extraResources',
    (file) => {
      const config = load(readFileSync(path.join(shellRoot, file), 'utf8')) as {
        extraResources: Array<{ from?: string; to?: string; filter?: string[] }>;
        win: { extraResources: Array<{ from?: string; to?: string; filter?: string[] }> };
        beforePack: string;
        files: string[];
        asarUnpack: string[];
      };
      expect(config.extraResources).toEqual(
        expect.arrayContaining([
          { from: 'resources/craft-kb', to: 'craft-kb' },
          { from: 'resources', to: '.', filter: ['local-llama/catalog.json'] },
          { from: '../../agent/prompts', to: 'prompts' },
          { from: 'resources/skills', to: 'skills' },
          { from: '../../../../LICENSE', to: 'LICENSE' },
          { from: '../../../../NOTICE', to: 'NOTICE' },
          { from: '../../../../LICENSES', to: 'LICENSES' },
          {
            from: '../../agent/src/lint/vendor/llmlint/LICENSE',
            to: 'LICENSES/llmlint-LICENSE.txt',
          },
        ]),
      );
      // Win-only PE binaries / win32-x64 local-embedding MUST live under win.extraResources, not cross-platform extraResources
      expect(config.extraResources.some((entry) => entry.from?.includes('local-embedding'))).toBe(
        false,
      );
      expect(config.win.extraResources).toEqual(
        expect.arrayContaining([
          {
            from: 'resources',
            to: '.',
            filter: expect.arrayContaining(['local-llama/runtime/**/*']),
          },
          {
            from: 'resources/local-embedding/runtime/node_modules',
            to: 'local-embedding/runtime/node_modules',
          },
          { from: 'resources/local-embedding/model', to: 'local-embedding/model' },
          { from: 'resources/local-embedding/reranker', to: 'local-embedding/reranker' },
          { from: 'resources/local-embedding/notices', to: 'local-embedding/notices' },
          { from: 'resources/local-embedding/mineru', to: 'local-embedding/mineru' },
        ]),
      );
      expect(config.beforePack).toBe('build/beforePackOriginalLicenses.mjs');
      expect(config.files).toContain('dist/**');
      expect(config.files).toContain('node_modules/**');
      expect(config.files).toContain('!resources/skills/**');
      expect(config.files).toContain('!resources/local-llama/**');
      expect(config.asarUnpack).toEqual(
        expect.arrayContaining([
          'node_modules/@earendil-works/pi-codemode/**',
          'node_modules/quickjs-wasi/**',
          '**/*.node',
          'node_modules/better-sqlite3/**',
          '**/@photostructure/sqlite-vec/**/*.{so,dylib,dll}',
          'dist/research-media/mediaWorker.mjs',
          'node_modules/dsh-video-storyboard/**',
        ]),
      );
      expect(
        [...config.extraResources, ...config.win.extraResources].some(
          (entry) => entry.to === 'local-embedding/worker',
        ),
      ).toBe(false);
      expect(config.files).not.toContain('!node_modules/@node-rs/jieba/**');
      expect(config.files).not.toContain('!node_modules/@node-rs/jieba/dict.txt');
      expect(config.files).not.toContain('!node_modules/@node-rs/jieba/idf.txt');
    },
  );

  it('electron-builder.yml bundles local-embedding/reranker in win.extraResources, portable-lite output is disjoint, and all builder configs omit retired graph-rag-worker', () => {
    const fullConfig = load(readFileSync(path.join(shellRoot, 'electron-builder.yml'), 'utf8')) as {
      extraResources: Array<{ from?: string; to?: string }>;
      win: { extraResources: Array<{ from?: string; to?: string }> };
      files: string[];
    };
    const portableFull = load(
      readFileSync(path.join(shellRoot, 'electron-builder.portable.yml'), 'utf8'),
    ) as {
      directories: { output: string };
    };
    const portableLite = load(
      readFileSync(path.join(shellRoot, 'electron-builder.portable.lite.yml'), 'utf8'),
    ) as {
      directories: { output: string };
    };
    const liteConfig = load(
      readFileSync(path.join(shellRoot, 'electron-builder.lite.yml'), 'utf8'),
    ) as {
      extraResources: Array<{ from?: string; to?: string; filter?: string[] }>;
      win: { extraResources: Array<{ from?: string; to?: string; filter?: string[] }> };
    };
    expect(portableFull.directories.output).toBe('../../../../release/portable');
    expect(portableLite.directories.output).toBe('../../../../release/portable-lite');
    expect(liteConfig.extraResources).toEqual(
      expect.arrayContaining([
        { from: 'resources', to: '.', filter: ['local-llama/catalog.json'] },
      ]),
    );
    expect(liteConfig.extraResources.some((entry) => entry.from?.includes('local-embedding'))).toBe(
      false,
    );
    expect(liteConfig.win.extraResources).toEqual(
      expect.arrayContaining([
        {
          from: 'resources',
          to: '.',
          filter: expect.arrayContaining(['local-llama/runtime/**/*']),
        },
        {
          from: 'resources/local-embedding/runtime/node_modules',
          to: 'local-embedding/runtime/node_modules',
        },
        { from: 'resources/local-embedding/notices', to: 'local-embedding/notices' },
      ]),
    );
    const releaseWorkflow = readFileSync(
      path.resolve(shellRoot, '../../../../.github/workflows/release.yml'),
      'utf8',
    );
    expect(releaseWorkflow).toContain('release/portable-lite/win-unpacked');
    expect(fullConfig.win.extraResources).toEqual(
      expect.arrayContaining([
        { from: 'resources/local-embedding/model', to: 'local-embedding/model' },
        { from: 'resources/local-embedding/reranker', to: 'local-embedding/reranker' },
      ]),
    );
    for (const file of [
      'electron-builder.yml',
      'electron-builder.lite.yml',
      'electron-builder.portable.yml',
      'electron-builder.portable.lite.yml',
    ]) {
      const config = load(readFileSync(path.join(shellRoot, file), 'utf8')) as {
        extraResources: Array<{ from?: string; to?: string }>;
        files: string[];
      };
      expect(
        config.extraResources.some(
          (entry) => entry.from === 'resources/graph-rag-worker' || entry.to === 'graph-rag-worker',
        ),
      ).toBe(false);
      expect(config.files.some((entry) => entry.includes('graph-rag-worker'))).toBe(false);
      expect(config.extraResources).toEqual(
        expect.arrayContaining([{ from: 'resources/showcase-project', to: 'showcase-project' }]),
      );
      expect(config.files).toContain('!resources/showcase-project/**');
    }
    const showcaseDir = path.join(shellRoot, 'resources', 'showcase-project');
    for (const rel of [
      'project.yaml',
      'maps/atlas.json',
      'maps/assets/campus-map.jpg',
      'settings/writing-rules.json',
      'settings/style.md',
      'settings/chapter-rule-overrides.json',
      'settings/st-trecent-campus-chronicle.md',
      'materials/st-trecent-folklore-excerpt.md',
      'materials/.derived/st-trecent-folklore-excerpt.md',
      '.closure/showcase-replay.json',
      '.closure/setting/card-schema.yaml',
      '.closure/showcase-world-seed.json',
      '.closure/showcase-materials-decon-seed.json',
      '.closure/showcase-visual-director-seed.json',
      '.closure/showcase-authorial-seed.json',
      '.closure/atlas-sync-conflicts.json',
      'settings/style-exemplars.json',
      'assets/images/visual-style-packs.json',
      'assets/images/cover.webp',
      'assets/images/avatar-rice.webp',
      'assets/images/avatar-bourbon.webp',
      'assets/images/avatar-aoi.webp',
      'assets/images/avatar-stardust.webp',
      'assets/images/campus-map.webp',
      'chapters/ch01.md',
      'chapters/ch02.md',
      'chapters/sp01.md',
      'chapters/ch03.md',
    ]) {
      expect(existsSync(path.join(showcaseDir, rel)), `Missing showcase: ${rel}`).toBe(true);
    }
  });

  it('injects before startup recovery and preserves the first private-profile bootstrap import', () => {
    const source = readFileSync(path.join(shellRoot, 'main', 'index.ts'), 'utf8');
    const firstImport = source.match(/^import[^;]+;/m)?.[0];
    expect(firstImport).toContain("from './bootstrap/privateProfile'");
    expect(source).toMatch(/configureCodeModeResources[\s\S]*from '\.\/bootstrap\/wireCorePorts'/);
    expect(source).toMatch(
      /configureCodeModeResources\(\{\s*isPackaged: isPackagedRuntime\(app\),\s*resourcesPath: process\.resourcesPath,/,
    );
    const whenReadyIdx = source.search(/app\s*\.\s*whenReady\(\)\s*\.\s*then\b/);
    expect(whenReadyIdx).toBeGreaterThanOrEqual(0);
    const startup = source.slice(whenReadyIdx);
    const wiring = startup.indexOf('wireCodeModeResources();');
    expect(wiring).toBeGreaterThanOrEqual(0);
    expect(wiring).toBeLessThan(startup.indexOf('runDurableStartupRecovery('));
    expect(wiring).toBeLessThan(startup.indexOf('registerAllIpc();'));
  });
});

describe('original-license selection hook with scripted files only', () => {
  it('retains exactly the selected originals and the current MCP source without changing bytes', () => {
    const { root, context } = fixture();
    const before = originals.map((file) => readFileSync(path.join(root, 'licenses', file)));
    beforePackOriginalLicenses(context);
    const resources = context.packager.config.extraResources;
    expect(resources.map((entry) => entry.to)).toEqual([
      ...originals.map((file) => `LICENSES/${file}`),
      'LICENSES/mcp-client-core-2.2.0-LICENSE.txt',
    ]);
    expect(resources.map((entry) => entry.from)).toEqual([
      ...originals.map((file) => path.resolve(shellRoot, '../../../../LICENSES', file)),
      path.resolve(shellRoot, '../../../../LICENSES/mcp-client-core-2.2.0-LICENSE.txt'),
    ]);
    expect(originals.map((file) => readFileSync(path.join(root, 'licenses', file)))).toEqual(
      before,
    );
    beforePackOriginalLicenses(context);
    expect(resources).toHaveLength(7);
    expect(resources.some((entry) => entry.to.includes('mcp-sdk-1.31.0'))).toBe(false);
  });

  it('refuses missing approved source context', () => {
    expect(() =>
      beforePackOriginalLicenses({ packager: { config: { extraResources: [] } } }),
    ).toThrow('ENOENT');
  });

  it('refuses changed original bytes before appending mappings', () => {
    const { root, context } = fixture();
    writeFileSync(path.join(root, 'licenses', originals[0]), 'Changed fixture');
    expect(() => beforePackOriginalLicenses(context)).toThrow('differs from approved source');
    expect(context.packager.config.extraResources).toEqual([]);
  });

  it('refuses a duplicate catalog entry', () => {
    const { entries, manifestPath, context } = fixture();
    writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: [...entries, entries[0]] }));
    expect(() => beforePackOriginalLicenses(context)).toThrow('must have one catalog entry');
    expect(context.packager.config.extraResources).toEqual([]);
  });

  it('refuses a conflicting original-document destination', () => {
    const { context } = fixture();
    context.packager.config.extraResources.push({
      from: 'wrong-original',
      to: `LICENSES/${originals[0]}`,
    });
    expect(() => beforePackOriginalLicenses(context)).toThrow(
      'Conflicting original-license resource',
    );
  });

  it('refuses a changed MCP original, rather than substituting a different version', () => {
    const { root, context } = fixture();
    writeFileSync(
      path.join(
        root,
        'research',
        'l0-preparation',
        'licenses',
        'mcp-client-core-2.2.0-LICENSE.txt',
      ),
      'Other version',
    );
    expect(() => beforePackOriginalLicenses(context)).toThrow('differs from approved source');
    expect(context.packager.config.extraResources).toEqual([]);
  });
});

describe('afterPackSlim visual dictionary guard and Win-ARM64 pruning', () => {
  function makePackOut(label: string) {
    mkdirSync(testRoot, { recursive: true });
    const appOutDir = mkdtempSync(path.join(testRoot, `${label}-`));
    fixtures.push(appOutDir);
    const writeOut = (rel: string, data: string | Buffer = 'fixture') => {
      const full = path.join(appOutDir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, data);
      return full;
    };
    return { appOutDir, writeOut };
  }

  it('fails fast when packaged resources/visual-kb/visual-dictionary.sqlite is missing or empty', async () => {
    const missing = makePackOut('afterpack-missing-kb');
    missing.writeOut('resources/visual-kb/manifest.json', '{}');
    await expect(
      afterPackSlim({ appOutDir: missing.appOutDir, electronPlatformName: 'win32', arch: 1 }),
    ).rejects.toThrow(/Missing required packaged resource.*visual-dictionary\.sqlite/);

    const empty = makePackOut('afterpack-empty-kb');
    empty.writeOut('resources/visual-kb/visual-dictionary.sqlite', Buffer.alloc(0));
    await expect(
      afterPackSlim({ appOutDir: empty.appOutDir, electronPlatformName: 'win32', arch: 1 }),
    ).rejects.toThrow(/empty or invalid.*visual-dictionary\.sqlite/);
  });

  it('prunes win32-x64 agy-bridge and local-llama PE binaries on Win-ARM64 while retaining them on Win-x64', async () => {
    // 1. Win-ARM64 (arch: 3) with flat win32-x64 local-llama/runtime + agy-bridge/native/win32-x64
    const armOut = makePackOut('afterpack-win-arm64');
    armOut.writeOut(
      'resources/visual-kb/visual-dictionary.sqlite',
      Buffer.from('SQLite format 3\0'),
    );
    const armAgyX64 = armOut.writeOut(
      'resources/agy-bridge/native/win32-x64/closure-agy-launch.exe',
      'MZ',
    );
    const armAgyArm64 = armOut.writeOut(
      'resources/agy-bridge/native/win32-arm64/closure-agy-launch.exe',
      'MZ',
    );
    const armLlamaCatalog = armOut.writeOut(
      'resources/local-llama/catalog.json',
      JSON.stringify({ target: { platform: 'win32', arch: 'x64', backend: 'cpu' } }),
    );
    const armLlamaExe = armOut.writeOut('resources/local-llama/runtime/llama-server.exe', 'MZ');

    await afterPackSlim({ appOutDir: armOut.appOutDir, electronPlatformName: 'win32', arch: 3 });

    expect(existsSync(armAgyX64)).toBe(false);
    expect(existsSync(armAgyArm64)).toBe(true);
    expect(existsSync(armLlamaExe)).toBe(false);
    expect(existsSync(path.join(armOut.appOutDir, 'resources/local-llama/runtime'))).toBe(false);
    expect(existsSync(armLlamaCatalog)).toBe(false);
    expect(existsSync(path.join(armOut.appOutDir, 'resources/local-llama'))).toBe(false);

    // 2. Win-ARM64 with arch-subdir local-llama/runtime/win32-x64 + win32-arm64
    const armSubdirOut = makePackOut('afterpack-win-arm64-subdir');
    armSubdirOut.writeOut(
      'resources/visual-kb/visual-dictionary.sqlite',
      Buffer.from('SQLite format 3\0'),
    );
    const subdirX64 = armSubdirOut.writeOut(
      'resources/local-llama/runtime/win32-x64/llama-server.exe',
      'MZ',
    );
    const subdirArm64 = armSubdirOut.writeOut(
      'resources/local-llama/runtime/win32-arm64/llama-server.exe',
      'MZ',
    );

    await afterPackSlim({
      appOutDir: armSubdirOut.appOutDir,
      electronPlatformName: 'win32',
      arch: 'arm64',
    });

    expect(existsSync(subdirX64)).toBe(false);
    expect(existsSync(subdirArm64)).toBe(true);

    // 3. Win-x64 (arch: 1) retains win32-x64 agy-bridge and local-llama/runtime
    const x64Out = makePackOut('afterpack-win-x64');
    x64Out.writeOut(
      'resources/visual-kb/visual-dictionary.sqlite',
      Buffer.from('SQLite format 3\0'),
    );
    const x64Agy = x64Out.writeOut(
      'resources/agy-bridge/native/win32-x64/closure-agy-launch.exe',
      'MZ',
    );
    x64Out.writeOut(
      'resources/local-llama/catalog.json',
      JSON.stringify({ target: { platform: 'win32', arch: 'x64', backend: 'cpu' } }),
    );
    const x64Llama = x64Out.writeOut('resources/local-llama/runtime/llama-server.exe', 'MZ');

    await afterPackSlim({ appOutDir: x64Out.appOutDir, electronPlatformName: 'win32', arch: 1 });

    expect(existsSync(x64Agy)).toBe(true);
    expect(existsSync(x64Llama)).toBe(true);
  });

  it('prunes foreign binaries on Linux x64 and arm64 while retaining Linux sqlite-vec, @node-rs/jieba, better-sqlite3 and @img/sharp', async () => {
    for (const [archId, archName, otherArch] of [
      [1, 'x64', 'arm64'],
      [3, 'arm64', 'x64'],
    ] as const) {
      const out = makePackOut(`afterpack-linux-${archName}`);
      out.writeOut(
        'resources/visual-kb/visual-dictionary.sqlite',
        Buffer.from('SQLite format 3\0'),
      );

      const keepVecGlibc = out.writeOut(
        `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${archName}/vec0.so`,
      );
      const keepVecMusl = out.writeOut(
        `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${archName}-musl/vec0.so`,
      );
      const dropVecWin = out.writeOut(
        'resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/win32-x64/vec0.dll',
      );
      const dropVecOther = out.writeOut(
        `resources/app.asar.unpacked/node_modules/@photostructure/sqlite-vec/dist/linux-${otherArch}/vec0.so`,
      );

      const keepJiebaMain = out.writeOut(
        'resources/app.asar.unpacked/node_modules/@node-rs/jieba/index.js',
      );
      const keepJiebaLinux = out.writeOut(
        `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${archName}-gnu/jieba.linux-${archName}-gnu.node`,
      );
      const dropJiebaWin = out.writeOut(
        'resources/app.asar.unpacked/node_modules/@node-rs/jieba-win32-x64-msvc/jieba.win32-x64-msvc.node',
      );
      const dropJiebaOther = out.writeOut(
        `resources/app.asar.unpacked/node_modules/@node-rs/jieba-linux-${otherArch}-gnu/jieba.linux-${otherArch}-gnu.node`,
      );

      const keepSharp = out.writeOut(
        `resources/local-embedding/runtime/node_modules/@img/sharp-linux-${archName}/lib/sharp.node`,
      );
      const keepVips = out.writeOut(
        `resources/local-embedding/runtime/node_modules/@img/sharp-libvips-linux-${archName}/lib/libvips-cpp.so.8`,
      );
      const dropSharpWin = out.writeOut(
        'resources/local-embedding/runtime/node_modules/@img/sharp-win32-x64/lib/sharp.node',
      );

      await afterPackSlim({
        appOutDir: out.appOutDir,
        electronPlatformName: 'linux',
        arch: archId,
      });

      expect(existsSync(keepVecGlibc)).toBe(true);
      expect(existsSync(keepVecMusl)).toBe(true);
      expect(existsSync(dropVecWin)).toBe(false);
      expect(existsSync(dropVecOther)).toBe(false);
      expect(existsSync(keepJiebaMain)).toBe(true);
      expect(existsSync(keepJiebaLinux)).toBe(true);
      expect(existsSync(dropJiebaWin)).toBe(false);
      expect(existsSync(dropJiebaOther)).toBe(false);
      expect(existsSync(keepSharp)).toBe(true);
      expect(existsSync(keepVips)).toBe(true);
      expect(existsSync(dropSharpWin)).toBe(false);
    }
  });

  it('electron-builder configs define Linux AppImage + deb metadata, multi-size icons, libsecret dependency, and Win-only isolation in portable-lite', () => {
    for (const file of ['electron-builder.lite.yml', 'electron-builder.yml']) {
      const config = load(readFileSync(path.join(shellRoot, file), 'utf8')) as {
        executableName?: string;
        files?: string[];
        linux: {
          executableName?: string;
          icon?: string;
          maintainer?: string;
          vendor?: string;
          category?: string;
          desktop?: { entry?: Record<string, string> };
          target?: Array<{ target: string; arch: string[] }>;
        };
        deb?: {
          artifactName?: string;
          depends?: string[];
          recommends?: string[];
        };
        appImage?: {
          artifactName?: string;
        };
      };
      // executableName must stay scoped under linux: so Windows keeps Closure.exe
      expect(config.executableName).toBeUndefined();
      expect(config.files).toEqual(
        expect.arrayContaining(['build/icons/256x256.png', 'build/icons/512x512.png']),
      );
      expect(config.linux.executableName).toBe('closure');
      expect((config.linux as { syncDesktopName?: boolean }).syncDesktopName).toBe(true);
      expect(config.linux.icon).toBe('build/icons');
      expect(config.linux.category).toBe('Office;Utility;TextEditor');
      expect(config.linux.vendor).toBe('AoharuCat');
      expect(config.linux.maintainer).toContain('AoharuCat');
      expect(config.linux.desktop?.entry?.Name).toBe('Closure');
      expect(config.linux.desktop?.entry?.StartupWMClass).toBe('Closure');
      expect(config.linux.desktop?.entry?.['GenericName[zh_CN]']).toBeTruthy();
      expect(config.linux.desktop?.entry?.['Comment[zh_CN]']).toBeTruthy();
      expect(config.linux.target).toEqual(
        expect.arrayContaining([
          { target: 'AppImage', arch: ['x64', 'arm64'] },
          { target: 'deb', arch: ['x64', 'arm64'] },
        ]),
      );
      expect(config.deb?.depends).toEqual(
        expect.arrayContaining([
          'libsecret-1-0',
          'libgtk-3-0 | libgtk-3-0t64',
          'libnss3',
          'xdg-utils',
        ]),
      );
      expect(config.deb?.recommends).toContain('gnome-keyring | kwalletmanager');
      expect(config.deb?.artifactName).toContain('linux-${arch}.${ext}');
      expect(config.appImage?.artifactName).toContain('linux-${arch}.${ext}');
    }

    for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
      const iconPath = path.join(shellRoot, 'build', 'icons', `${size}x${size}.png`);
      expect(existsSync(iconPath), `Missing Linux icon asset: ${iconPath}`).toBe(true);
    }

    const portableLite = load(
      readFileSync(path.join(shellRoot, 'electron-builder.portable.lite.yml'), 'utf8'),
    ) as {
      extraResources: Array<{ from?: string; to?: string; filter?: string[] }>;
      win: { extraResources: Array<{ from?: string; to?: string; filter?: string[] }> };
    };
    expect(
      portableLite.extraResources.some((entry) => entry.from?.includes('local-embedding')),
    ).toBe(false);
    expect(portableLite.extraResources).toEqual(
      expect.arrayContaining([
        { from: 'resources', to: '.', filter: ['local-llama/catalog.json'] },
      ]),
    );
    expect(portableLite.win.extraResources).toEqual(
      expect.arrayContaining([
        {
          from: 'resources',
          to: '.',
          filter: expect.arrayContaining(['local-llama/runtime/**/*']),
        },
        {
          from: 'resources/local-embedding/runtime/node_modules',
          to: 'local-embedding/runtime/node_modules',
        },
        { from: 'resources/local-embedding/notices', to: 'local-embedding/notices' },
      ]),
    );

    const shellPkg = JSON.parse(readFileSync(path.join(shellRoot, 'package.json'), 'utf8')) as {
      homepage?: string;
      desktopName?: string;
      scripts: Record<string, string>;
    };
    expect(shellPkg.homepage).toBe('https://github.com/AoharuCat/Closure');
    expect(shellPkg.desktopName).toBe('Closure.desktop');
    expect(shellPkg.scripts['dist:lite:linux']).toContain('electron-builder.lite.yml --linux');
  });
});
