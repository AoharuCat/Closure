import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { writeTokensCss } from '../ui/src/shared/themes/buildThemes';
import { i18nPrecompilePlugin } from '../ui/vite-plugins/i18nPrecompilePlugin';

const shellDir = fs.realpathSync.native(__dirname);
const desktopUiSrc = path.resolve(shellDir, '../ui/src');

/**
 * Resolve canonical single-instance paths for Fluent UI singleton packages
 * (`@fluentui/react-motion`, `@fluentui/react-shared-contexts`, `@fluentui/react-utilities`).
 * Without this, pnpm peer/patch splits can bundle two copies of `@fluentui/react-motion`
 * into `vendor-fluent`, splitting its private `Symbol('PRESENCE_MOTION_DEFINITION')` and
 * crashing dialogs/popovers at runtime with `TypeError: presenceFn is not a function`.
 */
function resolveFluentSingletonAliases(): Array<{ find: RegExp; replacement: string }> {
  const fluentComponentsDir = path.resolve(
    shellDir,
    '../ui/node_modules/@fluentui/react-components',
  );
  if (!fs.existsSync(fluentComponentsDir)) return [];
  const fluentScopeDir = path.dirname(fs.realpathSync.native(fluentComponentsDir));
  const aliases: Array<{ find: RegExp; replacement: string }> = [];
  for (const pkg of ['react-motion', 'react-shared-contexts', 'react-utilities']) {
    const candidate = path.join(fluentScopeDir, pkg);
    if (fs.existsSync(candidate)) {
      const target = fs.realpathSync.native(candidate).replace(/\\/g, '/');
      aliases.push({
        find: new RegExp(`^@fluentui/${pkg}(/.*)?$`),
        replacement: `${target}$1`,
      });
    }
  }
  return aliases;
}
const bundledWorkspaceDeps = [
  '@closure/shared-contracts',
  '@closure/model-protocols',
  '@closure/novelai-core',
  '@closure/story-sync',
  '@closure/desktop-agent',
  '@closure/shell-core',
  '@closure/storage-engine',
  '@closure/pi-runtime-host',
  '@closure/media-research',
  '@closure/creative-domains',
];
// Pure-JS runtime packages bundled into dist/main (tree-shaken & minified) so electron-builder
// can prune their raw copies from app.asar/node_modules. Native/WASM/dynamic worker packages
// (better-sqlite3, @photostructure/sqlite-vec, @node-rs/jieba, quickjs-wasi, pi-codemode,
// playwright-core, pdfjs-dist, dsh-video-storyboard, @closure/claude-cli-sdk, electron-updater,
// @electron/asar, pino/pino-pretty, zod) remain externalized.
const bundledMainDeps = [
  ...bundledWorkspaceDeps,
  '@earendil-works/chord',
  '@earendil-works/pi-ai',
  // Pi 1.11.0 pi-durable imports ESM-only subpaths @earendil-works/pi-codemode/{names,declarations,discovery,source};
  // bundle them into dist/main while keeping asarUnpack intact for dynamic worker.js loading.
  '@earendil-works/pi-codemode',
  '@earendil-works/pi-durable',
  '@earendil-works/pi-schema',
  '@agentclientprotocol/sdk',
  '@modelcontextprotocol/client',
  '@modelcontextprotocol/node',
  '@modelcontextprotocol/server',
  'defuddle',
  'google-auth-library',
  'isomorphic-git',
  'jose',
  'jszip',
  'mammoth',
  'node-html-parser',
  'opencc-js',
  'turndown',
];

function resolveMainManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  if (!normalized.includes('/node_modules/')) return undefined;
  if (
    normalized.includes('/@google/genai/') ||
    normalized.includes('/@anthropic-ai/sdk/') ||
    normalized.includes('/openai/')
  ) {
    return 'vendor-ai-sdks';
  }
  if (normalized.includes('/@earendil-works/')) {
    return 'vendor-pi-runtime';
  }
  if (normalized.includes('/undici/') || normalized.includes('/ws/')) {
    return 'vendor-http';
  }
  if (
    normalized.includes('/@modelcontextprotocol/') ||
    normalized.includes('/@agentclientprotocol/')
  ) {
    return 'vendor-mcp';
  }
  if (
    normalized.includes('/isomorphic-git/') ||
    normalized.includes('/opencc-js/') ||
    normalized.includes('/mammoth/') ||
    normalized.includes('/jszip/') ||
    normalized.includes('/turndown/') ||
    normalized.includes('/@mixmark-io/')
  ) {
    return 'vendor-doc-git';
  }
  return undefined;
}

const rendererCodeSplittingGroups = [
  {
    name: 'vendor-react',
    priority: 30,
    test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler|zustand)[\\/]/,
  },
  {
    name: 'vendor-fluent',
    priority: 20,
    test: /[\\/]node_modules[\\/](?:@fluentui|@griffel)[\\/]/,
  },
  {
    name: 'vendor-motion',
    priority: 10,
    test: /[\\/]node_modules[\\/](?:motion|framer-motion|motion-dom|motion-utils)[\\/]/,
  },
  {
    name: 'vendor-tiptap',
    priority: 10,
    test: /[\\/]node_modules[\\/](?:@tiptap[\\/]|prosemirror-|orderedmap[\\/]|rope-sequence[\\/]|w3c-keyname[\\/]|linkifyjs[\\/])/,
  },
  {
    name: 'vendor-konva',
    priority: 10,
    test: /[\\/]node_modules[\\/](?:konva|perfect-freehand)[\\/]/,
  },
  { name: 'vendor-cytoscape', priority: 10, test: /[\\/]node_modules[\\/]cytoscape[\\/]/ },
  {
    name: 'vendor-markdown',
    priority: 10,
    test: /[\\/]node_modules[\\/](?:marked|dompurify|turndown)[\\/]/,
  },
  { name: 'vendor-schema', priority: 10, test: /[\\/]node_modules[\\/](?:zod|yaml)[\\/]/ },
  {
    name: 'shared-contracts-meta',
    priority: 10,
    test: /[\\/]packages[\\/]shared-contracts[\\/](?:src|dist)[\\/](?:ipc|logging)[\\/]/,
  },
  {
    name: 'shared-contracts-atlas',
    priority: 10,
    test: /[\\/]packages[\\/]shared-contracts[\\/](?:src|dist)[\\/]atlas[\\/]/,
  },
  {
    name: 'shared-contracts-creative',
    priority: 10,
    test: /[\\/]packages[\\/]shared-contracts[\\/](?:src|dist)[\\/]contracts[\\/](?:creativeFields[\\/]|scene-graph-analytics\.)/,
  },
];

const themesDir = path.resolve(desktopUiSrc, 'shared/themes');
const tokensOut = path.resolve(desktopUiSrc, 'shared/styles/tokens.css');

// Single source with the CLI generator (theme presets, forbidden-key validation):
// a second inline copy here would silently drop preset blocks on every build.
function buildTokensCss() {
  writeTokensCss(themesDir, tokensOut);
}

function themeHotPlugin() {
  return {
    name: 'closure-theme-hot',
    buildStart() {
      buildTokensCss();
    },
    configureServer(server: {
      watcher: { add(p: string): void; on(e: string, cb: (f: string) => void): void };
    }) {
      server.watcher.add(themesDir);
      server.watcher.on('change', (file) => {
        if (file.startsWith(themesDir) && file.endsWith('.yaml')) {
          buildTokensCss();
        }
      });
    },
  };
}

function runtimeCatalogCopyPlugin() {
  const copyCatalog = () => {
    const src = path.resolve(shellDir, 'main/model/localEmbedding/owner/runtimeCatalog.json');
    if (!fs.existsSync(src)) return;
    const dest = path.resolve(shellDir, 'dist', 'main', 'runtimeCatalog.json');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  };
  return {
    name: 'closure-runtime-catalog-copy',
    buildStart() {
      copyCatalog();
    },
    writeBundle() {
      copyCatalog();
    },
  };
}

// Keep the 3+ MB openSourceCredits.json out of renderer JS chunks: copy it as a
// static disk asset under dist/credits/ (shipped via electron-builder files: dist/**)
// and serve it on demand through main-process creditsIpc.ts.
function creditsDataCopyPlugin() {
  const copyCredits = () => {
    const src = path.resolve(desktopUiSrc, 'shared/data/openSourceCredits.json');
    if (!fs.existsSync(src)) return;
    const dest = path.resolve(shellDir, 'dist', 'credits', 'openSourceCredits.json');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest) && fs.readFileSync(src).equals(fs.readFileSync(dest))) return;
    fs.copyFileSync(src, dest);
  };
  return {
    name: 'closure-credits-data-copy',
    buildStart() {
      copyCredits();
    },
  };
}

// Copy vendored lint rulesets to dist/rulesets (outside dist/main so vite emptyOutDir
// preserves them, while dist/** is still packaged into asar). Bundled main chunks flatten
// import.meta.url to dist/main, resolving ../rulesets identically in dev and asar builds.
const lintRulesetsSrc = path.resolve(shellDir, '../../agent/src/lint/vendor/llmlint/rulesets');
const closureFictionRulesetsSrc = path.resolve(
  shellDir,
  '../../agent/src/lint/rulesets/closure-fiction',
);

function lintRulesetsCopyPlugin() {
  return {
    name: 'closure-lint-rulesets-copy',
    buildStart() {
      const rulesetsDest = path.resolve(shellDir, 'dist', 'rulesets');
      fs.cpSync(lintRulesetsSrc, rulesetsDest, { recursive: true });
      if (fs.existsSync(closureFictionRulesetsSrc)) {
        fs.cpSync(closureFictionRulesetsSrc, path.resolve(rulesetsDest, 'closure-fiction'), {
          recursive: true,
        });
      }
    },
  };
}

// Copy MCP bridge assets to dist/agy-bridge (outside dist/main to survive outDir clean,
// inside dist/** for asar packaging; main chunks resolve ../agy-bridge).
const agyBridgeAssetsSrc = path.resolve(shellDir, 'resources/agy-bridge');

function agyBridgeAssetsCopyPlugin() {
  return {
    name: 'closure-agy-bridge-assets-copy',
    buildStart() {
      // Keep identical executable assets/mtimes stable across unrelated builds.
      // Native compilation is explicit; a build never silently changes a helper.
      const destination = path.resolve(shellDir, 'dist', 'agy-bridge');
      fs.cpSync(agyBridgeAssetsSrc, destination, {
        recursive: true,
        filter(source, target) {
          if (!fs.statSync(source).isFile() || !fs.existsSync(target)) return true;
          return !fs.readFileSync(source).equals(fs.readFileSync(target));
        },
      });
    },
  };
}

function mediaWorkerCopyPlugin() {
  return {
    name: 'closure-media-worker-copy',
    buildStart() {
      const destination = path.resolve(shellDir, 'dist', 'research-media', 'mediaWorker.mjs');
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(
        path.resolve(
          shellDir,
          '../../../../packages/media-research/src/research/media/mediaWorker.mjs',
        ),
        destination,
      );
    },
  };
}

function resolveMainObservabilityDefines(): Record<string, string> {
  const repoRoot = path.resolve(shellDir, '../../../..');
  let localConfig: { origin?: string; ingestKey?: string } = {};
  const localConfigPath = path.resolve(repoRoot, '.observability.local.json');
  if (fs.existsSync(localConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localConfigPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        localConfig = parsed as { origin?: string; ingestKey?: string };
      }
    } catch {
      localConfig = {};
    }
  }

  const envOrigin = process.env.CLOSURE_OBSERVABILITY_BUILD_URL?.trim();
  const localOrigin = typeof localConfig.origin === 'string' ? localConfig.origin.trim() : '';
  const buildOrigin = envOrigin
    ? envOrigin
    : process.env.CLOSURE_OBSERVABILITY_BUILD_URL === undefined
      ? localOrigin
      : '';

  const envKey = process.env.CLOSURE_OBSERVABILITY_INGEST_KEY?.trim();
  const localKey = typeof localConfig.ingestKey === 'string' ? localConfig.ingestKey.trim() : '';
  const ingestKey = envKey
    ? envKey
    : process.env.CLOSURE_OBSERVABILITY_INGEST_KEY === undefined &&
        (process.env.CLOSURE_OBSERVABILITY_BUILD_URL === undefined || buildOrigin === localOrigin)
      ? localKey
      : '';

  let buildId = '';
  const envBuildId = process.env.CLOSURE_BUILD_ID?.trim();
  if (envBuildId) {
    buildId = /^[a-f0-9]{7,40}$/.test(envBuildId) ? envBuildId : '';
  } else if (process.env.CLOSURE_BUILD_ID === undefined) {
    try {
      const gitSha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (/^[a-f0-9]{7,40}$/.test(gitSha)) buildId = gitSha;
    } catch {
      buildId = '';
    }
  }

  let shellVersion = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(shellDir, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    if (typeof pkg.version === 'string' && pkg.version.trim().length > 0) {
      shellVersion = pkg.version.trim();
    }
  } catch {
    shellVersion = '';
  }

  return {
    __CLOSURE_OBSERVABILITY_BUILD_ORIGIN__: JSON.stringify(buildOrigin),
    __CLOSURE_OBSERVABILITY_INGEST_KEY__: JSON.stringify(ingestKey),
    __CLOSURE_BUILD_ID__: JSON.stringify(buildId),
    __CLOSURE_APP_VERSION__: JSON.stringify(shellVersion),
  };
}

const rendererConfig = {
  base: './',
  root: path.resolve(shellDir, 'renderer'),
  plugins: [react(), i18nPrecompilePlugin(), themeHotPlugin()],
  build: {
    outDir: path.resolve(shellDir, 'dist/renderer'),
    minify: true,
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      input: path.resolve(shellDir, 'renderer/index.html'),
      output: {
        codeSplitting: {
          groups: rendererCodeSplittingGroups,
        },
      },
    },
  },
  resolve: {
    dedupe: [
      'react',
      'react-dom',
      '@fluentui/react-motion',
      '@fluentui/react-shared-contexts',
      '@fluentui/react-utilities',
    ],
    alias: [{ find: '@desktop-ui', replacement: desktopUiSrc }, ...resolveFluentSingletonAliases()],
  },
};

const viteTarget = process.env.CLOSURE_ELECTRON_VITE_TARGET?.trim();

if (viteTarget === 'renderer') {
  const requiredEntries = [
    path.resolve(shellDir, 'dist/main/index.cjs'),
    path.resolve(shellDir, 'dist/preload/index.cjs'),
  ];
  const missingEntries = requiredEntries.filter((entry) => !fs.existsSync(entry));
  if (missingEntries.length > 0) {
    throw new Error(
      `[build:renderer] Missing ${missingEntries.join(', ')}. Run \`corepack pnpm build\` first to build main and preload.`,
    );
  }
}

export default defineConfig(
  viteTarget === 'renderer'
    ? { renderer: rendererConfig }
    : {
        main: {
          define: resolveMainObservabilityDefines(),
          plugins: [
            externalizeDepsPlugin({ exclude: bundledMainDeps }),
            lintRulesetsCopyPlugin(),
            agyBridgeAssetsCopyPlugin(),
            mediaWorkerCopyPlugin(),
            runtimeCatalogCopyPlugin(),
            creditsDataCopyPlugin(),
          ],
          resolve: {
            alias: {
              // Deep import for toolPolicy (kept out of agent root index; synced with vitest.config).
              '@closure/desktop-agent/runtime/toolPolicy': path.resolve(
                shellDir,
                '../../agent/src/runtime/toolPolicy',
              ),
              // Stub node:sqlite so undici's optional SqliteCacheStore probe degrades to memory cache
              // instead of crashing Electron's Node runtime on eager top-level require.
              'node:sqlite': path.resolve(
                shellDir,
                '../../../../packages/shell-core/src/stubs/nodeSqlite.ts',
              ),
            },
          },
          build: {
            outDir: 'dist/main',
            minify: true,
            lib: {
              entry: {
                index: path.resolve(shellDir, 'main/bootstrapEntry.ts'),
                embeddingUtilityEntry: path.resolve(
                  shellDir,
                  '../../../../packages/pi-runtime-host/src/model/localEmbedding/owner/embeddingUtilityEntry.ts',
                ),
              },
              formats: ['cjs'],
            },
            rolldownOptions: {
              // Work around Rolldown 1.2.14 finalizer panic when a module with exported constants
              // (e.g. docParserConfigV2) is both statically and dynamically imported across CJS chunks.
              optimization: {
                inlineConst: false,
              },
              output: {
                entryFileNames: '[name].cjs',
                manualChunks: resolveMainManualChunk,
              },
            },
          },
        },
        preload: {
          plugins: [externalizeDepsPlugin({ exclude: bundledWorkspaceDeps })],
          build: {
            outDir: 'dist/preload',
            minify: true,
            lib: {
              entry: path.resolve(shellDir, 'preload/index.ts'),
              formats: ['cjs'],
            },
            rollupOptions: {
              output: {
                entryFileNames: '[name].cjs',
              },
            },
          },
        },
        renderer: rendererConfig,
      },
);
