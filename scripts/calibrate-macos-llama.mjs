#!/usr/bin/env node
/**
 * calibrate-macos-llama.mjs — Official macOS `ggml-org/llama.cpp` release checksum &
 * Metal capability calibrator. NEVER fabricates unmeasured SHA-256 digests.
 *
 * Usage:
 *   node scripts/calibrate-macos-llama.mjs --tag b12676 [--arches arm64,x64] --out <calibration.json>
 *   node scripts/calibrate-macos-llama.mjs --verify-only --input <calibration.json>
 *   node scripts/calibrate-macos-llama.mjs --apply --input <calibration.json>
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectBinaryFormatAndArch } from '../apps/desktop/client/shell/build/binaryArchInspect.mjs';
import { extractVerifiedArchiveSafe } from './prepare-local-runtimes.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const SHA256_RE = /^[a-f0-9]{64}$/;

export const ALLOWED_RELEASE_HOSTS = Object.freeze([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

export function assertAllowedReleaseUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') throw new Error(`Refusing non-HTTPS URL: ${rawUrl}`);
  if (parsed.username || parsed.password) throw new Error(`Refusing credentialed URL: ${rawUrl}`);
  if (!ALLOWED_RELEASE_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw new Error(`Disallowed host "${parsed.hostname}" for ${rawUrl}`);
  }
  return parsed.href;
}

export function selectMacosReleaseAsset(releaseJson, tag, arch) {
  if (arch !== 'arm64' && arch !== 'x64') throw new Error(`Unsupported macOS arch: ${arch}`);
  const assets = Array.isArray(releaseJson?.assets) ? releaseJson.assets : [];
  const patterns = [
    { fmt: 'tar.gz', name: `llama-${tag}-bin-macos-${arch}.tar.gz` },
    { fmt: 'zip', name: `llama-${tag}-bin-macos-${arch}.zip` },
  ];
  for (const pat of patterns) {
    const found = assets.find((a) => a?.name === pat.name);
    if (found) {
      return {
        assetName: found.name,
        archiveFormat: pat.fmt,
        size: Number(found.size),
        url: assertAllowedReleaseUrl(found.browser_download_url),
      };
    }
  }
  throw new Error(
    `No official macOS ${arch} asset found in ggml-org/llama.cpp@${tag} (checked ${patterns.map((p) => p.name).join(', ')})`,
  );
}

async function fetchFollowAllowed(url, headers = {}) {
  let current = assertAllowedReleaseUrl(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetch(current, {
      redirect: 'manual',
      headers: { 'User-Agent': 'Closure-Llama-Calibrator/1.0', ...headers },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) throw new Error(`Redirect missing Location from ${current}`);
      current = assertAllowedReleaseUrl(new URL(loc, current).href);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${current}`);
    return res;
  }
  throw new Error(`Too many redirects fetching ${url}`);
}

async function downloadAndHash(url, destPath, expectedSize) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > MAX_ARCHIVE_BYTES) {
    throw new Error(`Asset size out of safe bounds (1..${MAX_ARCHIVE_BYTES}): ${expectedSize}`);
  }
  const res = await fetchFollowAllowed(url);
  if (!res.body) throw new Error(`Empty response body from ${url}`);
  const hash = createHash('sha256');
  const out = createWriteStream(destPath);
  let bytes = 0;
  try {
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ARCHIVE_BYTES) {
        throw new Error(`Download exceeded ${MAX_ARCHIVE_BYTES} bytes cap`);
      }
      hash.update(value);
      if (!out.write(value)) await new Promise((r) => out.once('drain', r));
    }
    await new Promise((r, rej) => out.end((e) => (e ? rej(e) : r())));
  } catch (err) {
    out.destroy();
    rmSync(destPath, { force: true });
    throw err;
  }
  if (bytes !== expectedSize) {
    rmSync(destPath, { force: true });
    throw new Error(`Downloaded size mismatch: expected=${expectedSize}, actual=${bytes}`);
  }
  return { bytes, sha256: hash.digest('hex') };
}

function collectFilesRecursive(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFilesRecursive(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function verifyExtractedMacosRuntime(extractDir, arch) {
  const files = collectFilesRecursive(extractDir);
  const exe = files.find((f) => path.basename(f) === 'llama-server');
  if (!exe) throw new Error(`Extracted archive missing llama-server for darwin-${arch}`);
  const dylibs = files.filter((f) => /^(?:libllama|libggml).*\.dylib$/i.test(path.basename(f)));
  if (!dylibs.length) throw new Error(`Extracted archive missing libllama/libggml dylibs`);

  for (const bin of [exe, ...dylibs]) {
    const info = inspectBinaryFormatAndArch(bin);
    if (info.error || (info.format !== 'macho' && info.format !== 'macho-fat') || !info.arches.includes(arch)) {
      throw new Error(
        `Mach-O check failed for ${path.basename(bin)}: expected ${arch}, got ${info.format}/[${info.arches.join(',')}]`,
      );
    }
  }

  let metalShaderFound = false;
  let metalDylibFound = false;
  let metalDeviceVerified = false;
  let llamaVersionOutput = null;

  if (arch === 'arm64') {
    metalDylibFound = dylibs.some((f) => /^libggml-metal.*\.dylib$/i.test(path.basename(f)));
    if (!metalDylibFound) throw new Error('darwin-arm64 archive missing libggml-metal*.dylib');
    metalShaderFound = files.some((f) => /\.(?:metallib|metal)$/i.test(path.basename(f)));
  }

  if (process.platform === 'darwin' && process.arch === arch) {
    const runtimeDir = path.dirname(exe);
    const env = {
      ...process.env,
      DYLD_FALLBACK_LIBRARY_PATH: runtimeDir,
      ...(metalShaderFound ? { GGML_METAL_PATH_RESOURCES: runtimeDir } : {}),
    };
    llamaVersionOutput = execFileSync(exe, ['--version'], { env, encoding: 'utf8', timeout: 15_000 }).trim();
    execFileSync(exe, ['--help'], { env, stdio: 'ignore', timeout: 15_000 });
    if (arch === 'arm64') {
      const devices = execFileSync(exe, ['--list-devices'], { env, encoding: 'utf8', timeout: 15_000 });
      metalDeviceVerified = /Metal|Apple/i.test(devices);
    }
  }

  return {
    dylibCount: dylibs.length,
    metalDylibFound,
    metalShaderFound,
    metalDeviceVerified,
    llamaVersionOutput,
  };
}

export function validateCalibrationReport(report) {
  if (!report || typeof report !== 'object') throw new Error('Invalid calibration report');
  if (typeof report.tag !== 'string' || !report.tag.trim()) throw new Error('Missing report.tag');
  if (!report.artifacts || typeof report.artifacts !== 'object') throw new Error('Missing report.artifacts');
  for (const [key, item] of Object.entries(report.artifacts)) {
    if (!['darwin-arm64-metal', 'darwin-x64-cpu'].includes(key)) {
      throw new Error(`Unexpected artifact key: ${key}`);
    }
    if (typeof item.assetName !== 'string' || !item.assetName) throw new Error(`${key}: missing assetName`);
    if (item.archiveFormat !== 'zip' && item.archiveFormat !== 'tar.gz') {
      throw new Error(`${key}: invalid archiveFormat "${item.archiveFormat}"`);
    }
    assertAllowedReleaseUrl(item.url);
    if (!Number.isSafeInteger(item.expectedBytes) || item.expectedBytes <= 0) {
      throw new Error(`${key}: invalid expectedBytes`);
    }
    if (!SHA256_RE.test(item.expectedSha256 || '')) {
      throw new Error(`${key}: invalid expectedSha256`);
    }
  }
  return true;
}

function writeAtomic(fp, content) {
  const tmp = `${fp}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, fp);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function applyCalibrationReport(report, repoRoot = REPO_ROOT) {
  validateCalibrationReport(report);
  const supportCandidates = [
    path.join(repoRoot, 'packages/pi-runtime-host/src/model/localLlama/macosRuntimeSupport.ts'),
    path.join(repoRoot, 'apps/desktop/client/shell/main/model/localLlama/macosRuntimeSupport.ts'),
  ];
  const supportPath = supportCandidates.find((p) => existsSync(p));
  if (!supportPath) throw new Error('Cannot locate macosRuntimeSupport.ts');
  const preparePath = path.join(repoRoot, 'scripts/prepare-local-runtimes.mjs');
  if (!existsSync(preparePath)) throw new Error('Cannot locate scripts/prepare-local-runtimes.mjs');

  const arm = report.artifacts['darwin-arm64-metal'];
  const x64 = report.artifacts['darwin-x64-cpu'];
  let prepSrc = readFileSync(preparePath, 'utf8');
  for (const [key, item] of Object.entries(report.artifacts)) {
    const blockRe = new RegExp(`('${key}':\\s*Object\\.freeze\\(\\{[\\s\\S]*?\\}\\),)`);
    const match = prepSrc.match(blockRe);
    if (!match) throw new Error(`Missing ${key} block in prepare-local-runtimes.mjs`);
    const nextBlock = match[1]
      .replace(/tag:\s*'[^']*'/, `tag: '${report.tag}'`)
      .replace(/buildId:\s*'[^']*'/, `buildId: 'ggml-org/llama.cpp@${report.tag}'`)
      .replace(/assetName:\s*'[^']*'/, `assetName: '${item.assetName}'`)
      .replace(/archiveFormat:\s*'[^']*'/, `archiveFormat: '${item.archiveFormat}'`)
      .replace(/url:\s*'[^']*'/, `url: '${item.url}'`)
      .replace(/checksumCalibrated:\s*(?:true|false)/, 'checksumCalibrated: true')
      .replace(/expectedBytes:\s*(?:null|[\d_]+)/, `expectedBytes: ${item.expectedBytes}`)
      .replace(/expectedSha256:\s*(?:null|'[^']*')/, `expectedSha256: '${item.expectedSha256}'`);
    prepSrc = prepSrc.replace(blockRe, nextBlock);
  }

  let supportSrc = readFileSync(supportPath, 'utf8');
  const fnRe = /export function resolveMacosOfficialLlamaArtifactSpec[\s\S]*?\n\}/;
  if (!fnRe.test(supportSrc)) throw new Error('Missing resolveMacosOfficialLlamaArtifactSpec in macosRuntimeSupport.ts');
  const specsObj = JSON.stringify({ arm64: arm ?? null, x64: x64 ?? null }, null, 2);
  supportSrc = supportSrc.replace(
    fnRe,
    `export function resolveMacosOfficialLlamaArtifactSpec(\n  arch: string,\n): MacosOfficialLlamaArtifactSpec {\n  const backendCfg = resolveMacosLlamaBackendConfig(arch);\n  const typedArch: 'arm64' | 'x64' = arch === 'arm64' ? 'arm64' : 'x64';\n  const calibrated = ${specsObj};\n  const entry = calibrated[typedArch];\n  if (entry) {\n    return Object.freeze({\n      tag: '${report.tag}',\n      buildId: 'ggml-org/llama.cpp@${report.tag}',\n      assetName: entry.assetName,\n      url: entry.url,\n      target: Object.freeze({ platform: 'darwin' as const, arch: typedArch, backend: backendCfg.backend }),\n      executableName: backendCfg.executableName,\n      gpuLayers: backendCfg.gpuLayers,\n      checksumCalibrated: true,\n      expectedSha256: entry.expectedSha256,\n      expectedBytes: entry.expectedBytes,\n    });\n  }\n  const tag = '${report.tag}';\n  const assetName = \`llama-\${tag}-bin-macos-\${typedArch}.zip\`;\n  return Object.freeze({\n    tag,\n    buildId: \`ggml-org/llama.cpp@\${tag}\`,\n    assetName,\n    url: \`https://github.com/ggml-org/llama.cpp/releases/download/\${tag}/\${assetName}\`,\n    target: Object.freeze({ platform: 'darwin' as const, arch: typedArch, backend: backendCfg.backend }),\n    executableName: backendCfg.executableName,\n    gpuLayers: backendCfg.gpuLayers,\n    checksumCalibrated: false,\n    expectedSha256: null,\n    expectedBytes: null,\n  });\n}`,
  );
  writeAtomic(preparePath, prepSrc);
  writeAtomic(supportPath, supportSrc);
  console.log(`[calibrate-macos-llama] Updated ${path.relative(repoRoot, supportPath)} & scripts/prepare-local-runtimes.mjs`);
  console.log('[calibrate-macos-llama] Reminder: update apps/desktop/client/shell/test/localLlama.darwin.test.ts assertions to match calibrated=true.');
}

async function calibrate(opts) {
  const apiUrl = `https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${encodeURIComponent(opts.tag)}`;
  const relRes = await fetchFollowAllowed(apiUrl, { Accept: 'application/vnd.github+json' });
  const releaseJson = await relRes.json();
  const workDir = path.join(os.tmpdir(), `closure-llama-cal-${process.pid}-${randomUUID()}`);
  mkdirSync(workDir, { recursive: true });
  const artifacts = {};
  const checksumLines = [];
  try {
    for (const arch of opts.arches) {
      const spec = selectMacosReleaseAsset(releaseJson, opts.tag, arch);
      const archivePath = path.join(workDir, spec.assetName);
      const extractDir = path.join(workDir, `extract-${arch}`);
      mkdirSync(extractDir, { recursive: true });
      const { bytes, sha256 } = await downloadAndHash(spec.url, archivePath, spec.size);
      await extractVerifiedArchiveSafe(archivePath, extractDir);
      const checks = verifyExtractedMacosRuntime(extractDir, arch);
      const key = arch === 'arm64' ? 'darwin-arm64-metal' : 'darwin-x64-cpu';
      artifacts[key] = {
        assetName: spec.assetName,
        archiveFormat: spec.archiveFormat,
        url: spec.url,
        expectedBytes: bytes,
        expectedSha256: sha256,
        checksumCalibrated: true,
        ...checks,
      };
      checksumLines.push(`${sha256}  ${spec.assetName}`);
    }
    const report = {
      tag: opts.tag,
      measuredAt: new Date().toISOString(),
      runnerPlatform: process.platform,
      runnerArch: process.arch,
      macosVersion: process.platform === 'darwin' ? execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim() : null,
      artifacts,
    };
    validateCalibrationReport(report);
    if (opts.out) {
      mkdirSync(path.dirname(opts.out), { recursive: true });
      writeAtomic(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    }
    if (opts.sha256Sums) {
      mkdirSync(path.dirname(opts.sha256Sums), { recursive: true });
      writeAtomic(opts.sha256Sums, `${checksumLines.join('\n')}\n`);
    }
    console.log(JSON.stringify(report, null, 2));
    return report;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = { tag: 'b12676', arches: ['arm64', 'x64'], out: null, sha256Sums: null, input: null, apply: false, verifyOnly: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[(i += 1)];
    };
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--tag') opts.tag = next();
    else if (a === '--arches') opts.arches = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--out') opts.out = path.resolve(next());
    else if (a === '--sha256sums') opts.sha256Sums = path.resolve(next());
    else if (a === '--input') opts.input = path.resolve(next());
    else if (a === '--apply') opts.apply = true;
    else if (a === '--verify-only') opts.verifyOnly = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();
if (isMain) {
  const opts = parseCliArgs();
  if (opts.help) {
    console.log('Usage: node scripts/calibrate-macos-llama.mjs [--tag <b12676>] [--arches arm64,x64] [--out <calibration.json>] [--sha256sums <path>] [--verify-only --input <file>] [--apply --input <file>]');
    process.exit(0);
  }
  if (opts.verifyOnly) {
    if (!opts.input) throw new Error('--verify-only requires --input <calibration.json>');
    validateCalibrationReport(JSON.parse(readFileSync(opts.input, 'utf8')));
    console.log(`[calibrate-macos-llama] OK verified ${opts.input}`);
  } else if (opts.apply) {
    if (!opts.input) throw new Error('--apply requires --input <calibration.json>');
    applyCalibrationReport(JSON.parse(readFileSync(opts.input, 'utf8')));
  } else {
    void calibrate(opts).catch((err) => {
      console.error(`[calibrate-macos-llama] ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
  }
}
