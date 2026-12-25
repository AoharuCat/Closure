#!/usr/bin/env node
/**
 * hydrate-native-core.mjs — Verify SHA-256 + binaryArchInspect header and atomically
 * hydrate `@closure/native-core` `.node` bindings into `packages/native-core/npm/<triple>/`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectBinaryFormatAndArch } from '../apps/desktop/client/shell/build/binaryArchInspect.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..');
export const NATIVE_CORE_TARGETS = Object.freeze({
  'win32-x64-msvc': { format: 'pe', arch: 'x64' },
  'win32-arm64-msvc': { format: 'pe', arch: 'arm64' },
  'darwin-arm64': { format: 'macho', arch: 'arm64' },
  'darwin-x64': { format: 'macho', arch: 'x64' },
  'linux-x64-gnu': { format: 'elf', arch: 'x64' },
  'linux-arm64-gnu': { format: 'elf', arch: 'arm64' },
});
const sha256File = (fp) => createHash('sha256').update(readFileSync(fp)).digest('hex');

export function parseSha256Sums(content) {
  const map = new Map();
  for (const raw of String(content).split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(raw.trim());
    if (m) map.set(path.basename(m[2].trim()), m[1].toLowerCase());
  }
  return map;
}

function findNodeBinary(artifactsDir, triple) {
  const fileName = `closure-native-core.${triple}.node`;
  for (const sub of [`native-core-${triple}`, triple, '']) {
    const cand = path.join(artifactsDir, sub, fileName);
    if (existsSync(cand)) return cand;
  }
  for (const ent of readdirSync(artifactsDir, { withFileTypes: true })) {
    const nested = ent.isDirectory() ? path.join(artifactsDir, ent.name, fileName) : '';
    if (nested && existsSync(nested)) return nested;
  }
  throw new Error(`Missing artifact ${fileName} under ${artifactsDir}`);
}

function loadExpectedSha256Map(artifactsDir, explicitSums, targets) {
  const map = new Map();
  const files = explicitSums
    ? [explicitSums]
    : [path.join(artifactsDir, 'SHA256SUMS.txt'), path.join(artifactsDir, 'native-core-manifest', 'SHA256SUMS.txt')];
  for (const t of targets) {
    files.push(path.join(artifactsDir, `native-core-${t}`, `${t}.sha256`), path.join(artifactsDir, `${t}.sha256`));
  }
  for (const fp of files) {
    if (existsSync(fp)) for (const [k, v] of parseSha256Sums(readFileSync(fp, 'utf8'))) map.set(k, v);
  }
  return map;
}

function atomicCopy(src, dest) {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${randomUUID()}`;
  try {
    copyFileSync(src, tmp);
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function hydrateNativeCore({
  artifactsDir, targets, verifySha256 = false, sha256SumsPath = null, repoRoot = DEFAULT_REPO_ROOT,
}) {
  if (!targets.length) throw new Error('At least one target triple is required');
  for (const t of targets) {
    if (!Object.hasOwn(NATIVE_CORE_TARGETS, t)) throw new Error(`Unsupported target triple: ${t}`);
  }
  const sums = verifySha256 ? loadExpectedSha256Map(artifactsDir, sha256SumsPath, targets) : null;
  const nativeCoreDir = path.join(repoRoot, 'packages', 'native-core');
  const hydrated = [];
  for (const triple of targets) {
    const spec = NATIVE_CORE_TARGETS[triple];
    const fileName = `closure-native-core.${triple}.node`;
    const src = findNodeBinary(artifactsDir, triple);
    const actualSha = sha256File(src);
    if (verifySha256) {
      const expectedSha = sums.get(fileName);
      if (!expectedSha) throw new Error(`Missing SHA-256 entry for ${fileName}`);
      if (actualSha !== expectedSha) throw new Error(`SHA-256 mismatch for ${fileName}: ${expectedSha} != ${actualSha}`);
    }
    const info = inspectBinaryFormatAndArch(src);
    if (info.error || info.format !== spec.format || !info.arches.includes(spec.arch)) {
      throw new Error(`Header mismatch for ${fileName}: expected ${spec.format}/${spec.arch}, got ${info.format}/[${info.arches.join(',')}]`);
    }
    const destPkgDir = path.join(nativeCoreDir, 'npm', triple);
    const dest = path.join(destPkgDir, fileName);
    atomicCopy(src, dest);
    const shellDir = path.join(repoRoot, 'apps/desktop/client/shell/node_modules/@closure', `native-core-${triple}`);
    if (existsSync(shellDir) && realpathSync(shellDir) !== realpathSync(destPkgDir)) atomicCopy(src, path.join(shellDir, fileName));
    hydrated.push({ triple, file: fileName, sha256: actualSha, format: info.format, arch: spec.arch, dest });
  }
  const keep = new Set(targets);
  let removedForeign = 0;
  if (existsSync(nativeCoreDir)) {
    for (const ent of readdirSync(nativeCoreDir)) {
      const m = /^closure-native-core\.([a-z0-9-]+)\.node$/.exec(ent);
      if (m && !keep.has(m[1])) { rmSync(path.join(nativeCoreDir, ent), { force: true }); removedForeign += 1; }
    }
  }
  return { hydrated, removedForeign };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const o = { artifactsDir: null, targets: [], verifySha256: false, sha256SumsPath: null, repoRoot: DEFAULT_REPO_ROOT, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`); return argv[(i += 1)]; };
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--artifacts-dir') o.artifactsDir = path.resolve(next());
    else if (a === '--targets') o.targets = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--sha256sums') o.sha256SumsPath = path.resolve(next());
    else if (a === '--repo-root') o.repoRoot = path.resolve(next());
    else if (a === '--verify-sha256') o.verifySha256 = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase()) {
  const opts = parseCliArgs();
  if (opts.help) { console.log('Usage: node scripts/hydrate-native-core.mjs --artifacts-dir <dir> --targets <t1,t2> [--verify-sha256] [--sha256sums <path>] [--repo-root <dir>]'); process.exit(0); }
  if (!opts.artifactsDir) throw new Error('Missing --artifacts-dir <dir>');
  console.log(JSON.stringify(hydrateNativeCore(opts), null, 2));
}
