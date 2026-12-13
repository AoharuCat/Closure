import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const buildDir = path.dirname(fileURLToPath(import.meta.url));
const shellDir = path.resolve(buildDir, '..');
const originalLicenseDir = path.resolve(buildDir, '../../../../../LICENSES');

/**
 * `@lancedb` is retired in favor of `@photostructure/sqlite-vec` (< 2 MB).
 * Purge any leftover `lancedb.*.node` binaries from `dist/main` before packing
 * so the 339 MB native artifact can never leak back into `app.asar.unpacked`.
 */
function purgeStaleLanceNative(targetShellDir = shellDir) {
  const distMainDir = path.join(targetShellDir, 'dist', 'main');
  if (!existsSync(distMainDir)) return;
  for (const entry of readdirSync(distMainDir)) {
    if (/^lancedb\..+\.node$/.test(entry)) {
      rmSync(path.join(distMainDir, entry), { force: true });
    }
  }
}

const retainedOriginals = [
  'pi-agent-core-1.0.0-MIT.txt',
  'quickjs-wasi-3.6.3-host-MIT.txt',
  'quickjs-ng-6d46d07-MIT.txt',
  'quickjs-wasi-crypto-mbedtls-LICENSE.txt',
  'lossless-claw-1.1.1-MIT.txt',
  'misaka-0.18.5-Apache-2.0.txt',
];

function originalResource(from, file, sha256) {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(`Original license has no approved digest: ${from}`);
  }
  const bytes = readFileSync(from);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`Original license differs from approved source: ${from}`);
  }
  return { from, to: `LICENSES/${file}` };
}

/** Select original documents only; electron-builder performs the later copies. */
export default function beforePackOriginalLicenses(context) {
  const catalog = JSON.parse(
    readFileSync(path.join(originalLicenseDir, 'native-runtime.MANIFEST.json'), 'utf8'),
  );
  if (catalog === null || catalog.version !== 1 || !Array.isArray(catalog.entries)) {
    throw new Error('Unsupported MR0 original-license catalog');
  }
  const resources = retainedOriginals.map((file) => {
    const entries = catalog.entries.filter((entry) => entry?.file === file);
    if (entries.length !== 1)
      throw new Error(`Approved original license must have one catalog entry: ${file}`);
    return originalResource(path.join(originalLicenseDir, file), file, entries[0].sha256);
  });
  const mcpFile = 'mcp-client-core-2.2.0-LICENSE.txt';
  resources.push(
    originalResource(
      path.join(originalLicenseDir, mcpFile),
      mcpFile,
      '0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a',
    ),
  );

  const config = context.packager.config;
  if (!Array.isArray(config.extraResources))
    throw new Error('Expected explicit extraResources mappings');
  for (const resource of resources) {
    const existing = config.extraResources.find(
      (entry) => typeof entry === 'object' && entry?.to === resource.to,
    );
    if (existing !== undefined && existing.from !== resource.from) {
      throw new Error(`Conflicting original-license resource: ${resource.to}`);
    }
    if (existing === undefined) config.extraResources.push(resource);
  }
  if (typeof context?.electronPlatformName === 'string' || typeof context?.appOutDir === 'string') {
    purgeStaleLanceNative(shellDir);
  }
}
