import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYNTHETIC_SHARP_CJS_SOURCE } from './syntheticSharpFallbackSource';

let cachedResourcesRoot: string | undefined;

function findWorkspaceSharpPackage(): string | undefined {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const direct = path.join(dir, 'node_modules', 'sharp', 'package.json');
    if (existsSync(direct)) return path.dirname(direct);
    const pnpmDir = path.join(dir, 'node_modules', '.pnpm');
    if (existsSync(pnpmDir)) {
      const match = readdirSync(pnpmDir).find((entry) => entry.startsWith('sharp@'));
      if (match) {
        const candidate = path.join(pnpmDir, match, 'node_modules', 'sharp');
        if (existsSync(path.join(candidate, 'package.json'))) return candidate;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * Provides a self-contained temp resources root matching the packaged
 * `local-embedding/runtime/node_modules/sharp` layout, backed by the real
 * workspace `sharp` native addon (plus an `autoOrient -> rotate` compatibility
 * method when the workspace sharp is < 0.34).
 */
export function resolveTestSharpResources(): string {
  if (process.env.PIXEL_SHARP_RESOURCES && path.isAbsolute(process.env.PIXEL_SHARP_RESOURCES)) {
    return process.env.PIXEL_SHARP_RESOURCES;
  }
  if (cachedResourcesRoot && existsSync(cachedResourcesRoot)) {
    return cachedResourcesRoot;
  }
  const workspaceSharpRaw = findWorkspaceSharpPackage();
  const workspaceSharp = workspaceSharpRaw ? realpathSync.native(workspaceSharpRaw) : undefined;
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'closure-test-sharp-resources-')),
  );
  const runtimeDir = path.join(root, 'local-embedding', 'runtime');
  const sharpDir = path.join(runtimeDir, 'node_modules', 'sharp');
  const sharpDistDir = path.join(sharpDir, 'dist');
  mkdirSync(sharpDistDir, { recursive: true });
  writeFileSync(
    path.join(runtimeDir, 'package.json'),
    JSON.stringify({ name: 'test-sharp-runtime', private: true }),
  );
  writeFileSync(
    path.join(sharpDir, 'package.json'),
    JSON.stringify({
      name: 'sharp',
      main: 'index.js',
      exports: { '.': './index.js', './dist/index.mjs': './dist/index.mjs' },
    }),
  );
  const cjsShim = workspaceSharp
    ? `const actual = require(${JSON.stringify(workspaceSharp)});
function wrapped(input, options) {
  const pipeline = actual(input, options);
  if (typeof pipeline.autoOrient !== 'function') {
    pipeline.autoOrient = function autoOrient() { return this.rotate(); };
  }
  return pipeline;
}
Object.setPrototypeOf(wrapped, actual);
for (const key of Object.keys(actual)) wrapped[key] = actual[key];
module.exports = wrapped;
`
    : SYNTHETIC_SHARP_CJS_SOURCE;
  const esmShim = `import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const wrapped = require('../index.js');
export default wrapped;
`;
  writeFileSync(path.join(sharpDir, 'index.js'), cjsShim);
  writeFileSync(path.join(sharpDistDir, 'index.mjs'), esmShim);
  cachedResourcesRoot = root;
  return root;
}

export function resolveTestSharpEsmEntry(): string {
  const root = resolveTestSharpResources();
  return path.join(
    root,
    'local-embedding',
    'runtime',
    'node_modules',
    'sharp',
    'dist',
    'index.mjs',
  );
}
